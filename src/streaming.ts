import type {
  API,
  CameraController,
  CameraControllerOptions,
  CameraStreamingDelegate,
  HAP,
  Logging,
  PrepareStreamCallback,
  PrepareStreamRequest,
  PrepareStreamResponse,
  SnapshotRequest,
  SnapshotRequestCallback,
  StartStreamRequest,
  StreamingRequest,
  StreamRequestCallback,
  CameraRecordingOptions,
  CameraRecordingDelegate,
  Service,
} from 'homebridge';
import {
  APIEvent,
  AudioStreamingCodecType,
  AudioStreamingSamplerate,
  StreamRequestTypes,
} from 'homebridge';
import { execFile } from 'node:child_process';
import { createSocket, type Socket } from 'node:dgram';
import { pickPort } from 'pick-port';
import { FfmpegProcess, findFfmpeg, detectAacEncoder, captureSnapshot } from './utils.js';
import type { StreamResolver } from './stream/resolver.js';
import type { NanitWebSocketClient } from './nanit/websocket.js';
import type { NanitApiClient } from './nanit/api.js';
import type { NanitPlatformConfig } from './settings.js';

/** How old a kept picture may be and still pass for the current one. */
const SNAPSHOT_MAX_AGE_MS = 60_000;

interface SessionInfo {
  address: string;
  ipv6: boolean;
  videoPort: number;
  videoReturnPort: number;
  videoCryptoSuite: number;
  videoSRTP: Buffer;
  videoSSRC: number;
  audioPort: number;
  audioReturnPort: number;
  audioCryptoSuite: number;
  audioSRTP: Buffer;
  audioSSRC: number;
  /** Port HomeKit will send return audio (talk-back) to */
  talkbackPort: number;
}

interface ActiveSession {
  /** Where the camera sends this view's video: the local RTMP server or Nanit's cloud. */
  source: 'local' | 'cloud';
  mainProcess?: FfmpegProcess;
  returnProcess?: FfmpegProcess;
  timeout?: ReturnType<typeof setTimeout>;
  socket?: Socket;
  stopAudio?: () => void;
}

export class NanitStreamingDelegate implements CameraStreamingDelegate {
  readonly controller: CameraController;
  private readonly videoProcessor: string;
  private readonly pendingSessions = new Map<string, SessionInfo>();
  private readonly ongoingSessions = new Map<string, ActiveSession>();
  private cachedSnapshot: { data: Buffer; takenAt: number } | null = null;
  /** Sessions between the start request and the choice of their source. */
  private readonly startingSessions = new Set<string>();
  /** Dark placeholder shown while the camera is switched off; rendered once, lazily. */
  private cameraOffSnapshot: Promise<Buffer | null> | null = null;

  private readonly maxWidth: number;
  private readonly maxHeight: number;
  private readonly maxFPS: number;
  private readonly maxBitrate: number;
  private readonly enableAudio: boolean;
  private readonly debug: boolean;
  private readonly probeUs: number;
  private talkbackEnabled: boolean;

  /**
   * Set to a function that returns true while something else (the HKSV
   * prebuffer, the stream keep-alive) still needs the camera to keep
   * publishing after the last live-view session ends.
   */
  shouldKeepCameraStreaming: (() => boolean) | undefined;

  /**
   * True while a HomeKit live view runs on the cloud stream, or is still
   * choosing its source and may end up there.
   */
  get hasCloudOrStartingSessions(): boolean {
    return this.startingSessions.size > 0 || this.hasCloudSessions;
  }

  get hasCloudSessions(): boolean {
    for (const session of this.ongoingSessions.values()) {
      if (session.source === 'cloud') return true;
    }
    return false;
  }

