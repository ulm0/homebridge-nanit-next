import type { Logging } from 'homebridge';
import { pickPort } from 'pick-port';

/** A camera that lost its address never closes the connection; its video stops for good. */
const PUBLISHER_IDLE_TIMEOUT_MS = 15_000;

/** How often to confirm received video: half of the 5,000,000-byte window node-media-server announces. */
const ACK_INTERVAL_BYTES = 2_500_000;

/** The parts of a node-media-server session that the media guard uses. */
interface RtmpSession {
  socket: {
    destroyed?: boolean;
    destroy(): void;
    setTimeout(ms: number, onTimeout: () => void): void;
    once(event: 'close', listener: () => void): void;
    on(event: 'data', listener: () => void): void;
    bytesRead: number;
  };
  rtmp: { onPacketCallback: (packet: unknown) => void; sendACK(size: number): void };
  broadcast: {
    publisher: RtmpSession | null;
    subscribers: Map<string, unknown>;
    broadcastMessage(packet: unknown): void;
    donePublish(session: RtmpSession): void;
    /** node-media-server 4.4 only. */
    _destroyIfEmpty?(): void;
    /** node-media-server 4.4 only. */
    _finishPublish?(): void;
  };
}

/**
 * node-media-server forwards media from any session on a path, players and rejected publishers included.
 * Only the path's publisher, while its connection is open, may feed it.
 */
function forwardPublisherOnly(session: RtmpSession): void {
  session.rtmp.onPacketCallback = (packet) => {
    if (session.broadcast.publisher === session && !session.socket.destroyed) {
      session.broadcast.broadcastMessage(packet);
    }
  };
}

/**
 * node-media-server announces an acknowledgement window but never acknowledges anything,
 * and RTMP lets a publisher stop sending once the window is full.
 */
function acknowledgeReceived(session: RtmpSession): void {
  let acknowledged = 0;
  session.socket.on('data', () => {
    const received = session.socket.bytesRead;
    if (received - acknowledged < ACK_INTERVAL_BYTES) return;
    acknowledged = received;
    // The field has 32 bits and wraps around, after some hours of video
    session.rtmp.sendACK(received % 2 ** 32);
  });
}

/**
 * node-media-server 4.4 keeps a lost publisher for 30 s so that it can resume for attached players.
 * With no players, a publisher taking over from another address in that time would be unreachable, so end it now.
 */
function finishUnwatched(broadcast: RtmpSession['broadcast']): void {
  if (broadcast.publisher?.socket.destroyed && broadcast.subscribers.size === 0) broadcast._finishPublish?.();
}

export class LocalRtmpServer {
  private _port = 0;
  private _isRunning = false;
  private nms: InstanceType<typeof import('node-media-server').default> | null = null;
  /** Stream path → the session publishing it. */
  private activeStreams = new Map<string, RtmpSession>();
  private streamWaiters = new Map<string, Array<() => void>>();
  /** Maps stream path → publisher IP (extracted from the RTMP session remote address) */
  private publisherIps = new Map<string, string>();
  private readonly allowedIps = new Set<string>(['127.0.0.1', '::1']);
  private readonly streamEndedListeners = new Set<(streamKey: string) => void>();
  private readonly expectedPaths = new Set<string>();
  /** Stream path → the only non-loopback IP that may publish it (the camera's configured localIp). */
  private readonly pinnedIps = new Map<string, string>();

  constructor(
    private readonly log: Logging,
    private readonly preferredPort?: number,
  ) {}

  /** Register an IP address that is allowed to publish RTMP streams. */
  addAllowedIp(ip: string): void {
    this.allowedIps.add(ip);
  }

  /** Only this IP may publish the stream, whatever else is on the allowlist. */
  pinPublisher(streamKey: string, ip: string): void {
    this.pinnedIps.set(`/live/${streamKey}`, ip);
  }

  /**
   * While expected, a publisher of this stream is accepted from an unknown IP (the camera's DHCP lease may have changed).
   * That IP is unverified: it must never be reported as the camera's, because the plugin sends the camera token there.
   */
  expectPublisher(streamKey: string, expected: boolean): void {
    if (expected) this.expectedPaths.add(`/live/${streamKey}`);
    else this.expectedPaths.delete(`/live/${streamKey}`);
  }

