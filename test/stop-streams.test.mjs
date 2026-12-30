import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { NanitWebSocketClient } from '../dist/nanit/websocket.js';
import { NanitPlatform } from '../dist/platform.js';
import { StreamResolver } from '../dist/stream/resolver.js';

const log = { debug() {}, info() {}, warn() {}, error() {} };
const LOCAL = 'rtmp://192.0.2.1:1935/live/baby';
const CLOUD = 'rtmps://media.example/baby.secret';

/** The real client on a fake socket. `net.answer` is the camera's status code, or null for no answer. */
function client(t, mode = 'cloud') {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const ws = new NanitWebSocketClient(log, {}, {}, 'test-camera');
  const net = { answer: 200, sent: [], events: [] };
  ws.ws = { readyState: 1, send() {}, on() {}, removeAllListeners() {}, close() { net.events.push('close'); } };
  ws.connectionMode = mode;
  ws._isConnected = true;
  ws.sendRaw = ({ request }) => {
    if (request?.type !== 'PUT_STREAMING') return;
    const { status, rtmpUrl } = request.streaming;
    net.sent.push([status, rtmpUrl]);
    net.events.push(status);
    const statusCode = net.answer;
    if (statusCode !== null) queueMicrotask(() => ws.handleResponse({ requestId: request.id, statusCode }));
  };
  net.stops = () => net.sent.filter(([status]) => status === 'STOPPED').map(([, url]) => url);
  t.after(() => ws.destroy());
  return { ws, net };
}

/** Runs `promise` to its end although the camera never answers. */
async function timeOut(t, promise, ms) {
  await tick();
  t.mock.timers.tick(ms);
  return promise;
}

test('a stop names the URL of the push, once', async t => {
  const { ws, net } = client(t);
  await ws.startStreaming(CLOUD);
  await ws.stopStreaming();
  await ws.stopStreaming();
  assert.deepEqual(net.stops(), [CLOUD]);
});

test('no stop is sent when there is no push', async t => {
  const { ws, net } = client(t);
  await ws.stopStreaming();
  net.answer = 403;
  await assert.rejects(ws.startStreaming(CLOUD), /Request failed: 403/);
  await ws.stopStreaming();
  assert.deepEqual(net.stops(), []);
});

test('a refused or unsent start keeps the earlier URL', async t => {
  const { ws, net } = client(t);
  await ws.startStreaming(CLOUD);
  net.answer = 403;
  await assert.rejects(ws.startStreaming(LOCAL));
  ws.ws.readyState = 3;
  await assert.rejects(ws.startStreaming(LOCAL), /not connected/);
  ws.ws.readyState = 1;
  net.answer = 200;
  await ws.stopStreaming();
  assert.deepEqual(net.stops(), [CLOUD]);
});

test('a start that times out is remembered', async t => {
  const { ws, net } = client(t);
  net.answer = null;
  await assert.rejects(timeOut(t, ws.startStreaming(LOCAL), 20_000), /timed out/);
  net.answer = 200;
  await ws.stopStreaming();
  assert.deepEqual(net.stops(), [LOCAL]);
});

test('sleep mode ends the local push', async t => {
  const { ws, net } = client(t);
  await ws.startStreaming(LOCAL);
  ws.processSettings({ sleepMode: true });
  await ws.stopStreaming();
  assert.deepEqual(net.stops(), []);
});

test('a cloud push can still be stopped after sleep mode, also when a stop during sleep was refused', async t => {
  const { ws, net } = client(t);
  await ws.startStreaming(CLOUD);
  ws.processSettings({ sleepMode: true });
  net.answer = 400;
  await ws.stopStreaming();
  ws.processSettings({ sleepMode: false });
  net.answer = 200;
  await ws.stopStreaming();
  await ws.stopStreaming();
  assert.deepEqual(net.stops(), [CLOUD, CLOUD]);
});

test('a local push that the camera resumed after sleep mode can be stopped', async t => {
  const { ws, net } = client(t);
  const { resolver, end, resume } = resolverFor(true);
  await resolver.ensureLocalStream('baby', ws);
  const [[, url]] = net.sent;
  ws.processSettings({ sleepMode: true });
  end();
  ws.processSettings({ sleepMode: false });
  resume();
  await resolver.ensureLocalStream('baby', ws);
  await ws.stopStreaming();
  assert.deepEqual(net.sent, [['STARTED', url], ['STOPPED', url]]);
});

for (const [name, drop] of [
  ['drops', ws => ws.onDisconnected(1006, '')],
  ['is replaced', ws => ws.disconnect()],
]) {
  test(`a local connection that ${name} ends the local push, not the cloud one`, async t => {
    for (const [url, expected] of [[LOCAL, []], [CLOUD, [CLOUD]]]) {
      t.mock.timers.reset();
      const { ws, net } = client(t, 'local');
      await ws.startStreaming(url);
      const socket = ws.ws;
      drop(ws);
      Object.assign(ws, { ws: socket, _isConnected: true });
      await ws.stopStreaming();
      assert.deepEqual(net.stops(), expected);
      ws.destroy();
    }
  });
}