  constructor(
    private readonly log: Logging,
    private readonly hap: HAP,
    private readonly api: API,
    private readonly cameraName: string,
    private readonly babyUid: string,
    private readonly streamResolver: StreamResolver,
    private readonly wsClient: NanitWebSocketClient,
    private readonly nanitApi: NanitApiClient,
    config: NanitPlatformConfig,
    recordingOptions?: { options: CameraRecordingOptions; delegate: CameraRecordingDelegate; motionService: Service },
  ) {
    this.videoProcessor = findFfmpeg();
    this.maxWidth = config.videoConfig?.maxWidth ?? 1280;
    this.maxHeight = config.videoConfig?.maxHeight ?? 720;
    this.maxFPS = config.videoConfig?.maxFPS ?? 30;
    this.maxBitrate = config.videoConfig?.maxBitrate ?? 2000;
    this.enableAudio = config.videoConfig?.audio ?? true;
    this.debug = config.videoConfig?.debug ?? false;
    // Minimum 100 ms: FFmpeg treats an analyzeduration of 0 as "use the default",
    // which is 5 s again (libavformat/demux.c, avformat_find_stream_info).
    this.probeUs = Math.max(100, config.videoConfig?.probeMs ?? 5000) * 1000;
    // Talk-back disabled by default. Camera firmware probed (Pro/Gen 2/3,
    // version 6.55.611) advertises only PLAY/DESCRIBE/SETUP/TEARDOWN on
    // RTSP — no ANNOUNCE method, so the existing RTSP-push path can never
    // succeed. Older Gen 1 cameras may still accept ANNOUNCE; that's why
    // it's an opt-in flag rather than a deletion.
    this.talkbackEnabled = config.enableTalkback ?? false;

    api.on(APIEvent.SHUTDOWN, () => {
      for (const sessionId of this.ongoingSessions.keys()) {
        this.stopStream(sessionId);
      }
    });

    // Camera switched off: tell HomeKit, and end any live view in progress.
    wsClient.onStateChange((state) => {
      if (state.sleepMode === undefined) return;
      this.publishCameraOff(state.sleepMode);
      if (state.sleepMode !== true || this.ongoingSessions.size === 0) return;
      this.log.info(`[${this.cameraName}] Camera switched off, ending live view`);
      for (const sessionId of [...this.ongoingSessions.keys()]) {
        this.controller.forceStopStreamingSession(sessionId);
        this.stopStream(sessionId);
      }
    });

    const options: CameraControllerOptions = {
      cameraStreamCount: 2,
      delegate: this,
      streamingOptions: {
        supportedCryptoSuites: [hap.SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80],
        video: {
          resolutions: [
            [320, 180, 30],
            [320, 240, 15],
            [320, 240, 30],
            [480, 270, 30],
            [480, 360, 30],
            [640, 360, 30],
            [640, 480, 30],
            [1280, 720, 30],
            [1280, 960, 30],
            [1920, 1080, 30],
          ],
          codec: {
            profiles: [hap.H264Profile.BASELINE, hap.H264Profile.MAIN, hap.H264Profile.HIGH],
            levels: [hap.H264Level.LEVEL3_1, hap.H264Level.LEVEL3_2, hap.H264Level.LEVEL4_0],
          },
        },
        audio: {
          twoWayAudio: this.enableAudio,
          codecs: [
            {
              type: AudioStreamingCodecType.AAC_ELD,
              samplerate: AudioStreamingSamplerate.KHZ_16,
            },
          ],
        },
      },
      ...(recordingOptions && {
        recording: {
          options: recordingOptions.options,
          delegate: recordingOptions.delegate,
        },
        sensors: {
          motion: recordingOptions.motionService,
        },
      }),
    };

    this.controller = new hap.CameraController(options);
  }

