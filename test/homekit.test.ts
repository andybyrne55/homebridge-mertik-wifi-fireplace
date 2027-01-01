/** The platform and its accessories against Homebridge's real API and HAP-NodeJS. */

import { strict as assert } from 'node:assert';
import type { EventEmitter } from 'node:events';
import { afterEach, describe, it } from 'node:test';

import type { API, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig, PlatformPluginConstructor } from 'homebridge';

import register from '../src/index.js';
import { FakeFireplace } from './fake-fireplace.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const FAILED = { status: 'rejected', reason: -70402 };

let cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanup.reverse()) {
    await fn();
  }
  cleanup = [];
});

/** @param cached accessories of an earlier launch, as Homebridge restores them after a restart */
async function launch(fireplaces: unknown, cached: PlatformAccessory[] = []) {
  // Homebridge does not export this class, so it is taken from next to its entry point.
  const { HomebridgeAPI } = await import(new URL('./api.js', import.meta.resolve('homebridge')).href) as { HomebridgeAPI: new () => API & EventEmitter };
  const api = new HomebridgeAPI();
  const accessories = new Set(cached);
  const lines: string[] = [];
  let Platform!: PlatformPluginConstructor;
  api.on('registerPlatform', (_name: string, constructor: PlatformPluginConstructor) => {
    Platform = constructor;
  });
  api.on('registerPlatformAccessories', (added: PlatformAccessory[]) => added.forEach((a) => accessories.add(a)));
  api.on('unregisterPlatformAccessories', (removed: PlatformAccessory[]) => removed.forEach((a) => accessories.delete(a)));
  register(api);
  const log = Object.fromEntries(['info', 'warn', 'error', 'debug'].map((level) => [level, (message: string) => lines.push(`${level} ${message}`)]));
  const platform = new Platform(log as unknown as Logging, { platform: 'MertikWifiFireplace', fireplaces } as PlatformConfig, api) as DynamicPlatformPlugin;
  cached.forEach((accessory) => platform.configureAccessory(accessory));
  api.emit('didFinishLaunching');
  const stop = () => api.emit('shutdown');
  cleanup.push(stop);
  const { Service: S, Characteristic: C } = api.hap;
  const [accessory] = accessories;
  const main = accessory?.getService(S.HeaterCooler)?.getCharacteristic.bind(accessory.getService(S.HeaterCooler));
  const alert = accessory?.getServiceById(S.ContactSensor, 'alert')?.getCharacteristic(C.ContactSensorState);
  return { accessories: [...accessories], accessory, lines, stop, S, C, main: main!, alert: alert! };
}

async function fakeFireplace(prepare?: (fake: FakeFireplace) => void): Promise<FakeFireplace> {
  const fake = new FakeFireplace();
  prepare?.(fake);
  await fake.start();
  cleanup.push(() => fake.stop());
  return fake;
}

const outcome = async (promise: Promise<unknown>) => (await Promise.allSettled([promise]))[0];
const entry = (port: number, name = 'Fire') => ({ name, ip: '127.0.0.1', port });

describe('HomeKit', () => {
  it('shows nothing as known until the fireplace has answered, the alerts included', async () => {
    const { C, main, alert } = await launch([entry(1)]);
    for (const c of [main(C.Active), main(C.CurrentTemperature), main(C.HeatingThresholdTemperature), main(C.RotationSpeed), alert]) {
      assert.deepEqual(await outcome(c.handleGetRequest()), FAILED, c.displayName);
    }
  });

  it('refuses commands while the fireplace cannot be reached, and does not send them later', async () => {
    const fake = new FakeFireplace();
    const port = await fake.start();
    await fake.goOffline();
    const { C, main, accessory, S } = await launch([entry(port)]);
    const boost = accessory.getServiceById(S.Switch, 'aux')!.getCharacteristic(C.On);
    for (const [c, value] of [[main(C.Active), 1], [main(C.RotationSpeed), 50], [main(C.HeatingThresholdTemperature), 21], [boost, true]] as const) {
      assert.deepEqual(await outcome(c.handleSetRequest(value)), FAILED, c.displayName);
    }
    await fake.start(port);
    cleanup.push(() => fake.stop());
    await sleep(2_500);
    assert.equal(await main(C.Active).handleGetRequest(), 0);
    assert.deepEqual(fake.received.filter((command) => command !== '03'), []);
  });

  it('says that "off" failed when the fireplace cannot be reached, but keeps trying for a while', async () => {
    const fake = new FakeFireplace();
    fake.setOn();
    const port = await fake.start();
    await fake.goOffline();
    const { C, main } = await launch([entry(port)]);
    assert.deepEqual(await outcome(main(C.Active).handleSetRequest(0)), FAILED);
    await fake.start(port);
    cleanup.push(() => fake.stop());
    await sleep(3_500);
    assert.ok(fake.received.includes('10'));
  });

  it('shows real values, and accepts commands, once the fireplace answers', async () => {
    const fake = await fakeFireplace((f) => f.setOn());
    const { C, main, alert } = await launch([entry(fake.port)]);
    await sleep(300);
    assert.equal(await main(C.Active).handleGetRequest(), 1);
    assert.equal(await main(C.CurrentTemperature).handleGetRequest(), 19);
    assert.equal(await main(C.HeatingThresholdTemperature).handleGetRequest(), 26);
    assert.equal(await alert.handleGetRequest(), 0);
    assert.equal((await outcome(main(C.Active).handleSetRequest(0))).status, 'fulfilled');
    await sleep(200);
    assert.equal(main(C.Active).value, 0);
  });

  it('a command that was replaced by a newer one is not reported as failed', async () => {
    const fake = await fakeFireplace();
    const { C, main } = await launch([entry(fake.port)]);
    await sleep(300);
    const on = outcome(main(C.Active).handleSetRequest(1));
    await sleep(100);
    const off = outcome(main(C.Active).handleSetRequest(0));
    assert.deepEqual([(await on).status, (await off).status], ['fulfilled', 'fulfilled']);
  });
});

