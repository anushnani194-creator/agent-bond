import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isLibraryError } from '../src/system/crashGuard.js';
import { KeepAwake, readBattery, type Battery } from '../src/system/keepAwake.js';

const tmp: string[] = [];
const awakes: KeepAwake[] = [];
afterEach(() => {
  for (const a of awakes.splice(0)) a.stop();
  for (const d of tmp.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
const settle = () => new Promise((r) => setTimeout(r, 50));

describe('keeping the laptop awake', () => {
  it('holds the lock, lets go on low battery, and takes it back when charging', async () => {
    let battery: Battery | null = { percent: 80, charging: false };
    let enabled = true;
    const events: string[] = [];
    const ka = new KeepAwake({ isEnabled: () => enabled, readBattery: () => battery, command: ['sleep', '30'] });
    awakes.push(ka);
    for (const e of ['holding', 'released', 'low_battery']) ka.on(e, () => events.push(e));

    ka.check();
    expect(ka.status()).toMatchObject({ holding: true, reason: 'on battery (80%)' });

    battery = { percent: 12, charging: false };
    ka.check();
    ka.check(); // the low-battery warning is sent once, not every minute
    expect(ka.status().holding).toBe(false);
    expect(ka.status().reason).toMatch(/battery at 12%/);

    battery = { percent: 12, charging: true };
    ka.check();
    expect(ka.status()).toMatchObject({ holding: true, reason: 'plugged in' });

    enabled = false;
    ka.check();
    expect(ka.status()).toMatchObject({ holding: false, reason: 'switched off' });
    expect(events).toEqual(['holding', 'low_battery', 'released', 'holding', 'released']);
  });

  it('takes the lock again if the holder process dies', async () => {
    const ka = new KeepAwake({ isEnabled: () => true, readBattery: () => null, command: ['sleep', '0.01'] });
    awakes.push(ka);
    ka.check();
    await new Promise((r) => setTimeout(r, 200));
    expect(ka.status().holding).toBe(false);
    ka.check();
    expect(ka.status()).toMatchObject({ holding: true, reason: 'no battery' });
  });

  it('reads the battery from /sys', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-ps-'));
    tmp.push(root);
    fs.mkdirSync(path.join(root, 'BAT0'));
    fs.mkdirSync(path.join(root, 'AC'));
    fs.writeFileSync(path.join(root, 'BAT0', 'capacity'), '10\n');
    fs.writeFileSync(path.join(root, 'BAT0', 'status'), 'Discharging\n');
    fs.writeFileSync(path.join(root, 'AC', 'online'), '0\n');
    expect(readBattery(root)).toEqual({ percent: 10, charging: false });
    fs.writeFileSync(path.join(root, 'AC', 'online'), '1\n');
    expect(readBattery(root)).toEqual({ percent: 10, charging: true });
  });
});

describe('crash guards', () => {
  it('survives the WhatsApp library error that caused the crash loop, but not our own bugs', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bond-crash-'));
    tmp.push(dir);
    const guard = path.resolve('src/system/crashGuard.ts');
    const script = (body: string) => {
      const f = path.join(dir, `s${Math.random()}.ts`);
      fs.writeFileSync(f, `import { installCrashGuards } from ${JSON.stringify(guard)};\ninstallCrashGuards();\n${body}\nsetTimeout(() => { console.log('ALIVE'); process.exit(0); }, 150);\n`);
      try {
        return execFileSync(process.execPath, ['--import', 'tsx', f], { stdio: 'pipe' }).toString();
      } catch (err) {
        return `EXIT ${(err as { status: number }).status}`;
      }
    };
    // What Baileys threw: a Boom 'bad-request' from sendRetryRequest, never caught.
    expect(script(`Promise.reject(Object.assign(new Error('bad-request'), { isBoom: true }));`)).toMatch(/ALIVE/);
    expect(script(`setTimeout(() => { throw Object.assign(new Error('bad-request'), { isBoom: true }); }, 10);`)).toMatch(/ALIVE/);
    expect(script(`setTimeout(() => { throw new TypeError('our own bug'); }, 10);`)).toBe('EXIT 1');
    expect(isLibraryError(Object.assign(new Error('x'), { stack: 'at node_modules/libsignal/src/session_cipher.js' }))).toBe(true);
  });
});
