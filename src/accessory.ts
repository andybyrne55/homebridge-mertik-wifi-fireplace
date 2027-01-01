/**
 * HomeKit services <-> FireplaceController. See docs/DESIGN.md §5.
 *
 * Never a Lightbulb: "turn on all the lights" must not ignite a gas fire.
 */

import type { Characteristic, CharacteristicValue, PlatformAccessory, Service, WithUUID } from 'homebridge';

import type { FireplaceConfig } from './config.js';
import { Connection } from './connection.js';
import { clampTarget, FireplaceController, TARGET_MAX, TARGET_MIN, type ControllerMemory, type FireplaceView } from './controller.js';
import { FireplaceLogger, type LogSink } from './logger.js';
import type { MertikWifiFireplacePlatform } from './platform.js';
import { percentToByte } from './protocol/flame.js';
import { PLUGIN_VERSION } from './settings.js';

type CharacteristicType = WithUUID<new () => Characteristic>;

/** How long HomeKit waits to hear whether a command worked. Homebridge warns about a plugin that needs more than 3 seconds. */
const ANSWER_MS = 2_800;

export class FireplaceAccessory {
  readonly controller: FireplaceController;
  private readonly connection: Connection;
  private readonly log: FireplaceLogger;
  private readonly main: Service;
  private readonly boostService?: Service;
  private readonly alertService?: Service;
  private readonly leftOnService?: Service;
  private readonly lockService?: Service;
  private lastReachable?: boolean;

