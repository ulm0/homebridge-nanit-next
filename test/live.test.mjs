import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NanitWebSocketClient } from '../dist/nanit/websocket.js';
import { encodeMessage, loadProto } from '../dist/nanit/protobuf/index.js';
import { StreamResolver } from '../dist/stream/resolver.js';
import { NanitStreamingDelegate } from '../dist/streaming.js';
import { makeLog } from './helpers.mjs';

await loadProto();

/** The real client on an invented link. `answer` gets each request and returns a response, or null for silence. */
function clientWith(answer) {
  const client = new NanitWebSocketClient(makeLog(), {}, {}, 'cam');
  client.ws = { readyState: 1, send() {} };
  const sent = [];
  const sendRaw = client.sendRaw.bind(client);
  client.sendRaw = (message) => {
    sendRaw(message);
    if (message.type !== 'REQUEST') return;
    sent.push(message.request.type);
    const response = answer(message.request);
    if (response) {
      queueMicrotask(() => client.onMessage(encodeMessage({
        type: 'RESPONSE', response: { requestId: message.request.id, requestType: message.request.type, ...response },
      })));
    }
  };
  return { client, sent };
}

const says = (sleepMode) => () => ({ statusCode: 200, settings: { sleepMode } });
const refuses = () => ({ statusCode: 403, statusMessage: 'Number of Mobile App connections above limit' });

function delegateWith(client, { resolver = {}, nanitApi = {} } = {}) {
  const hap = {
    SRTPCryptoSuites: {}, H264Profile: {}, H264Level: {},
    CameraController: class { constructor() {} },
  };
  const log = makeLog();
  const delegate = new NanitStreamingDelegate(log, hap, { on() {} }, 'Cam', 'baby', resolver, client, nanitApi, {});
  delegate.pendingSessions.set('s1', {});
  return { delegate, log };
}

const start = (delegate) => new Promise(resolve => delegate.startStream({ sessionID: 's1' }, resolve));
const snapshot = (delegate) => new Promise(resolve => {
  delegate.handleSnapshotRequest({ width: 640, height: 360 }, (err, picture) => resolve({ err, picture }));
});

test('live view of a sleeping camera is refused at once, with the reason in the log', async () => {
  const { client } = clientWith(says(true));
  client.state.sleepMode = true;
  let asked = 0;
  const { delegate, log } = delegateWith(client, { resolver: { getStreamSource: async () => { asked++; throw new Error('x'); } } });
  assert.match((await start(delegate)).message, /sleep mode/);
  assert.equal(asked, 0);
  assert.equal(log.count('info: [Cam] No live view: camera is in sleep mode'), 1);
});

test('an old "asleep" in memory does not refuse live view of an awake or silent camera', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const answer of [says(false), () => null]) {
    const { client } = clientWith(answer);
    client.state.sleepMode = true;
    let asked = 0;
    const { delegate } = delegateWith(client, { resolver: { getStreamSource: async () => { asked++; throw new Error('on its way'); } } });
    const done = start(delegate);
    t.mock.timers.tick(10_000);
    assert.equal((await done).message, 'on its way');
    assert.equal(asked, 1);
  }
});

test('cloud video fails when the camera was never asked, not when it refuses or answers late', async (t) => {
  const make = () => new StreamResolver(makeLog(), { getCloudStreamUrl: async () => 'rtmps://h/nanit/b.t' }, 'cloud');

  // An awake camera that already streams to the cloud refuses, and the URL plays all the same
  assert.equal((await make().getStreamSource('baby', clientWith(refuses).client)).type, 'cloud');

  const { client: offline } = clientWith(refuses);
  offline.ws = null;
  await assert.rejects(make().getStreamSource('baby', offline), /not connected/);

  t.mock.timers.enable({ apis: ['setTimeout'] });
  const late = make().getStreamSource('baby', clientWith(() => null).client);
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(20_000);
  assert.equal((await late).type, 'cloud');
});

test('sleep mode is forgotten when the settings cannot be read', async () => {
  const { client } = clientWith(refuses);
  client.state.sleepMode = true;
  await assert.rejects(client.getSettings(), /403/);
  assert.equal(client.currentState.sleepMode, undefined);
});

