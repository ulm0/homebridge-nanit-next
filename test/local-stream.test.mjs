import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { StreamResolver } from '../dist/stream/resolver.js';

const log = { debug() {}, info() {}, warn() {}, error() {} };
// node-media-server emits every session event on this process-wide emitter.
const { eventEmitter } = createRequire(import.meta.url)('node-media-server/src/core/context.js');
function close(resolver) {
  // node-media-server v4 has no stop(), so resolver.shutdown() cannot be used here.
  resolver.rtmpServer.nms.rtmpServer.tcpServer.close();
  eventEmitter.removeAllListeners();
}

/** A resolver that already knows one camera IP, plus a way to fake an RTMP publish from any IP. */
async function setup() {
  const found = [];
  const resolver = new StreamResolver(log, {}, 'local', (uid, ip) => found.push([uid, ip]), undefined, '127.0.0.1');
  resolver.addAllowedCameraIp('10.0.0.5');
  await resolver.initialize();
  const publish = (babyUid, ip) => {
    let rejected = false;
    eventEmitter.emit('prePublish', {
      streamPath: `/live/${babyUid}`,
      socket: { remoteAddress: ip, destroy() { rejected = true; } },
    });
    return !rejected;
  };
  const camera = (ip) => ({ async stopStreaming() {}, async startStreaming() { publish('baby', ip); } });
  return { resolver, publish, camera, found };
}

test('a camera asked to publish is accepted from a new IP', async (t) => {
  const { resolver, camera, found } = await setup();
  t.after(() => close(resolver));
  await resolver.getStreamSource('baby', camera('10.0.0.9'));
  assert.deepEqual(found, [['baby', '10.0.0.9']]);
});

test('an unknown IP is rejected when nothing was asked to publish, and for another stream', async (t) => {
  const { resolver, publish, camera } = await setup();
  t.after(() => close(resolver));
  assert.equal(publish('baby', '10.0.0.9'), false);
  await resolver.getStreamSource('baby', camera('10.0.0.5'));
  assert.equal(publish('other', '10.0.0.9'), false);
  assert.equal(publish('baby', '10.0.0.8'), false);
});

test('a camera with a configured localIp stays pinned to it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { resolver, camera } = await setup();
  t.after(() => close(resolver));
  resolver.pinCameraIp('baby');
  const result = assert.rejects(resolver.getStreamSource('baby', camera('10.0.0.9')), /did not start publishing/);
  for (let i = 0; i < 4; i++) {
    await new Promise((r) => setImmediate(r));
    t.mock.timers.tick(15_000);
  }
  await result;
});