  /**
   * Reports the camera being switched off (Nanit "sleep mode") to HomeKit
   * through the Camera Operating Mode service's optional Manually Disabled
   * characteristic, which HomeKit defines for a physical privacy switch.
   * The Home app then shows the camera as "Off" and does not ask for a
   * stream or a snapshot; it also turns HKSV recording off and back on by
   * itself. Without this, the Home app re-sends a failed stream request
   * about 13 times per second for as long as the live view stays open.
   *
   * The service only exists when HKSV recording is configured, and the
   * characteristic's HAP format is bool. Homebridge persists its value in
   * the cached accessory, so it survives a restart; it is only sent on a
   * known camera state, never at construction.
   */
  private publishCameraOff(off: boolean): void {
    const operatingMode = this.controller.recordingManagement?.operatingModeService;
    if (!operatingMode) return;
    const characteristic = operatingMode.getCharacteristic(this.hap.Characteristic.ManuallyDisabled);
    // HAP-NodeJS keeps this boolean as 0 or 1
    if (Boolean(characteristic.value) === off) return;
    this.log.info(`[${this.cameraName}] Telling HomeKit the camera is ${off ? 'off' : 'on'}`);
    characteristic.updateValue(off);
  }

  async handleSnapshotRequest(request: SnapshotRequest, callback: SnapshotRequestCallback): Promise<void> {
    const width = request.width ?? this.maxWidth;
    const height = request.height ?? this.maxHeight;

    // Camera switched off: show a dark frame, as an older picture would look like now.
    if (await this.wsClient.confirmSleepMode()) {
      this.log.debug(`[${this.cameraName}] No snapshot: camera is in sleep mode`);
      const off = await this.getCameraOffSnapshot();
      if (off) {
        callback(undefined, off);
      } else {
        callback(new Error('Camera is in sleep mode'));
      }
      return;
    }

    // 1. Prefer a frame from the live local RTMP stream when one is publishing:
    //    it is current, and needs no round trip to Nanit's cloud.
    const localPlayUrl = this.streamResolver.getActiveLocalPlayUrl(this.babyUid);
    if (localPlayUrl) {
      this.log.debug(`[${this.cameraName}] Capturing snapshot from local stream`);
      try {
        const frame = await captureSnapshot(this.videoProcessor, localPlayUrl, width, height);
        if (frame && frame.length > 0) {
          this.cachedSnapshot = { data: frame, takenAt: Date.now() };
          callback(undefined, await this.snapshotForHomeKit(frame));
          return;
        }
      } catch (err) {
        this.log.warn(`[${this.cameraName}] Failed to capture snapshot from local stream:`, err);
      }
    }

    // 2. Fall back to the Nanit REST snapshot endpoint
    try {
      const snapshot = await this.nanitApi.getSnapshot(this.babyUid);
      if (snapshot && snapshot.length > 0) {
        this.cachedSnapshot = { data: snapshot, takenAt: Date.now() };
        callback(undefined, await this.snapshotForHomeKit(snapshot));
        return;
      }
    } catch (err) {
      this.log.warn(`[${this.cameraName}] Failed to fetch REST snapshot:`, err);
    }

    // 3. Return the last cached snapshot while it is recent enough to pass for the current one
    if (this.cachedSnapshot && Date.now() - this.cachedSnapshot.takenAt <= SNAPSHOT_MAX_AGE_MS) {
      this.log.debug(`[${this.cameraName}] Using cached snapshot`);
      callback(undefined, await this.snapshotForHomeKit(this.cachedSnapshot.data));
      return;
    }

    this.log.debug(`[${this.cameraName}] No snapshot available`);
    callback(new Error('No snapshot available'));
  }

  /**
   * The image to hand HomeKit for a snapshot that was fetched while the
   * camera was on: the image itself, or the dark frame when the camera was
   * switched off in the meantime. The real image stays cached either way.
   */
  private async snapshotForHomeKit(image: Buffer): Promise<Buffer> {
    if (!this.isCameraOff) return image;
    return (await this.getCameraOffSnapshot()) ?? image;
  }

