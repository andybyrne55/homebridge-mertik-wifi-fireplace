import { strict as assert } from 'node:assert';
import { EventEmitter } from 'node:events';
import { createServer, type AddressInfo } from 'node:net';
import { after, afterEach, describe, it } from 'node:test';

import { Connection, type ConnectionTiming, type FireplaceLink } from '../src/connection.js';
import { FireplaceController, type ControllerMemory, type ControllerOptions, type ControllerTiming, type FireplaceView } from '../src/controller.js';
import { FireplaceLogger, type LogSink } from '../src/logger.js';
import { byteToPercent, percentToByte } from '../src/protocol/flame.js';
import { FakeFireplace } from './fake-fireplace.js';

const FAST_CONN: Partial<ConnectionTiming> = {
  pollIntervalMs: 300,
  fastPollMs: 50,
  responseTimeoutMs: 200,
  maxMisses: 2,
  reachableWindowMs: 1_000,
  healthyWindowMs: 800,
  backoffMinMs: 50,
  backoffMaxMs: 200,
  connectTimeoutMs: 500,
};

const FAST_CTRL: Partial<ControllerTiming> = {
  offResendMs: 300,
  igniteTimeoutMs: 3_000,
  igniteBitWaitMs: 300,
  mainBurnerWaitMs: 400,
  flameTimeoutMs: 600,
  transientFfMs: 400,
  auxTimeoutMs: 500,
  auxFlameResetWaitMs: 300,
  standbyTimeoutMs: 600,
  sliderDebounceMs: 50,
  reigniteLockoutMs: 600,
  shutdownWaitMs: 1_500,
  modeSettleMs: 50,
  firstContactWarnMs: 5_000,
  transientRecheckMs: 150,
  unknownStateWaitMs: 500,
  leftOnCheckMs: 50,
  modeTimeoutMs: 500,
  offCompleteMs: 800,
  flameOutMs: 1_500,
  commandMaxAgeMs: 4_000,
  sameSceneMs: 100,
  ignitionPauseMs: 900,
};

const DEFAULT_OPTIONS: ControllerOptions = {
  commandRetries: 3,
  igniteLevel: 'last',
  restoreFlameAfterBoost: true,
  shutOffAfterConnectionLoss: false,
  connectionLossMinutes: 5,
};

interface Rig {
  fake: FakeFireplace;
  conn: Connection;
  ctrl: FireplaceController;
  logs: string[];
  views: FireplaceView[];
}

const rigs: Rig[] = [];

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitUntil(cond: () => boolean, timeoutMs = 3_000, what = 'condition'): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > end) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await sleep(10);
  }
}

async function setup(
  prepare: (fake: FakeFireplace) => void = () => undefined,
  options: Partial<ControllerOptions> = {},
  connTiming: Partial<ConnectionTiming> = {},
  ctrlTiming: Partial<ControllerTiming> = {},
): Promise<Rig> {
  const fake = new FakeFireplace();
  prepare(fake);
  await fake.start();
  const logs: string[] = [];
  const sink: LogSink = {
    info: (m) => logs.push('INFO ' + m),
    warn: (m) => logs.push('WARN ' + m),
    error: (m) => logs.push('ERROR ' + m),
    debug: () => undefined,
  };
  const log = new FireplaceLogger(sink, 'Fire', false);
  const conn = new Connection('127.0.0.1', fake.port, log, { ...FAST_CONN, ...connTiming });
  const ctrl = new FireplaceController(conn, log, { ...DEFAULT_OPTIONS, ...options }, { ...FAST_CTRL, ...ctrlTiming });
  const views: FireplaceView[] = [];
  ctrl.on('update', (v: FireplaceView) => views.push(v));
  conn.start();
  const rig = { fake, conn, ctrl, logs, views };
  rigs.push(rig);
  await waitUntil(() => ctrl.view.known && ctrl.view.reachable, 3_000, 'first status');
  return rig;
}

async function teardown(): Promise<void> {
  for (const r of rigs.splice(0)) {
    r.ctrl.stop();
    r.conn.stop();
    await r.fake.stop();
  }
}

function has(logs: string[], text: string): boolean {
  return logs.some((l) => l.includes(text));
}

afterEach(teardown);
after(teardown);

