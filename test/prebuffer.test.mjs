import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { NanitPrebuffer } from '../dist/prebuffer.js';
import { RequestRefusedError } from '../dist/nanit/websocket.js';
import { FakeCamera, FAKE_FFMPEG, advance, fakeResolver, makeLog, settle, until } from './helpers.mjs';

const HEADER = Buffer.from('\0\0\0\x08ftyp\0\0\0\x08moov', 'latin1');
const SLEEP_RECHECK_MS = 300_000;

beforeEach(() => {
  process.env.FFMPEG_PATH = FAKE_FFMPEG;
});

function setUp(t, resolver = fakeResolver()) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const log = makeLog();
  const camera = new FakeCamera();
  const recorder = new NanitPrebuffer(log, 'Cam', 'baby', resolver, camera);
  t.after(async () => {
    // Its end clears a mocked timer, which must not happen in the next test: the clock there reuses the ids
    const last = recorder.ffmpeg;
    recorder.destroy();
    if (last) await until(() => last.exitCode !== null || last.signalCode !== null, 'the last FFmpeg ends');
    await settle();
  });
  return { log, camera, resolver, recorder };
}

test('asleep, then awake: no video is asked for until the camera says that it is on', async (t) => {
  const { log, camera, resolver, recorder } = setUp(t);
  camera.asleep = true;
  await recorder.start();
  await advance(t, SLEEP_RECHECK_MS * 2 + 1_000);
  assert.equal(resolver.asked, 0);
  assert.equal(log.count('Camera is off (sleep mode)'), 1);

  camera.asleep = false;
  camera.push({ sleepMode: false });
  await until(() => recorder.getRecentSegments().length === 1, 'video after waking');
  assert.equal(resolver.asked, 1);
});

test('link lost at a check: recording starts again when the link is back', async (t) => {
  const { log, camera, resolver, recorder } = setUp(t);
  camera.asleep = true;
  await recorder.start();
  await settle();

  camera.isConnected = false;
  await advance(t, SLEEP_RECHECK_MS + 600_000);
  assert.equal(resolver.asked, 0);
  assert.equal(log.count('No link to Nanit'), 1);

  camera.isConnected = true;
  camera.asleep = false;
  await advance(t, 160_000);
  assert.equal(resolver.asked, 1);
  assert.equal(log.count('The link to Nanit is back'), 1);
});

test('link lost while the settings are read: not taken for an unplugged camera', async (t) => {
  const { log, camera, recorder } = setUp(t);
  camera.getSettings = async () => { camera.isConnected = false; throw new Error('WebSocket disconnected'); };
  await recorder.start();
  await settle();
  assert.equal(log.count('No link to Nanit'), 1);
  assert.equal(log.count('not answering'), 0);
});

test('settings unreadable: paused as "not answering", not as "sleep mode" from memory', async (t) => {
  const { log, camera, resolver, recorder } = setUp(t);
  camera.asleep = true;
  await recorder.start();
  await settle();
  camera.answers = false;
  await advance(t, SLEEP_RECHECK_MS);
  assert.equal(resolver.asked, 0);
  assert.equal(camera.reads, 1 + 2);
  assert.equal(log.count('Camera is off (sleep mode)'), 1);
  assert.equal(log.count('Camera is not answering'), 1);

  camera.answers = true;
  camera.asleep = false;
  await advance(t, 10_000);
  assert.equal(resolver.asked, 1);
});

test('not answering: asked again after 10, 30, 60 and 120 seconds, not after 5 minutes', async (t) => {
  const { log, camera, resolver, recorder } = setUp(t);
  camera.answers = false;
  await recorder.start();
  await settle();
  assert.equal(camera.reads, 2);
  for (const [wait, reads] of [[10_000, 4], [30_000, 6], [60_000, 8], [120_000, 10], [120_000, 12]]) {
    await advance(t, wait - 1_000);
    assert.equal(camera.reads, reads - 2);
    await advance(t, 1_000);
    assert.equal(camera.reads, reads);
  }
  assert.equal(resolver.asked, 0);
  assert.equal(log.count('Camera is not answering'), 1);

  camera.answers = true;
  await advance(t, 120_000);
  assert.equal(resolver.asked, 1);
  assert.equal(log.count('Camera is on again'), 1);
});

test('a camera that is back after a short outage records again within seconds', async (t) => {
  const { camera, resolver, recorder } = setUp(t);
  camera.answers = false;
  await recorder.start();
  await settle();
  await advance(t, 35_000);
  assert.equal(resolver.asked, 0);

  camera.answers = true;
  await advance(t, 5_000);
  assert.equal(resolver.asked, 1);
});

test('off and on again: the new recording starts with one header, not two', async (t) => {
  const { recorder } = setUp(t);
  await recorder.start();
  await until(() => recorder.getRecentSegments().length === 1, 'first video');
  recorder.stop();
  assert.equal(recorder.moov, null);
  assert.equal(recorder.getRecentSegments().length, 0);
  await recorder.start();
  await until(() => recorder.getRecentSegments().length === 1, 'second video');
  assert.deepEqual(recorder.moov, HEADER);
});

test('off and on during a settings read: only the later start goes on', async (t) => {
  const { camera, resolver, recorder } = setUp(t);
  const waiting = [];
  camera.getSettings = () => new Promise(resolve => waiting.push(resolve));
  await recorder.start();
  await settle();
  recorder.stop();
  await recorder.start();
  await settle();
  assert.equal(waiting.length, 2);
  for (const resolve of waiting) resolve();
  await settle();
  assert.equal(resolver.asked, 1);
});

test('switched off while the video is being arranged: no FFmpeg is left running', async (t) => {
  let give;
  const resolver = { ...fakeResolver(), getStreamSource: () => new Promise(resolve => { give = resolve; }) };
  const { recorder } = setUp(t, resolver);
  await recorder.start();
  await settle();
  recorder.stop();
  give({ url: 'rtmp://127.0.0.1:1/live/baby', type: 'local' });
  await settle();
  assert.equal(recorder.ffmpeg, null);
});

test('the end of a stopped FFmpeg does not restart the next one', async (t) => {
  const { log, recorder } = setUp(t);
  await recorder.start();
  await until(() => recorder.getRecentSegments().length === 1, 'first video');
  const first = recorder.ffmpeg;
  recorder.stop();
  await recorder.start();
  await until(() => first.exitCode !== null || first.signalCode !== null, 'the first FFmpeg ends');
  await settle();
  assert.equal(log.count('restarting'), 0);
});

test('settings refused, or only they stay unanswered: recording goes on', async (t) => {
  const { log, camera, resolver, recorder } = setUp(t);
  for (const error of [new RequestRefusedError(404, 'Not Found'), new Error('timed out')]) {
    const before = resolver.asked;
    camera.getSettings = async () => { throw error; };
    await recorder.start();
    await settle();
    assert.equal(resolver.asked, before + 1);
    recorder.stop();
  }
  assert.equal(log.count('not answering'), 0);
});

test('switched off while cloud video is being arranged: no cloud stream is reported in use', async (t) => {
  let give;
  const resolver = { ...fakeResolver(), getStreamSource: () => new Promise(resolve => { give = resolve; }) };
  const { recorder } = setUp(t, resolver);
  await recorder.start();
  await settle();
  recorder.stop();
  give({ url: 'rtmp://127.0.0.1:1/live/baby', type: 'cloud' });
  await settle();
  assert.equal(recorder.usesCloudStream, false);
});