  constructor(
    private readonly platform: MertikWifiFireplacePlatform,
    private readonly accessory: PlatformAccessory,
    private readonly config: FireplaceConfig,
    sink: LogSink,
  ) {
    const { Service: S, Characteristic: C } = platform;
    this.log = new FireplaceLogger(sink, config.name, config.debug);
    const pollMs = config.pollInterval * 1000;
    // One missed reply (10 s timeout) plus a poll gap must never look like an outage.
    this.connection = new Connection(config.ip, config.port, this.log, {
      pollIntervalMs: pollMs,
      reachableWindowMs: Math.max(60_000, 2 * pollMs + 15_000),
      healthyWindowMs: Math.max(30_000, pollMs + 15_000),
    });
    this.controller = new FireplaceController(this.connection, this.log, {
      commandRetries: config.commandRetries,
      igniteLevel: config.igniteLevel,
      restoreFlameAfterBoost: config.restoreFlameAfterBoost,
      shutOffAfterConnectionLoss: config.shutOffAfterConnectionLoss,
      connectionLossMinutes: config.connectionLossMinutes,
      leftOnAlertMs: config.leftOnAlertHours * 3_600_000,
      leftOnSwitchOff: config.leftOnSwitchOff,
    }, { reigniteLockoutMs: config.reigniteWait * 1000 }, accessory.context as ControllerMemory);
    this.controller.on('memory', (memory: ControllerMemory) => {
      Object.assign(accessory.context, memory);
      platform.api.updatePlatformAccessories([accessory]);
    });

    accessory.getService(S.AccessoryInformation)!
      .setCharacteristic(C.Manufacturer, 'Mertik Maxitrol')
      .setCharacteristic(C.Model, 'WiFi fireplace module')
      .setCharacteristic(C.SerialNumber, `${config.ip}:${config.port}`)
      .setCharacteristic(C.FirmwareRevision, PLUGIN_VERSION.split('-')[0]);

    // ---- main service (heater or fan); remove the other type if the tile type changed
    const heater = config.tileType === 'heater';
    const stale = accessory.getService(heater ? S.Fanv2 : S.HeaterCooler);
    if (stale) {
      accessory.removeService(stale);
    }
    const legacyLight = accessory.getService(S.Lightbulb);
    if (legacyLight) {
      accessory.removeService(legacyLight);
    }
    this.main = accessory.getService(heater ? S.HeaterCooler : S.Fanv2) ?? accessory.addService(heater ? S.HeaterCooler : S.Fanv2, config.name);
    this.main.setCharacteristic(C.Name, config.name);

    this.main.getCharacteristic(C.Active)
      .onGet(() => this.read((v) => (v.power === 'off' ? C.Active.INACTIVE : C.Active.ACTIVE)))
      .onSet((value) => this.write('Active', () => {
        this.checkLock(value === C.Active.ACTIVE && this.controller.view.power !== 'on', 'switching the fire on');
        if (value !== C.Active.ACTIVE) {
          return this.requestOff();
        }
        this.checkReachable();
        return this.controller.requestOn();
      }));

    this.main.getCharacteristic(C.RotationSpeed)
      .setProps({ minValue: 0, maxValue: 100, minStep: 1 })
      .onGet(() => this.read((v) => v.flamePercent))
      .onSet((value) => this.write('RotationSpeed', () => {
        this.checkLock(Number(value) > 0, 'changing the flame');
        return this.setFlamePercent(value);
      }));

    if (heater) {
      this.main.getCharacteristic(C.CurrentHeaterCoolerState)
        .onGet(() => this.read((v) => this.heaterState(v)));
      // Set the value before restricting validValues, or HAP warns that the default (0) is not allowed.
      this.main.getCharacteristic(C.TargetHeaterCoolerState).updateValue(C.TargetHeaterCoolerState.HEAT);
      this.main.getCharacteristic(C.TargetHeaterCoolerState)
        .setProps({ validValues: [C.TargetHeaterCoolerState.HEAT] })
        .onGet(() => C.TargetHeaterCoolerState.HEAT)
        .onSet(() => undefined);
      this.main.getCharacteristic(C.CurrentTemperature)
        .onGet(() => this.read((v) => this.temperature(v)));
      if (config.thermostatControl) {
        // Setting a target temperature puts the fire in thermostat mode; moving the flame slider returns to manual.
        // Value first, then limits: the HAP default (0) is below the 5 °C minimum and would log a warning.
        if (!(Number(this.main.getCharacteristic(C.HeatingThresholdTemperature).value) >= TARGET_MIN)) {
          this.main.getCharacteristic(C.HeatingThresholdTemperature).updateValue(TARGET_MIN);
        }
        this.main.getCharacteristic(C.HeatingThresholdTemperature)
          .setProps({ minValue: TARGET_MIN, maxValue: TARGET_MAX, minStep: 0.5 })
          .onGet(() => this.read((v) => (v.targetTemperature === undefined ? undefined : clampTarget(v.targetTemperature))))
          .onSet((value) => this.write('HeatingThresholdTemperature', () => {
            this.checkLock(true, 'changing the thermostat');
            this.checkReachable();
            return this.controller.requestThermostat(Number(value));
          }));
      } else if (this.main.testCharacteristic(C.HeatingThresholdTemperature)) {
        this.main.removeCharacteristic(this.main.getCharacteristic(C.HeatingThresholdTemperature));
      }
    }

    // ---- boost switch (the second burner row; "aux" in the fireplace's protocol and remote)
    this.boostService = this.optionalService(S.Switch, 'aux', config.boostSwitch, `${config.name} Boost`, `${config.name} Aux`);
    this.boostService?.getCharacteristic(C.On)
      .onGet(() => this.read((v) => v.aux))
      .onSet((value) => this.write('Boost', () => {
        this.checkLock(true, 'switching boost');
        this.checkReachable();
        if (this.controller.isManualStandby()) {
          this.log.warn('Boost ignored at pilot only: a boost change resets the flame to full and could relight the burner');
          this.refreshSoon();
          throw new this.platform.api.hap.HapStatusError(this.platform.api.hap.HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE);
        }
        return this.controller.requestAux(value === true);
      }));

    // ---- shutdown alert sensor (trips only on a confirmed shutdown failure)
    const wantContact = config.alertSensor === 'contact';
    const wantLeak = config.alertSensor === 'leak';
    const contact = this.optionalService(S.ContactSensor, 'alert', wantContact, `${config.name} Shutdown Alert`);
    const leak = this.optionalService(S.LeakSensor, 'alert', wantLeak, `${config.name} Shutdown Alert`);
    this.alertService = contact ?? leak;
    contact?.getCharacteristic(C.ContactSensorState)
      .onGet(() => (this.readAlert((v) => v.alert) ? C.ContactSensorState.CONTACT_NOT_DETECTED : C.ContactSensorState.CONTACT_DETECTED));
    leak?.getCharacteristic(C.LeakDetected)
      .onGet(() => (this.readAlert((v) => v.alert) ? C.LeakDetected.LEAK_DETECTED : C.LeakDetected.LEAK_NOT_DETECTED));

    // ---- remove the eco switch that pre-release builds had
    this.optionalService(S.Switch, 'eco', false, `${config.name} Eco`);

    // ---- left-on alert sensor (same sensor type as the shutdown alert)
    const wantLeftOn = config.leftOnAlertHours > 0;
    const leftOnContact = this.optionalService(S.ContactSensor, 'leftOn', wantContact && wantLeftOn, `${config.name} Left On`);
    const leftOnLeak = this.optionalService(S.LeakSensor, 'leftOn', wantLeak && wantLeftOn, `${config.name} Left On`);
    this.leftOnService = leftOnContact ?? leftOnLeak;
    leftOnContact?.getCharacteristic(C.ContactSensorState)
      .onGet(() => (this.readAlert((v) => v.leftOnAlert) ? C.ContactSensorState.CONTACT_NOT_DETECTED : C.ContactSensorState.CONTACT_DETECTED));
    leftOnLeak?.getCharacteristic(C.LeakDetected)
      .onGet(() => (this.readAlert((v) => v.leftOnAlert) ? C.LeakDetected.LEAK_DETECTED : C.LeakDetected.LEAK_NOT_DETECTED));

    // ---- child lock: blocks HomeKit from lighting the fire or changing it; off always works
    this.lockService = this.optionalService(S.Switch, 'childLock', config.childLockSwitch, `${config.name} Child Lock`);
    this.lockService?.getCharacteristic(C.On)
      .onGet(() => this.locked)
      .onSet((value) => this.write('Child lock', () => {
        this.accessory.context.childLock = value === true;
        this.platform.api.updatePlatformAccessories([this.accessory]);
        this.log.info(`Child lock ${value === true ? 'on' : 'off'}`);
        if (value === true) {
          this.controller.cancelWaiting();
        }
      }));

    this.controller.on('update', (view: FireplaceView) => this.refresh(view));
  }

