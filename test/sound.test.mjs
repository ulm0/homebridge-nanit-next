import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { NanitWebSocketClient } from '../dist/nanit/websocket.js';
import { SoundMachineService } from '../dist/services/sound.js';
import { SoundTrackServices } from '../dist/services/soundtracks.js';

// The real HAP-NodeJS, because which write "wins" is decided there.
const { Accessory, Characteristic, Service, uuid } = createRequire(createRequire(import.meta.url).resolve('homebridge'))('@homebridge/hap-nodejs');
const log = { debug() {}, info() {}, warn() {}, error() {} };

function setUp({ context = {}, asleep = false } = {}) {
  const ws = new NanitWebSocketClient(log, {}, {}, 'cam');
  const sent = [];
  ws.sendRequest = async (type, data) => {
    if (ws.currentState.sleepMode && data.playback?.status === 'STARTED') throw new Error('400 camera is sleeping');
    sent.push(data.playback?.track?.filename ?? data.playback?.status ?? type);
    return {};
  };
  if (asleep) ws.emitStateChange({ sleepMode: true });
  const hap = new Accessory('Cam', uuid.generate('cam'));
  const accessory = Object.assign(hap, { context });
  let saves = 0;
  const platform = { Service, Characteristic, api: { updatePlatformAccessories() { saves++; } } };
  const on = new SoundMachineService({ accessory, platform }, log, ws).getService().getCharacteristic(Characteristic.On);
  new SoundTrackServices({ accessory, platform }, log, ws);
  const waves = hap.getService('Sound: Waves').getCharacteristic(Characteristic.On);
  return { ws, sent, on, waves, context, saves: () => saves };
}

test('a scene that wakes the camera and starts the sound machine works on its first run', async () => {
  const { ws, sent, on } = setUp({ asleep: true });
  const write = on.handleSetRequest(true);
  await ws.setSleepMode(false);
  await write;
  assert.deepEqual(sent, ['PUT_SETTINGS', 'Birds.wav']);
  assert.equal(on.value, true);
});

test('On, then Off while the camera is off: HomeKit ends at Off and nothing plays', async () => {
  const { ws, sent, on } = setUp({ asleep: true });
  const writes = [on.handleSetRequest(true), on.handleSetRequest(false)];
  await Promise.all(writes);
  await ws.setSleepMode(false);
  assert.equal(on.value, false);
  assert.deepEqual(sent, ['STOPPED', 'PUT_SETTINGS']);
});

test('the camera stays off: the request is sent anyway and its refusal reaches HomeKit', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { on } = setUp({ asleep: true });
  const write = assert.rejects(on.handleSetRequest(true));
  t.mock.timers.tick(5_000);
  await write;
});

test('the last track is saved once and plays again after a restart', async () => {
  const first = setUp();
  first.ws.emitStateChange({ soundPlaying: true, soundTrack: 'White Noise.wav' });
  first.ws.emitStateChange({ soundPlaying: false, soundTrack: 'White Noise.wav' });
  assert.equal(first.saves(), 1);

  const second = setUp({ context: first.context });
  await second.on.handleSetRequest(true);
  assert.deepEqual(second.sent, ['White Noise.wav']);
});

test('a scene with the sound machine and a track plays that track', async () => {
  const awake = setUp();
  await Promise.all([awake.on.handleSetRequest(true), awake.waves.handleSetRequest(true)]);
  assert.equal(awake.sent.at(-1), 'Waves.wav');

  const asleep = setUp({ asleep: true });
  const answer = asleep.ws.sendRequest;
  asleep.ws.sendRequest = async (type, data) => {
    // The camera handles requests in order, so it is awake for all that follow this one
    if (data.settings) asleep.ws.state.sleepMode = false;
    const sent = answer(type, data);
    await new Promise(resolve => setImmediate(resolve));
    return sent;
  };
  const on = asleep.on.handleSetRequest(true);
  await Promise.all([asleep.ws.setSleepMode(false), on, asleep.waves.handleSetRequest(true)]);
  assert.equal(asleep.sent.at(-1), 'Waves.wav');
});

test('On twice while the camera stays off: HomeKit ends at Off', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { on } = setUp({ asleep: true });
  const writes = Promise.allSettled([on.handleSetRequest(true), on.handleSetRequest(true)]);
  t.mock.timers.tick(5_000);
  assert.deepEqual((await writes).map(w => w.status), ['fulfilled', 'rejected']);
  assert.equal(on.value, false);
});
