import type { Logging } from 'homebridge';
import type { StreamMode } from '../settings.js';
import type { NanitApiClient } from '../nanit/api.js';
import { NotConnectedError, type NanitWebSocketClient } from '../nanit/websocket.js';
import { LocalRtmpServer } from './local.js';
import { getCloudStreamUrl } from './cloud.js';
import type { StreamInfo } from '../nanit/types.js';
import { networkInterfaces } from 'node:os';

// Interfaces commonly created by Docker/container runtimes that should be
// skipped when auto-detecting the host LAN address.
const IGNORED_IFACE_PREFIXES = [
  'docker', 'br-', 'veth', 'cni', 'flannel', 'cali', 'tunl', 'weave',
  'virbr', 'lxc', 'lxd', 'podman',
];

export class StreamResolver {
  private rtmpServer: LocalRtmpServer;
  private readonly configuredAddress?: string;
  /**
   * Serializes local stream negotiation per camera, so two stop/start
   * sequences never compete for the same camera. One camera's negotiation
   * never holds up another camera's.
   */
  private readonly negotiationLocks = new Map<string, Promise<StreamInfo>>();
  /** The client that asked each camera to publish here, by baby UID. */
  private readonly localClients = new Map<string, NanitWebSocketClient>();
  /** Says for each baby UID whether live view or the prebuffer plays the cloud stream. */
  private readonly cloudInUse = new Map<string, () => boolean>();

  constructor(
    private readonly log: Logging,
    private readonly api: NanitApiClient,
    private readonly mode: StreamMode,
    private readonly onCameraIpDiscovered?: (babyUid: string, ip: string) => void,
    rtmpPort?: number,
    localAddress?: string,
  ) {
    this.rtmpServer = new LocalRtmpServer(log, rtmpPort);
    this.configuredAddress = localAddress;
    this.rtmpServer.onStreamEnded((babyUid) => this.localClients.get(babyUid)?.forgetLocalPush());
  }

  async initialize(): Promise<void> {
    if (this.mode === 'local' || this.mode === 'auto') {
      await this.rtmpServer.start();
    }
  }

  setCloudInUse(babyUid: string, inUse: () => boolean): void {
    this.cloudInUse.set(babyUid, inUse);
  }

  /** Register a camera IP that is allowed to publish to the local RTMP server. */
  addAllowedCameraIp(ip: string): void {
    this.rtmpServer.addAllowedIp(ip);
  }

  /** A camera with a configured localIp: only that IP may publish its stream. */
  pinCameraIp(babyUid: string, ip: string): void {
    this.rtmpServer.pinPublisher(babyUid, ip);
  }

  /** True when a local stream negotiation (stop/start/wait) for `babyUid` is in progress. */
  isNegotiating(babyUid: string): boolean {
    return this.negotiationLocks.has(babyUid);
  }

  async getStreamSource(
    babyUid: string,
    wsClient: NanitWebSocketClient,
  ): Promise<StreamInfo> {
    if (this.mode === 'cloud') {
      return this.getCloudStream(babyUid, wsClient);
    }

    if (this.mode === 'local') {
      return this.serializedGetLocalStream(babyUid, wsClient);
    }

    // auto mode: always try local first, fall back to cloud
    try {
      return await this.serializedGetLocalStream(babyUid, wsClient);
    } catch (err) {
      this.log.warn('Local stream failed, falling back to cloud:', err);
    }

    return this.getCloudStream(babyUid, wsClient);
  }

  /**
   * Returns the play URL of an already-active local stream for `babyUid`,
   * or null if no stream is currently publishing. Does NOT trigger any
   * negotiation — safe to call from the prebuffer without risk of competing
   * with an in-flight stop/start sequence.
   */
  getActiveStreamUrl(babyUid: string): string | null {
    if (this.rtmpServer.isRunning && this.rtmpServer.isStreamActive(babyUid)) {
      return this.rtmpServer.getLocalPlayUrl(babyUid);
    }
    return null;
  }

  /**
   * Negotiates (or reuses) a local RTMP stream. Unlike getStreamSource(),
   * this never falls back to the cloud, whatever the stream mode.
   *
   * `shouldAbort` is checked when the (possibly queued) negotiation starts
   * and before each retry; when it returns true the negotiation throws
   * without sending anything to the camera.
   */
  ensureLocalStream(
    babyUid: string,
    wsClient: NanitWebSocketClient,
    shouldAbort?: () => boolean,
  ): Promise<StreamInfo> {
    return this.serializedGetLocalStream(babyUid, wsClient, shouldAbort);
  }