  async prepareStream(request: PrepareStreamRequest, callback: PrepareStreamCallback): Promise<void> {
    const ipv6 = request.addressVersion === 'ipv6';
    const portOptions = { type: 'udp' as const, ip: ipv6 ? '::' : '0.0.0.0', reserveTimeout: 15 };

    const videoReturnPort = await pickPort(portOptions);
    const videoSSRC = this.hap.CameraController.generateSynchronisationSource();
    const audioReturnPort = await pickPort(portOptions);
    const audioSSRC = this.hap.CameraController.generateSynchronisationSource();

    const sessionInfo: SessionInfo = {
      address: request.targetAddress,
      ipv6,
      videoPort: request.video.port,
      videoReturnPort,
      videoCryptoSuite: request.video.srtpCryptoSuite,
      videoSRTP: Buffer.concat([request.video.srtp_key, request.video.srtp_salt]),
      videoSSRC,
      audioPort: request.audio.port,
      audioReturnPort,
      audioCryptoSuite: request.audio.srtpCryptoSuite,
      audioSRTP: Buffer.concat([request.audio.srtp_key, request.audio.srtp_salt]),
      audioSSRC,
      talkbackPort: audioReturnPort,
    };

    const response: PrepareStreamResponse = {
      video: {
        port: videoReturnPort,
        ssrc: videoSSRC,
        srtp_key: request.video.srtp_key,
        srtp_salt: request.video.srtp_salt,
      },
      audio: {
        port: audioReturnPort,
        ssrc: audioSSRC,
        srtp_key: request.audio.srtp_key,
        srtp_salt: request.audio.srtp_salt,
      },
    };

    this.pendingSessions.set(request.sessionID, sessionInfo);
    callback(undefined, response);
  }

  handleStreamRequest(request: StreamingRequest, callback: StreamRequestCallback): void {
    switch (request.type) {
      case StreamRequestTypes.START:
        this.startStream(request, callback);
        break;
      case StreamRequestTypes.RECONFIGURE:
        this.log.debug(`[${this.cameraName}] Reconfigure request (ignored)`);
        callback();
        break;
      case StreamRequestTypes.STOP:
        this.stopStream(request.sessionID);
        callback();
        break;
    }
  }

