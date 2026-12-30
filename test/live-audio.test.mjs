import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import bundledFfmpeg from 'ffmpeg-for-homebridge';
import { findFfmpeg, detectAacEncoder } from '../dist/utils.js';
import { NanitStreamingDelegate } from '../dist/streaming.js';

test('bundled binary is the default and FFMPEG_PATH still takes precedence', () => {
  const original = process.env.FFMPEG_PATH;
  try {
    delete process.env.FFMPEG_PATH;
    assert.equal(findFfmpeg(), bundledFfmpeg || 'ffmpeg');
    process.env.FFMPEG_PATH = '/custom/ffmpeg';
    assert.equal(findFfmpeg(), '/custom/ffmpeg');
  } finally {
    if (original === undefined) delete process.env.FFMPEG_PATH;
    else process.env.FFMPEG_PATH = original;
  }
});

test('incompatible system AAC encoders fail clearly instead of silently substituting LC', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nanit-audio-'));
  try {
    const binary = join(dir, 'ffmpeg');
    writeFileSync(binary, '#!/bin/sh\nprintf " A..... aac native\\n A..... aac_at AudioToolbox\\n"\n', { mode: 0o755 });
    assert.throws(() => detectAacEncoder(binary), /requires libfdk_aac/);
    assert.throws(() => detectAacEncoder(join(dir, 'missing')), /Could not query FFmpeg encoders/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('official FFmpeg actually encodes HomeKit AAC-ELD', { skip: !bundledFfmpeg }, () => {
  const encoder = detectAacEncoder(bundledFfmpeg);
  const args = ['-hide_banner', '-f', 'lavfi', '-i', 'sine=frequency=1000:sample_rate=16000',
    '-t', '0.1', '-c:a', encoder.codec, ...encoder.profileArgs,
    '-flags', '+global_header', '-ar', '16000', '-b:a', '24k', '-ac', '1', '-f', 'null', '-'];
  // A generated tone exercises the real encoder; no camera audio is recorded.
  const result = spawnSync(bundledFfmpeg, args, { encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /Audio: aac \(ELD\)/);
});

test('an FFmpeg without libfdk_aac still shows the video', { skip: process.platform === 'win32' }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'nanit-audio-'));
  const original = process.env.FFMPEG_PATH;
  t.after(() => {
    if (original === undefined) delete process.env.FFMPEG_PATH;
    else process.env.FFMPEG_PATH = original;
    rmSync(dir, { recursive: true, force: true });
  });
  process.env.FFMPEG_PATH = join(dir, 'ffmpeg');
  writeFileSync(process.env.FFMPEG_PATH, `#!/bin/sh
[ "$1" = -encoders ] && echo " A..... aac native" && exit
echo "$@" > "${dir}/args.tmp" && mv "${dir}/args.tmp" "${dir}/args"
`, { mode: 0o755 });

  const errors = [];
  const log = { debug() {}, info() {}, warn() {}, error: (...args) => errors.push(args.join(' ')) };
  const hap = { SRTPCryptoSuites: {}, H264Profile: {}, H264Level: {}, CameraController: class {} };
  const resolver = { getStreamSource: async () => ({ url: 'rtmp://127.0.0.1:1/live/baby', type: 'local' }), stopStream: async () => {} };
  const delegate = new NanitStreamingDelegate(log, hap, { on() {} }, 'Cam', 'baby', resolver, { confirmSleepMode: async () => false, onStateChange() {}, currentState: {} }, {}, {});
  const srtp = Buffer.alloc(30);
  delegate.pendingSessions.set('s1', { address: '127.0.0.1', videoPort: 1, videoReturnPort: 0, videoSRTP: srtp, videoSSRC: 1, audioPort: 1, audioSRTP: srtp, audioSSRC: 2 });
  const error = await new Promise(resolve => delegate.startStream({
    sessionID: 's1',
    video: { width: 640, height: 360, fps: 15, max_bit_rate: 300, pt: 99 },
    audio: { sample_rate: 16, max_bit_rate: 24, channel: 1, pt: 110 },
  }, resolve));
  assert.equal(error, undefined);
  for (let i = 0; i < 200 && !existsSync(join(dir, 'args')); i++) await new Promise(resolve => setTimeout(resolve, 20));
  const args = readFileSync(join(dir, 'args'), 'utf8');
  delegate.stopStream('s1');
  assert.match(args, /-codec:v libx264/);
  assert.doesNotMatch(args, /-codec:a/);
  assert.match(errors.join(), /without audio.*libfdk_aac/);
  assert.equal(delegate.hasCloudOrStartingSessions, false);
});