test('sleep mode is forgotten when the camera answers without saying it', async () => {
  const { client } = clientWith(() => ({ statusCode: 200, settings: { volume: 50 } }));
  client.state.sleepMode = true;
  assert.equal(await client.confirmSleepMode(), false);
  assert.equal(client.currentState.sleepMode, undefined);

  const { client: bare } = clientWith(() => ({ statusCode: 200 }));
  bare.state.sleepMode = true;
  await bare.getSettings();
  assert.equal(bare.currentState.sleepMode, undefined);
});

test('a silent camera last known to sleep holds live view for 5 seconds, not 10', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { client } = clientWith(() => null);
  client.state.sleepMode = true;
  const confirmed = client.confirmSleepMode();
  t.mock.timers.tick(5_000);
  assert.equal(await confirmed, false);
});

test('an old picture is not shown as the current one', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const { client } = clientWith(says(true));
  const picture = Buffer.from('picture');
  let fresh = picture;
  const { delegate } = delegateWith(client, {
    resolver: { getActiveLocalPlayUrl: () => null },
    nanitApi: { getSnapshot: async () => fresh },
  });
  assert.equal((await snapshot(delegate)).picture, picture);

  fresh = null;
  t.mock.timers.tick(59_000);
  assert.equal((await snapshot(delegate)).picture, picture);
  t.mock.timers.tick(2_000);
  assert.ok((await snapshot(delegate)).err);

  // In sleep mode not even what Nanit's own service returns: it can be the last picture before sleep
  fresh = picture;
  client.state.sleepMode = true;
  delegate.cameraOffSnapshot = Promise.resolve(null);
  assert.match((await snapshot(delegate)).err.message, /sleep mode/);
});

test('snapshots of a sleeping camera are the dark frame, also when it falls asleep during the request', async () => {
  const { client } = clientWith(says(true));
  const dark = Buffer.from('dark');
  const { delegate } = delegateWith(client, {
    resolver: { getActiveLocalPlayUrl: () => null },
    nanitApi: { getSnapshot: async () => { client.processSettings({ sleepMode: true }); return Buffer.from('picture'); } },
  });
  delegate.cameraOffSnapshot = Promise.resolve(dark);
  assert.equal((await snapshot(delegate)).picture, dark);
  assert.equal((await snapshot(delegate)).picture, dark);
});

test('a camera that falls asleep while live view starts gets a stop, and nothing stays "starting"', async () => {
  const { client } = clientWith(says(true));
  let stops = 0;
  const { delegate } = delegateWith(client, { resolver: {
    getStreamSource: async () => { client.processSettings({ sleepMode: true }); return { url: 'rtmp://127.0.0.1:1/x', type: 'local' }; },
    stopStream: async () => { stops++; },
  } });
  assert.match((await start(delegate)).message, /sleep mode/);
  assert.equal(stops, 1);
  assert.equal(delegate.hasCloudOrStartingSessions, false);
});

test('sleep mode ends an open live view and shows the camera as off in HomeKit until it wakes', () => {
  const { client } = clientWith(says(true));
  const { delegate } = delegateWith(client, { resolver: { stopStream: async () => {} } });
  // Like HAP-NodeJS, which keeps a boolean as 0 or 1
  const off = { value: 0, updates: 0, updateValue(value) { this.value = value ? 1 : 0; this.updates++; } };
  const ended = [];
  delegate.hap.Characteristic = { ManuallyDisabled: 'ManuallyDisabled' };
  delegate.controller.recordingManagement = { operatingModeService: { getCharacteristic: () => off } };
  delegate.controller.forceStopStreamingSession = (id) => ended.push(id);
  delegate.ongoingSessions.set('s1', { source: 'local' });

  client.processSettings({ volume: 50 });
  assert.equal(off.updates, 0);
  client.processSettings({ sleepMode: true });
  client.processSettings({ sleepMode: true });
  assert.equal(off.value, 1);
  assert.equal(off.updates, 1);
  assert.deepEqual(ended, ['s1']);
  assert.equal(delegate.ongoingSessions.size, 0);
  client.processSettings({ sleepMode: false });
  client.processSettings({ sleepMode: false });
  assert.equal(off.value, 0);
  assert.equal(off.updates, 2);
});

test('sleep mode is forgotten when the link is lost', () => {
  const { client } = clientWith(refuses);
  client.state.sleepMode = true;
  client.scheduleReconnect = () => {};
  client.onDisconnected(1006, '');
  assert.equal(client.currentState.sleepMode, undefined);
});
