/**
 * Dynamic platform: config validation, accessory restore/creation/removal. See docs/DESIGN.md §4–6.
 */

import type { API, Characteristic, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig, Service } from 'homebridge';

import { FireplaceAccessory } from './accessory.js';
import { validateFireplace, type FireplaceConfig } from './config.js';
import { PLATFORM_NAME, PLUGIN_NAME } from './settings.js';

/**
 * Seed for accessory UUIDs. Never change it: HomeKit identifies the accessory (room, scenes, automations) by this UUID.
 * It predates the package rename, which is why it differs from PLUGIN_NAME.
 */
const ACCESSORY_ID_SEED = 'homebridge-mertik-wifi';

interface AccessoryContext {
  /** What the accessory was last used for. Found by these, so that it survives a new address or a new name. */
  ip?: string;
  port?: number;
  name?: string;
  /** Kept for the controller, see ControllerMemory. */
  mayBeLit?: boolean;
  alert?: boolean;
  /** Child lock state, persisted with the cached accessory. */
  childLock?: boolean;
}

export class MertikWifiFireplacePlatform implements DynamicPlatformPlugin {
  readonly Service: typeof Service;
  readonly Characteristic: typeof Characteristic;

  private readonly cached = new Map<string, PlatformAccessory<AccessoryContext>>();
  private readonly fireplaces: FireplaceAccessory[] = [];

  constructor(
    readonly log: Logging,
    readonly config: PlatformConfig,
    readonly api: API,
  ) {
    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;

    api.on('didFinishLaunching', () => {
      try {
        this.setup();
      } catch (err) {
        this.log.error(`Could not start: ${String(err)}`);
      }
    });
    api.on('shutdown', () => {
      for (const f of this.fireplaces) {
        f.stop();
      }
    });
  }

  configureAccessory(accessory: PlatformAccessory): void {
    this.cached.set(accessory.UUID, accessory as PlatformAccessory<AccessoryContext>);
  }

  private setup(): void {
    const entries = Array.isArray(this.config?.fireplaces) ? (this.config.fireplaces as unknown[]) : [];
    const configs: FireplaceConfig[] = [];
    const seen = new Set<string>();
    let rejected = 0;
    if (this.config?.fireplaces !== undefined && !Array.isArray(this.config.fireplaces)) {
      rejected++;
      this.log.error('"fireplaces" in the config must be a list');
    } else if (!entries.length) {
      this.log.warn('No fireplaces configured – the plugin is not starting. Add a fireplace in the plugin settings.');
    }
    entries.forEach((raw, index) => {
      const { config, errors, warnings } = validateFireplace(raw);
      const label0 = typeof (raw as { name?: unknown })?.name === 'string' ? `"${(raw as { name: string }).name}"` : `#${index + 1}`;
      for (const w of warnings) {
        this.log.warn(`Fireplace ${label0}: ${w} – using the default instead`);
      }
      if (!config) {
        rejected++;
        const label = typeof (raw as { name?: unknown })?.name === 'string' ? `"${(raw as { name: string }).name}"` : `#${index + 1}`;
        this.log.error(`Fireplace ${label} skipped – invalid config: ${errors.join('; ')}`);
        return;
      }
      const key = `${config.ip}:${config.port}`;
      if (seen.has(key)) {
        rejected++;
        this.log.error(`Fireplace "${config.name}" skipped – ${key} is already configured`);
        return;
      }
      seen.add(key);
      configs.push(config);
    });

    const known = this.findAccessories(configs, rejected === 0);
    const keep = new Set([...known.values()].map((a) => a.UUID));
    for (const config of configs) {
      const cached = known.get(config);
      const accessory = cached ?? new this.api.platformAccessory<AccessoryContext>(config.name, this.newId(config));
      const isNew = !cached;
      keep.add(accessory.UUID);
      const { ip, port } = accessory.context;
      if (ip !== undefined && (ip !== config.ip || port !== config.port)) {
        this.log.info(`Fireplace "${config.name}" has a new address: ${config.ip}:${config.port} (was ${ip}:${port}). Its accessory is kept.`);
      }
      Object.assign(accessory.context, { ip: config.ip, port: config.port, name: config.name });
      const fireplace = new FireplaceAccessory(this, accessory, config, this.log);
      this.fireplaces.push(fireplace);
      if (isNew) {
        this.log.info(`Adding fireplace "${config.name}" (${config.ip}:${config.port})`);
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      } else {
        this.api.updatePlatformAccessories([accessory]);
      }
      fireplace.start();
    }

    const stale = [...this.cached.values()].filter((a) => !keep.has(a.UUID));
    if (stale.length && rejected > 0) {
      // A fireplace entry could not be used: keep its accessory (rooms, scenes, automations) until the config is fixed.
      this.log.warn(`Keeping ${stale.length} cached fireplace accessory(s) because a fireplace entry has errors; ` +
        'they do not respond until the config is fixed.');
      for (const accessory of stale) {
        this.disable(accessory);
      }
    } else if (stale.length) {
      for (const a of stale) {
        this.log.info(`Removing fireplace "${a.displayName}" (no longer in the config)`);
      }
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
    }
  }