test('a start cut off by a local drop is not remembered', async t => {
  const { ws, net } = client(t, 'local');
  net.answer = null;
  const start = ws.startStreaming(LOCAL);
  ws.onDisconnected(1006, '');
  await assert.rejects(start, /disconnected/);
  ws._isConnected = true;
  net.answer = 200;
  await ws.stopStreaming();
  assert.deepEqual(net.stops(), []);
});

/** A resolver whose RTMP server does not listen; `publishes` says whether the camera's video arrives. */
function resolverFor(publishes) {
  const resolver = new StreamResolver(log, {}, 'local', undefined, undefined, '192.0.2.1');
  const server = resolver.rtmpServer;
  Object.assign(server, { _isRunning: true, _port: 1935 });
  const session = {};
  server.waitForStream = async () => {
    if (publishes) server.activeStreams.set('/live/baby', session);
    return publishes;
  };
  return {
    resolver,
    end: () => server.endStream('/live/baby', session),
    resume: () => server.activeStreams.set('/live/baby', session),
  };
}

test('a local push that ended gets no stop', async t => {
  const { ws, net } = client(t);
  const { resolver, end } = resolverFor(true);
  await resolver.ensureLocalStream('baby', ws);
  end();
  await ws.stopStreaming();
  assert.deepEqual(net.stops(), []);
});

test('a push remembered for an inactive local stream gets no stop before the next start', async t => {
  const { ws, net } = client(t);
  await ws.startStreaming(LOCAL);
  await resolverFor(true).resolver.ensureLocalStream('baby', ws);
  assert.deepEqual(net.stops(), []);
});

test('a cloud push is stopped before a local start', async t => {
  const { ws, net } = client(t);
  await ws.startStreaming(CLOUD);
  net.sent.length = 0;
  await resolverFor(true).resolver.ensureLocalStream('baby', ws);
  assert.deepEqual(net.sent, [['STOPPED', CLOUD], ['STARTED', LOCAL]]);
});

test('every failed local attempt is stopped, the last one too', async t => {
  const { ws, net } = client(t);
  await assert.rejects(resolverFor(false).resolver.ensureLocalStream('baby', ws), /did not start publishing/);
  assert.deepEqual(net.sent.map(([status]) => status), ['STARTED', 'STOPPED', 'STARTED', 'STOPPED']);
  assert.deepEqual(net.stops(), [LOCAL, LOCAL]);
});

function shutdownPlatform(ws, events) {
  const handlers = {};
  const api = { hap: {}, user: { storagePath: () => '/nonexistent' }, on: (name, handler) => { handlers[name] = handler; } };
  const platform = new NanitPlatform(log, {}, api);
  platform.wsClients.set('test-camera', ws);
  platform.streamResolver = { shutdown: () => events.push('rtmp') };
  return handlers.shutdown;
}

test('shutdown stops the push before closing, and starts nothing meanwhile', async t => {
  const { ws, net } = client(t);
  await ws.startStreaming(CLOUD);
  net.events.length = 0;
  shutdownPlatform(ws, net.events)();
  await assert.rejects(ws.startStreaming(CLOUD), /not connected/);
  await tick();
  assert.deepEqual(net.events, ['STOPPED', 'close', 'rtmp']);
  assert.deepEqual(net.stops(), [CLOUD]);
});

test('shutdown closes after 2 s when the camera never answers', async t => {
  const { ws, net } = client(t);
  await ws.startStreaming(CLOUD);
  net.events.length = 0;
  net.answer = null;
  shutdownPlatform(ws, net.events)();
  await tick();
  t.mock.timers.tick(1_999);
  await tick();
  assert.deepEqual(net.events, ['STOPPED']);
  t.mock.timers.tick(1);
  await tick();
  assert.deepEqual(net.events, ['STOPPED', 'close', 'rtmp']);
});

test('shutdown without a push closes at once', async t => {
  const { ws, net } = client(t);
  shutdownPlatform(ws, net.events)();
  assert.deepEqual(net.events, ['close']);
  await tick();
  assert.deepEqual(net.events, ['close', 'rtmp']);
});

test('a cloud push that is in use is not stopped for a local start, refused or not', async t => {
  const { ws, net } = client(t);
  await ws.startStreaming(CLOUD);
  const { resolver } = resolverFor(false);
  resolver.setCloudInUse('baby', () => true);
  net.answer = 403;
  await assert.rejects(resolver.ensureLocalStream('baby', ws), /did not start publishing/);
  assert.deepEqual(net.stops(), []);
  net.answer = 200;
  await ws.stopStreaming();
  assert.deepEqual(net.stops(), [CLOUD]);
});

test('a stop that did not reach the camera is sent again for a cloud push', async t => {
  const { ws, net } = client(t);
  await ws.startStreaming(CLOUD);
  ws.ws.readyState = 3;
  await ws.stopStreaming();
  ws.ws.readyState = 1;
  net.answer = null;
  await timeOut(t, ws.stopStreaming(), 10_000);
  net.answer = 200;
  await ws.stopStreaming();
  await ws.stopStreaming();
  assert.deepEqual(net.stops(), [CLOUD, CLOUD]);
});