  start(): void {
    this.connection.start();
  }

  stop(): void {
    this.controller.stop();
    this.connection.stop();
  }

  // ---------------------------------------------------------------- HomeKit -> controller

  private setFlamePercent(value: CharacteristicValue): Promise<boolean> {
    const pct = Number(value);
    if (!Number.isFinite(pct) || pct <= 0) {
      if (this.config.zeroPercent !== 'pilot') {
        return this.requestOff();
      }
      this.checkReachable();
      return this.controller.requestStandby();
    }
    this.checkReachable();
    return this.controller.requestFlame(percentToByte(pct));
  }

  /** Off is always tried, but HomeKit must not show it as done while the fireplace cannot be reached. */
  private requestOff(): Promise<boolean> {
    const done = this.controller.requestOff();
    this.checkReachable();
    return done;
  }

  private checkReachable(): void {
    if (!this.controller.view.reachable) {
      throw this.notReachable();
    }
  }

  private notReachable(): Error {
    return new this.platform.api.hap.HapStatusError(this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }

  private get locked(): boolean {
    return this.config.childLockSwitch && this.accessory.context.childLock === true;
  }

  /** Refuse a HomeKit command that would light the fire or change it while the child lock is on. */
  private checkLock(blockedAction: boolean, what: string): void {
    if (blockedAction && this.locked) {
      this.log.warn(`Child lock is on: ${what} from HomeKit was refused`);
      this.refreshSoon();
      throw new this.platform.api.hap.HapStatusError(this.platform.api.hap.HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE);
    }
  }

  private refreshSoon(): void {
    setTimeout(() => this.refresh(this.controller.view, true), 50);
  }

  /**
   * Tells HomeKit that a command failed, if that is clear in time. Lighting and switching off take longer than HomeKit waits:
   * their outcome follows as an update, which shows the real state again if it failed (and the shutdown alert).
   */
  private async write(what: string, fn: () => Promise<boolean> | void): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    try {
      const failures = this.controller.failures;
      const result = fn();
      if (result) {
        const slow = new Promise<true>((resolve) => {
          timer = setTimeout(() => resolve(true), ANSWER_MS);
        });
        if (!await Promise.race([result, slow]) && this.controller.failures > failures) {
          throw this.notReachable();
        }
      }
    } catch (err) {
      if (err instanceof this.platform.api.hap.HapStatusError) {
        throw err;
      }
      this.log.error(`Internal error handling ${what}: ${String(err)}`);
      throw this.notReachable();
    } finally {
      clearTimeout(timer);
    }
  }

  // ---------------------------------------------------------------- controller -> HomeKit