describe('off', () => {
  it('is verified and the view shows off', async () => {
    const { ctrl, logs } = await setup((f) => f.setOn());
    assert.equal(ctrl.view.power, 'on');
    assert.equal(await ctrl.requestOff(), true);
    assert.ok(has(logs, 'Off confirmed after'));
    await waitUntil(() => ctrl.lastStatus?.state === 'off', 2_000, 'state off');
    assert.equal(ctrl.view.power, 'off');
    assert.equal(ctrl.view.alert, false);
  });

  it('is sent even when believed off', async () => {
    const { ctrl, fake } = await setup();
    assert.equal(await ctrl.requestOff(), true);
    assert.equal(fake.count('10'), 1);
  });

  it('retries when the fireplace ignores it', async () => {
    const { ctrl, fake, logs } = await setup((f) => {
      f.setOn();
      f.ignoreOff = 2;
    });
    assert.equal(await ctrl.requestOff(), true);
    assert.equal(fake.count('10'), 3);
    assert.ok(has(logs, 'Off not confirmed, retrying (1/3)'));
    assert.ok(has(logs, 'Off not confirmed, retrying (2/3)'));
    assert.equal(ctrl.view.alert, false);
  });

  it('raises the alert after all retries fail, and clears it when the fire is confirmed off', async () => {
    const { ctrl, fake, logs } = await setup((f) => {
      f.setOn();
      f.ignoreOff = 99;
    });
    let failed = 0;
    ctrl.on('shutdownFailed', () => failed++);
    assert.equal(await ctrl.requestOff(), false);
    assert.equal(fake.count('10'), 4);
    assert.equal(failed, 1);
    assert.equal(ctrl.view.alert, true);
    assert.equal(ctrl.view.power, 'on', 'shows the true state, not the target');
    assert.ok(has(logs, 'Off NOT confirmed'));
    fake.handsetOff();
    await waitUntil(() => !ctrl.view.alert, 2_000, 'alert cleared');
    assert.ok(has(logs, 'shutdown alert cleared'));
  });

  it('does not raise the alert for mere unreachability when the fire was off', async () => {
    const { ctrl, fake, logs } = await setup();
    await fake.goOffline();
    await waitUntil(() => !ctrl.view.reachable, 3_000, 'unreachable');
    assert.equal(await ctrl.requestOff(), false);
    assert.equal(ctrl.view.alert, false);
    assert.ok(has(logs, 'Unreachable'));
    assert.ok(has(logs, 'Off could not be confirmed'));
  });

  it('jumps the queue and pre-empts a running ignite', async () => {
    const { ctrl, fake } = await setup();
    const on = ctrl.requestOn();
    await waitUntil(() => fake.igniting, 2_000, 'igniting');
    const flame = ctrl.requestFlame(0x90);
    const off = ctrl.requestOff();
    assert.equal(ctrl.view.power, 'off', 'HomeKit shows the target at once');
    assert.equal(await off, true);
    assert.equal(await on, false);
    assert.equal(await flame, false);
    await waitUntil(() => ctrl.lastStatus?.state === 'off', 2_000, 'off');
    assert.equal(fake.count('16'), 0, 'no flame command after off');
  });
});

describe('ignite', () => {
  it('lights and reports on', async () => {
    const { ctrl, logs } = await setup();
    const seen: string[] = [];
    ctrl.on('update', (v: FireplaceView) => seen.push(v.power));
    assert.equal(await ctrl.requestOn(), true);
    assert.equal(ctrl.lastStatus?.state, 'on');
    assert.ok(has(logs, 'Ignite requested'));
    assert.ok(has(logs, 'Lit after'));
    assert.ok(!seen.includes('off'), 'no flip-back to off while igniting');
  });

  it('resends once if the igniting bit never appears', async () => {
    const { ctrl, fake, logs } = await setup((f) => {
      f.ignoreIgnite = 1;
    });
    assert.equal(await ctrl.requestOn(), true);
    assert.equal(fake.count('1A'), 2);
    assert.ok(has(logs, 'resending ignite'));
  });

  it('fails if the ignition never starts', async () => {
    const { ctrl, fake, logs } = await setup((f) => {
      f.ignoreIgnite = 99;
    });
    assert.equal(await ctrl.requestOn(), false);
    assert.equal(fake.count('1A'), 2);
    assert.ok(has(logs, 'did not start the ignition sequence'));
    assert.equal(ctrl.view.power, 'off');
  });

  it('does not loop when an ignition runs and fails', async () => {
    const { ctrl, fake, logs } = await setup((f) => {
      f.igniteFails = true;
    });
    assert.equal(await ctrl.requestOn(), false);
    assert.equal(fake.count('1A'), 1);
    assert.ok(has(logs, 'Ignition failed: no pilot flame'));
    assert.equal(ctrl.view.power, 'off');
  });

  it('waits through the no-pilot gap after igniting (real unit, 15 Nov)', async () => {
    const { ctrl, fake, logs } = await setup((f) => {
      f.ignitionGapMs = 800;
    });
    assert.equal(await ctrl.requestOn(), true);
    assert.equal(fake.count('1A'), 1);
    assert.equal(ctrl.lastStatus?.state, 'on');
    assert.ok(has(logs, 'Lit after'));
  });

  it('lights the main burner with a flame command when ignition stops at pilot', async () => {
    const { ctrl, fake, logs } = await setup((f) => {
      f.ignitionGapMs = 500;
      f.mainBurnerStaysOut = true;
    }, { igniteLevel: 50 });
    assert.equal(await ctrl.requestOn(), true);
    assert.equal(fake.count('1A'), 1);
    assert.equal(ctrl.lastStatus?.state, 'on');
    assert.ok(Math.abs(ctrl.lastStatus!.flameHeight - percentToByte(50)) <= 8);
    assert.ok(has(logs, 'Pilot lit; lighting the main burner'));
    assert.ok(has(logs, 'Lit after'));
  });

  it('times out if the fire never lights', async () => {
    const { ctrl } = await setup((f) => {
      f.igniteFails = false;
    });
    // freeze the fake mid-ignition
    const fake = rigs[0].fake;
    (fake as unknown as { applyIgnite: () => void }).applyIgnite = () => {
      fake.igniting = true;
    };
    const t0 = Date.now();
    assert.equal(await ctrl.requestOn(), false);
    assert.ok(Date.now() - t0 >= 2_500, 'waited for the ignite timeout');
  });

  it('waits out the lockout after a shutdown, then lights', async () => {
    const { ctrl, fake, logs } = await setup((f) => f.setOn());
    assert.equal(await ctrl.requestOff(), true);
    const t0 = Date.now();
    const on = ctrl.requestOn();
    await waitUntil(() => has(logs, 'lighting in'), 1_000, 'wait announced');
    assert.equal(fake.count('1A'), 0, 'no ignite during the lockout');
    assert.equal(ctrl.view.power, 'on', 'HomeKit keeps showing on while it waits');
    assert.equal(await on, true);
    assert.ok(Date.now() - t0 >= 400, 'waited for the lockout');
    assert.equal(fake.count('1A'), 1);
    assert.equal(ctrl.lastStatus?.state, 'on');
  });

  it('with no wait set (the default), a switch-on straight after an off lights at once, like the handset', async () => {
    const { ctrl, fake, logs } = await setup((f) => f.setOn(), {}, {}, { reigniteLockoutMs: 0 });
    assert.equal(await ctrl.requestOff(), true);
    assert.equal(await ctrl.requestOn(), true);
    assert.equal(fake.count('1A'), 1);
    assert.ok(!has(logs, 'lighting in'));
  });

  it('an off during the lockout wait cancels the ignition', async () => {
    const { ctrl, fake, logs } = await setup((f) => f.setOn());
    assert.equal(await ctrl.requestOff(), true);
    const on = ctrl.requestOn();
    await waitUntil(() => has(logs, 'lighting in'), 1_000, 'wait announced');
    assert.equal(await ctrl.requestOff(), true);
    assert.equal(await on, false);
    await sleep(800);
    assert.equal(fake.count('1A'), 0, 'never ignited');
    assert.ok(has(logs, 'Waiting to light: cancelled'));
  });

  it('after a failed ignition the next request lights (not refused)', async () => {
    const { ctrl, fake, logs } = await setup();
    (fake as unknown as { igniteFails: boolean }).igniteFails = true;
    assert.equal(await ctrl.requestOn(), false);
    await waitUntil(() => ctrl.lastStatus?.state === 'off', 2_000, 'off after the failure');
    (fake as unknown as { igniteFails: boolean }).igniteFails = false;
    assert.equal(await ctrl.requestOn(), true);
    assert.ok(!has(logs, 'refused'));
    assert.equal(ctrl.lastStatus?.state, 'on');
  });

  it('applies the ignite level after lighting', async () => {
    const { ctrl, fake } = await setup(undefined, { igniteLevel: 40 });
    assert.equal(await ctrl.requestOn(), true);
    assert.equal(fake.count('16'), 1);
    assert.equal(byteToPercent(ctrl.lastStatus!.flameHeight), 38 /* skew -3 */);
  });

  it('a flame request while off ignites first, then sets the flame', async () => {
    const { ctrl, fake } = await setup();
    assert.equal(await ctrl.requestFlame(0xa0), true);
    assert.equal(fake.count('1A'), 1);
    assert.ok(Math.abs(ctrl.lastStatus!.flameHeight - 0xa0) <= 8);
  });
});