  get port(): number {
    return this._port;
  }

  get isRunning(): boolean {
    return this._isRunning;
  }

  async start(): Promise<number> {
    if (this._isRunning) return this._port;

    const NodeMediaServer = (await import('node-media-server')).default;

    this._port = this.preferredPort ?? await pickPort({ type: 'tcp', reserveTimeout: 5 });

    const config = {
      logType: 0,
      rtmp: {
        port: this._port,
        chunk_size: 60000,
        gop_cache: true,
        ping: 30,
        ping_timeout: 60,
      },
    };

    this.nms = new NodeMediaServer(config);

    this.nms.on('prePublish', (...args: unknown[]) => {
      // node-media-server v4: event passes a session object with a streamPath property.
      // v2 legacy: (id, streamPath, params) — kept as fallback.
      const session = args[0] as Record<string, unknown>;
      const streamPath = (typeof session?.streamPath === 'string' ? session.streamPath : args[1]) as string;
      if (!streamPath) return;
      const rtmpSession = session as unknown as RtmpSession;
      forwardPublisherOnly(rtmpSession);
      const { broadcast } = rtmpSession;

      // Extract the publisher's IP for allowlist check
      const socket = session?.socket as Record<string, unknown> | undefined;
      const remoteAddress = socket?.remoteAddress as string | undefined;
      const ip = remoteAddress?.replace(/^::ffff:/, '') ?? '';

      const pinned = this.pinnedIps.get(streamPath);
      const allowed = pinned
        ? ip === pinned || ip === '127.0.0.1' || ip === '::1'
        : this.allowedIps.has(ip);
      let verified = true;

      // A pinned stream also rejects a publisher whose address is unknown.
      if ((ip || pinned) && !allowed) {
        // Backward-compatible fallback: if no camera IPs were configured yet,
        // trust and learn the first publisher IP. This avoids breaking existing
        // setups that rely on auto-discovery.
        if (!pinned && this.allowedIps.size <= 2) {
          this.allowedIps.add(ip);
          this.log.warn(`RTMP publisher IP auto-allowed: ${ip}. Set camera localIp in config for stricter security.`);
        } else if (!pinned && this.expectedPaths.has(streamPath)) {
          verified = false;
          this.log.warn(
            `RTMP publisher accepted from unknown IP ${ip} (stream: ${streamPath}). The address is not saved; `
            + 'if it is your camera, reserve it in DHCP and set its babyUid and localIp.',
          );
        } else {
          this.log.warn(`RTMP publish rejected from unauthorized IP: ${ip} (stream: ${streamPath})`);
          // The library still makes this session the publisher once this returns, so take it back.
          queueMicrotask(() => {
            if (broadcast.publisher !== rtmpSession) return;
            broadcast.publisher = null;
            broadcast._destroyIfEmpty?.();
          });
          const destroy = (socket as Record<string, unknown> | undefined)?.destroy;
          if (typeof destroy === 'function') {
            (destroy as () => void).call(socket);
          }
          return;
        }
      }

      if (this.activeStreams.has(streamPath)) {
        this.log.debug(`RTMP stream already tracked, ignoring duplicate prePublish: ${streamPath}`);
        return;
      }
      this.log.debug(`RTMP stream publishing: ${streamPath}`);
      this.activeStreams.set(streamPath, rtmpSession);
      acknowledgeReceived(rtmpSession);

      rtmpSession.socket.setTimeout(PUBLISHER_IDLE_TIMEOUT_MS, () => {
        this.log.warn(`RTMP publisher sent nothing for ${PUBLISHER_IDLE_TIMEOUT_MS / 1000}s, closing it: ${streamPath}`);
        rtmpSession.socket.destroy();
      });
      // Not the donePublish event: node-media-server 4.4 sends it 30 s late, or after the next publisher took over.
      rtmpSession.socket.once('close', () => {
        // The library only ends the session's latest path; this one may be an earlier one.
        broadcast.donePublish(rtmpSession);
        finishUnwatched(broadcast);
        this.endStream(streamPath, rtmpSession);
      });

      if (ip && verified) {
        this.publisherIps.set(streamPath, ip);
      }

      const waiters = this.streamWaiters.get(streamPath);
      if (waiters) {
        for (const resolve of waiters) resolve();
        this.streamWaiters.delete(streamPath);
      }
    });

    // Only FFmpeg on this host plays the stream; anyone else on the LAN would get the camera feed.
    this.nms.on('prePlay', (...args: unknown[]) => {
      const session = args[0] as RtmpSession & { streamPath: string; socket: { remoteAddress?: string; destroy(): void } };
      forwardPublisherOnly(session);
      const ip = session.socket.remoteAddress?.replace(/^::ffff:/, '') ?? '';
      if (ip === '127.0.0.1' || ip === '::1') return;
      this.log.warn(`RTMP play rejected from ${ip || 'unknown address'} (stream: ${session.streamPath})`);
      session.socket.destroy();
    });

    // The event comes before the library removes the player.
    this.nms.on('donePlay', (...args: unknown[]) => queueMicrotask(() => finishUnwatched((args[0] as RtmpSession).broadcast)));

    this.nms.run();
    this._isRunning = true;
    this.log.info(`Local RTMP server started on port ${this._port}`);

    return this._port;
  }

