import { fileURLToPath } from 'node:url';

export const FAKE_FFMPEG = fileURLToPath(new URL('./fake-ffmpeg.sh', import.meta.url));

/** A log that keeps every line. */
export function makeLog() {
  const lines = [];
  const add = (level) => (...args) => lines.push(`${level}: ${args.map(String).join(' ')}`);
  return {
    lines,
    count: (text) => lines.filter(l => l.includes(text)).length,
    info: add('info'), warn: add('warn'), error: add('error'), debug: add('debug'),
  };
}

/** Lets every promise that can settle do so. setImmediate is never mocked here. */
export async function settle() {
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
}

/** Moves the mocked clock in small steps, so that timers set on the way also run. */
export async function advance(t, ms, step = 1_000) {
  for (let done = 0; done < ms; done += step) {
    t.mock.timers.tick(Math.min(step, ms - done));
    await settle();
  }
}

/** Waits in real time for something a real child process brings about. */
export async function until(condition, what) {
  for (let i = 0; i < 200_000; i++) {
    if (condition()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  throw new Error(`never happened: ${what}`);
}

/** The camera as the recorder sees it, through the link to Nanit. */
export class FakeCamera {
  isConnected = true;
  answers = true;
  asleep = false;
  reads = 0;
  state = {};
  listeners = [];

  onStateChange(listener) { this.listeners.push(listener); return () => {}; }
  get currentState() { return { ...this.state }; }

  async getSettings() {
    this.reads++;
    if (!this.isConnected || !this.answers) {
      this.state.sleepMode = undefined;
      throw new Error('no answer');
    }
    this.push({ sleepMode: this.asleep });
  }

  async isAnswering() { return this.isConnected && this.answers; }

  push(partial) {
    Object.assign(this.state, partial);
    for (const listener of this.listeners) listener(partial);
  }
}

export function fakeResolver(url = 'rtmp://127.0.0.1:1/live/baby') {
  return {
    asked: 0,
    isNegotiating: () => false,
    getActiveStreamUrl: () => null,
    async getStreamSource() { this.asked++; return { url, type: 'local' }; },
  };
}