describe('flame', () => {
  it('turn-down: ignores the transient FF, one command, HomeKit never shows 100 %', async () => {
    const { ctrl, fake, logs } = await setup((f) => f.setOn(0xff));
    const shown: number[] = [];
    ctrl.on('update', (v: FireplaceView) => shown.push(v.flamePercent));
    assert.equal(await ctrl.requestFlame(0x90), true);
    assert.equal(fake.count('16'), 1);
    assert.ok(has(logs, `Flame ${byteToPercent(0x90)} %`));
    assert.ok(!shown.includes(100), 'no flash of 100 %');
  });

  it('guard-bit glitch after a turn-down does not report off', async () => {
    const { ctrl, logs } = await setup((f) => f.setOn(0xff));
    const powers: string[] = [];
    let sawGlitch = false;
    ctrl.on('update', (v: FireplaceView) => {
      powers.push(v.power);
      if (ctrl.lastStatus && !ctrl.lastStatus.guardFlame && ctrl.lastStatus.flameHeight >= 0x80) {
        sawGlitch = true;
      }
    });
    assert.equal(await ctrl.requestFlame(0x90), true);
    await sleep(500);
    assert.ok(sawGlitch, 'the fake produced the glitch');
    assert.ok(!powers.includes('off'));
    assert.ok(!has(logs, 'Changed on handset: off'));
  });

  it('detects a flame that went out (guard bit off, height still reported), shows off and switches off', async () => {
    const { ctrl, fake, logs } = await setup((f) => f.setOn(0xff));
    fake.flameOut();
    await sleep(800);
    assert.equal(ctrl.view.power, 'on', 'not before flameOutMs (could be a turn-down glitch)');
    await waitUntil(() => has(logs, 'The flame went out'), 3_000, 'flame-out detected');
    assert.equal(ctrl.view.power, 'off');
    await waitUntil(() => fake.count('10') >= 1, 2_000, 'off sent');
    await waitUntil(() => fake.height === 0, 3_000, 'fireplace reset to off');
    assert.ok(!has(logs, 'Changed on handset: off'));
    assert.equal(ctrl.view.power, 'off');
    await sleep(700); // reigniteWait in the fast timing
    assert.equal(await ctrl.requestOn(), true, 'relights afterwards');
    assert.equal(ctrl.lastStatus?.state, 'on');
  });

  it('compares with a tolerance', async () => {
    const { ctrl, fake } = await setup((f) => {
      f.setOn(0x80);
      f.heightSkew = -6;
    });
    assert.equal(await ctrl.requestFlame(0xd0), true);
    assert.equal(fake.count('16'), 1);
  });

  it('resends once, then reports failure', async () => {
    const { ctrl, fake, logs } = await setup((f) => {
      f.setOn(0x80);
      f.heightSkew = -20;
    });
    assert.equal(await ctrl.requestFlame(0xd0), false);
    assert.equal(fake.count('16'), 2);
    assert.ok(has(logs, 'not confirmed, resending'));
  });

  it('coalesces slider drags into one command', async () => {
    const { ctrl, fake } = await setup((f) => f.setOn(0x80));
    const results = [0x90, 0xa0, 0xb0, 0xc0, 0xd0].map((b) => ctrl.requestFlame(b));
    assert.equal(ctrl.view.flamePercent, byteToPercent(0xd0), 'shows the target at once');
    assert.deepEqual(await Promise.all(results), [true, true, true, true, true]);
    assert.equal(fake.count('16'), 1);
  });

  it('switches to manual mode first when the handset left it in thermostat mode', async () => {
    const { ctrl, fake, logs } = await setup((f) => {
      f.setOn(0xff);
      f.mode = '1002';
    });
    assert.equal(ctrl.view.mode, 'thermostat');
    assert.equal(await ctrl.requestFlame(0xa0), true);
    const b0 = fake.received.indexOf('B0');
    const flame = fake.received.findIndex((c) => c.startsWith('16'));
    assert.ok(b0 !== -1 && b0 < flame);
    assert.ok(has(logs, 'Switching from thermostat mode to manual'));
  });

  it('from pilot: the flame command relights without an ignite', async () => {
    const { ctrl, fake } = await setup((f) => f.setOn(0xff));
    assert.equal(await ctrl.requestStandby(), true);
    assert.equal(ctrl.lastStatus?.state, 'pilot');
    assert.equal(ctrl.view.power, 'pilot');
    assert.equal(await ctrl.requestOn(), true);
    assert.equal(ctrl.lastStatus?.state, 'on');
    assert.equal(fake.count('1A'), 0);
  });
});

