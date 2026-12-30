import { connect as tlsConnect, type TLSSocket } from 'node:tls';
import type { Duplex } from 'node:stream';
import WebSocket from 'ws';
import type { Logging } from 'homebridge';
import {
  NANIT_WS_CLOUD_BASE,
  NANIT_LOCAL_WS_PORT,
  WS_KEEPALIVE_INTERVAL_MS,
  WS_RECONNECT_DELAYS,
  LOCAL_CONNECT_TIMEOUT_MS,
  LOCAL_STABLE_MS,
} from '../settings.js';
import type { AuthManager } from './auth.js';
import type { NanitApiClient } from './api.js';
import { encodeMessage, decodeMessage, loadProto } from './protobuf/index.js';
import type { CameraState, CameraStateListener, SensorState } from './types.js';

// How long live view and snapshots wait for a camera last known to sleep to say so again
const CONFIRM_SLEEP_TIMEOUT_MS = 5_000;

/** The camera answered, and the answer was no. Not the same as an answer that comes too late. */
export class RequestRefusedError extends Error {
  constructor(readonly statusCode: number, statusMessage: unknown) {
    super(`Request failed: ${statusCode} ${statusMessage ?? ''}`);
  }
}

/** The request never left: there is no link to send it over. */
export class NotConnectedError extends Error {
  constructor() {
    super('WebSocket not connected');
  }
}

/** The certificate a camera showed on its first local connection. */
export interface CertificatePin {
  /** SHA-256 fingerprint; undefined until the first local connection. */
  fingerprint?: string;
  /** Called once, with the fingerprint of the first connection that worked. */
  save(fingerprint: string): void;
}

