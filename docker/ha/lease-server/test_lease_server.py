"""Run: python3.11 -m unittest -v docker/ha/lease-server/test_lease_server.py  (from the repo root)"""
import json
import os
import sys
import tempfile
import threading
import io
import tarfile
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer

sys.path.insert(0, os.path.dirname(__file__))
import lease_server as ls  # noqa: E402


class FakeClock:
    def __init__(self):
        self.t = 1000.0

    def __call__(self):
        return self.t


class StoreTests(unittest.TestCase):
    def setUp(self):
        self.clock = FakeClock()
        self.dir = tempfile.TemporaryDirectory()
        self.path = os.path.join(self.dir.name, "leases.json")
        self.store = ls.LeaseStore(self.path, self.clock)

    def tearDown(self):
        self.dir.cleanup()

    def test_first_acquire_gets_epoch_1(self):
        ok, r = self.store.acquire("chlio", "minos", 20)
        self.assertTrue(ok)
        self.assertEqual((r["epoch"], r["resumed"]), (1, False))

    def test_renew_keeps_epoch_and_is_resumed(self):
        self.store.acquire("chlio", "minos", 20)
        self.clock.t += 5
        ok, r = self.store.acquire("chlio", "minos", 20)
        self.assertTrue(ok)
        self.assertEqual((r["epoch"], r["resumed"]), (1, True))

    def test_other_node_refused_while_live(self):
        self.store.acquire("chlio", "minos", 20)
        self.clock.t += 19.9
        ok, r = self.store.acquire("chlio", "windows", 20)
        self.assertFalse(ok)
        self.assertEqual(r["holder"], "minos")

    def test_other_node_gets_it_after_expiry_with_new_epoch(self):
        self.store.acquire("chlio", "minos", 20)
        self.clock.t += 20.1
        ok, r = self.store.acquire("chlio", "windows", 20)
        self.assertTrue(ok)
        self.assertEqual((r["epoch"], r["resumed"]), (2, False))

    def test_same_node_after_its_own_expiry_is_a_new_epoch_not_resumed(self):
        # the lease lapsed (it may have been fenced, someone else could have written): must not count as "resumed"
        self.store.acquire("chlio", "minos", 20)
        self.clock.t += 25
        ok, r = self.store.acquire("chlio", "minos", 20)
        self.assertTrue(ok)
        self.assertEqual((r["epoch"], r["resumed"]), (2, False))

    def test_renewal_extends_expiry_so_other_node_stays_out(self):
        self.store.acquire("chlio", "minos", 20)
        for _ in range(10):
            self.clock.t += 10
            self.assertTrue(self.store.acquire("chlio", "minos", 20)[0])
        self.assertFalse(self.store.acquire("chlio", "windows", 20)[0])

    def test_release_lets_the_peer_in_immediately(self):
        _, r = self.store.acquire("chlio", "minos", 20)
        self.assertTrue(self.store.release("chlio", "minos", r["epoch"]))
        ok, r2 = self.store.acquire("chlio", "windows", 20)
        self.assertTrue(ok)
        self.assertEqual(r2["epoch"], 2)

    def test_release_with_wrong_node_or_epoch_is_ignored(self):
        _, r = self.store.acquire("chlio", "minos", 20)
        self.assertFalse(self.store.release("chlio", "windows", r["epoch"]))
        self.assertFalse(self.store.release("chlio", "minos", r["epoch"] + 1))
        self.assertEqual(self.store.status("chlio")["holder"], "minos")

    def test_restart_gives_the_stored_holder_one_more_full_ttl(self):
        self.store.acquire("chlio", "minos", 20)
        clock2 = FakeClock()
        restarted = ls.LeaseStore(self.path, clock2)  # new process, new monotonic origin
        ok, _ = restarted.acquire("chlio", "windows", 20)
        self.assertFalse(ok, "after a restart the old holder must keep the lease until the grace period ends")
        clock2.t += 19.9
        self.assertFalse(restarted.acquire("chlio", "windows", 20)[0])
        clock2.t += 0.2
        ok, r = restarted.acquire("chlio", "windows", 20)
        self.assertTrue(ok)
        self.assertEqual(r["epoch"], 2)

    def test_restart_holder_renews_as_resumed(self):
        self.store.acquire("chlio", "minos", 20)
        restarted = ls.LeaseStore(self.path, FakeClock())
        ok, r = restarted.acquire("chlio", "minos", 20)
        self.assertTrue(ok)
        self.assertEqual((r["epoch"], r["resumed"]), (1, True))

    def test_released_lease_stays_released_after_restart(self):
        _, r = self.store.acquire("chlio", "minos", 20)
        self.store.release("chlio", "minos", r["epoch"])
        restarted = ls.LeaseStore(self.path, FakeClock())
        self.assertTrue(restarted.acquire("chlio", "windows", 20)[0])

    def test_epoch_never_goes_backwards_across_restarts(self):
        for node in ("minos", "windows", "minos"):
            self.store.acquire("chlio", node, 20)
            self.clock.t += 21
        restarted = ls.LeaseStore(self.path, FakeClock())
        self.assertEqual(restarted.status("chlio")["epoch"], 3)

    def test_ttl_is_clamped(self):
        _, r = self.store.acquire("chlio", "minos", 100000)
        self.assertEqual(r["expires_in"], ls.MAX_TTL)
        _, r = self.store.acquire("chlio", "minos", 0.1)
        self.assertEqual(r["expires_in"], ls.MIN_TTL)

    def test_independent_leases(self):
        self.store.acquire("chlio", "minos", 20)
        self.assertTrue(self.store.acquire("chlio-test", "windows", 20)[0])

    def test_heartbeats_age(self):
        self.store.heartbeat("windows", {"ready": True})
        self.clock.t += 7
        self.assertEqual(self.store.heartbeat_list()["windows"]["age"], 7.0)


class HttpTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.store = ls.LeaseStore(None, FakeClock())
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), ls.make_handler(cls.store, "x" * 32))
        cls.port = cls.server.server_address[1]
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()

    def call(self, method, path, body=None, token="x" * 32):
        req = urllib.request.Request(f"http://127.0.0.1:{self.port}{path}", method=method,
                                     data=json.dumps(body).encode() if body is not None else None,
                                     headers={"Authorization": f"Bearer {token}"} if token else {})
        try:
            with urllib.request.urlopen(req, timeout=5) as r:
                return r.status, json.loads(r.read())
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read())

    def test_auth_required(self):
        self.assertEqual(self.call("GET", "/v1/leases/chlio", token="wrong")[0], 401)
        self.assertEqual(self.call("GET", "/v1/leases/chlio", token=None)[0], 401)
        self.assertEqual(self.call("POST", "/v1/leases/chlio/acquire", {"node": "a"}, token="wrong")[0], 401)

    def test_healthz_needs_no_auth(self):
        self.assertEqual(self.call("GET", "/healthz", token=None)[0], 200)

    def test_acquire_then_conflict_then_status(self):
        self.assertEqual(self.call("POST", "/v1/leases/http-a/acquire", {"node": "minos", "ttl": 20})[0], 200)
        code, body = self.call("POST", "/v1/leases/http-a/acquire", {"node": "windows", "ttl": 20})
        self.assertEqual((code, body["holder"]), (409, "minos"))
        self.assertEqual(self.call("GET", "/v1/leases/http-a")[1]["holder"], "minos")

    def test_bad_input_is_a_400_not_a_crash(self):
        self.assertEqual(self.call("POST", "/v1/leases/http-b/acquire", {"node": "bad node!"})[0], 400)
        self.assertEqual(self.call("POST", "/v1/leases/BAD_NAME/acquire", {"node": "a"})[0], 404)
        self.assertEqual(self.call("POST", "/v1/leases/http-b/acquire", {"node": "a", "ttl": "x"})[0], 400)




class ReplicaTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.base = self.dir.name

    def tearDown(self):
        self.dir.cleanup()

    def put(self, epoch, level, name, data=b"x" * 10):
        d = os.path.join(self.base, f"e{epoch}", "ltx", str(level))
        os.makedirs(d, exist_ok=True)
        with open(os.path.join(d, name), "wb") as f:
            f.write(data)

    def test_none_when_empty(self):
        self.assertIsNone(ls.latest_replica(self.base))
        self.assertIsNone(ls.latest_replica(os.path.join(self.base, "missing")))

    def test_newest_epoch_with_data_wins_and_empty_newer_epoch_is_skipped(self):
        self.put(1, 0, "0000000000000001-0000000000000001.ltx")
        self.put(1, 0, "00000000000000e8-00000000000000e9.ltx")
        os.makedirs(os.path.join(self.base, "e2", "ltx", "0"))  # a fresh epoch that has not replicated yet
        epoch, txid, files, _ = ls.latest_replica(self.base)
        self.assertEqual((epoch, txid, files), (1, "00000000000000e9", 2))
        self.put(2, 9, "0000000000000001-0000000000000001.ltx")
        self.assertEqual(ls.latest_replica(self.base)[0], 2)

    def test_epoch_ordering_is_numeric_not_lexical(self):
        self.put(9, 0, "0000000000000001-0000000000000001.ltx")
        self.put(10, 0, "0000000000000001-0000000000000001.ltx")
        self.assertEqual(ls.latest_replica(self.base)[0], 10)

    def test_partial_or_foreign_files_are_ignored(self):
        self.put(1, 0, "0000000000000001-0000000000000001.ltx")
        self.put(1, 0, "0000000000000002-0000000000000002.ltx.tmp")
        self.put(1, 0, "junk")
        self.assertEqual(ls.latest_replica(self.base)[2], 1)
        names = tarfile.open(fileobj=io.BytesIO(ls.replica_bundle(self.base, 1))).getnames()
        self.assertEqual(names, ["ltx/0/0000000000000001-0000000000000001.ltx"])

    def test_bundle_round_trip_over_http(self):
        self.put(3, 0, "0000000000000001-0000000000000001.ltx", b"hello")
        store = ls.LeaseStore(None, FakeClock())
        server = ThreadingHTTPServer(("127.0.0.1", 0), ls.make_handler(store, "x" * 32, {"chlio-t": self.base}))
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            def get(path, token="x" * 32):
                req = urllib.request.Request(f"http://127.0.0.1:{server.server_address[1]}{path}", headers={"Authorization": f"Bearer {token}"})
                return urllib.request.urlopen(req, timeout=5)
            info = json.loads(get("/v1/replica/chlio-t").read())
            self.assertEqual((info["epoch"], info["txid"]), (3, "0000000000000001"))
            r = get("/v1/replica/chlio-t/bundle")
            self.assertEqual(r.headers["X-Replica-Epoch"], "3")
            tar = tarfile.open(fileobj=io.BytesIO(r.read()))
            self.assertEqual(tar.extractfile("ltx/0/0000000000000001-0000000000000001.ltx").read(), b"hello")
            with self.assertRaises(urllib.error.HTTPError) as c:
                get("/v1/replica/chlio-t", token="wrong")
            self.assertEqual(c.exception.code, 401)
            with self.assertRaises(urllib.error.HTTPError) as c:
                get("/v1/replica/not-configured")
            self.assertEqual(c.exception.code, 404)
        finally:
            server.shutdown()


if __name__ == "__main__":
    unittest.main()