describe('aux', () => {
  it('aux change resets the flame to FF and the plugin restores it', async () => {
    const { ctrl, fake, logs } = await setup((f) => f.setOn(0xff, true));
    assert.equal(await ctrl.requestFlame(0xa0), true);
    const shown: number[] = [];
    ctrl.on('update', (v: FireplaceView) => shown.push(v.flamePercent));
    assert.equal(await ctrl.requestAux(false), true);
    assert.ok(!shown.includes(100), 'no flash of 100 % while restoring');
    assert.equal(fake.aux, false);
    assert.ok(Math.abs(ctrl.lastStatus!.flameHeight - 0xa0) <= 8, 'flame restored');
    assert.ok(has(logs, 'Boost off'));
    assert.ok(has(logs, 'Flame restored to'));
  });

  it('does not restore when restoreFlameAfterBoost is off', async () => {
    const { ctrl } = await setup((f) => f.setOn(0xff, true), { restoreFlameAfterBoost: false });
    assert.equal(await ctrl.requestFlame(0xa0), true);
    assert.equal(await ctrl.requestAux(false), true);
    await sleep(200);
    assert.equal(ctrl.lastStatus!.flameHeight, 0xff);
  });

  it('works while the fire is off', async () => {
    const { ctrl, fake } = await setup();
    assert.equal(await ctrl.requestAux(false), true);
    assert.equal(fake.aux, false);
  });
});

describe('connection', () => {
  it('survives dropped status replies', async () => {
    const { ctrl, fake } = await setup((f) => f.setOn());
    fake.dropStatusReplies = 1;
    assert.equal(await ctrl.requestOff(), true);
    assert.equal(ctrl.view.reachable, true);
  });

  it('reconnects after the module drops the connection', async () => {
    const { ctrl, fake } = await setup((f) => f.setOn());
    fake.dropClients();
    await sleep(100);
    assert.equal(await ctrl.requestOff(), true);
  });

  it('reports unreachable and reachable again', async () => {
    const { ctrl, fake, logs } = await setup();
    const port = fake.port;
    await fake.goOffline();
    await waitUntil(() => !ctrl.view.reachable, 3_000, 'unreachable');
    await fake.start(port);
    await waitUntil(() => ctrl.view.reachable, 3_000, 'reachable');
    assert.ok(has(logs, 'Reachable again'));
  });

  it('shutOffAfterConnectionLoss switches off when contact returns', async () => {
    const { ctrl, fake, logs } = await setup((f) => f.setOn(), { shutOffAfterConnectionLoss: true, connectionLossMinutes: 0.001 });
    const port = fake.port;
    await fake.goOffline();
    await waitUntil(() => !ctrl.view.reachable, 3_000, 'unreachable');
    await fake.start(port);
    await waitUntil(() => fake.count('10') > 0, 3_000, 'off sent');
    assert.ok(has(logs, 'Connection was lost'));
  });
});

describe('handset', () => {
  it('unprompted status pushes update the state', async () => {
    // long poll interval: updates must come from the pushes
    const { ctrl, fake, logs } = await setup((f) => f.setOn(0xc0, true), {}, { pollIntervalMs: 60_000 });
    const shown: number[] = [];
    ctrl.on('update', (v: FireplaceView) => shown.push(v.flamePercent));
    fake.handsetFlame(0x90);
    await waitUntil(() => ctrl.view.flamePercent === byteToPercent(0x8d), 2_000, 'handset flame');
    assert.ok(!shown.includes(100), 'transient FF not shown');
    assert.ok(has(logs, `Changed on handset: flame ${byteToPercent(0x8d)} %`));
    assert.ok(!has(logs, 'Changed on handset: flame 100 %'));

    fake.handsetAux(false);
    await waitUntil(() => !ctrl.view.aux, 2_000, 'aux off');
    assert.ok(has(logs, 'Changed on handset: boost off'));

    fake.handsetOff();
    await waitUntil(() => ctrl.view.power === 'off', 2_000, 'off');
    assert.ok(has(logs, 'Changed on handset: off'));
  });

  it('remembers the handset flame level for the next ignition (igniteLevel last)', async () => {
    const { ctrl, fake } = await setup((f) => f.setOn(0xc0, true));
    fake.handsetFlame(0xa0);
    await waitUntil(() => Math.abs(ctrl.lastStatus!.flameHeight - 0xa0) <= 8 && ctrl.lastStatus!.flameHeight !== 0xff, 2_000);
    await sleep(500);
    fake.handsetOff();
    await waitUntil(() => ctrl.lastStatus?.state === 'off', 2_000);
    await sleep(700); // lockout
    assert.equal(await ctrl.requestOn(), true);
    assert.ok(Math.abs(ctrl.lastStatus!.flameHeight - 0x9d) <= 8, 'relit at the remembered level');
  });
});

