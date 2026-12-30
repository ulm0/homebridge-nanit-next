import type {
  API,
  Characteristic,
  DynamicPlatformPlugin,
  Logging,
  PlatformAccessory,
  PlatformConfig,
  Service,
} from 'homebridge';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { PLATFORM_NAME, PLUGIN_NAME } from './settings.js';
import type { NanitPlatformConfig, StreamMode } from './settings.js';
import { AuthManager } from './nanit/auth.js';
import { NanitApiClient } from './nanit/api.js';
import { NanitWebSocketClient } from './nanit/websocket.js';
import { StreamResolver } from './stream/resolver.js';
import { NanitCameraAccessory } from './accessory.js';
import { loadProto } from './nanit/protobuf/index.js';
import type { Baby, CameraInfo } from './nanit/types.js';

/** Waits between tries to sign in and read the camera list at start; the last one repeats. */
const START_RETRY_DELAYS_MS = [10_000, 30_000, 60_000, 120_000, 300_000];

export class NanitPlatform implements DynamicPlatformPlugin {
  public readonly Service: typeof Service;
  public readonly Characteristic: typeof Characteristic;

  private readonly accessories = new Map<string, PlatformAccessory>();
  private readonly cameraAccessories: NanitCameraAccessory[] = [];
  private readonly discoveredUUIDs: string[] = [];

  private readonly auth: AuthManager;
  private readonly nanitApi: NanitApiClient;
  private readonly streamResolver: StreamResolver;
  private readonly wsClients = new Map<string, NanitWebSocketClient>();
  private readonly wsClientsByBabyUid = new Map<string, NanitWebSocketClient>();
  private readonly pluginConfig: NanitPlatformConfig;
  private readonly discoveredCameraIpsPath: string;
  private discoveredCameraIps: Record<string, string> = {};
  private startRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private shuttingDown = false;
  private readonly certificatesPath: string;
  private certificates: Record<string, string> = {};
  private certificatesUnreadable = false;

  constructor(
    public readonly log: Logging,
    config: PlatformConfig,
    public readonly api: API,
  ) {
    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;
    this.pluginConfig = config as unknown as NanitPlatformConfig;

    this.auth = new AuthManager(log, api.user.storagePath());
    this.nanitApi = new NanitApiClient(log, this.auth);
    this.discoveredCameraIpsPath = join(api.user.storagePath(), 'nanit-cameras.json');
    this.certificatesPath = join(api.user.storagePath(), 'nanit-certificates.json');

    const streamMode: StreamMode = this.pluginConfig.streamMode ?? 'auto';
    this.streamResolver = new StreamResolver(
      log,
      this.nanitApi,
      streamMode,
      (babyUid, ip) => {
        this.onCameraIpDiscovered(babyUid, ip).catch(err => {
          this.log.debug('Failed to persist discovered camera IP:', err);
        });
      },
      this.pluginConfig.rtmpListenPort,
      this.pluginConfig.localAddress,
    );

    this.log.info('Nanit platform initialized');

    this.api.on('didFinishLaunching', () => {
      this.discoverDevices().catch((err) => {
        this.log.error('Failed to discover Nanit cameras:', err);
      });
    });

    this.api.on('shutdown', () => {
      this.shuttingDown = true;
      if (this.startRetryTimer) clearTimeout(this.startRetryTimer);
      for (const cam of this.cameraAccessories) {
        cam.destroy();
      }
      const closed = Array.from(this.wsClients.values(), ws => ws.shutdown());
      // After the stops: a push must still be running when its stop arrives
      void Promise.all(closed).then(() => this.streamResolver.shutdown());
    });
  }

  configureAccessory(accessory: PlatformAccessory): void {
    this.log.info('Loading cached accessory:', accessory.displayName);
    this.accessories.set(accessory.UUID, accessory);
  }