  private endStream(streamPath: string, session: RtmpSession): void {
    if (this.activeStreams.get(streamPath) !== session) return;
    this.log.debug(`RTMP stream ended: ${streamPath}`);
    this.activeStreams.delete(streamPath);
    this.publisherIps.delete(streamPath);

    const streamKey = streamPath.replace(/^\/live\//, '');
    for (const listener of this.streamEndedListeners) {
      try { listener(streamKey); } catch { /* ignore listener errors */ }
    }
  }

  /** Called with the stream key whenever a publisher stops pushing. Returns an unsubscribe function. */
  onStreamEnded(listener: (streamKey: string) => void): () => void {
    this.streamEndedListeners.add(listener);
    return () => { this.streamEndedListeners.delete(listener); };
  }

  isStreamActive(streamKey: string): boolean {
    return this.activeStreams.has(`/live/${streamKey}`);
  }

  /**
   * Returns the IP address of the RTMP publisher for the given stream key, or null
   * if the stream is not active, or the IP is unknown or unverified.
   */
  getPublisherIp(streamKey: string): string | null {
    return this.publisherIps.get(`/live/${streamKey}`) ?? null;
  }

  waitForStream(streamKey: string, timeoutMs = 15_000): Promise<boolean> {
    const streamPath = `/live/${streamKey}`;

    if (this.activeStreams.has(streamPath)) {
      return Promise.resolve(true);
    }

    return new Promise<boolean>((resolve) => {
      let resolved = false;

      const timer = setTimeout(() => {
        if (resolved) return;
        resolved = true;
        const waiters = this.streamWaiters.get(streamPath);
        if (waiters) {
          const idx = waiters.indexOf(onReady);
          if (idx >= 0) waiters.splice(idx, 1);
          if (waiters.length === 0) this.streamWaiters.delete(streamPath);
        }
        resolve(false);
      }, timeoutMs);

      const onReady = () => {
        if (resolved) return;
        resolved = true;
        clearTimeout(timer);
        resolve(true);
      };

      let waiters = this.streamWaiters.get(streamPath);
      if (!waiters) {
        waiters = [];
        this.streamWaiters.set(streamPath, waiters);
      }
      waiters.push(onReady);
    });
  }

  getLocalRtmpUrl(streamKey: string, localAddress: string): string {
    return `rtmp://${localAddress}:${this._port}/live/${streamKey}`;
  }

  getLocalPlayUrl(streamKey: string): string {
    return `rtmp://127.0.0.1:${this._port}/live/${streamKey}`;
  }

  stop(): void {
    if (this.nms) {
      this.nms.stop();
      this.nms = null;
    }
    this.activeStreams.clear();
    this.publisherIps.clear();
    for (const waiters of this.streamWaiters.values()) {
      for (const resolve of waiters) resolve();
    }
    this.streamWaiters.clear();
    this._isRunning = false;
    this.log.info('Local RTMP server stopped');
  }
}