interface PendingRequest {
  resolve: (response: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class NanitWebSocketClient {
  private ws: WebSocket | null = null;
  /** Local connection whose certificate is not checked yet, so ws does not know it. */
  private uncheckedSocket: TLSSocket | null = null;
  private keepAliveTimer: ReturnType<typeof setInterval> | null = null;
  private sensorPollTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private connectedAtMs = 0;
  private localEarlyDrops = 0;
  private preferCloudUntilMs = 0;
  private requestId = 0;
  private pendingRequests = new Map<number, PendingRequest>();
  private stateListeners = new Set<CameraStateListener>();
  private motionListeners = new Set<(timestamp: number) => void>();
  private _isConnected = false;
  private destroyed = false;
  private connectionMode: 'cloud' | 'local' = 'cloud';
  private autoConnect = false;
  // Identifies the newest connect, so one it overtook leaves its connection alone.
  private connectId = 0;
  /** Track of a playback request on its way, so that a start without a track does not replace it. */
  private pendingTrack: string | undefined;
  private unansweredPolls = 0;
  /** URL of the push the camera is believed to be making: only a stop that names it ends it. */
  private pushUrl: string | undefined;

  private state: CameraState = {
    sensors: {},
    nightLightOn: false,
    nightLightBrightness: 100,
    soundPlaying: false,
    isStreaming: false,
    isConnected: false,
  };

  constructor(
    private readonly log: Logging,
    private readonly auth: AuthManager,
    private readonly api: NanitApiClient,
    private readonly cameraUid: string,
    private localIp?: string,
    private readonly debugProbe = false,
    private readonly certificatePin: CertificatePin = { save() {} },
  ) {}

  get isConnected(): boolean {
    return this._isConnected;
  }

  get currentState(): CameraState {
    return { ...this.state };
  }

  get cameraLocalIp(): string | undefined {
    return this.localIp;
  }

  setCameraLocalIp(ip: string): void {
    this.localIp = ip;
  }

  /**
   * Seeds the sound machine track to use until the camera reports one. The
   * camera only names its track in playback messages, so after a restart
   * the plugin would otherwise not know which track to resume.
   */
  seedSoundTrack(filename: string): void {
    if (this.state.soundTrack === undefined) {
      this.state.soundTrack = filename;
    }
  }

  onStateChange(listener: CameraStateListener): () => void {
    this.stateListeners.add(listener);
    return () => { this.stateListeners.delete(listener); };
  }

  onMotionDetected(listener: (timestamp: number) => void): () => void {
    this.motionListeners.add(listener);
    return () => { this.motionListeners.delete(listener); };
  }

  private emitStateChange(partial: Partial<CameraState>): void {
    Object.assign(this.state, partial);
    // A sleeping camera stops pushing, but may resume by itself when it wakes: a cloud push stays known
    if (partial.sleepMode === true) this.forgetLocalPush();
    for (const listener of this.stateListeners) {
      try {
        listener(partial);
      } catch (err) {
        this.log.error('State listener error:', err);
      }
    }
  }

  async connect(mode: 'cloud' | 'local' = 'cloud'): Promise<void> {
    if (this.destroyed) return;
    const id = ++this.connectId;
    await loadProto();
    if (id !== this.connectId) return;

    if (mode === 'local' && Date.now() < this.preferCloudUntilMs) {
      this.log.warn('Temporarily preferring cloud WebSocket after repeated local disconnects');
      mode = 'cloud';
    }

    if (mode === 'local' && !this.localIp) {
      this.log.warn('Local WebSocket requested but no localIp configured — falling back to cloud');
      mode = 'cloud';
    }

    // Before the mode changes: disconnect() needs the mode of the socket it closes
    this.disconnect();
    this.connectionMode = mode;

    try {
      if (mode === 'local') {
        await this.connectLocal(id);
      } else {
        await this.connectCloud(id);
      }
    } catch (err) {
      if (id !== this.connectId) return;
      this.log.error(`WebSocket ${mode} connection failed:`, err);
      this.scheduleReconnect();
      throw err;
    }
  }

  async connectAuto(): Promise<void> {
    this.autoConnect = true;
    const attempt = this.reconnectAttempt;
    if (Date.now() < this.preferCloudUntilMs) {
      await this.connect('cloud');
      return;
    }

    if (this.localIp) {
      const connecting = this.connect('local');
      const id = this.connectId;
      try {
        await connecting;
        if (id !== this.connectId) return;
        await this.sendRequest('GET_STATUS', { getStatus: { all: true } }, 5_000);
        this.log.info('Validated local WebSocket with status round-trip');
        return;
      } catch (err) {
        if (id !== this.connectId) return;
        this.log.info('Local connection validation failed, falling back to cloud');
        this.disconnect();
        // Local and cloud count as one attempt in the reconnect backoff.
        this.reconnectAttempt = attempt;
        this.log.debug('Local validation error:', err);
      }
    } else {
      this.log.debug('No localIp configured, skipping local WebSocket validation');
    }
    try {
      await this.connect('cloud');
    } catch (err) {
      this.scheduleReconnect();
      throw err;
    }
  }

  private async connectCloud(id: number): Promise<void> {
    const token = await this.auth.ensureValidToken();
    if (id !== this.connectId) throw new Error('Superseded by a newer connection');
    const url = `${NANIT_WS_CLOUD_BASE}/${this.cameraUid}/user_connect`;

    this.log.info(`Connecting to Nanit cloud WebSocket for camera ${this.cameraUid}...`);

    return new Promise<void>((resolve, reject) => {
      const ws = this.ws = new WebSocket(url, {
        headers: { 'Authorization': `Bearer ${token}` },
      });

      this.ws.binaryType = 'arraybuffer';

      const timeout = setTimeout(() => {
        reject(new Error('Cloud WebSocket connection timeout'));
        ws.close();
      }, 15_000);

      this.ws.on('open', () => {
        clearTimeout(timeout);
        this.applyTcpKeepalive();
        this.onConnected();
        resolve();
      });

      this.ws.on('error', (err) => {
        clearTimeout(timeout);
        reject(err);
      });

      this.ws.on('close', (code, reason) => {
        this.onDisconnected(code, reason.toString());
      });

      this.ws.on('message', (data: ArrayBuffer | Buffer) => {
        const buffer = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data);
        this.onMessage(buffer);
      });
    });
  }

  private async connectLocal(id: number): Promise<void> {
    if (!this.localIp) throw new Error('No local IP configured');

    let ucToken: string;
    try {
      ucToken = await this.api.getUcToken(this.cameraUid);
    } catch (err) {
      throw new Error(`Failed to get UC token: ${err}`);
    }
    if (id !== this.connectId) throw new Error('Superseded by a newer connection');

    const url = `wss://${this.localIp}:${NANIT_LOCAL_WS_PORT}`;
    this.log.info(`Connecting to Nanit local WebSocket at ${url}...`);

    return new Promise<void>((resolve, reject) => {
      let fingerprint: string;
      // Before the timer: an invalid address throws here, and must not leave the timer running.
      const ws = this.ws = new WebSocket(url, {
        headers: { 'Authorization': `token ${ucToken}` },
        // The token goes out only over the socket this hands to ws, so after the certificate check.
        createConnection: ((options: { host: string; port: number }, done: (err: Error | null, socket?: Duplex) => void) => {
          this.openCameraSocket(options.host, options.port, (err, socket, seen) => {
            fingerprint = seen;
            done(err, socket);
          });
        }) as unknown as WebSocket.ClientOptions['createConnection'],
      });

      let settled = false;
      const timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error(`Local WebSocket connection timeout after ${LOCAL_CONNECT_TIMEOUT_MS}ms`));
        ws.close();
      }, LOCAL_CONNECT_TIMEOUT_MS);

      this.ws.binaryType = 'arraybuffer';

      this.ws.on('open', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        this.applyTcpKeepalive();
        if (!this.certificatePin.fingerprint) {
          this.log.info('Remembering the camera certificate: local connections with another one are refused from now on');
          this.certificatePin.fingerprint = fingerprint;
          this.certificatePin.save(fingerprint);
        }
        this.onConnected();
        resolve();
      });