  private async discoverDevices(): Promise<void> {
    await this.loadDiscoveredCameraIps();
    this.loadCertificates();

    this.log.info('Nanit: starting device discovery...');

    try {
      await loadProto();
    } catch (err) {
      this.log.error('Nanit: failed to load protobuf schema:', err);
      return;
    }
    this.log.info('Nanit: protobuf schema loaded');

    const refreshToken = this.pluginConfig.auth?.refreshToken;
    this.log.info(`Nanit: initializing auth (refreshToken in config: ${refreshToken ? 'yes' : 'no'})`);
    await this.auth.initialize(refreshToken);

    if (!this.auth.refreshToken) {
      this.log.error(
        'Nanit: no credentials found. Authenticate via the plugin settings UI or add a refreshToken to the config.',
      );
      return;
    }

    const babies = await this.signInAndListCameras();
    if (!babies || this.shuttingDown) return;

    if (babies.length === 0) {
      this.log.warn('Nanit: no babies/cameras found in your account');
      return;
    }

    this.log.info(`Nanit: found ${babies.length} camera(s)`);

    // Before the RTMP server listens, so nothing can publish ahead of the configured addresses.
    for (const { babyUid, localIp } of this.pluginConfig.cameras ?? []) {
      if (!localIp) continue;
      this.streamResolver.addAllowedCameraIp(localIp);
      if (babyUid) this.streamResolver.pinCameraIp(babyUid, localIp);
    }

    await this.streamResolver.initialize();

    const unmatchedConfigs = new Set(
      (this.pluginConfig.cameras ?? []).filter(c => !c.babyUid),
    );

    for (const baby of babies) {
      let cameraConfig = this.pluginConfig.cameras?.find(c => c.babyUid === baby.uid);

      if (!cameraConfig && unmatchedConfigs.size > 0) {
        // Try matching by persisted IP: if a config entry has a localIp that
        // matches what we previously discovered for this baby, bind them.
        const persistedIp = this.discoveredCameraIps[baby.uid];
        if (persistedIp) {
          for (const candidate of unmatchedConfigs) {
            if (candidate.localIp === persistedIp) {
              cameraConfig = candidate;
              unmatchedConfigs.delete(candidate);
              break;
            }
          }
        }

        // Last resort: if there's exactly one unmatched config entry, use it.
        if (!cameraConfig && unmatchedConfigs.size === 1) {
          cameraConfig = [...unmatchedConfigs][0];
          unmatchedConfigs.delete(cameraConfig);
        }

        if (cameraConfig) {
          this.log.info(
            `Auto-associated camera config (localIp=${cameraConfig.localIp ?? 'none'}) `
            + `with baby "${baby.name ?? baby.uid}" (babyUid: ${baby.uid}). `
            + 'Set babyUid in config to make this explicit.',
          );
        }
      }

      const displayName = cameraConfig?.name ?? baby.name ?? `Nanit ${baby.uid.slice(0, 6)}`;
      let localIp = cameraConfig?.localIp ?? this.discoveredCameraIps[baby.uid];

      if (!localIp) {
        const hints = await this.nanitApi.getCameraLocalIpHints(baby.camera_uid);
        if (hints.length > 0) {
          localIp = hints[0];
          this.log.info(`Cloud provided local IP hint for ${displayName}: ${localIp}`);
          await this.onCameraIpDiscovered(baby.uid, localIp);
        }
      } else {
        this.log.debug(`Using persisted/configured local IP for ${displayName}: ${localIp}`);
      }

      const cameraInfo: CameraInfo = {
        babyUid: baby.uid,
        cameraUid: baby.camera_uid,
        babyName: displayName,
        localIp,
      };

      if (localIp) {
        this.streamResolver.addAllowedCameraIp(localIp);
      }
      if (cameraConfig?.localIp) {
        this.streamResolver.pinCameraIp(baby.uid, cameraConfig.localIp);
      }

      const uuid = this.api.hap.uuid.generate(baby.camera_uid);
      this.discoveredUUIDs.push(uuid);

      const wsClient = new NanitWebSocketClient(
        this.log,
        this.auth,
        this.nanitApi,
        baby.camera_uid,
        localIp,
        this.pluginConfig.debug?.probe ?? false,
        {
          // Matches no certificate, so that a damaged file does not make every device trusted again
          fingerprint: this.certificatesUnreadable ? 'unreadable' : this.certificates[baby.camera_uid],
          save: (fingerprint) => this.saveCertificate(baby.camera_uid, fingerprint),
        },
      );
      this.wsClients.set(baby.camera_uid, wsClient);
      this.wsClientsByBabyUid.set(baby.uid, wsClient);

      const streamMode = this.pluginConfig.streamMode ?? 'auto';
      // In local mode too, a stale camera address must not cut off control: the video stays local.
      (streamMode === 'cloud' ? wsClient.connect('cloud') : wsClient.connectAuto())
        .catch(err => this.log.error(`WebSocket connect failed for ${displayName}:`, err));

      const existingAccessory = this.accessories.get(uuid);

      if (existingAccessory) {
        this.log.info('Restoring cached accessory:', existingAccessory.displayName);
        existingAccessory.context.cameraInfo = cameraInfo;
        this.cameraAccessories.push(new NanitCameraAccessory(
          this, existingAccessory, this.log, cameraInfo,
          wsClient, this.nanitApi, this.streamResolver, this.pluginConfig, cameraConfig,
        ));
      } else {
        this.log.info('Adding new accessory:', displayName);
        const accessory = new this.api.platformAccessory(displayName, uuid);
        accessory.category = this.api.hap.Categories.CAMERA;
        accessory.context.cameraInfo = cameraInfo;

        this.cameraAccessories.push(new NanitCameraAccessory(
          this, accessory, this.log, cameraInfo,
          wsClient, this.nanitApi, this.streamResolver, this.pluginConfig, cameraConfig,
        ));

        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      }
    }

    for (const { babyUid, localIp } of unmatchedConfigs) {
      if (babyUid || !localIp) continue;
      this.log.warn(
        `Camera config with localIp ${localIp} matches no camera. `
        + `Set its babyUid to one of: ${babies.map(b => b.uid).join(', ')}`,
      );
    }

    for (const [uuid, accessory] of this.accessories) {
      if (!this.discoveredUUIDs.includes(uuid)) {
        this.log.info('Removing stale accessory:', accessory.displayName);
        this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      }
    }
  }