describe('accessories', () => {
  it('keep their identity with a new address, a new name, and after restarts', async () => {
    const first = await launch([entry(1)]);
    const { UUID } = first.accessory;
    first.stop();
    const moved = await launch([entry(2)], first.accessories);
    assert.deepEqual(moved.accessories.map((a) => a.UUID), [UUID]);
    assert.ok(moved.lines.some((l) => l.includes('new address')));
    moved.stop();
    const renamed = await launch([entry(2, 'Stove')], moved.accessories);
    assert.deepEqual(renamed.accessories.map((a) => a.UUID), [UUID]);
    renamed.stop();
    const movedAgain = await launch([entry(3, 'Stove')], renamed.accessories);
    assert.deepEqual(movedAgain.accessories.map((a) => a.UUID), [UUID]);
    movedAgain.stop();
    const both = await launch([entry(4, 'Hearth')], movedAgain.accessories);
    assert.deepEqual(both.accessories.map((a) => a.UUID), [UUID]);
  });

  it('two fireplaces that get new addresses do not swap accessories', async () => {
    const first = await launch([entry(1, 'Living'), entry(2, 'Bedroom')]);
    const id = (l: typeof first, name: string) => l.accessories.find((a) => a.context.name === name)!.UUID;
    first.stop();
    const moved = await launch([entry(2, 'Living'), entry(3, 'Bedroom')], first.accessories);
    assert.deepEqual([id(moved, 'Living'), id(moved, 'Bedroom')], [first.accessories[0].UUID, first.accessories[1].UUID]);
    moved.stop();
    // A new one at an address that was used before gets an accessory of its own.
    const third = await launch([entry(2, 'Living'), entry(3, 'Bedroom'), entry(1, 'Attic')], moved.accessories);
    assert.equal(new Set(third.accessories.map((a) => a.UUID)).size, 3);
    third.stop();
    const again = await launch([entry(1, 'Attic'), entry(3, 'Bedroom'), entry(2, 'Living')], third.accessories);
    assert.equal(id(again, 'Living'), id(first, 'Living'));
    assert.equal(id(again, 'Attic'), id(third, 'Attic'));
  });

  it('an entry with a mistake does not hand its accessory to a new fireplace', async () => {
    const first = await launch([entry(1, 'Living'), entry(2, 'Bedroom')]);
    const bedroom = first.accessories.find((a) => a.context.name === 'Bedroom')!.UUID;
    first.stop();
    const typo = await launch([entry(1, 'Living'), { ...entry(2, 'Bedroom'), ip: 'oops!' }, entry(3, 'Patio')], first.accessories);
    assert.notEqual(typo.accessories.find((a) => a.context.name === 'Patio')!.UUID, bedroom);
    typo.stop();
    const fixed = await launch([entry(1, 'Living'), entry(2, 'Bedroom'), entry(3, 'Patio')], typo.accessories);
    assert.equal(fixed.accessories.find((a) => a.context.name === 'Bedroom')!.UUID, bedroom);
  });

  it('a duplicate address, or a config that is not a list, removes nothing', async () => {
    const first = await launch([entry(1, 'Living'), entry(2, 'Bedroom')]);
    first.stop();
    const duplicate = await launch([entry(1, 'Living'), entry(1, 'Bedroom')], first.accessories);
    assert.equal(duplicate.accessories.length, 2);
    duplicate.stop();
    assert.equal((await launch({ name: 'Living' }, first.accessories)).accessories.length, 2);
  });

  it('the child lock stops an on that is still waiting', async () => {
    const fake = await fakeFireplace((f) => f.setOn());
    const { C, S, main, accessory } = await launch([{ ...entry(fake.port), reigniteWait: 2 }]);
    await sleep(300);
    await main(C.Active).handleSetRequest(0);
    await sleep(600);
    void outcome(main(C.Active).handleSetRequest(1));
    await sleep(200);
    await accessory.getServiceById(S.Switch, 'childLock')!.getCharacteristic(C.On).handleSetRequest(true);
    await sleep(2_500);
    assert.deepEqual(fake.received.filter((command) => command === '1A'), []);
  });

  it('existing accessories of older versions are kept', async () => {
    const first = await launch([entry(1)]);
    delete (first.accessory.context as { name?: string }).name; // not saved before 1.0.4
    first.stop();
    assert.deepEqual((await launch([entry(2)], first.accessories)).accessories.map((a) => a.UUID), [first.accessory.UUID]);
  });

  it('a fireplace that is removed from the config disappears; one with a mistake stays, but does not respond', async () => {
    const first = await launch([entry(1)]);
    first.stop();
    const broken = await launch([{ name: 'Fire', ip: 'not valid!' }], first.accessories);
    assert.equal(broken.accessories.length, 1);
    assert.deepEqual(await outcome(broken.main(broken.C.Active).handleSetRequest(1)), FAILED);
    assert.deepEqual(await outcome(broken.alert.handleGetRequest()), FAILED);
    broken.stop();
    assert.equal((await launch([], first.accessories)).accessories.length, 0);
  });
});
