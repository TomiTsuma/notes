/**
 * Outbound HTTP for full-text retrieval. URLs come from third-party indexes and from MCP callers, and this server sits
 * on a home LAN and a tailnet, so every connection is checked: http(s) on the standard ports, public addresses only.
 *
 * The address check runs inside the socket's DNS lookup, i.e. on the address actually connected to, so a name that
 * resolves differently the second time (DNS rebinding) cannot get through. Redirects are followed here, one checked
 * hop at a time.
 */
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import zlib from 'node:zlib';

const USER_AGENT = 'Chlio/1.0 (literature review full-text retrieval)';
const MAX_BYTES = 40 * 1024 * 1024; // keeps PDF extraction inside the MCP container's memory limit
const TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 6;

const blocked = new net.BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], // 100.64/10 is the tailnet
  ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blocked.addSubnet(address, prefix, 'ipv4');
// For IPv6 only global unicast (2000::/3) is allowed, minus tunnels that can carry a private IPv4 address.
const globalV6 = new net.BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
for (const [address, prefix] of [['2001::', 32], ['2002::', 16], ['2001:db8::', 32]]) blocked.addSubnet(address, prefix, 'ipv6');

export function isPublicAddress(address) {
  const family = net.isIP(address);
  if (family === 4) return !blocked.check(address, 'ipv4');
  if (family === 6) return globalV6.check(address, 'ipv6') && !blocked.check(address, 'ipv6');
  return false;
}

export class FetchError extends Error {}

function checkUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new FetchError('not a valid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new FetchError('only http and https URLs');
  if (url.port && url.port !== '80' && url.port !== '443') throw new FetchError('only the standard web ports');
  if (url.username || url.password) throw new FetchError('URLs with credentials are not fetched');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  // an IP literal skips DNS lookup, so it is checked here
  if (net.isIP(host) && !isPublicAddress(host)) throw new FetchError('address is not public');
  return url;
}

function publicLookup(hostname, options, callback) {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err);
    if (!addresses.length || addresses.some((a) => !isPublicAddress(a.address))) return callback(new FetchError(`${hostname} does not resolve to a public address`));
    if (options.all) return callback(null, addresses);
    return callback(null, addresses[0].address, addresses[0].family);
  });
}

// arXiv asks automated clients to leave three seconds between requests.
const MIN_GAP_MS = { 'arxiv.org': 3000, 'export.arxiv.org': 3000 };
const nextSlot = new Map();
async function politeWait(host) {
  const gap = MIN_GAP_MS[host];
  if (!gap) return;
  const at = Math.max(Date.now(), nextSlot.get(host) || 0);
  nextSlot.set(host, at + gap);
  await new Promise((ok) => setTimeout(ok, at - Date.now()));
}

function once(url, { accept, maxBytes, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const lib = url.protocol === 'https:' ? https : http;
    const req = lib.get(url, { lookup: publicLookup, headers: { 'User-Agent': USER_AGENT, Accept: accept, 'Accept-Encoding': 'gzip' } }, (res) => {
      const { statusCode: status, headers } = res;
      if (status >= 300 && status < 400 && headers.location) {
        res.destroy();
        return resolve({ status, location: headers.location });
      }
      const stream = headers['content-encoding'] === 'gzip' ? res.pipe(zlib.createGunzip()) : res;
      const chunks = [];
      let size = 0;
      stream.on('data', (c) => {
        size += c.length;
        if (size > maxBytes) req.destroy(new FetchError('response is too large'));
        else chunks.push(c);
      });
      stream.on('end', () => resolve({ status, contentType: String(headers['content-type'] || '').toLowerCase(), body: Buffer.concat(chunks) }));
      stream.on('error', reject);
      res.on('error', reject);
    });
    const timer = setTimeout(() => req.destroy(new FetchError('timed out')), timeoutMs);
    req.on('close', () => clearTimeout(timer));
    req.on('error', reject);
  });
}

/** GET with the checks above. Resolves for any HTTP status; throws FetchError when the request may not or cannot run. */
export async function safeGet(raw, { accept = '*/*', maxBytes = MAX_BYTES, timeoutMs = TIMEOUT_MS } = {}) {
  let url = checkUrl(raw);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    await politeWait(url.hostname);
    let res = await once(url, { accept, maxBytes, timeoutMs });
    if (res.status === 429 || res.status === 503) {
      await new Promise((ok) => setTimeout(ok, 3000)); // one polite retry: the indexes do this in passing
      res = await once(url, { accept, maxBytes, timeoutMs });
    }
    if (!res.location) return { ...res, url: url.href };
    url = checkUrl(new URL(res.location, url).href);
  }
  throw new FetchError('too many redirects');
}
