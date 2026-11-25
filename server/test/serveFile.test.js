import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { sendStoredFile } from '../serveFile.js';

let server;
let base;
let dir;
const BODY = Buffer.from('%PDF-1.4 ' + 'x'.repeat(5000));

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chlio-sendfile-'));
  const real = path.join(dir, 'a.pdf');
  fs.writeFileSync(real, BODY);

  const app = express();
  app.get('/ok', (_req, res) => sendStoredFile(res, { path: real, mimeType: 'application/pdf' }));
  app.get('/missing', (_req, res) => sendStoredFile(res, { path: path.join(dir, 'gone.pdf'), mimeType: 'application/pdf' }));
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('serves the whole file with type, length and range support advertised', async () => {
  const res = await fetch(`${base}/ok`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/pdf');
  assert.equal(res.headers.get('content-length'), String(BODY.length));
  assert.equal(res.headers.get('accept-ranges'), 'bytes');
  assert.equal(res.headers.get('cache-control'), 'private, max-age=3600');
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), BODY);
});

test('answers a Range request with 206 and only the requested bytes', async () => {
  const res = await fetch(`${base}/ok`, { headers: { Range: 'bytes=0-9' } });
  assert.equal(res.status, 206);
  assert.equal(res.headers.get('content-range'), `bytes 0-9/${BODY.length}`);
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), BODY.subarray(0, 10));
});

test('a file that disappeared gives an error response and does not crash the process', async () => {
  const res = await fetch(`${base}/missing`);
  assert.ok(res.status >= 400, `expected an error status, got ${res.status}`);
  // the server is still up
  assert.equal((await fetch(`${base}/ok`)).status, 200);
});
