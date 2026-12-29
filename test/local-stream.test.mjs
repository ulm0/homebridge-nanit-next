import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { NanitPlatform } from '../dist/platform.js';
import { StreamResolver } from '../dist/stream/resolver.js';

const log = { debug() {}, info() {}, warn() {}, error() {} };
// node-media-server emits every session event on this process-wide emitter.
const { eventEmitter } = createRequire(import.meta.url)('node-media-server/src/core/context.js');

/** A resolver, plus a way to fake an RTMP publish of any stream from any IP. `found` collects the IPs it would save. */
async function setup(t, knownIps = ['10.0.0.5']) {
  const found = [];
  const resolver = new StreamResolver(log, {}, 'local', (uid, ip) => found.push([uid, ip]), undefined, '127.0.0.1');
  for (const ip of knownIps) resolver.addAllowedCameraIp(ip);
  await resolver.initialize();
  t.after(() => {
    // node-media-server v4 has no stop(), so resolver.shutdown() cannot be used here.
    resolver.rtmpServer.nms.rtmpServer.tcpServer.close();
    eventEmitter.removeAllListeners();
  });
  const publishers = new Map();
  const publish = (babyUid, ip) => {
    let rejected = false;
    const socket = Object.assign(new EventEmitter(), {
      remoteAddress: ip, setTimeout() {}, destroy() { rejected = true; },
    });
    eventEmitter.emit('prePublish', {
      streamPath: `/live/${babyUid}`,
      socket,
      rtmp: {},
      broadcast: { subscribers: new Map(), donePublish() {} },
    });
    if (!rejected) publishers.set(babyUid, socket);
    return !rejected;
  };
  const end = (babyUid) => publishers.get(babyUid).emit('close');
  /** Asks for the stream, running `onAsked` while the plugin is waiting for the camera to publish. */
  const request = (onAsked, isConnected = true) => resolver.getStreamSource('baby', {
    isConnected,
    async stopStreaming() {},
    forgetLocalPush() {},
    async stopPush() {},
    async startStreaming() { onAsked(); },
  });
  return { resolver, publish, end, request, found };
}

test('a camera asked to publish is accepted from a new IP, which is neither saved nor trusted', async (t) => {
  const { resolver, publish, end, request, found } = await setup(t);
  await request(() => publish('baby', '10.0.0.9'));
  assert.equal(resolver.getCameraPublisherIp('baby'), null);
  assert.deepEqual(found, []);
  end('baby');
  assert.equal(publish('baby', '10.0.0.9'), false);
  assert.equal(publish('other', '10.0.0.9'), false);
});

test('an unknown IP is rejected when nothing was asked, and for another stream while asking', async (t) => {
  const { publish, request, found } = await setup(t);
  assert.equal(publish('baby', '10.0.0.9'), false);
  let other;
  await request(() => {
    other = publish('other', '10.0.0.9');
    publish('baby', '10.0.0.5');
  });
  assert.equal(other, false);
  assert.deepEqual(found, [['baby', '10.0.0.5']]);
});

test('a camera with a configured localIp is only accepted from it', async (t) => {
  const { resolver, publish, request } = await setup(t, ['10.0.0.5', '10.0.0.7']);
  resolver.pinCameraIp('baby', '10.0.0.5');
  assert.equal(publish('baby', '10.0.0.7'), false); // known IP, but another camera's
  assert.equal(publish('baby', undefined), false); // socket already reset: no address to check
  let stranger;
  await request(() => {
    stranger = publish('baby', '10.0.0.9');
    publish('baby', '10.0.0.5');
  });
  assert.equal(stranger, false);
});

test('the first publisher is still learned when no camera IP is known', async (t) => {
  const { publish, request, found } = await setup(t, []);
  await request(() => publish('baby', '10.0.0.9'));
  assert.deepEqual(found, [['baby', '10.0.0.9']]);
});

test('an unknown IP is rejected when the camera cannot be asked to publish', async (t) => {
  const { publish, request } = await setup(t);
  let stranger;
  await request(() => {
    stranger = publish('baby', '10.0.0.9');
    publish('baby', '10.0.0.5');
  }, false);
  assert.equal(stranger, false);
});

test('configured addresses apply before the RTMP server starts listening', async () => {
  const api = { hap: {}, user: { storagePath: () => '/nonexistent' }, on() {} };
  const platform = new NanitPlatform(log, { cameras: [{ babyUid: 'baby', localIp: '10.0.0.5' }, { localIp: '10.0.0.6' }] }, api);
  const calls = [];
  platform.auth = { refreshToken: 'x', async initialize() {}, async ensureValidToken() {} };
  platform.nanitApi = { async getBabies() { return [{ uid: 'baby' }]; } };
  platform.streamResolver = {
    addAllowedCameraIp: (ip) => calls.push(['allow', ip]),
    pinCameraIp: (uid, ip) => calls.push(['pin', uid, ip]),
    async initialize() { throw new Error('listening'); },
  };
  await assert.rejects(platform.discoverDevices(), /listening/);
  assert.deepEqual(calls, [['allow', '10.0.0.5'], ['pin', 'baby', '10.0.0.5'], ['allow', '10.0.0.6']]);
});