  private async startStream(request: StartStreamRequest, callback: StreamRequestCallback): Promise<void> {
    const sessionInfo = this.pendingSessions.get(request.sessionID);
    if (!sessionInfo) {
      this.log.error(`[${this.cameraName}] No session info found`);
      callback(new Error('No session info'));
      return;
    }

    this.startingSessions.add(request.sessionID);
    if (await this.wsClient.confirmSleepMode()) {
      this.log.info(`[${this.cameraName}] No live view: camera is in sleep mode`);
      this.startingSessions.delete(request.sessionID);
      this.pendingSessions.delete(request.sessionID);
      callback(new Error('Camera is in sleep mode'));
      return;
    }

    let streamInfo;
    try {
      streamInfo = await this.streamResolver.getStreamSource(this.babyUid, this.wsClient);
    } catch (err) {
      this.startingSessions.delete(request.sessionID);
      this.log.error(`[${this.cameraName}] Failed to get stream source:`, err);
      callback(err as Error);
      return;
    }

    // The camera may have been switched off while the stream was negotiated.
    // The session is not in ongoingSessions yet, so the state listener could
    // not end it; fail the start here instead of launching FFmpeg, and send
    // the camera a stop for the stream just negotiated, unless another live
    // view or the prebuffer still needs it (stopStream() decides that).
    if (this.isCameraOff) {
      this.log.debug(`[${this.cameraName}] Camera switched off while the live view was being prepared`);
      this.startingSessions.delete(request.sessionID);
      this.pendingSessions.delete(request.sessionID);
      this.stopStream(request.sessionID);
      callback(new Error('Camera is in sleep mode'));
      return;
    }

    const vcodec = 'libx264';
    const mtu = 1316;

    const width = Math.min(request.video.width, this.maxWidth);
    const height = Math.min(request.video.height, this.maxHeight);
    const fps = Math.min(request.video.fps, this.maxFPS);
    const videoBitrate = Math.min(request.video.max_bit_rate, this.maxBitrate);

    this.log.info(`[${this.cameraName}] Starting ${streamInfo.type} stream: ${width}x${height}@${fps}fps ${videoBitrate}kbps`);

    const isRtmp = streamInfo.url.startsWith('rtmp');

    const ffmpegArgs: string[] = [
      '-hide_banner',
      '-loglevel', `level${this.debug ? '+verbose' : '+warning'}`,
    ];

    if (isRtmp) {
      // analyzeduration is measured in stream time, not wall-clock time. When
      // the stream is already warm, the RTMP server's GOP cache delivers the
      // last few seconds instantly, so a short probe finishes almost at once.
      ffmpegArgs.push(
        '-analyzeduration', `${this.probeUs}`,
        '-probesize', '5000000',
        '-rw_timeout', '10000000',
      );
    }

    ffmpegArgs.push(
      '-i', streamInfo.url,
      '-map', '0:v:0',
      '-codec:v', vcodec,
      '-pix_fmt', 'yuv420p',
      '-color_range', 'mpeg',
      '-preset', 'ultrafast',
      '-tune', 'zerolatency',
      '-r', `${fps}`,
      '-vf', `scale=${width}:${height}`,
      '-b:v', `${videoBitrate}k`,
      '-bufsize', `${videoBitrate * 2}k`,
      '-maxrate', `${videoBitrate}k`,
      '-payload_type', `${request.video.pt}`,
      '-ssrc', `${sessionInfo.videoSSRC}`,
      '-f', 'rtp',
      '-srtp_out_suite', 'AES_CM_128_HMAC_SHA1_80',
      '-srtp_out_params', sessionInfo.videoSRTP.toString('base64'),
      `srtp://${sessionInfo.address}:${sessionInfo.videoPort}?rtcpport=${sessionInfo.videoPort}&pkt_size=${mtu}`,
    );

    if (this.enableAudio) {
      let aacEncoder;
      try {
        aacEncoder = detectAacEncoder(this.videoProcessor, this.log);
      } catch (err) {
        this.log.error(`[${this.cameraName}] Live view starts without audio:`, err);
      }
      if (aacEncoder) ffmpegArgs.push(
        '-map', '0:a:0?',
        '-codec:a', aacEncoder.codec,
        ...aacEncoder.profileArgs,
        '-flags', '+global_header',
        '-ar', `${request.audio.sample_rate}k`,
        '-b:a', `${request.audio.max_bit_rate}k`,
        '-ac', `${request.audio.channel}`,
        '-payload_type', `${request.audio.pt}`,
        '-ssrc', `${sessionInfo.audioSSRC}`,
        '-f', 'rtp',
        '-srtp_out_suite', 'AES_CM_128_HMAC_SHA1_80',
        '-srtp_out_params', sessionInfo.audioSRTP.toString('base64'),
        `srtp://${sessionInfo.address}:${sessionInfo.audioPort}?rtcpport=${sessionInfo.audioPort}&pkt_size=188`,
      );
    }

    ffmpegArgs.push('-progress', 'pipe:1');

    const activeSession: ActiveSession = { source: streamInfo.type };

    // RTCP feedback socket for stream health monitoring
    activeSession.socket = createSocket(sessionInfo.ipv6 ? 'udp6' : 'udp4');
    activeSession.socket.on('error', (err) => {
      this.log.error(`[${this.cameraName}] Socket error: ${err.message}`);
      this.stopStream(request.sessionID);
    });
    activeSession.socket.on('message', () => {
      if (activeSession.timeout) clearTimeout(activeSession.timeout);
      activeSession.timeout = setTimeout(() => {
        this.log.info(`[${this.cameraName}] Stream inactive, stopping`);
        this.controller.forceStopStreamingSession(request.sessionID);
        this.stopStream(request.sessionID);
      }, 30_000);
    });
    activeSession.socket.bind(sessionInfo.videoReturnPort);

    activeSession.timeout = setTimeout(() => {
      this.log.info(`[${this.cameraName}] Stream timeout, stopping`);
      this.controller.forceStopStreamingSession(request.sessionID);
      this.stopStream(request.sessionID);
    }, 30_000);

    const mainProcess = new FfmpegProcess(this.log, this.cameraName, this.videoProcessor, this.debug);
    mainProcess.start(ffmpegArgs, () => {
      // Stream ended
    });
    activeSession.mainProcess = mainProcess;

    // Two-way audio (return channel)
    if (this.enableAudio) {
      this.setupReturnAudio(request, sessionInfo, activeSession);
    }

    this.ongoingSessions.set(request.sessionID, activeSession);
    this.startingSessions.delete(request.sessionID);
    this.pendingSessions.delete(request.sessionID);
    callback();
  }