      this.ws.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        reject(err);
      });

      this.ws.on('close', (code, reason) => {
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          reject(new Error(`Local WebSocket closed before open (code=${code}, reason=${reason.toString()})`));
          return;
        }
        this.onDisconnected(code, reason.toString());
      });

      this.ws.on('message', (data: ArrayBuffer | Buffer) => {
        const buffer = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data);
        this.onMessage(buffer);
      });
    });
  }

  /** Opens TLS to the camera and hands the socket over only if its certificate is the remembered one. */
  private openCameraSocket(
    host: string,
    port: number,
    done: (err: Error | null, socket: Duplex | undefined, fingerprint: string) => void,
  ): void {
    // Cameras have self-signed certificates, so there is no authority to check
    // against. The fingerprint is checked below, before anything is sent.
    const socket = this.uncheckedSocket = tlsConnect({ host, port, rejectUnauthorized: false });
    const fail = (err: Error) => done(err, undefined, '');
    socket.once('error', fail);
    socket.setTimeout(LOCAL_CONNECT_TIMEOUT_MS, () => socket.destroy(new Error('TLS handshake timeout')));
    socket.once('secureConnect', () => {
      socket.setTimeout(0);
      this.uncheckedSocket = null;
      socket.removeListener('error', fail);
      const fingerprint = socket.getPeerX509Certificate()?.fingerprint256;
      const pinned = this.certificatePin.fingerprint;
      if (fingerprint && (!pinned || pinned === fingerprint)) {
        done(null, socket, fingerprint);
        return;
      }
      socket.destroy();
      this.log.warn(
        `The device at ${host} does not have the certificate remembered for camera ${this.cameraUid}, `
        + 'so it was not sent the camera token. It may be another device or an attacker. If you reset the camera, '
        + 'remove its line from nanit-certificates.json in the Homebridge storage folder (no comma after the last line) '
        + 'and restart Homebridge.',
      );
      fail(new Error('The camera certificate has changed'));
    });
  }

  private applyTcpKeepalive(): void {
    const sock = (this.ws as unknown as { _socket?: { setKeepAlive?: (enable: boolean, ms: number) => void; setNoDelay?: (n: boolean) => void } })._socket;
    try {
      sock?.setKeepAlive?.(true, 5_000);
      sock?.setNoDelay?.(true);
    } catch (err) {
      this.log.debug('Failed to apply TCP keepalive:', err);
    }
  }

  private onConnected(): void {
    this._isConnected = true;
    this.connectedAtMs = Date.now();
    this.reconnectAttempt = 0;
    if (this.connectionMode === 'cloud') {
      this.localEarlyDrops = 0;
    }
    this.log.info(`Nanit WebSocket connected (${this.connectionMode})`);
    this.emitStateChange({ isConnected: true });
    this.startKeepalive();
    this.requestInitialState().then(() => {
      if (this.debugProbe && this.connectionMode === 'cloud') {
        setTimeout(() => {
          if (this._isConnected) {
            this.runProbeSweep().catch(err => this.log.debug('[probe] sweep error:', err));
          } else {
            this.log.info('[probe] skipping sweep — WS no longer connected');
          }
        }, 2_000);
      } else if (this.debugProbe) {
        this.log.info('[probe] skipping sweep on local WS — local channel drops too fast; cloud-only');
      }
    });
  }

  private onDisconnected(code: number, reason: string): void {
    // A local attempt that never opened also ends here, and says nothing about how long connections last
    const wasLocal = this._isConnected && this.connectionMode === 'local';
    if (wasLocal && code === 1006 && Date.now() - this.connectedAtMs < LOCAL_STABLE_MS) {
      this.localEarlyDrops++;
      if (this.localEarlyDrops >= 3) {
        // Session-lifetime preference. Local WS is unusable for sustained
        // control on this firmware; resets only on plugin restart.
        this.preferCloudUntilMs = Number.POSITIVE_INFINITY;
        this.connectionMode = 'cloud';
        this.log.warn(
          'Local WebSocket drops repeatedly; using cloud WebSocket for the rest of this session.',
        );
      }
    } else if (wasLocal) {
      this.localEarlyDrops = 0;
    }

    this._isConnected = false;
    // The camera ends its local push with the local connection
    if (wasLocal) this.forgetLocalPush();
    this.stopKeepalive();
    // The camera can be switched on or off while the link is down
    this.state.sleepMode = undefined;
    this.emitStateChange({ isConnected: false });

    for (const [id, pending] of this.pendingRequests) {
      pending.reject(new Error('WebSocket disconnected'));
      clearTimeout(pending.timer);
      this.pendingRequests.delete(id);
    }

    if (!this.destroyed) {
      this.log.warn(`Nanit WebSocket disconnected (code=${code}, reason=${reason}). Reconnecting...`);
      this.scheduleReconnect();
    }
  }

  private onMessage(data: Uint8Array): void {
    this.unansweredPolls = 0;
    try {
      const msg = decodeMessage(data);
      const type = msg.type as string;

      if (this.debugProbe && type !== 'KEEPALIVE') {
        this.logFrame('IN', data, msg);
      }

      if (type === 'KEEPALIVE') return;

      if (type === 'RESPONSE') {
        this.handleResponse(msg.response as Record<string, unknown>);
      }

      if (type === 'REQUEST') {
        this.handleIncomingRequest(msg.request as Record<string, unknown>);
      }
    } catch (err) {
      this.log.error('Failed to decode WebSocket message:', err);
    }
  }

  private logFrame(direction: 'IN' | 'OUT', data: Uint8Array, decoded: Record<string, unknown>): void {
    const hex = Buffer.from(data).toString('hex');
    const redacted = this.redactForLog(decoded);
    this.log.info(
      `[probe ${direction}] (${data.length}B) ${JSON.stringify(redacted)} | hex=${hex}`,
    );
  }

  private redactForLog(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(v => this.redactForLog(v));
    if (value && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (k === 'rtmpUrl' && typeof v === 'string') {
          out[k] = v.replace(/(\.\w{8})\w+$/, '$1...<redacted>');
        } else if (/token|secret|key/i.test(k) && typeof v === 'string') {
          out[k] = `<redacted:${v.length}b>`;
        } else {
          out[k] = this.redactForLog(v);
        }
      }
      return out;
    }
    return value;
  }

  private async runProbeSweep(): Promise<void> {
    const probes: Array<{ type: string; data: Record<string, unknown> }> = [
      { type: 'GET_SETTINGS', data: { getSettings: { all: true } } },
      { type: 'GET_SOUNDTRACKS', data: {} },
      { type: 'GET_CONTROL', data: { getControl: { all: true } } },
      { type: 'GET_STATUS', data: { getStatus: { all: true } } },
      { type: 'GET_AUDIO_STREAMING', data: { getAudioStreaming: { all: true } } },
      { type: 'GET_LIST_NETWORKS', data: {} },
      { type: 'GET_STATUS_NETWORK', data: {} },
      { type: 'GET_FIRMWARE', data: {} },
      { type: 'GET_BANDWIDTH', data: {} },
      { type: 'GET_UOM', data: {} },
      { type: 'GET_UOM_URI', data: {} },
      { type: 'GET_AUTH_KEY', data: {} },
      { type: 'GET_STING_STATUS', data: {} },
      { type: 'GET_STING_START', data: {} },
      { type: 'GET_LOGS_URI', data: {} },
      { type: 'GET_PLAYBACK', data: {} },
      { type: 'GET_WIFI_SETUP', data: {} },
    ];

    this.log.info(`[probe] starting sweep of ${probes.length} GET_* requests on ${this.connectionMode} WS`);
    for (const probe of probes) {
      try {
        const response = await this.sendRequest(probe.type, probe.data, 5_000);
        this.log.info(
          `[probe RESULT] ${probe.type} -> OK ${JSON.stringify(this.redactForLog(response))}`,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.log.info(`[probe RESULT] ${probe.type} -> ERR ${msg}`);
      }
    }
    this.log.info('[probe] sweep complete');
  }

  private handleResponse(response: Record<string, unknown>): void {
    const requestId = response.requestId as number;
    const pending = this.pendingRequests.get(requestId);

    if (pending) {
      clearTimeout(pending.timer);
      this.pendingRequests.delete(requestId);

      const statusCode = response.statusCode as number;
      if (statusCode === 200) {
        pending.resolve(response);
      } else {
        pending.reject(new RequestRefusedError(statusCode, response.statusMessage));
      }
    }


    if (response.sensorData) {
      this.processSensorData(response.sensorData as Array<Record<string, unknown>>);
    }

    if (response.settings) {
      this.processSettings(response.settings as Record<string, unknown>);
    }

    if (response.status) {
      this.processStatus(response.status as Record<string, unknown>);
    }

    if (response.control) {
      this.processControl(response.control as Record<string, unknown>);
    }
  }

  private handleIncomingRequest(request: Record<string, unknown>): void {
    const rawType = request.type;
    const type = typeof rawType === 'string' ? rawType : '';
    const requestId = request.id as number | undefined;

    if (typeof requestId === 'number' && rawType !== undefined && rawType !== null) {
      const isGet = type.startsWith('GET_');
      this.sendRaw({
        type: 'RESPONSE',
        response: {
          requestId,
          requestType: rawType,
          statusCode: isGet ? 404 : 200,
          statusMessage: isGet ? 'Not Found' : '',
        },
      });
    }

    if (type === 'PUT_SENSOR_DATA' && request.sensorData) {
      this.processSensorData(request.sensorData as Array<Record<string, unknown>>);
    }

    if (type === 'PUT_STREAMING' && request.streaming) {
      const streaming = request.streaming as Record<string, unknown>;
      const status = streaming.status as string;
      this.emitStateChange({ isStreaming: status === 'STARTED' });
    }

    if (type === 'PUT_CONTROL' && request.control) {
      this.processControl(request.control as Record<string, unknown>);
    }

    if (type === 'PUT_SETTINGS' && request.settings) {
      this.processSettings(request.settings as Record<string, unknown>);
    }

    if (type === 'PUT_STATUS' && request.status) {
      this.processStatus(request.status as Record<string, unknown>);
    }

    if (type === 'PUT_PLAYBACK' && request.playback) {
      this.processPlayback(request.playback as Record<string, unknown>);
    }
  }

  private processPlayback(playback: Record<string, unknown>): void {
    const partial: Partial<CameraState> = {};
    if (playback.status === 'STARTED' || playback.status === 0) {
      partial.soundPlaying = true;
    } else if (playback.status === 'STOPPED' || playback.status === 1) {
      partial.soundPlaying = false;
    }
    const track = playback.track as Record<string, unknown> | undefined;
    if (track && typeof track.filename === 'string') {
      partial.soundTrack = track.filename;
    }
    if (playback.sessionId !== undefined) {
      partial.soundSessionId = String(playback.sessionId);
    }
    if (Object.keys(partial).length > 0) {
      this.emitStateChange(partial);
    }
  }

  private processSensorData(sensorData: Array<Record<string, unknown>>): void {
    const sensors: Partial<SensorState> = {};

    for (const sd of sensorData) {
      const sensorType = sd.sensorType as string;
      const valueMilli = sd.valueMilli as number | undefined;
      const value = sd.value as number | undefined;
      const timestamp = sd.timestamp as number | undefined;

      switch (sensorType) {
        case 'TEMPERATURE':
          if (valueMilli !== undefined) sensors.temperature = valueMilli / 1000;
          break;
        case 'HUMIDITY':
          if (valueMilli !== undefined) sensors.humidity = valueMilli / 1000;
          break;
        case 'LIGHT':
          if (value !== undefined) sensors.light = value;
          break;
        case 'NIGHT':
          sensors.isNight = value === 1;
          break;
        case 'SOUND':
          if (timestamp !== undefined) sensors.soundTimestamp = timestamp;
          break;
        case 'MOTION':
          if (timestamp !== undefined) {
            sensors.motionTimestamp = timestamp;
            if (timestamp > 0) {
              for (const listener of this.motionListeners) {
                try { listener(timestamp); } catch { /* ignore */ }
              }
            }
          }
          break;
      }
    }

    this.state.sensors = { ...this.state.sensors, ...sensors };
    this.emitStateChange({ sensors: this.state.sensors });
  }

  private processSettings(settings: Record<string, unknown>): void {
    const partial: Partial<CameraState> = {};
    if (typeof settings.volume === 'number') partial.volume = settings.volume;
    // nightVision is an enum string after the proto fix. Treat NV_ON as "on"
    // for HomeKit; NV_AUTO and NV_OFF are both reflected as "off" (HomeKit
    // can't represent the auto state).
    if (typeof settings.nightVision === 'string') {
      partial.nightVision = settings.nightVision === 'NV_ON';
    } else if (typeof settings.nightVision === 'number') {
      partial.nightVision = settings.nightVision === 2;
    }
    if (typeof settings.sleepMode === 'boolean') partial.sleepMode = settings.sleepMode;
    if (typeof settings.statusLightOn === 'boolean') partial.statusLightOn = settings.statusLightOn;
    if (typeof settings.micMuteOn === 'boolean') partial.micMuteOn = settings.micMuteOn;
    if (typeof settings.nightLightBrightness === 'number') {
      partial.nightLightBrightness = settings.nightLightBrightness;
    }
    if (Object.keys(partial).length > 0) {
      this.emitStateChange(partial);
    }
  }

  private processControl(control: Record<string, unknown>): void {
    if (control.nightLight !== undefined) {
      this.emitStateChange({
        nightLightOn: control.nightLight === 'LIGHT_ON',
      });
    }
  }

  private processStatus(status: Record<string, unknown>): void {
    if (status.currentVersion) {
      this.emitStateChange({ firmwareVersion: status.currentVersion as string });
    }
  }

  private startKeepalive(): void {
    this.stopKeepalive();
    this.keepAliveTimer = setInterval(() => {
      this.sendRaw({ type: 'KEEPALIVE' });
    }, WS_KEEPALIVE_INTERVAL_MS);
    // Local firmware may not push sensor updates unless explicitly queried.
    if (this.connectionMode === 'local') {
      this.unansweredPolls = 0;
      this.sensorPollTimer = setInterval(() => {
        // A camera that left this address never closes the socket, and TCP takes minutes to notice.
        if (this.unansweredPolls >= 2) {
          this.log.warn('No answer from the camera on the local WebSocket, dropping it');
          this.ws?.terminate();
          return;
        }
        this.unansweredPolls++;
        void this.requestSensorState();
      }, 60_000);
    }
  }

  private stopKeepalive(): void {
    if (this.sensorPollTimer) {
      clearInterval(this.sensorPollTimer);
      this.sensorPollTimer = null;
    }
    if (this.keepAliveTimer) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.destroyed || this.reconnectTimer) return;

    const delay = WS_RECONNECT_DELAYS[
      Math.min(this.reconnectAttempt, WS_RECONNECT_DELAYS.length - 1)
    ];
    this.reconnectAttempt++;

    this.log.debug(`Reconnecting in ${delay / 1000}s (attempt ${this.reconnectAttempt})...`);

    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      try {
        await (this.autoConnect ? this.connectAuto() : this.connect(this.connectionMode));
      } catch {
        // onDisconnected will schedule next reconnect
      }
    }, delay);
  }

  private async requestInitialState(): Promise<void> {
    // A drop during the requests below can switch connectionMode to the cloud
    const mode = this.connectionMode;
    await this.requestSensorState();

    // On a local WebSocket the camera sends its settings on connect, so the
    // GETs below are not needed there. (Some firmware was seen to drop the
    // local channel about a second after connect; on a Nanit Pro with
    // firmware 6.58.x it stays up for hours and accepts requests.)
    if (mode !== 'local') {
      try {
        this.sendRaw({
          type: 'REQUEST',
          request: {
            id: ++this.requestId,
            type: 'GET_CONTROL',
            getControl: { all: true },
          },
        });
      } catch (err) {
        this.log.debug('Failed to request initial control state:', err);
      }

      try {
        await this.sendRequest('GET_STATUS', {
          getStatus: { all: true },
        });
      } catch (err) {
        this.log.debug('Failed to get initial status:', err);
      }

      try {
        await this.getSettings();
      } catch (err) {
        this.log.debug('Failed to get initial settings:', err);
      }
    }

    // The camera pushes sensor data, and with it motion, only when asked.
    // That holds on the local channel too: without this request no motion
    // ever reaches HomeKit on a local-only setup.
    try {
      await this.enableSensorPush();
      this.log.debug(`Sensor push enabled on ${mode} WebSocket`);
    } catch (err) {
      // Firmware that drops the local channel right away would warn on every reconnect
      const level = mode === 'local' ? 'debug' : 'warn';
      this.log[level](`Failed to enable sensor push on ${mode} WebSocket:`, err);
    }
  }

  /**
   * Reads the camera's settings. The response goes through processSettings like a
   * pushed PUT_SETTINGS, so currentState (sleepMode among others) is up to date after it.
   * Without an answer, or with an answer that leaves sleep mode out, the remembered sleep mode is
   * forgotten: it may no longer be true.
   */
  async getSettings(timeoutMs?: number): Promise<void> {
    let response: Record<string, unknown>;
    try {
      response = await this.sendRequest('GET_SETTINGS', { getSettings: { all: true } }, timeoutMs);
    } catch (err) {
      this.state.sleepMode = undefined;
      throw err;
    }
    const settings = response.settings as Record<string, unknown> | undefined;
    if (typeof settings?.sleepMode !== 'boolean') this.state.sleepMode = undefined;
  }

  /**
   * True only when the camera itself answers that it is in sleep mode. It is asked only when it was
   * last known to sleep, and an old "asleep" in memory never counts on its own.
   */
  async confirmSleepMode(): Promise<boolean> {
    if (this.state.sleepMode !== true) return false;
    try {
      // Live view and snapshots wait for this: a silent camera must not hold them for long
      await this.getSettings(CONFIRM_SLEEP_TIMEOUT_MS);
    } catch (err) {
      this.log.debug('Could not confirm sleep mode with the camera:', err);
    }
    return this.state.sleepMode === true;
  }

  /** True when the camera answers a request at all, even with a refusal, as it does in sleep mode. */
  async isAnswering(): Promise<boolean> {
    try {
      await this.sendRequest('GET_SENSOR_DATA', { getSensorData: { all: true } });
      return true;
    } catch (err) {
      return err instanceof RequestRefusedError;
    }
  }

  private async requestSensorState(): Promise<void> {
    try {
      await this.sendRequest('GET_SENSOR_DATA', {
        getSensorData: { all: true },
      });
    } catch (err) {
      this.log.debug('Failed to get sensor data:', err);
    }
  }

  private async enableSensorPush(): Promise<void> {
    await this.sendRequest('PUT_CONTROL', {
      control: {
        sensorDataTransfer: {
          temperature: true,
          humidity: true,
          light: true,
          night: true,
          sound: true,
          motion: true,
        },
      },
    });
  }

  sendRaw(obj: Record<string, unknown>): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    try {
      const encoded = encodeMessage(obj);
      if (this.debugProbe && obj.type !== 'KEEPALIVE') {
        this.logFrame('OUT', encoded, obj);
      }
      this.ws.send(encoded);
    } catch (err) {
      this.log.error('Failed to send WebSocket message:', err);
    }
  }

  sendRequest(
    type: string,
    data: Record<string, unknown>,
    timeoutMs = 10_000,
  ): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        reject(new NotConnectedError());
        return;
      }

      const id = ++this.requestId;

      const timer = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(new Error(`Request ${type} timed out`));
      }, timeoutMs);

      this.pendingRequests.set(id, { resolve, reject, timer });

      this.sendRaw({
        type: 'REQUEST',
        request: {
          id,
          type,
          ...data,
        },
      });
    });
  }

  async startStreaming(rtmpUrl: string): Promise<void> {
    if (this.destroyed) throw new NotConnectedError();
    const redactedUrl = rtmpUrl.replace(/(\.\w{8})\w+$/, '$1...<redacted>');
    this.log.info(`Requesting camera to stream to ${redactedUrl}`);
    // Set before the answer: some cameras publish although the request times out
    const previous = this.pushUrl;
    this.pushUrl = rtmpUrl;
    try {
      await this.sendRequest('PUT_STREAMING', {
        streaming: {
          id: 'MOBILE',
          status: 'STARTED',
          rtmpUrl,
        },
      }, 20_000);
    } catch (err) {
      const rejected = err instanceof RequestRefusedError || err instanceof NotConnectedError;
      // Unless a local drop or sleep mode cleared it meanwhile
      if (rejected && this.pushUrl === rtmpUrl) this.pushUrl = previous;
      throw err;
    }
    this.emitStateChange({ isStreaming: true });
  }

  async stopStreaming(timeoutMs = 10_000): Promise<void> {
    const rtmpUrl = this.pushUrl;
    this.pushUrl = undefined;
    // A stop for a push the camera is not making is answered late and can end the next one
    if (rtmpUrl) {
      this.log.info('Requesting camera to stop streaming');
      try {
        await this.sendRequest('PUT_STREAMING', {
          streaming: {
            id: 'MOBILE',
            status: 'STOPPED',
            rtmpUrl,
          },
        }, timeoutMs);
      } catch {
        // Best effort. A cloud push may still be running, so the next stop has to name it again
        if (rtmpUrl.startsWith('rtmps://')) this.pushUrl ??= rtmpUrl;
      }
    }
    this.emitStateChange({ isStreaming: false });
  }

  /** Stops the push to this URL, and leaves any other push alone. */
  async stopPush(rtmpUrl: string): Promise<void> {
    if (this.pushUrl === rtmpUrl) await this.stopStreaming();
  }

  /** For when a push to this host has ended by itself. A cloud (rtmps) push outlives it. */
  forgetLocalPush(): void {
    if (!this.pushUrl?.startsWith('rtmps://')) this.pushUrl = undefined;
  }

  /** For a push to this host that is running: the camera resumes one by itself after sleep mode. */
  rememberLocalPush(rtmpUrl: string): void {
    this.pushUrl ??= rtmpUrl;
  }


  async setNightLight(on: boolean): Promise<void> {
    await this.sendRequest('PUT_CONTROL', {
      control: {
        nightLight: on ? 'LIGHT_ON' : 'LIGHT_OFF',
      },
    });
    this.emitStateChange({ nightLightOn: on });
  }

  async startPlayback(track?: string): Promise<void> {
    // Camera expects a Playback frame with sessionId + track { filename }.
    // Reverse engineered from a frame the iOS app emits when starting the
    // sound machine. Filename is the last-observed track on the camera, or
    // a known default (camera ships with several .wav files).
    const filename = track ?? this.pendingTrack ?? this.state.soundTrack ?? 'Birds.wav';
    this.pendingTrack = filename;
    try {
      await this.sendRequest('PUT_PLAYBACK', {
        playback: {
          status: 'STARTED',
          // Sentinel observed in capture: max uint64. Likely "session forever"
          // marker. protobufjs encodes Long; pass as a string to be explicit.
          sessionId: '18446744073709551615',
          track: { mode: 0, filename },
        },
      });
    } finally {
      if (this.pendingTrack === filename) this.pendingTrack = undefined;
    }
    this.emitStateChange({ soundPlaying: true, soundTrack: filename });
  }

  async stopPlayback(): Promise<void> {
    await this.sendRequest('PUT_PLAYBACK', {
      playback: { status: 'STOPPED' },
    });
    this.emitStateChange({ soundPlaying: false });
  }

  async setVolume(volume: number): Promise<void> {
    const v = Math.max(0, Math.min(100, Math.round(volume)));
    await this.sendRequest('PUT_SETTINGS', { settings: { volume: v } });
    this.emitStateChange({ volume: v });
  }

  async setNightLightBrightness(brightness: number): Promise<void> {
    const v = Math.max(0, Math.min(100, Math.round(brightness)));
    await this.sendRequest('PUT_SETTINGS', { settings: { nightLightBrightness: v } });
    this.emitStateChange({ nightLightBrightness: v });
  }

  async setNightVision(on: boolean): Promise<void> {
    // Three-state: NV_OFF=0, NV_AUTO=1, NV_ON=2. HomeKit Switch maps
    // On -> NV_ON (force IR on), Off -> NV_OFF (force IR off). Auto is
    // unreachable from HomeKit but remains settable in the Nanit app.
    await this.sendRequest('PUT_SETTINGS', {
      settings: { nightVision: on ? 'NV_ON' : 'NV_OFF' },
    });
    this.emitStateChange({ nightVision: on });
  }

  async setSleepMode(on: boolean): Promise<void> {
    await this.sendRequest('PUT_SETTINGS', { settings: { sleepMode: on } });
    this.emitStateChange({ sleepMode: on });
  }

  async setStatusLight(on: boolean): Promise<void> {
    await this.sendRequest('PUT_SETTINGS', { settings: { statusLightOn: on } });
    this.emitStateChange({ statusLightOn: on });
  }

  async setMicMute(on: boolean): Promise<void> {
    await this.sendRequest('PUT_SETTINGS', { settings: { micMuteOn: on } });
    this.emitStateChange({ micMuteOn: on });
  }

  disconnect(): void {
    if (this._isConnected && this.connectionMode === 'local') this.forgetLocalPush();
    this.stopKeepalive();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.uncheckedSocket?.destroy();
    this.uncheckedSocket = null;
    if (this.ws) {
      this.ws.removeAllListeners();
      // Closing a socket that is still connecting emits an error, fatal without a listener.
      this.ws.on('error', () => {});
      if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
        this.ws.close();
      }
      this.ws = null;
    }
    this._isConnected = false;
  }

  /** Stops our push while the connection is still open, then destroys the client. */
  async shutdown(): Promise<void> {
    // Nothing may reconnect or start a stream while the stop is on its way
    this.destroyed = true;
    this.connectId++;
    // Homebridge gives a child bridge about 5 s to exit
    if (this.pushUrl) await this.stopStreaming(2_000);
    this.destroy();
  }

  destroy(): void {
    this.destroyed = true;
    this.connectId++;
    this.disconnect();
    this.stateListeners.clear();
    this.motionListeners.clear();
  }
}