describe('HomeKit quirks', () => {
  it('Active=1 while on, or alongside a slider change, does not reset the flame', async () => {
    const { ctrl, fake } = await setup((f) => f.setOn(0xa0), { igniteLevel: 'full' });
    assert.equal(await ctrl.requestOn(), true);
    const flame = ctrl.requestFlame(0xc0);
    assert.equal(await ctrl.requestOn(), true);
    assert.equal(await flame, true);
    assert.equal(fake.count('16'), 1);
    assert.equal(fake.count('1A'), 0);
  });
});

describe('real-hardware regressions', () => {
  it('repeated aux changes do not make the remembered flame level drift', async () => {
    const { ctrl, fake } = await setup((f) => {
      f.setOn(0xff, true);
      f.heightSkew = -4;
    });
    assert.equal(await ctrl.requestFlame(0xd9), true);
    for (const on of [false, true, false, true]) {
      await sleep(400);
      assert.equal(await ctrl.requestAux(on), true);
    }
    const sent = fake.received.filter((c) => c.startsWith('16')).map((c) => c.substring(2));
    assert.deepEqual(sent, ['D9', 'D9', 'D9', 'D9', 'D9'], 'always restores the level that was asked for');
  });
});

describe('left-on alert', () => {
  it('raises after the fire has been lit continuously, clears when it goes out', async () => {
    const { ctrl, fake, logs } = await setup((f) => f.setOn(0xc0), { leftOnAlertMs: 600 });
    let raised = 0;
    ctrl.on('leftOn', () => raised++);
    assert.equal(ctrl.view.leftOnAlert, false);
    await waitUntil(() => ctrl.view.leftOnAlert, 2_000, 'left-on alert');
    assert.equal(raised, 1);
    assert.ok(has(logs, 'left-on alert raised'));
    assert.equal(fake.count('10'), 0, 'does not switch off by default');
    fake.handsetOff();
    await waitUntil(() => !ctrl.view.leftOnAlert, 2_000, 'cleared');
    assert.ok(has(logs, 'left-on alert cleared'));
  });

  it('counts thermostat idle (pilot) as on', async () => {
    const { ctrl, fake } = await setup((f) => {
      f.setOn(0xff);
      f.room = 250;
    }, { leftOnAlertMs: 900 });
    assert.equal(await ctrl.requestThermostat(20), true);
    await waitUntil(() => ctrl.lastStatus?.state === 'pilot', 2_000, 'thermostat idle');
    await waitUntil(() => ctrl.view.leftOnAlert, 2_000, 'alert while idling at pilot');
    assert.equal(fake.count('10'), 0);
  });

  it('manual standby (pilot only) does not count', async () => {
    const { ctrl } = await setup((f) => f.setOn(0xff), { leftOnAlertMs: 700 });
    assert.equal(await ctrl.requestStandby(), true);
    await sleep(1_200);
    assert.equal(ctrl.view.leftOnAlert, false);
  });

  it('flame changes do not restart the clock; a turn-off does', async () => {
    const { ctrl } = await setup((f) => f.setOn(0xc0), { leftOnAlertMs: 900 });
    await sleep(500);
    assert.equal(await ctrl.requestFlame(0x90), true);
    await waitUntil(() => ctrl.view.leftOnAlert, 1_500, 'alert despite the flame change');
  });

  it('optionally switches the fire off', async () => {
    const { ctrl, fake, logs } = await setup((f) => f.setOn(0xc0), { leftOnAlertMs: 400, leftOnSwitchOff: true });
    await waitUntil(() => fake.count('10') > 0, 2_000, 'auto-off sent');
    await waitUntil(() => ctrl.lastStatus?.state === 'off', 2_000, 'off');
    assert.ok(has(logs, 'left-on auto-off is enabled'));
  });

  it('is off when leftOnAlertMs is 0', async () => {
    const { ctrl } = await setup((f) => f.setOn(0xc0), { leftOnAlertMs: 0 });
    await sleep(500);
    assert.equal(ctrl.view.leftOnAlert, false);
  });
});

