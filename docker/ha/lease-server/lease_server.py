#!/usr/bin/env python3
"""Chlio lease server: the tie-breaker that lets two nodes share one SQLite writer safely.

Runs on the Azure hub (Python standard library only). One lease per name; `acquire` is also `renew`.

Safety rules (see docs/design/091226-170000_automatic_failover_design.md):
  * Expiry is judged only with THIS process's monotonic clock; client clocks are never trusted.
  * A lease changes holder only after it expired or was released, and then the epoch increases by one.
  * Holder/epoch/ttl are persisted. After a restart the stored holder keeps the lease for one more full ttl, so a restart of
    this server can never produce two leaders (the old leader fences itself within `fence` < ttl of its last renew).
  * The token is a shared secret; the transport is the WireGuard / Tailscale overlay (bind only to those addresses).

HTTP (JSON, header `Authorization: Bearer <token>`):
  POST /v1/leases/<name>/acquire  {"node": "minos", "ttl": 20}
        200 {"granted": true,  "epoch": 7, "resumed": false, "expires_in": 20.0}
        409 {"granted": false, "holder": "windows", "epoch": 7, "expires_in": 11.2}
  POST /v1/leases/<name>/release  {"node": "minos", "epoch": 7}      -> 200 {"released": true|false}
  GET  /v1/leases/<name>                                              -> 200 {"holder":..., "epoch":..., "expires_in":...}
  POST /v1/heartbeat              {"node": "...", ...free-form info}  -> 200 {}
  GET  /v1/heartbeats                                                 -> 200 {"node": {..., "age": 2.1}, ...}
  GET  /v1/replica/<name>         -> 200 {"epoch": 7, "txid": "00000000000000e9", "files": 12, "bytes": 41234} | {"epoch": null}
  GET  /v1/replica/<name>/bundle  -> 200 application/x-tar: the newest epoch directory's ltx/ tree (one request instead of
                                     dozens of SFTP round trips; restoring from it is local and fast)
  GET  /healthz                                                       -> 200 (no auth)

Replica directories are READ-ONLY here (LEASE_REPLICA_DIRS="chlio=/srv/litestream/data/chlio-ha,..."). Each lease epoch replicates
into its own e<epoch>/ directory (see haCore.js); the newest one that holds data is the restore point.
"""
import hmac
import io
import json
import os
import re
import sys
import tarfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

NAME_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,39}$")
NODE_RE = re.compile(r"^[A-Za-z0-9_.-]{1,40}$")
MIN_TTL, MAX_TTL = 5.0, 120.0
MAX_BUNDLE_BYTES = 200 * 1024 * 1024
LTX_RE = re.compile(r"^([0-9a-f]{16})-([0-9a-f]{16})\.ltx$")


