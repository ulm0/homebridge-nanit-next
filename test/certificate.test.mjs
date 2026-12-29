import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { createServer as createTcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { WebSocketServer } from 'ws';
import { NanitWebSocketClient } from '../dist/nanit/websocket.js';
import { NanitPlatform } from '../dist/platform.js';

const dir = mkdtempSync(join(tmpdir(), 'nanit-cert-'));
after(() => rmSync(dir, { recursive: true }));

/** A device with its own self-signed certificate. `requests` holds the token of each request that reached it. */
async function device(t, name, options = {}) {
  const [keyFile, certFile] = [join(dir, `${name}.key`), join(dir, `${name}.crt`)];
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
    '-subj', '/CN=camera', '-days', '1', '-keyout', keyFile, '-out', certFile], { stdio: 'ignore' });
  const cert = readFileSync(certFile);
  const server = createServer({ key: readFileSync(keyFile), cert });
  const requests = [];
  server.on('upgrade', (req) => requests.push(req.headers.authorization));
  const wss = new WebSocketServer({ server, ...options });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { wss.clients.forEach(c => c.terminate()); server.close(); });
  // The client appends its own port, which the slash turns into a path
  return { address: `127.0.0.1:${server.address().port}/`, requests, fingerprint: new X509Certificate(cert).fingerprint256 };
}

function client(t, address, pin) {
  const warnings = [];
  const log = { debug() {}, info() {}, error() {}, warn: (...args) => warnings.push(args.join(' ')) };
  const ws = new NanitWebSocketClient(log, {}, { getUcToken: async () => 'secret' }, 'cam', address, false, pin);
  ws.requestInitialState = async () => {};
  ws.scheduleReconnect = () => {};
  t.after(() => ws.destroy());
  return { ws, warnings };
}

test('the first certificate is remembered, and the camera is accepted again', async (t) => {
  const camera = await device(t, 'camera');
  const saved = [];
  const pin = { save: (fingerprint) => saved.push(fingerprint) };
  const { ws } = client(t, camera.address, pin);
  await ws.connect('local');
  await ws.connect('local');
  assert.equal(ws.isConnected, true);
  assert.deepEqual(saved, [camera.fingerprint]);
  assert.deepEqual(camera.requests, ['token secret', 'token secret']);
});

test('a device with another certificate never gets the token', async (t) => {
  const camera = await device(t, 'camera2');
  const other = await device(t, 'other');
  const { ws, warnings } = client(t, other.address, { fingerprint: camera.fingerprint, save: () => assert.fail('must not replace the certificate') });
  await assert.rejects(ws.connect('local'), /certificate has changed/);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(other.requests, []);
  assert.equal(ws.isConnected, false);
  assert.match(warnings.join(), /nanit-certificates\.json/);
  assert.doesNotMatch(warnings.join(), /secret/);
});

test('the certificate of a device that refuses the connection is not remembered', async (t) => {
  const camera = await device(t, 'refusing', { verifyClient: () => false });
  const { ws } = client(t, camera.address, { save: () => assert.fail('must not remember it') });
  await assert.rejects(ws.connect('local'), /401/);
});

test('certificates survive a restart, per camera, readable by the owner only', () => {
  const warnings = [];
  const log = { debug() {}, info() {}, error() {}, warn: (...args) => warnings.push(args.join(' ')) };
  const start = () => {
    const platform = new NanitPlatform(log, {}, { hap: {}, user: { storagePath: () => dir }, on() {} });
    platform.loadCertificates();
    return platform;
  };
  const first = start();
  first.saveCertificate('cam1', 'AA');
  first.saveCertificate('cam2', 'BB');
  assert.deepEqual(start().certificates, { cam1: 'AA', cam2: 'BB' });
  const file = join(dir, 'nanit-certificates.json');
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(warnings, []);

});

test('a damaged certificate file makes no device trusted again', async (t) => {
  const file = join(dir, 'nanit-certificates.json');
  const log = { debug() {}, info() {}, error() {}, warn() {} };
  // What removing the last of two lines leaves
  for (const damaged of ['{\n  "cam1": "AA",\n}', '', 'null']) {
    writeFileSync(file, damaged);
    const platform = new NanitPlatform(log, {}, {
      hap: {}, user: { storagePath: () => dir }, on() {},
    });
    platform.loadCertificates();
    assert.equal(platform.certificatesUnreadable, true, damaged);
  }
  const other = await device(t, 'other2');
  const { ws } = client(t, other.address, { fingerprint: 'unreadable', save: () => assert.fail('must not overwrite the file') });
  await assert.rejects(ws.connect('local'), /certificate has changed/);
  assert.deepEqual(other.requests, []);
});

test('destroy closes a connection whose TLS handshake is pending', async (t) => {
  const silent = createTcpServer();
  silent.listen(0, '127.0.0.1');
  await once(silent, 'listening');
  t.after(() => silent.close());
  const { ws } = client(t, `127.0.0.1:${silent.address().port}/`, { save() {} });
  ws.connect('local').catch(() => {});
  const [socket] = await once(silent, 'connection');
  socket.on('error', () => {}).resume();
  const closed = once(socket, 'close', { signal: AbortSignal.timeout(2_000) });
  ws.destroy();
  await closed;
});