  private setupReturnAudio(
    request: StartStreamRequest,
    sessionInfo: SessionInfo,
    activeSession: ActiveSession,
  ): void {
    if (!this.talkbackEnabled) {
      this.log.debug(`[${this.cameraName}] Talk-back disabled after previous RTSP failure`);
      return;
    }

    const sampleRate = request.audio.sample_rate * 1000;

    this.log.info(
      `[${this.cameraName}] Talk-back audio params: codec=${request.audio.codec}` +
      ` pt=${request.audio.pt} sr=${sampleRate} ch=${request.audio.channel}` +
      ` bitrate=${request.audio.max_bit_rate}k cryptoSuite=${sessionInfo.audioCryptoSuite}` +
      ` srtpKey=${sessionInfo.audioSRTP.toString('base64').slice(0, 8)}...` +
      ` talkbackPort=${sessionInfo.talkbackPort}`,
    );

    // Prefer explicitly configured local IP, fall back to the IP the camera
    // is currently publishing from (auto-detected from the RTMP session).
    const cameraLocalIp =
      this.wsClient.cameraLocalIp ??
      this.streamResolver.getCameraPublisherIp(this.babyUid) ??
      undefined;

    if (!cameraLocalIp) {
      this.log.warn(
        `[${this.cameraName}] Camera local IP not known — talk-back audio requires local streaming. ` +
        'Set "localIp" for this camera in the plugin config or use local/auto stream mode.',
      );
      return;
    }

    this.startTalkbackPipeline(request, sessionInfo, activeSession, sampleRate, cameraLocalIp);
  }

  private startTalkbackPipeline(
    request: StartStreamRequest,
    sessionInfo: SessionInfo,
    activeSession: ActiveSession,
    sampleRate: number,
    cameraLocalIp: string,
  ): void {
    this.log.info(`[${this.cameraName}] Starting talk-back pipeline (HomeKit mic → camera RTSP)`);

    // FFmpeg pipeline:
    //  Input  : SRTP/RTP from HomeKit (AAC-ELD) on audioReturnPort, described via SDP on stdin
    //  Output : PCM audio announced to the camera's RTSP back-channel on port 554
    //
    // The camera exposes an RTSP server on port 554. For talk-back we use RTSP ANNOUNCE
    // (ffmpeg -f rtsp with rtsp_flags=+listen disabled, using the default output mode)
    // to push audio to rtsp://<camera-ip>:554/talk.
    //
    // config=F8F0212C00BC00 is the AudioSpecificConfig for AAC-ELD 16kHz mono.
    const ipVer = sessionInfo.ipv6 ? 'IP6' : 'IP4';
    const aacEldConfig = 'F8F0212C00BC00';
    const rtspTalkUrl = `rtsp://${cameraLocalIp}:554/talk`;

    const returnFfmpegArgs: string[] = [
      '-hide_banner',
      '-loglevel', `level${this.debug ? '+verbose' : '+warning'}`,
      '-protocol_whitelist', 'pipe,file,crypto,udp,rtp,srtp,tcp,rtsp',
      '-c:a', 'libfdk_aac',
      '-f', 'sdp',
      '-i', 'pipe:0',
      '-map', '0:a:0',
      '-codec:a', 'pcm_s16le',
      '-ar', `${sampleRate}`,
      '-ac', '1',
      '-f', 'rtsp',
      '-rtsp_transport', 'tcp',
      rtspTalkUrl,
    ];

    const returnProcess = new FfmpegProcess(
      this.log, `${this.cameraName}/talkback`, this.videoProcessor, this.debug,
    );
    const proc = returnProcess.start(returnFfmpegArgs, (code) => {
      if (code !== 0 && code !== null) {
        this.talkbackEnabled = false;
        this.log.warn(
          `[${this.cameraName}] Talk-back pipeline exited (code ${code}). ` +
          `Camera at ${cameraLocalIp} may not support RTSP ANNOUNCE on port 554. ` +
          'Disabling talk-back for this process.',
        );
      } else {
        this.log.debug(`[${this.cameraName}] Talk-back FFmpeg exited with code ${code}`);
      }
    });
    activeSession.returnProcess = returnProcess;

    const sdp = [
      'v=0',
      `o=- 0 0 IN ${ipVer} ${sessionInfo.address}`,
      's=Nanit Talk-Back',
      `c=IN ${ipVer} ${sessionInfo.address}`,
      't=0 0',
      `m=audio ${sessionInfo.talkbackPort} RTP/SAVP ${request.audio.pt}`,
      `b=AS:${request.audio.max_bit_rate}`,
      `a=rtpmap:${request.audio.pt} MPEG4-GENERIC/${sampleRate}/1`,
      `a=fmtp:${request.audio.pt} profile-level-id=1;mode=AAC-hbr;sizelength=13;indexlength=3;indexdeltalength=3;config=${aacEldConfig}`,
      `a=crypto:1 AES_CM_128_HMAC_SHA1_80 inline:${sessionInfo.audioSRTP.toString('base64')}`,
      '',
    ].join('\r\n');

    if (proc.stdin) {
      this.log.debug(`[${this.cameraName}] Talk-back SDP:\n${sdp}`);
      this.log.debug(`[${this.cameraName}] Talk-back RTSP target: ${rtspTalkUrl}`);
      proc.stdin.write(sdp);
      proc.stdin.end();
    }

    activeSession.stopAudio = () => {
      returnProcess.stop();
    };
  }

