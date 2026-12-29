import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import net from 'node:net';
import { networkInterfaces } from 'node:os';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { LocalRtmpServer } from '../dist/stream/local.js';

// Real RTMP clients against the real server: the access rules depend on node-media-server internals.
const log = { debug() {}, info() {}, warn() {}, error() {} };
const { eventEmitter, broadcasts, sessions } = createRequire(import.meta.url)('node-media-server/src/core/context.js');
const lanIp = Object.values(networkInterfaces()).flat().find((i) => i.family === 'IPv4' && !i.internal)?.address;
const noLan = !lanIp && 'no non-loopback interface';

const str = (s) => Buffer.concat([Buffer.from([2, s.length >> 8, s.length & 0xff]), Buffer.from(s)]);
const num = (n) => { const b = Buffer.alloc(9); b.writeDoubleBE(n, 1); return b; };
const nul = Buffer.from([5]);
const obj = (o) => Buffer.concat([
  Buffer.from([3]),
  ...Object.entries(o).flatMap(([k, v]) => [Buffer.from([0, k.length]), Buffer.from(k), str(v)]),
  Buffer.from([0, 0, 9]),
]);
/** One RTMP message on chunk stream 3, split into the default 128-byte chunks. */
const message = (type, body) => {
  const header = Buffer.alloc(12);
  header[0] = 3;
  header.writeUIntBE(body.length, 4, 3);
  header[7] = type;
  const out = [header];
  for (let i = 0; i < body.length; i += 128) {
    if (i) out.push(Buffer.from([0xc3]));
    out.push(body.subarray(i, i + 128));
  }
  return Buffer.concat(out);
};
/** An H.264 keyframe carrying a marker instead of picture data. */
const frame = (marker) => message(9, Buffer.concat([Buffer.from([0x17, 1, 0, 0, 0]), Buffer.from(marker)]));
/** Handshake, connect, then `publish` or `play` of /live/baby. */
const hello = (command) => Buffer.concat([
  Buffer.from([3]), Buffer.alloc(3072),
  message(20, Buffer.concat([str('connect'), num(1), obj({ app: 'live', tcUrl: 'rtmp://127.0.0.1/live' })])),
  message(20, Buffer.concat([str(command), num(2), nul, str('baby')])),
]);

async function setup(t) {
  const server = new LocalRtmpServer(log);
  server.addAllowedIp('203.0.113.1'); // a known camera, so strangers are not learned as the first publisher
  await server.start();
  const sockets = [];
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await sleep(100); // session events are process-wide: let these fire before the next test listens
    server.nms.rtmpServer.tcpServer.close();
    eventEmitter.removeAllListeners();
    broadcasts.clear(); // node-media-server 4.4 keeps a dropped publisher's broadcast for 30 s
  });
  const connect = async (command, host = '127.0.0.1', pipelined = []) => {
    const received = [];
    const socket = net.connect({ host, port: server.port });
    sockets.push(socket);
    socket.on('data', (data) => received.push(data));
    socket.on('error', () => {});
    await once(socket, 'connect');
    socket.write(Buffer.concat([hello(command), ...pipelined]));
    await sleep(100);
    const saw = (marker) => Buffer.concat(received).includes(marker);
    return {
      saw,
      received: () => Buffer.concat(received),
      close() { socket.destroy(); return sleep(100); },
      async send(marker) { socket.write(frame(marker)); await sleep(100); },
      /** Waits for the server to deliver the marker, for up to 2 s. */
      async receives(marker) {
        for (let i = 0; i < 100 && !saw(marker); i++) await sleep(20);
        return saw(marker);
      },
    };
  };
  return Object.assign(connect, { server });
}

test('only the publisher of a stream feeds it', async (t) => {
  const connect = await setup(t);
  const camera = await connect('publish');
  const viewer = await connect('play');
  await camera.send('FRAME-ONE');
  assert.ok(await viewer.receives('FRAME-ONE'));
  await (await connect('play')).send('FROM-A-PLAYER');
  await (await connect('publish')).send('FROM-A-SECOND-PUBLISHER');
  await camera.send('FRAME-TWO');
  assert.ok(await viewer.receives('FRAME-TWO'));
  assert.equal(viewer.saw('FROM-A-PLAYER'), false);
  assert.equal(viewer.saw('FROM-A-SECOND-PUBLISHER'), false);
});

test('a rejected publisher gets no media in, even in the same packet', { skip: noLan }, async (t) => {
  const connect = await setup(t);
  const viewer = await connect('play');
  await connect('publish', lanIp, [frame('FROM-A-STRANGER')]);
  // Anything the stranger got in would reach the viewer before the camera's own frame.
  await (await connect('publish')).send('FROM-CAMERA');
  assert.ok(await viewer.receives('FROM-CAMERA'));
  assert.equal(viewer.saw('FROM-A-STRANGER'), false);
});