  /**
   * Signs in and reads the camera list, trying again until Nanit answers: until then Home shows the
   * stored values of the accessory as if they were current. Returns null when trying again cannot help.
   */
  private async signInAndListCameras(): Promise<Baby[] | null> {
    for (let attempt = 0; !this.shuttingDown; attempt++) {
      try {
        this.log.info('Nanit: authenticating...');
        await this.auth.ensureValidToken();
        this.log.info('Nanit: authenticated successfully');

        this.log.info('Nanit: fetching babies/cameras...');
        return await this.nanitApi.getBabies();
      } catch (err) {
        if (this.shuttingDown) break;
        // The sign-in is dropped when Nanit says that it has expired
        if (!this.auth.refreshToken) {
          this.log.error('Nanit: the sign-in has expired. Sign in again in the plugin settings, then restart the plugin.');
          return null;
        }
        const delayMs = START_RETRY_DELAYS_MS[Math.min(attempt, START_RETRY_DELAYS_MS.length - 1)];
        this.log.warn(`Nanit: could not sign in or read the camera list, trying again in ${delayMs / 1000}s:`, err);
        await new Promise<void>((resolve) => {
          this.startRetryTimer = setTimeout(resolve, delayMs);
        });
      }
    }
    return null;
  }

  private async loadDiscoveredCameraIps(): Promise<void> {
    try {
      const data = await readFile(this.discoveredCameraIpsPath, 'utf-8');
      const parsed = JSON.parse(data) as Record<string, string>;
      this.discoveredCameraIps = parsed ?? {};
      const count = Object.keys(this.discoveredCameraIps).length;
      if (count > 0) {
        this.log.info(`Loaded ${count} persisted camera local IP mapping(s)`);
      }
    } catch {
      this.discoveredCameraIps = {};
    }
  }

  private loadCertificates(): void {
    try {
      const parsed = JSON.parse(readFileSync(this.certificatesPath, 'utf-8'));
      if (!parsed || typeof parsed !== 'object') throw new Error('Not a JSON object');
      this.certificates = parsed;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      this.certificatesUnreadable = true;
      this.log.warn(
        'Could not read nanit-certificates.json, so cameras are controlled through the cloud. Correct the file '
        + '(no comma after the last line), or delete it to remember all cameras anew, and restart Homebridge:',
        err,
      );
    }
  }

  private saveCertificate(cameraUid: string, fingerprint: string): void {
    this.certificates[cameraUid] = fingerprint;
    try {
      // Synchronous, so that two cameras connecting at once cannot mix their writes
      mkdirSync(this.api.user.storagePath(), { recursive: true });
      writeFileSync(this.certificatesPath, JSON.stringify(this.certificates, null, 2), { mode: 0o600 });
    } catch (err) {
      this.log.warn('Could not save the camera certificate, it is remembered only until the next restart:', err);
    }
  }

  private async saveDiscoveredCameraIps(): Promise<void> {
    await mkdir(this.api.user.storagePath(), { recursive: true });
    await writeFile(this.discoveredCameraIpsPath, JSON.stringify(this.discoveredCameraIps, null, 2), {
      encoding: 'utf-8',
      mode: 0o600,
    });
  }

  private async onCameraIpDiscovered(babyUid: string, ip: string): Promise<void> {
    const prev = this.discoveredCameraIps[babyUid];
    if (prev === ip) return;

    this.discoveredCameraIps[babyUid] = ip;
    this.streamResolver.addAllowedCameraIp(ip);
    await this.saveDiscoveredCameraIps();

    this.log.info(`Discovered camera local IP for ${babyUid}: ${ip}`);

    const wsClient = this.wsClientsByBabyUid.get(babyUid);
    const streamMode: StreamMode = this.pluginConfig.streamMode ?? 'auto';
    if (wsClient) {
      wsClient.setCameraLocalIp(ip);
      // In auto mode, prefer switching to local WS once the camera IP is known.
      if (streamMode === 'auto') {
        wsClient.connectAuto().catch(err => {
          this.log.debug('Failed to re-negotiate local WebSocket after IP discovery:', err);
        });
      }
    }
  }
}
