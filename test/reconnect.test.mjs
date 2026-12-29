import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { test } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { NanitWebSocketClient } from '../dist/nanit/websocket.js';

const log = { debug() {}, info() {}, warn() {}, error() {} };

// Replaces the two transports; everything above them is the real client.
function client(t, { local, cloud = true }) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000 });
  const ws = new NanitWebSocketClient(log, {}, {}, 'test-camera', '192.0.2.10');
  const net = { local, cloud, attempts: [] };
  const open = mode => async () => {
    net.attempts.push(mode);
    if (!net[mode]) throw new Error(`${mode} unreachable`);
    ws.ws = {
      readyState: 1, send() {}, close() {}, on() {}, removeAllListeners() {},
      terminate() { ws.onDisconnected(1006, ''); },
    };
    ws.onConnected();
  };
  ws.connectLocal = open('local');
  ws.connectCloud = open('cloud');
  ws.sendRequest = async () => {
    if (!net[ws.connectionMode]) throw new Error('timeout');
    ws.onMessage(new Uint8Array());
    return {};
  };
  t.after(() => ws.destroy());
  return { ws, net };
}
async function advance(t, ms) {
  t.mock.timers.tick(ms);
  for (let i = 0; i < 5; i++) await tick();
}

test('a dropped local connection falls back to the cloud when the address is stale', async t => {
  const { ws, net } = client(t, { local: true });
  await ws.connectAuto();
  assert.equal(ws.connectionMode, 'local');
  net.local = false;
  await advance(t, 10_000);
  ws.onDisconnected(1006, '');
  net.attempts.length = 0;
  await advance(t, 5_000);
  assert.deepEqual(net.attempts, ['local', 'cloud']);
  assert.equal(ws.isConnected, true);

  // Back on the LAN: the next reconnect returns to local.
  net.local = true;
  ws.onDisconnected(1006, '');
  await advance(t, 5_000);
  assert.equal(ws.connectionMode, 'local');
});

test('a local connection that goes silent is dropped', async t => {
  const { ws, net } = client(t, { local: true });
  await ws.connectAuto();
  for (let i = 0; i < 5; i++) await advance(t, 60_000);
  assert.equal(ws.connectionMode, 'local', 'an answering camera keeps its connection');
  net.local = false;
  for (let i = 0; i < 2; i++) await advance(t, 60_000);
  assert.equal(ws.isConnected, true, 'two unanswered polls are not enough');
  await advance(t, 60_000);
  await advance(t, 5_000);
  assert.equal(ws.connectionMode, 'cloud');
  assert.equal(ws.isConnected, true);
});

test('a failed local attempt does not speed up the backoff', async t => {
  const { ws, net } = client(t, { local: false, cloud: false });
  await assert.rejects(ws.connectAuto());
  for (const delay of [5_000, 30_000, 120_000]) {
    net.attempts.length = 0;
    await advance(t, delay - 1);
    assert.deepEqual(net.attempts, []);
    await advance(t, 1);
    assert.deepEqual(net.attempts, ['local', 'cloud']);
  }
});

test('cloud mode never tries the local address', async t => {
  const { ws, net } = client(t, { local: true });
  await ws.connect('cloud');
  ws.onDisconnected(1006, '');
  await advance(t, 5_000);
  assert.deepEqual(net.attempts, ['cloud', 'cloud']);
});

test('a newer connect replaces one that hangs, and keeps its connection', async t => {
  // Accepts TCP and never answers the TLS handshake, so the real socket stays CONNECTING.
  const sockets = [];
  const stale = createServer(socket => sockets.push(socket.on('error', () => {})));
  stale.listen(0, '127.0.0.1');
  await once(stale, 'listening');
  t.after(() => { sockets.forEach(socket => socket.destroy()); stale.close(); });

  const { ws, net } = client(t, { local: true });
  const fakeLocal = ws.connectLocal;
  delete ws.connectLocal;
  ws.api.getUcToken = async () => 'token';
  ws.setCameraLocalIp(`127.0.0.1:${stale.address().port}/`);
  const hanging = ws.connectAuto();
  await once(stale, 'connection');

  ws.connectLocal = fakeLocal;
  await ws.connectAuto();
  const current = ws.ws;
  await advance(t, 15_000);
  await hanging;
  assert.equal(ws.ws, current);
  assert.equal(ws.isConnected, true);
  assert.deepEqual(net.attempts, ['local']);
});

test('a connect overtaken while it fetches its token opens no socket', async t => {
  const { ws } = client(t, { local: true });
  delete ws.connectLocal;
  let release;
  ws.api.getUcToken = () => new Promise(resolve => { release = resolve; });
  const pending = ws.connectAuto();
  await advance(t, 0);
  ws.destroy();
  release('token');
  await advance(t, 0);
  assert.equal(ws.ws, null);
  await pending;
});

test('a mistyped local address falls back to the cloud without a late crash', async t => {
  const { ws, net } = client(t, { local: true });
  delete ws.connectLocal;
  ws.api.getUcToken = async () => 'token';
  ws.setCameraLocalIp('192.168.1.300');
  await ws.connectAuto();
  await advance(t, 15_000);
  assert.deepEqual(net.attempts, ['cloud']);
  assert.equal(ws.isConnected, true);
});

test('a camera that keeps dropping the local connection is controlled through the cloud', async t => {
  const { ws, net } = client(t, { local: true });
  await ws.connectAuto();
  for (let i = 0; i < 3; i++) {
    assert.equal(ws.connectionMode, 'local');
    await advance(t, 40_000);
    ws.onDisconnected(1006, '');
    await advance(t, 5_000);
  }
  assert.equal(ws.connectionMode, 'cloud');
  net.attempts.length = 0;
  ws.onDisconnected(1006, '');
  await advance(t, 5_000);
  assert.deepEqual(net.attempts, ['cloud']);
});

test('occasional drops and failed attempts do not give up the local connection', async t => {
  const { ws } = client(t, { local: true });
  await ws.connectAuto();
  for (let i = 0; i < 6; i++) {
    // An early drop, a reconnect that fails, then a connection that lasts
    await advance(t, 40_000);
    ws.onDisconnected(1006, '');
    ws.onDisconnected(1006, '');
    await advance(t, 5_000);
    await advance(t, 130_000);
    ws.onDisconnected(1006, '');
    await advance(t, 5_000);
    assert.equal(ws.connectionMode, 'local');
  }
});