  /** Called with the baby UID whenever the camera stops pushing to the local RTMP server. */
  onLocalStreamEnded(listener: (babyUid: string) => void): () => void {
    return this.rtmpServer.onStreamEnded(listener);
  }

  private serializedGetLocalStream(
    babyUid: string,
    wsClient: NanitWebSocketClient,
    shouldAbort?: () => boolean,
  ): Promise<StreamInfo> {
    // An already active stream needs no negotiation and asks the camera
    // nothing, so it is handed out without waiting behind the queue.
    if (this.rtmpServer.isRunning && this.rtmpServer.isStreamActive(babyUid)) {
      return this.getLocalStream(babyUid, wsClient, shouldAbort);
    }

    // If a negotiation is already in flight for this camera, chain behind it
    // so we never have two concurrent stop/start sequences for one camera.
    const prev = this.negotiationLocks.get(babyUid) ?? Promise.resolve(null);
    const next = prev
      .catch(() => null)
      .then(() => this.getLocalStream(babyUid, wsClient, shouldAbort));

    this.negotiationLocks.set(babyUid, next);

    // Clear the lock once this attempt settles so future independent calls
    // start fresh. Use a separate .then/.catch to avoid creating an
    // additional unhandled-rejection branch on `next` itself.
    const clear = () => {
      if (this.negotiationLocks.get(babyUid) === next) this.negotiationLocks.delete(babyUid);
    };
    next.then(clear, clear);

    return next;
  }

  /**
   * Waits up to `timeoutMs` for a local RTMP stream for `babyUid` to become
   * active. Returns the play URL on success, or null on timeout.
   * Does NOT trigger any negotiation.
   */
  waitForActiveStream(babyUid: string, timeoutMs = 30_000): Promise<string | null> {
    const playUrl = this.rtmpServer.getLocalPlayUrl(babyUid);

    return this.rtmpServer.waitForStream(babyUid, timeoutMs).then(ready =>
      ready ? playUrl : null,
    );
  }

  private async getCloudStream(
    babyUid: string,
    wsClient: NanitWebSocketClient,
  ): Promise<StreamInfo> {
    const url = await getCloudStreamUrl(this.api, babyUid);
    this.log.debug(`Using cloud stream: ${url.replace(/\.[^.]+$/, '.<token>')}`);

    try {
      await wsClient.startStreaming(url);
    } catch (err) {
      // Never asked: no video will come. A refusal is another matter: an awake camera that already
      // streams to the cloud refuses further requests, and the URL plays all the same.
      if (err instanceof NotConnectedError) throw err;
      this.log.warn('Failed to signal camera to start cloud streaming:', err);
    }

    return { url, type: 'cloud' };
  }

  private static readonly LOCAL_STREAM_MAX_ATTEMPTS = 2;
  private static readonly LOCAL_STREAM_WAIT_MS = 15_000;

