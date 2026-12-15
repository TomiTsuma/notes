/** Thin client for docker/ha/lease-server/lease_server.py. Every call has a hard timeout: a hung hub must not hang the agent. */
export class LeaseClient {
  constructor({ url, token, name, node, timeoutMs = 3000 }) {
    Object.assign(this, { url: url.replace(/\/$/, ''), token, name, node, timeoutMs });
  }

  async call(method, path, body, timeoutMs = this.timeoutMs) {
    const res = await fetch(`${this.url}${path}`, {
      method,
      headers: { Authorization: `Bearer ${this.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const json = await res.json().catch(() => ({}));
    return { status: res.status, json };
  }

  /** Acquire or renew. Resolves {granted:true,epoch,resumed} or {granted:false,holder,epoch}; throws if the hub is unreachable. */
  async acquire(ttl) {
    const { status, json } = await this.call('POST', `/v1/leases/${this.name}/acquire`, { node: this.node, ttl });
    if (status === 200 || status === 409) return json;
    throw new Error(`lease server answered ${status}`);
  }

  async release(epoch) {
    await this.call('POST', `/v1/leases/${this.name}/release`, { node: this.node, epoch });
  }

  /** {epoch, txid, files, bytes} of the newest replica epoch on the hub, or {epoch:null}. One round trip. */
  async replica() {
    const { status, json } = await this.call('GET', `/v1/replica/${this.name}`, undefined, 8000);
    if (status !== 200) throw new Error(`lease server answered ${status}`);
    return json;
  }

  /** Download the newest epoch's ltx/ tree as a tar into `file`. Returns {epoch, txid}. */
  async replicaBundle(file) {
    const res = await fetch(`${this.url}/v1/replica/${this.name}/bundle`, { headers: { Authorization: `Bearer ${this.token}` }, signal: AbortSignal.timeout(120000) });
    if (res.status !== 200) throw new Error(`replica bundle answered ${res.status}`);
    const fs = await import('node:fs');
    fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
    return { epoch: Number(res.headers.get('x-replica-epoch')), txid: res.headers.get('x-replica-txid') };
  }

  // heartbeats are namespaced by lease name ("chlio.minos"), so the scratch test stack can never be mistaken for production
  async heartbeat(info) {
    await this.call('POST', '/v1/heartbeat', { node: `${this.name}.${this.node}`, ...info });
  }

  async heartbeats() {
    const { status, json } = await this.call('GET', '/v1/heartbeats');
    if (status !== 200) throw new Error(`lease server answered ${status}`);
    const prefix = `${this.name}.`;
    return Object.fromEntries(Object.entries(json).filter(([n]) => n.startsWith(prefix)).map(([n, h]) => [n.slice(prefix.length), h]));
  }
}