test('only this host can play a stream', { skip: noLan }, async (t) => {
  const connect = await setup(t);
  const camera = await connect('publish');
  await camera.send('FRAME-ONE');
  const stranger = await connect('play', lanIp);
  await camera.send('FRAME-TWO');
  const local = await connect('play');
  assert.ok(await local.receives('FRAME-TWO'));
  assert.equal(stranger.saw('FRAME-ONE'), false);
  assert.equal(stranger.saw('FRAME-TWO'), false);
});

test('a rejected publisher does not take the stream over', { skip: noLan }, async (t) => {
  const connect = await setup(t);
  let ended = 0;
  connect.server.onStreamEnded(() => ended++);
  await connect('publish', lanIp);
  const camera = await connect('publish');
  const viewer = await connect('play'); // joins after the camera, so nothing kept the stream alive for it
  await camera.send('FRAME-ONE');
  assert.ok(await viewer.receives('FRAME-ONE'));
  assert.equal(ended, 0);
});

test('a stream ends as soon as its publisher disconnects', async (t) => {
  const connect = await setup(t);
  let ended = 0;
  connect.server.onStreamEnded(() => ended++);
  const camera = await connect('publish');
  assert.equal(connect.server.isStreamActive('baby'), true);
  await camera.close();
  assert.equal(connect.server.isStreamActive('baby'), false);
  assert.equal(ended, 1);
});

test('a camera that comes back from another address keeps its stream', { skip: noLan }, async (t) => {
  const connect = await setup(t);
  let ended = 0;
  connect.server.onStreamEnded(() => ended++);
  const before = await connect('publish');
  const leaving = await connect('play');
  await before.close();
  await leaving.close();
  connect.server.expectPublisher('baby', true);
  const camera = await connect('publish', lanIp);
  assert.equal(connect.server.isStreamActive('baby'), true);
  assert.equal(ended, 1);
  const viewer = await connect('play');
  await camera.send('FROM-NEW-ADDRESS');
  assert.ok(await viewer.receives('FROM-NEW-ADDRESS'));
});

test('a publisher that goes silent is dropped', async (t) => {
  const connect = await setup(t);
  await connect('publish');
  const { socket } = [...sessions.values()].find((session) => session.isPublisher && !session.socket.destroyed);
  assert.equal(socket.timeout, 15_000);
  socket.emit('timeout'); // what Node does after 15 s without data
  await sleep(100);
  assert.equal(connect.server.isStreamActive('baby'), false);
});

test('a player that stays attached gets the camera back from another address', { skip: noLan }, async (t) => {
  const connect = await setup(t);
  const before = await connect('publish');
  const viewer = await connect('play');
  await before.close();
  connect.server.expectPublisher('baby', true);
  await (await connect('publish', lanIp)).send('FROM-NEW-ADDRESS');
  assert.ok(await viewer.receives('FROM-NEW-ADDRESS'));
});

test('a connection that published two streams frees both when it closes', async (t) => {
  const connect = await setup(t);
  const second = message(20, Buffer.concat([str('publish'), num(3), nul, str('other')]));
  await (await connect('publish', '127.0.0.1', [second])).close();
  assert.equal(connect.server.isStreamActive('baby'), false);
  const camera = await connect('publish');
  const viewer = await connect('play');
  await camera.send('FRAME-ONE');
  assert.ok(await viewer.receives('FRAME-ONE'));
});

test('received video is acknowledged before the announced window is full', async (t) => {
  const connect = await setup(t);
  const camera = await connect('publish');
  const acknowledgements = () => {
    const data = camera.received();
    const header = Buffer.from('020000000000040300000000', 'hex');
    const values = [];
    for (let i = data.indexOf(header); i >= 0; i = data.indexOf(header, i + 1)) values.push(data.readUInt32BE(i + 12));
    return values;
  };
  const megabyte = 'x'.repeat(1_000_000);
  for (let i = 0; i < 2; i++) await camera.send(megabyte);
  assert.deepEqual(acknowledgements(), []);
  for (let i = 0; i < 4; i++) await camera.send(megabyte);
  const values = acknowledgements();
  assert.equal(values.length, 2);
  assert.ok(values[0] >= 2_500_000 && values[1] < 6_100_000, String(values));

  // The count has 32 bits: it starts again after 4 GB
  const session = [...connect.server.activeStreams.values()][0];
  Object.defineProperty(session.socket, 'bytesRead', { value: 2 ** 32 + 7 });
  await camera.send('more');
  assert.equal(acknowledgements().at(-1), 7);
});