  /** Never makes up a value: what is not known is shown as not responding. */
  private read<T extends CharacteristicValue>(fn: (view: FireplaceView) => T | undefined): T {
    const { view } = this.controller;
    const value = view.reachable ? fn(view) : undefined;
    if (value === undefined) {
      throw this.notReachable();
    }
    return value;
  }

  /** An alert stays until it is known to be over. "No alert" is only true while the fireplace can be reached. */
  private readAlert(fn: (view: FireplaceView) => boolean): boolean {
    return fn(this.controller.view) || this.read(fn);
  }

  private heaterState(v: FireplaceView): number {
    const C = this.platform.Characteristic.CurrentHeaterCoolerState;
    if (v.power === 'off') {
      return C.INACTIVE;
    }
    return v.heating ? C.HEATING : C.IDLE;
  }

  private temperature({ roomTemperature: t }: FireplaceView): number | undefined {
    return t === undefined || !Number.isFinite(t) ? undefined : Math.max(0, Math.min(100, t));
  }

  private refresh(view: FireplaceView, force = false): void {
    try {
      const C = this.platform.Characteristic;
      const recovered = force || (view.reachable && this.lastReachable !== true);
      const lost = !view.reachable && this.lastReachable !== false;
      this.lastReachable = view.reachable;
      this.refreshAlert(this.alertService, view.alert, view.reachable, recovered, lost);
      this.refreshAlert(this.leftOnService, view.leftOnAlert, view.reachable, recovered, lost);
      if (this.lockService) {
        this.set(this.lockService, C.On, this.locked, recovered);
      }
      if (!view.reachable) {
        if (lost || force) {
          this.main.updateCharacteristic(C.Active, this.notReachable());
        }
        return;
      }
      this.set(this.main, C.Active, view.power === 'off' ? C.Active.INACTIVE : C.Active.ACTIVE, recovered);
      this.set(this.main, C.RotationSpeed, view.flamePercent, recovered);
      if (this.config.tileType === 'heater') {
        this.set(this.main, C.CurrentHeaterCoolerState, this.heaterState(view), recovered);
        this.set(this.main, C.CurrentTemperature, this.temperature(view), recovered);
        if (this.config.thermostatControl && view.targetTemperature !== undefined) {
          this.set(this.main, C.HeatingThresholdTemperature, clampTarget(view.targetTemperature), recovered);
        }
      }
      if (this.boostService) {
        this.set(this.boostService, C.On, view.aux, recovered);
      }
    } catch (err) {
      this.log.error(`Internal error updating HomeKit: ${String(err)}`);
    }
  }

  private refreshAlert(service: Service | undefined, raised: boolean, reachable: boolean, recovered: boolean, lost: boolean): void {
    if (!service) {
      return;
    }
    const C = this.platform.Characteristic;
    const type = this.config.alertSensor === 'contact' ? C.ContactSensorState : C.LeakDetected;
    if (raised || reachable) {
      // For both sensor types 1 is the alert: contact not detected, leak detected.
      this.set(service, type, raised ? 1 : 0, recovered);
    } else if (lost || service.getCharacteristic(type).value === 1) {
      service.updateCharacteristic(type, this.notReachable());
    }
  }

  private set(service: Service, type: CharacteristicType, value: CharacteristicValue | undefined, force: boolean): void {
    if (value === undefined) {
      return;
    }
    const characteristic = service.getCharacteristic(type);
    if (force || characteristic.value !== value) {
      characteristic.updateValue(value);
    }
  }

  private optionalService(type: WithUUID<typeof Service>, subtype: string, wanted: boolean, name: string, oldName?: string): Service | undefined {
    const C = this.platform.Characteristic;
    const existing = this.accessory.getServiceById(type, subtype);
    if (!wanted) {
      if (existing) {
        this.accessory.removeService(existing);
      }
      return undefined;
    }
    if (existing) {
      existing.setCharacteristic(C.Name, name);
      // Rename in the Home app too, unless the user has given it a name of their own.
      if (oldName && existing.testCharacteristic(C.ConfiguredName) && existing.getCharacteristic(C.ConfiguredName).value === oldName) {
        existing.setCharacteristic(C.ConfiguredName, name);
      }
      return existing;
    }
    const service = this.accessory.addService(type, name, subtype);
    service.setCharacteristic(C.Name, name);
    service.addOptionalCharacteristic(C.ConfiguredName);
    service.setCharacteristic(C.ConfiguredName, name);
    return service;
  }
}