describe('thermostat', () => {
  it('target set while off is saved, does not light the fire, and applies at the next switch-on', async () => {
    const { ctrl, fake, logs } = await setup();
    assert.equal(await ctrl.requestThermostat(25), true);
    await sleep(300);
    assert.equal(fake.count('1A'), 0, 'a target change must not ignite');
    assert.equal(ctrl.view.power, 'off');
    assert.equal(ctrl.view.targetTemperature, 25);
    assert.ok(has(logs, 'saved – the fire stays off'));
    assert.equal(await ctrl.requestOn(), true);
    assert.equal(fake.count('1A'), 1);
    assert.equal(ctrl.lastStatus?.mode, 'thermostat');
    assert.equal(ctrl.lastStatus?.targetTemperature, 25);
    assert.ok(has(logs, 'Thermostat 25.0 °C'));
    assert.equal(ctrl.view.mode, 'thermostat');
  });

  it('room warmer than the target: idles at pilot, reported as thermostat, not as a handset change', async () => {
    const { ctrl, logs } = await setup((f) => f.setOn(0xff));
    assert.equal(await ctrl.requestThermostat(15), true);
    await waitUntil(() => ctrl.lastStatus?.state === 'pilot', 2_000, 'idle');
    assert.equal(ctrl.view.power, 'pilot');
    assert.equal(ctrl.view.mode, 'thermostat');
    assert.ok(has(logs, 'Thermostat: room is warm enough'));
    assert.ok(!has(logs, 'Changed on handset: pilot only'));
  });

  it('raising the target relights by itself; switching on while idle does not leave thermostat mode', async () => {
    const { ctrl, fake, logs } = await setup((f) => f.setOn(0xff));
    assert.equal(await ctrl.requestThermostat(15), true);
    await waitUntil(() => ctrl.lastStatus?.state === 'pilot', 2_000, 'idle');
    assert.equal(await ctrl.requestOn(), true);
    assert.equal(fake.count('16'), 0, 'no flame command');
    assert.equal(await ctrl.requestThermostat(24), true);
    await waitUntil(() => ctrl.lastStatus?.state === 'on', 2_000, 'heating again');
    assert.equal(fake.count('B201'), 1, 'thermostat mode sent once');
    assert.ok(has(logs, 'Thermostat: heating'));
  });

  it('slider drags on the target are coalesced', async () => {
    const { ctrl, fake } = await setup((f) => f.setOn(0xff));
    const results = [20, 21, 22, 23].map((t) => ctrl.requestThermostat(t));
    assert.equal(ctrl.view.targetTemperature, 23);
    assert.deepEqual(await Promise.all(results), [true, true, true, true]);
    assert.equal(fake.received.filter((c) => c.startsWith('B2FD')).length, 1);
  });

  it('boost is refused at manual standby (pilot only)', async () => {
    const { ctrl, fake } = await setup((f) => f.setOn(0xff));
    assert.equal(await ctrl.requestStandby(), true);
    assert.equal(await ctrl.requestAux(false), false);
    await sleep(200);
    assert.equal(fake.count('2000'), 0);
    assert.equal(ctrl.lastStatus?.state, 'pilot');
  });

  it('a saved target is applied when a switch-on had to wait for the re-ignite delay', async () => {
    const { ctrl } = await setup((f) => f.setOn(0xff));
    assert.equal(await ctrl.requestOff(), true);
    assert.equal(await ctrl.requestThermostat(22), true);
    assert.equal(ctrl.view.targetTemperature, 22);
    assert.equal(await ctrl.requestOn(), true, 'waited, then lit');
    assert.equal(ctrl.lastStatus?.mode, 'thermostat');
    assert.equal(ctrl.lastStatus?.targetTemperature, 22);
  });

  it('off from thermostat mode is verified as usual, without a "manual mode" handset log', async () => {
    const { ctrl, logs } = await setup((f) => f.setOn(0xff));
    assert.equal(await ctrl.requestThermostat(25), true);
    assert.equal(await ctrl.requestOff(), true);
    await waitUntil(() => ctrl.lastStatus?.state === 'off', 2_000, 'off');
    assert.equal(ctrl.view.mode, 'manual');
    await sleep(300);
    assert.ok(!has(logs, 'Changed on handset: manual mode'));
  });

  it('target is clamped to 5–36 °C in 0.5 steps', async () => {
    const { ctrl } = await setup((f) => f.setOn(0xff));
    assert.equal(await ctrl.requestThermostat(40.2), true);
    assert.equal(ctrl.lastStatus?.targetTemperature, 36);
    assert.equal(await ctrl.requestThermostat(21.3), true);
    assert.equal(ctrl.lastStatus?.targetTemperature, 21.5);
  });
});

/** Wraps a link and delays every send, like a send that first has to reconnect. */
class SlowLink extends EventEmitter implements FireplaceLink {
  constructor(private readonly inner: Connection, private readonly delayMs: number) {
    super();
    inner.on('status', (st) => this.emit('status', st));
    inner.on('reachable', (r) => this.emit('reachable', r));
  }

  get reachable(): boolean {
    return this.inner.reachable;
  }

  async send(data: Buffer, label: string, cancelled?: () => boolean): Promise<boolean> {
    await sleep(this.delayMs);
    return this.inner.send(data, label, cancelled);
  }

  setFastPolling(on: boolean): void {
    this.inner.setFastPolling(on);
  }

  requestStatus(): void {
    this.inner.requestStatus();
  }

  reset(reason: string): void {
    this.inner.reset(reason);
  }
}

describe('off is never held up', () => {
  it('an off during a slow (reconnecting) ignite send cancels the ignite and goes out at once', async () => {
    const { fake, conn, logs } = await setup();
    const slow = new SlowLink(conn, 1_000);
    const log = new FireplaceLogger({ info: (m) => logs.push('INFO ' + m), warn: (m) => logs.push('WARN ' + m),
      error: (m) => logs.push('ERROR ' + m), debug: () => undefined }, 'Slow', false);
    const ctrl = new FireplaceController(slow, log, DEFAULT_OPTIONS, FAST_CTRL);
    rigs.push({ fake, conn, ctrl, logs, views: [] });
    await waitUntil(() => ctrl.lastStatus !== undefined, 2_000, 'status');
    const on = ctrl.requestOn();
    await sleep(100);
    const t0 = Date.now();
    const off = ctrl.requestOff();
    assert.equal(await on, false);
    await waitUntil(() => fake.count('10') > 0, 3_000, 'off sent');
    assert.ok(Date.now() - t0 < 1_500, 'off went out with only its own send delay');
    assert.equal(await off, true);
    await sleep(1_200);
    assert.equal(fake.count('1A'), 0, 'the pre-empted ignite was never sent');
  });

  it('a shutdown that starts but never finishes is retried and then raises the alert', async () => {
    const { ctrl, fake, logs } = await setup((f) => {
      f.setOn(0xff);
      f.shutdownStalls = true;
    }, { commandRetries: 1 });
    assert.equal(await ctrl.requestOff(), false);
    assert.equal(fake.count('10'), 2);
    assert.ok(has(logs, 'did not go off'));
    assert.equal(ctrl.view.alert, true);
    assert.ok(!has(logs, 'Off confirmed'));
  });

  it('a stalled shutdown is resent promptly, not after the full wait', async () => {
    const { ctrl } = await setup((f) => {
      f.setOn(0xff);
      f.shutdownStalls = true;
    }, { commandRetries: 1 });
    const t0 = Date.now();
    assert.equal(await ctrl.requestOff(), false);
    assert.ok(Date.now() - t0 < 2 * (300 + 800), `took ${Date.now() - t0} ms`);
  });
});