  private async getLocalStream(
    babyUid: string,
    wsClient: NanitWebSocketClient,
    shouldAbort?: () => boolean,
  ): Promise<StreamInfo> {
    if (!this.rtmpServer.isRunning) {
      await this.rtmpServer.start();
    }

    const localAddress = this.getLocalAddress();
    const streamKey = babyUid;
    const rtmpUrl = this.rtmpServer.getLocalRtmpUrl(streamKey, localAddress);

    this.localClients.set(babyUid, wsClient);

    if (!this.rtmpServer.isStreamActive(streamKey)) {
      // An already active stream is handed out without asking the camera
      // anything, so the abort check only matters from here on. It runs
      // before every request to the camera: the stop below can wait up to
      // 10 s, and each attempt waits 15 s for the publish.
      if (shouldAbort?.()) {
        throw new Error('Local stream negotiation cancelled');
      }
      try {
        // A local push has ended, as nothing is publishing; a cloud push is stopped unless someone watches it
        wsClient.forgetLocalPush();
        if (!this.cloudInUse.get(babyUid)?.()) await wsClient.stopStreaming();
      } catch {
        // Best effort
      }

      let ready = false;
      try {
        for (let attempt = 1; attempt <= StreamResolver.LOCAL_STREAM_MAX_ATTEMPTS; attempt++) {
          if (shouldAbort?.()) {
            throw new Error('Local stream negotiation cancelled');
          }
          this.log.debug(`Requesting camera to publish locally (attempt ${attempt}/${StreamResolver.LOCAL_STREAM_MAX_ATTEMPTS})...`);
          // Only a camera that can receive the request opens the door to an unknown IP.
          if (wsClient.isConnected) this.rtmpServer.expectPublisher(streamKey, true);
          try {
            await wsClient.startStreaming(rtmpUrl);
          } catch (err) {
            if (err instanceof NotConnectedError) throw err;
            // Some cameras start publishing even when the command response times out.
            // Continue and wait for the RTMP stream before deciding this attempt failed.
            this.log.warn(`Local startStreaming signal did not confirm on time (attempt ${attempt}/${StreamResolver.LOCAL_STREAM_MAX_ATTEMPTS}):`, err);
          }

          ready = await this.rtmpServer.waitForStream(streamKey, StreamResolver.LOCAL_STREAM_WAIT_MS);
          if (ready) {
            break;
          }

          this.log.warn(`Camera did not start publishing within timeout (attempt ${attempt}/${StreamResolver.LOCAL_STREAM_MAX_ATTEMPTS})`);

          // An accepted push without video still holds one of the camera's places
          await wsClient.stopPush(rtmpUrl);
        }
      } finally {
        this.rtmpServer.expectPublisher(streamKey, false);
      }

      if (!ready) {
        throw new Error('Camera did not start publishing after all retry attempts');
      }
    } else {
      wsClient.rememberLocalPush(rtmpUrl);
    }

    const publisherIp = this.rtmpServer.getPublisherIp(streamKey);
    if (publisherIp) {
      this.onCameraIpDiscovered?.(babyUid, publisherIp);
    }

    const playUrl = this.rtmpServer.getLocalPlayUrl(streamKey);
    this.log.debug(`Using local stream: ${playUrl}`);
    return { url: playUrl, type: 'local' };
  }

  async stopStream(wsClient: NanitWebSocketClient): Promise<void> {
    await wsClient.stopStreaming();
  }

  /**
   * Returns the local RTMP play URL for a baby if that stream is currently
   * active on the local server, or null otherwise.
   */
  getActiveLocalPlayUrl(babyUid: string): string | null {
    if (this.rtmpServer.isRunning && this.rtmpServer.isStreamActive(babyUid)) {
      return this.rtmpServer.getLocalPlayUrl(babyUid);
    }
    return null;
  }

  /**
   * Returns an RTMP ingest URL (reachable by the camera) for the given stream
   * key on the local RTMP server. The server must be running.
   */
  getLocalRtmpIngestUrl(streamKey: string): string | null {
    if (!this.rtmpServer.isRunning) return null;
    return this.rtmpServer.getLocalRtmpUrl(streamKey, this.getLocalAddress());
  }

  /**
   * Returns the IP address from which the camera is publishing its RTMP
   * stream. This is the camera's LAN IP, auto-detected from the RTMP session.
   * Returns null if the stream is not active or the IP is unknown.
   */
  getCameraPublisherIp(babyUid: string): string | null {
    return this.rtmpServer.getPublisherIp(babyUid);
  }

  getLocalAddress(): string {
    if (this.configuredAddress) {
      return this.configuredAddress;
    }

    const interfaces = networkInterfaces();
    const candidates: Array<{ name: string; address: string }> = [];

    for (const [name, addrs] of Object.entries(interfaces)) {
      if (IGNORED_IFACE_PREFIXES.some(p => name.startsWith(p))) {
        continue;
      }
      for (const iface of addrs ?? []) {
        if (iface.family === 'IPv4' && !iface.internal) {
          candidates.push({ name, address: iface.address });
        }
      }
    }

    if (candidates.length === 0) {
      this.log.warn(
        'No suitable network interface found for local streaming. '
        + 'Set "localAddress" in the plugin config to the IP the camera can reach.',
      );
      return '127.0.0.1';
    }

    if (candidates.length > 1) {
      this.log.warn(
        `Multiple network interfaces detected: ${candidates.map(c => `${c.name}=${c.address}`).join(', ')}. `
        + `Using ${candidates[0].address} (${candidates[0].name}). `
        + 'If this is wrong, set "localAddress" in the plugin config.',
      );
    }

    return candidates[0].address;
  }

  shutdown(): void {
    this.rtmpServer.stop();
  }
}
