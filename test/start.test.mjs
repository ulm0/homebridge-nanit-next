import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { NanitPlatform } from '../dist/platform.js';
import { advance, makeLog, settle, until as happens } from './helpers.mjs';

function setUp(t, { signIn, list }) {
  const storage = mkdtempSync(join(tmpdir(), 'nanit-test-'));
  t.after(() => rmSync(storage, { recursive: true }));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const handlers = {};
  const log = makeLog();
  const api = { hap: {}, user: { storagePath: () => storage }, on: (event, handler) => { handlers[event] = handler; } };
  const platform = new NanitPlatform(log, { streamMode: 'cloud' }, api);
  const calls = { signIn: 0, list: 0 };
  platform.auth.initialize = async () => { platform.auth.tokens = { accessToken: '', refreshToken: 'invented', authTime: 0 }; };
  platform.auth.ensureValidToken = async () => { calls.signIn++; return signIn(calls.signIn, platform.auth); };
  // No camera in the list: what follows the list is not under test, and nothing may leave this machine
  platform.nanitApi.getBabies = async () => { calls.list++; return list ? list(calls.list) : []; };
  return { log, calls, handlers, platform };
}

const fail = () => { throw new TypeError('fetch failed'); };

test('no internet at start: the plugin tries again until Nanit answers', async (t) => {
  const { log, calls, handlers } = setUp(t, {
    signIn: (n) => (n <= 2 ? fail() : 'token'),
    list: (n) => (n === 1 ? fail() : []),
  });
  handlers.didFinishLaunching();
  await until(() => calls.signIn === 1);
  await advance(t, 9_000);
  assert.equal(calls.signIn, 1);
  await advance(t, 1_000 + 30_000 + 60_000);
  assert.equal(calls.signIn, 4);
  assert.equal(calls.list, 2);
  assert.equal(log.count('no babies/cameras found'), 1);
  await advance(t, 900_000, 10_000);
  assert.equal(calls.list, 2);
});

test('an expired sign-in is reported once and not tried again', async (t) => {
  const { log, calls, handlers } = setUp(t, {
    signIn: (_n, auth) => { auth.tokens = null; throw new Error('Refresh token expired'); },
  });
  handlers.didFinishLaunching();
  await until(() => calls.signIn === 1);
  await advance(t, 900_000, 10_000);
  assert.equal(calls.signIn, 1);
  assert.equal(log.count('the sign-in has expired'), 1);
});

test('a shutdown ends the tries', async (t) => {
  const { calls, handlers } = setUp(t, { signIn: fail });
  handlers.didFinishLaunching();
  await until(() => calls.signIn === 1);
  handlers.shutdown();
  await advance(t, 900_000, 10_000);
  assert.equal(calls.signIn, 1);
});

/** The start reads real files first: how long that takes depends on the machine, not on the mocked clock. */
async function until(condition) {
  await happens(condition, 'the first sign-in');
  await settle();
}