describe('nothing lights the fire late or by surprise', () => {
  it('a connection is reset, not just closed, when a command is given up', async () => {
    const { ctrl, conn, fake } = await setup((f) => {
      f.ignoreIgnite = 9;
    });
    const resets: string[] = [];
    const reset = conn.reset.bind(conn);
    conn.reset = (reason) => {
      resets.push(reason);
      reset(reason);
    };
    const [client] = fake.clients;
    const ended = new Promise<string>((resolve) => {
      client.once('error', (err: NodeJS.ErrnoException) => resolve(err.code ?? 'error'));
      client.once('end', () => resolve('closed politely'));
    });
    assert.equal(await ctrl.requestOn(), false);
    assert.deepEqual(resets, ['on was given up']);
    assert.equal(await ended, 'ECONNRESET');
    await waitUntil(() => fake.clients.size > 0, 2_000, 'connected again');
    assert.equal(ctrl.view.power, 'off');
  });

  it('a flame level in the same scene as off does not light it, in either order', async () => {
    for (const lit of [false, true]) {
      for (const flameFirst of [false, true]) {
        const { ctrl, fake } = await setup((f) => {
          if (lit) {
            f.setOn();
          }
        });
        if (flameFirst) {
          void ctrl.requestFlame(0xc0);
        }
        const off = ctrl.requestOff();
        if (!flameFirst) {
          assert.equal(await ctrl.requestFlame(0xc0), true);
        }
        assert.equal(await off, true);
        await sleep(700);
        assert.equal(fake.count('1A'), 0);
        assert.equal(fake.lit, false, `lit ${lit}, flame first ${flameFirst}`);
      }
    }
  });

  it('a scene with off and a flame level does not light it during an ignition either', async () => {
    for (const wait of [20, 200, 380]) {
      const { ctrl, fake } = await setup();
      void ctrl.requestOn();
      await waitUntil(() => fake.count('1A') > 0, 1_000, 'ignite');
      await sleep(wait);
      const off = ctrl.requestOff();
      assert.equal(await ctrl.requestFlame(0xc0), true);
      assert.equal(await off, true);
      await sleep(900);
      assert.equal(fake.count('1A'), 1, `after ${wait} ms`);
      assert.equal(fake.lit, false);
    }
  });

  it('on straight after an off that stopped an ignition is a new request', async () => {
    const { ctrl, fake } = await setup();
    void ctrl.requestOn();
    await waitUntil(() => fake.count('1A') > 0, 1_000, 'ignite');
    void ctrl.requestOff();
    assert.equal(await ctrl.requestOn(), true);
    assert.equal(fake.lit, true);
  });

  it('what waits for the fire to light is not too late', async () => {
    const { ctrl, fake } = await setup(undefined, {}, {}, { commandMaxAgeMs: 300 });
    await ctrl.requestThermostat(25);
    assert.equal(await ctrl.requestOn(), true);
    assert.equal(fake.mode, '1002');
  });

  it('a flame level set while off is still running is refused; set after it, it lights the fire', async () => {
    const { ctrl, fake } = await setup((f) => f.setOn());
    const off = ctrl.requestOff();
    await sleep(150);
    const failures = ctrl.failures;
    assert.equal(await ctrl.requestFlame(0xc0), false);
    assert.equal(ctrl.failures, failures + 1);
    assert.equal(await off, true);
    await sleep(150);
    assert.equal(await ctrl.requestFlame(0xc0), true);
    assert.equal(fake.lit, true);
  });

  it('an on that waited for an off that failed is given up', async () => {
    const { ctrl, fake } = await setup((f) => {
      f.setOn(0xc0);
      f.ignoreOff = 99;
    });
    const off = ctrl.requestOff();
    const on = ctrl.requestOn();
    assert.equal(await off, false);
    assert.equal(await on, false);
    await sleep(300);
    assert.equal(fake.count('1A'), 0);
  });

  it('what is waiting is given up when the fireplace becomes unreachable, and not sent when it returns', async () => {
    const { ctrl, fake, conn } = await setup();
    const { port } = fake;
    await fake.goOffline();
    const off = ctrl.requestOff();
    const on = ctrl.requestOn();
    assert.equal(await on, false);
    await off;
    await fake.start(port);
    await waitUntil(() => conn.reachable, 3_000, 'back');
    await sleep(500);
    assert.equal(fake.count('1A'), 0);
    assert.equal(ctrl.view.power, 'off');
  });

  it('a command that had to wait too long is given up', async () => {
    const { ctrl, fake } = await setup((f) => {
      f.setOn();
      f.shutdownStalls = true;
    }, {}, {}, { commandMaxAgeMs: 100 });
    const off = ctrl.requestOff();
    const on = ctrl.requestOn();
    await sleep(200);
    fake.shutdownStalls = false;
    assert.equal(await off, true);
    assert.equal(await on, false);
    assert.equal(fake.count('1A'), 0);
  });

  it('cancelWaiting drops an on that still waits, but not one that has begun', async () => {
    const { ctrl, fake } = await setup((f) => f.setOn());
    assert.equal(await ctrl.requestOff(), true);
    const waiting = ctrl.requestOn(); // reigniteLockoutMs
    await sleep(100);
    ctrl.cancelWaiting();
    assert.equal(await waiting, false);
    await sleep(800);
    assert.equal(fake.count('1A'), 0);
    const begun = ctrl.requestOn();
    await waitUntil(() => fake.count('1A') > 0, 1_000, 'ignite');
    ctrl.cancelWaiting();
    assert.equal(await begun, true);
  });

  it('a target temperature does not relight the burner from pilot only', async () => {
    const { ctrl, fake } = await setup((f) => f.setOn());
    void ctrl.requestThermostat(30);
    assert.equal(await ctrl.requestStandby(), true); // one scene
    assert.equal(await ctrl.requestThermostat(30), true);
    await sleep(500);
    assert.equal(fake.lit, false);
    assert.equal(ctrl.view.power, 'pilot');
    assert.equal(ctrl.view.targetTemperature, 30);
  });
});