class LeaseStore:
    """The whole lease logic, with an injectable clock so it can be tested without sleeping."""

    def __init__(self, path, clock=time.monotonic):
        self.path = path
        self.clock = clock
        self.lock = threading.Lock()
        self.leases = {}      # name -> {"holder": str|None, "epoch": int, "ttl": float, "expires": float (monotonic)}
        self.heartbeats = {}  # node -> {"info": dict, "at": float (monotonic)}
        self._load()

    # --- persistence: only holder/epoch/ttl change it, never a plain renew ---
    def _load(self):
        if not self.path or not os.path.exists(self.path):
            return
        with open(self.path, encoding="utf-8") as f:
            stored = json.load(f)
        now = self.clock()
        for name, s in stored.items():
            ttl = float(s.get("ttl", 20))
            holder = s.get("holder")
            # grace: the stored holder keeps the lease for one more full ttl
            self.leases[name] = {"holder": holder, "epoch": int(s["epoch"]), "ttl": ttl,
                                 "expires": now + ttl if holder else now}

    def _persist(self):
        if not self.path:
            return
        data = {n: {"holder": l["holder"], "epoch": l["epoch"], "ttl": l["ttl"]} for n, l in self.leases.items()}
        tmp = self.path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(data, f)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, self.path)

    def _get(self, name):
        return self.leases.setdefault(name, {"holder": None, "epoch": 0, "ttl": 20.0, "expires": 0.0})

    # --- operations ---
    def acquire(self, name, node, ttl):
        ttl = min(max(float(ttl), MIN_TTL), MAX_TTL)
        with self.lock:
            now = self.clock()
            l = self._get(name)
            live = l["holder"] is not None and now < l["expires"]
            if live and l["holder"] != node:
                return False, {"granted": False, "holder": l["holder"], "epoch": l["epoch"],
                               "expires_in": round(l["expires"] - now, 3)}
            changed = l["holder"] != node or not live
            resumed = (l["holder"] == node) and live
            if changed and not resumed:
                l["epoch"] += 1
            l["holder"], l["ttl"], l["expires"] = node, ttl, now + ttl
            if changed:
                self._persist()
            return True, {"granted": True, "epoch": l["epoch"], "resumed": resumed, "expires_in": ttl}

    def release(self, name, node, epoch):
        with self.lock:
            l = self._get(name)
            now = self.clock()
            if l["holder"] == node and l["epoch"] == epoch and now < l["expires"]:
                l["holder"], l["expires"] = None, 0.0
                self._persist()
                return True
            return False

    def status(self, name):
        with self.lock:
            now = self.clock()
            l = self._get(name)
            live = l["holder"] is not None and now < l["expires"]
            return {"holder": l["holder"] if live else None, "epoch": l["epoch"],
                    "expires_in": round(max(l["expires"] - now, 0.0), 3) if live else 0.0}

    def heartbeat(self, node, info):
        with self.lock:
            self.heartbeats[node] = {"info": info, "at": self.clock()}

    def heartbeat_list(self):
        with self.lock:
            now = self.clock()
            return {n: {**h["info"], "age": round(now - h["at"], 3)} for n, h in self.heartbeats.items()}


def latest_replica(base):
    """Newest e<epoch> directory under `base` that holds at least one .ltx file -> (epoch, max_txid, files, bytes) or None."""
    if not base or not os.path.isdir(base):
        return None
    epochs = sorted((int(m.group(1)) for d in os.listdir(base) if (m := re.fullmatch(r"e(\d+)", d))), reverse=True)
    for e in epochs:
        top = os.path.join(base, f"e{e}", "ltx")
        files, size, max_tx = 0, 0, ""
        for root, _dirs, names in os.walk(top):
            for n in names:
                m = LTX_RE.match(n)
                if m:
                    files += 1
                    size += os.path.getsize(os.path.join(root, n))
                    max_tx = max(max_tx, m.group(2))
        if files:
            return e, max_tx, files, size
    return None


def replica_bundle(base, epoch):
    """tar of e<epoch>/ltx (only complete .ltx files) as bytes; names are relative to e<epoch>/ so they start with ltx/."""
    buf = io.BytesIO()
    top = os.path.join(base, f"e{epoch}")
    with tarfile.open(fileobj=buf, mode="w") as tar:
        for root, _dirs, names in os.walk(os.path.join(top, "ltx")):
            for n in sorted(names):
                if LTX_RE.match(n):
                    full = os.path.join(root, n)
                    tar.add(full, arcname=os.path.relpath(full, top).replace(os.sep, "/"))
    return buf.getvalue()