  /** True while the camera is switched off (Nanit "sleep mode"). */
  private get isCameraOff(): boolean {
    return this.wsClient.currentState.sleepMode === true;
  }

  private getCameraOffSnapshot(): Promise<Buffer | null> {
    if (!this.cameraOffSnapshot) {
      this.cameraOffSnapshot = new Promise<Buffer | null>((resolve) => {
        execFile(
          this.videoProcessor,
          [
            '-hide_banner', '-loglevel', 'error',
            '-f', 'lavfi', '-i', `color=c=0x101012:s=${this.maxWidth}x${this.maxHeight}`,
            '-frames:v', '1', '-f', 'image2', '-c:v', 'mjpeg', 'pipe:1',
          ],
          { encoding: 'buffer', timeout: 5_000 },
          (err, stdout) => {
            if (err || stdout.length === 0) {
              this.log.warn(`[${this.cameraName}] Could not render camera-off snapshot:`, err);
              this.cameraOffSnapshot = null; // retry next time
              resolve(null);
              return;
            }
            resolve(stdout);
          },
        );
      });
    }
    return this.cameraOffSnapshot;
  }

  private stopStream(sessionId: string): void {
    const session = this.ongoingSessions.get(sessionId);
    if (session) {
      if (session.timeout) clearTimeout(session.timeout);
      try { session.socket?.close(); } catch { /* ignore */ }
      try { session.mainProcess?.stop(); } catch { /* ignore */ }
      try { session.returnProcess?.stop(); } catch { /* ignore */ }
      try { session.stopAudio?.(); } catch { /* ignore */ }
    }
    this.ongoingSessions.delete(sessionId);

    if (this.ongoingSessions.size === 0) {
      if (this.shouldKeepCameraStreaming?.()) {
        this.log.debug(`[${this.cameraName}] Not stopping camera stream — prebuffer or keep-alive still needs it`);
      } else {
        this.streamResolver.stopStream(this.wsClient).catch(() => {
          // Best effort
        });
      }
    }

    this.log.info(`[${this.cameraName}] Stream stopped`);
  }
}