describe('off is only believed with proof', () => {
  it('not in the pause of an ignition: it is sent again when the fire lights after all', async () => {
    const { ctrl, fake } = await setup((f) => {
      f.ignitionGapMs = 700;
    });
    void ctrl.requestOn();
    await waitUntil(() => fake.count('1A') > 0 && !fake.igniting, 2_000, 'pause');
    await sleep(100);
    fake.ignoreOff = 2;
    assert.equal(await ctrl.requestOff(), true);
    await sleep(1_000);
    assert.equal(fake.lit, false);
    assert.equal(fake.guard, false);
    assert.ok(fake.count('10') >= 3);
  });

  it('a failed ignition ends in a confirmed off, without an alert', async () => {
    const { ctrl } = await setup((f) => {
      f.igniteFails = true;
    });
    void ctrl.requestOn();
    await sleep(500);
    assert.equal(await ctrl.requestOff(), true);
    assert.equal(ctrl.view.alert, false);
  });

  it('a flame that seems to have gone out does not clear the alert', async () => {
    const { ctrl, fake, logs } = await setup((f) => {
      f.setOn();
      f.ignoreOff = 99;
    });
    assert.equal(await ctrl.requestOff(), false);
    assert.equal(ctrl.view.alert, true);
    fake.flameOut();
    await waitUntil(() => has(logs, 'The flame went out'), 4_000, 'flame-out');
    await sleep(1_500);
    assert.equal(ctrl.view.alert, true);
    assert.ok(!has(logs, 'alert cleared'));
  });

  it('raises the alert when the connection was lost right after an ignite', async () => {
    const { ctrl, fake } = await setup();
    void ctrl.requestOn();
    await waitUntil(() => fake.count('1A') > 0, 1_000, 'ignite');
    await fake.goOffline();
    const start = Date.now();
    assert.equal(await ctrl.requestOff(), false);
    assert.ok(Date.now() - start < 1_700, 'not after waiting for proof on a dead connection');
    assert.equal(ctrl.view.alert, true);
  });

  it('is careful after a restart in the middle of an ignition', async () => {
    const { conn, ctrl, fake } = await setup((f) => {
      f.ignitionGapMs = 700;
    });
    void ctrl.requestOn();
    await waitUntil(() => fake.count('1A') > 0 && !fake.igniting, 2_000, 'pause');
    ctrl.stop();
    const next = new FireplaceController(conn, new FireplaceLogger({ info: () => 0, warn: () => 0, error: () => 0, debug: () => 0 }, 'R', false),
      DEFAULT_OPTIONS, FAST_CTRL, { mayBeLit: true });
    rigs.push({ fake, conn, ctrl: next, logs: [], views: [] });
    await waitUntil(() => next.lastStatus !== undefined, 1_000, 'status');
    fake.ignoreOff = 1;
    assert.equal(await next.requestOff(), true);
    await sleep(900);
    assert.equal(fake.lit, false);
    assert.equal(fake.guard, false);
  });

  it('remembers across a restart whether the fire may be lit, and a raised alert', async () => {
    const offline = async (memory: ControllerMemory) => {
      const { conn, ctrl, fake } = await setup((f) => f.setOn());
      await fake.goOffline();
      const lines: string[] = [];
      const sink: LogSink = { info: (m) => lines.push(m), warn: (m) => lines.push(m), error: (m) => lines.push(m), debug: () => undefined };
      const next = new FireplaceController(conn, new FireplaceLogger(sink, 'R', false), DEFAULT_OPTIONS, FAST_CTRL, memory);
      rigs.push({ fake, conn, ctrl: next, logs: lines, views: [] });
      ctrl.stop();
      return next;
    };
    assert.equal((await offline({ mayBeLit: true, alert: true })).view.alert, true);
    const lit = await offline({ mayBeLit: true });
    assert.equal(lit.view.alert, false);
    await lit.requestOff();
    assert.equal(lit.view.alert, true);
    const off = await offline({ mayBeLit: false });
    await off.requestOff();
    assert.equal(off.view.alert, false, 'it was off when last heard of');
    const remembered: ControllerMemory[] = [];
    const { ctrl, fake } = await setup();
    ctrl.on('memory', (m: ControllerMemory) => remembered.push(m));
    void ctrl.requestOn();
    await waitUntil(() => fake.count('1A') > 0, 1_000, 'ignite');
    assert.deepEqual(remembered[0], { mayBeLit: true, alert: false });
    await ctrl.requestOff();
    assert.deepEqual(remembered.at(-1), { mayBeLit: false, alert: false });
  });
});

describe('reconnecting', () => {
  it('a module that accepts and hangs up again is tried ever more slowly', async () => {
    let connections = 0;
    const server = createServer((socket) => {
      connections++;
      socket.destroy();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const log = new FireplaceLogger({ info: () => 0, warn: () => 0, error: () => 0, debug: () => 0 }, 'B', false);
    const conn = new Connection('127.0.0.1', (server.address() as AddressInfo).port, log, { ...FAST_CONN, backoffMinMs: 20, backoffMaxMs: 5_000 });
    conn.start();
    await sleep(1_200);
    conn.stop();
    server.close();
    assert.ok(connections >= 4 && connections <= 7, String(connections));
  });
});