def make_handler(store, token, replica_dirs=None):
    replica_dirs = replica_dirs or {}
    class Handler(BaseHTTPRequestHandler):
        server_version = "chlio-lease/1"

        def log_message(self, fmt, *args):  # keep the journal quiet: only state changes are logged by the callers
            pass

        def _send(self, code, body):
            raw = json.dumps(body).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def _auth(self):
            got = self.headers.get("Authorization", "")
            return hmac.compare_digest(got.encode(), f"Bearer {token}".encode())

        def _body(self):
            n = int(self.headers.get("Content-Length") or 0)
            if n > 4096:
                raise ValueError("body too large")
            return json.loads(self.rfile.read(n) or b"{}")

        def do_GET(self):
            if self.path == "/healthz":
                return self._send(200, {"ok": True})
            if not self._auth():
                return self._send(401, {"error": "unauthorized"})
            m = re.fullmatch(r"/v1/leases/([a-z0-9-]+)", self.path)
            if m and NAME_RE.match(m.group(1)):
                return self._send(200, store.status(m.group(1)))
            if self.path == "/v1/heartbeats":
                return self._send(200, store.heartbeat_list())
            m = re.fullmatch(r"/v1/replica/([a-z0-9-]+)(/bundle)?", self.path)
            if m and m.group(1) in replica_dirs:
                base = replica_dirs[m.group(1)]
                found = latest_replica(base)
                if not m.group(2):
                    if not found:
                        return self._send(200, {"epoch": None})
                    return self._send(200, {"epoch": found[0], "txid": found[1], "files": found[2], "bytes": found[3]})
                if not found:
                    return self._send(404, {"error": "no replica"})
                if found[3] > MAX_BUNDLE_BYTES:
                    return self._send(507, {"error": "replica too large for a bundle"})
                raw = replica_bundle(base, found[0])
                self.send_response(200)
                self.send_header("Content-Type", "application/x-tar")
                self.send_header("Content-Length", str(len(raw)))
                self.send_header("X-Replica-Epoch", str(found[0]))
                self.send_header("X-Replica-Txid", found[1])
                self.end_headers()
                self.wfile.write(raw)
                return
            self._send(404, {"error": "not found"})

        def do_POST(self):
            if not self._auth():
                return self._send(401, {"error": "unauthorized"})
            try:
                body = self._body()
                node = body.get("node", "")
                if not NODE_RE.match(str(node)):
                    return self._send(400, {"error": "bad node"})
                m = re.fullmatch(r"/v1/leases/([a-z0-9-]+)/(acquire|release)", self.path)
                if m and NAME_RE.match(m.group(1)):
                    name, op = m.groups()
                    if op == "acquire":
                        ok, res = store.acquire(name, node, body.get("ttl", 20))
                        if ok and not res["resumed"]:  # a renew is `resumed`; only a change of holder is worth a log line
                            print(f"lease {name}: now held by {node}, epoch {res['epoch']}", flush=True)
                        return self._send(200 if ok else 409, res)
                    return self._send(200, {"released": store.release(name, node, int(body.get("epoch", -1)))})
                if self.path == "/v1/heartbeat":
                    info = {k: v for k, v in body.items() if k != "node"}
                    store.heartbeat(node, info)
                    return self._send(200, {})
                self._send(404, {"error": "not found"})
            except (ValueError, TypeError, json.JSONDecodeError) as e:
                self._send(400, {"error": str(e)[:100]})

    return Handler


def serve(binds, port, store, token, replica_dirs=None):
    servers = []
    for addr in binds:
        # the overlay interfaces can come up after this process: keep trying instead of exiting
        while True:
            try:
                s = ThreadingHTTPServer((addr, port), make_handler(store, token, replica_dirs))
                break
            except OSError as e:
                print(f"cannot bind {addr}:{port} yet ({e}); retrying", flush=True)
                time.sleep(3)
        servers.append(s)
        threading.Thread(target=s.serve_forever, daemon=True).start()
        print(f"listening on {addr}:{port}", flush=True)
    while True:
        time.sleep(3600)


if __name__ == "__main__":
    tok = open(os.environ["LEASE_TOKEN_FILE"], encoding="utf-8").read().strip()
    if len(tok) < 24:
        sys.exit("token too short")
    serve([a for a in os.environ.get("LEASE_BIND", "127.0.0.1").split(",") if a],
          int(os.environ.get("LEASE_PORT", "7480")),
          LeaseStore(os.environ.get("LEASE_STATE", "/var/lib/chlio-lease/leases.json")), tok,
          dict(p.split("=", 1) for p in os.environ.get("LEASE_REPLICA_DIRS", "").split(",") if "=" in p))