  /**
   * The accessory of each fireplace from the last run: by name, or by address if the name is new. A module has no ID of its
   * own that the plugin could use, and a new accessory would lose its room, scenes and automations.
   */
  private findAccessories(configs: FireplaceConfig[], complete: boolean): Map<FireplaceConfig, PlatformAccessory<AccessoryContext>> {
    const free = new Set(this.cached.values());
    const found = new Map<FireplaceConfig, PlatformAccessory<AccessoryContext>>();
    const match = (same: (accessory: PlatformAccessory<AccessoryContext>, config: FireplaceConfig) => boolean) => {
      for (const config of configs.filter((c) => !found.has(c))) {
        const accessory = [...free].find((a) => same(a, config));
        if (accessory) {
          free.delete(accessory);
          found.set(config, accessory);
        }
      }
    };
    const sameAddress = ({ context }: PlatformAccessory<AccessoryContext>, { ip, port }: FireplaceConfig) => context.ip === ip && context.port === port;
    // The name before the address: with several fireplaces, one can get the old address of another.
    match((accessory, config) => accessory.context.name === config.name && sameAddress(accessory, config));
    match(({ context }, { name }) => context.name === name);
    match(sameAddress);
    match(({ context, displayName }, { name }) => context.name === undefined && displayName === name); // from before 1.0.4
    if (complete && free.size === 1 && configs.length - found.size === 1) {
      // The only one left on both sides: name and address were both changed. Not if an entry was rejected, as it may be that one's.
      match(() => true);
    }
    return found;
  }

  /** Normally from the address. An accessory that has moved to another address keeps its ID, so that one can be taken. */
  private newId({ ip, port }: FireplaceConfig): string {
    const seed = `${ACCESSORY_ID_SEED}:${ip}:${port}`;
    let id = this.api.hap.uuid.generate(seed);
    for (let n = 2; this.cached.has(id); n++) {
      id = this.api.hap.uuid.generate(`${seed}#${n}`);
    }
    return id;
  }

  /** Shows an accessory as not responding. Without handlers HomeKit would accept commands that go nowhere. */
  private disable(accessory: PlatformAccessory<AccessoryContext>): void {
    const { HapStatusError, HAPStatus } = this.api.hap;
    const fail = () => {
      throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    };
    const { AccessoryInformation } = this.Service;
    const { Name, ConfiguredName } = this.Characteristic;
    for (const service of accessory.services.filter((s) => s.UUID !== AccessoryInformation.UUID)) {
      for (const characteristic of service.characteristics.filter((c) => c.UUID !== Name.UUID && c.UUID !== ConfiguredName.UUID)) {
        characteristic.onGet(fail).onSet(fail);
      }
    }
  }
}
