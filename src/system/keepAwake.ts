import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Keeps the laptop from sleeping while Agent Bond runs — closing the lid or leaving it idle no longer
 * suspends it (the screen still locks). It holds a systemd "block" inhibitor, so nothing else changes:
 * other programs keep running, and you can still suspend from the menu.
 *
 * On battery it lets go below a safety level (so a closed laptop in a bag never runs flat) and takes
 * hold again once charging.
 */
export interface Battery {
  percent: number;
  charging: boolean;
}

export interface KeepAwakeStatus {
  enabled: boolean;
  holding: boolean;
  reason: string;
  battery: Battery | null;
}

export function readBattery(root = '/sys/class/power_supply'): Battery | null {
  try {
    const supplies = fs.readdirSync(root);
    const bat = supplies.find((s) => /^BAT/i.test(s));
    if (!bat) return null;
    const percent = Number(fs.readFileSync(path.join(root, bat, 'capacity'), 'utf8').trim());
    const status = fs.readFileSync(path.join(root, bat, 'status'), 'utf8').trim().toLowerCase();
    const acOnline = supplies
      .filter((s) => /^(AC|ADP|ACAD)/i.test(s))
      .some((s) => {
        try {
          return fs.readFileSync(path.join(root, s, 'online'), 'utf8').trim() === '1';
        } catch {
          return false;
        }
      });
    if (!Number.isFinite(percent)) return null;
    return { percent, charging: acOnline || status === 'charging' || status === 'full' || status === 'not charging' };
  } catch {
    return null;
  }
}

export class KeepAwake extends EventEmitter {
  private child: ChildProcess | null = null;
  private timer: NodeJS.Timeout | null = null;
  private reason = 'starting';
  private lowBatteryNoticed = false;

  constructor(
    private readonly opts: {
      isEnabled: () => boolean;
      /** Let the laptop sleep on battery at or below this level (default 15%). */
      minBatteryPercent?: number;
      readBattery?: () => Battery | null;
      /** The command that holds the lock (tests replace it). */
      command?: string[];
    }
  ) {
    super();
  }

  public start(intervalMs = 60_000): void {
    this.check();
    if (this.timer) return;
    this.timer = setInterval(() => this.check(), intervalMs);
    this.timer.unref?.();
  }

  public stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.release();
  }

  public status(): KeepAwakeStatus {
    return { enabled: this.opts.isEnabled(), holding: this.child !== null, reason: this.reason, battery: (this.opts.readBattery ?? readBattery)() };
  }

  /** Decide whether to hold the lock right now (exposed for tests and after a settings change). */
  public check(): void {
    const battery = (this.opts.readBattery ?? readBattery)();
    const min = this.opts.minBatteryPercent ?? 15;
    if (!this.opts.isEnabled()) {
      this.reason = 'switched off';
      this.release();
      return;
    }
    if (battery && !battery.charging && battery.percent <= min) {
      this.reason = `battery at ${battery.percent}% — letting the laptop sleep until it's charging`;
      if (!this.lowBatteryNoticed) {
        this.lowBatteryNoticed = true;
        this.emit('low_battery', battery);
      }
      this.release();
      return;
    }
    this.lowBatteryNoticed = false;
    this.reason = battery ? (battery.charging ? 'plugged in' : `on battery (${battery.percent}%)`) : 'no battery';
    this.hold();
  }

  private hold(): void {
    if (this.child) return;
    const cmd = this.opts.command ?? [
      'systemd-inhibit',
      '--what=sleep:idle:handle-lid-switch',
      '--mode=block',
      '--who=Agent Bond',
      '--why=Answering WhatsApp — the laptop stays awake (closing the lid is fine)',
      'sleep',
      'infinity',
    ];
    try {
      const child = spawn(cmd[0], cmd.slice(1), { stdio: 'ignore' });
      child.on('error', (err) => {
        if (this.child === child) this.child = null;
        this.reason = `couldn't keep the laptop awake: ${err.message}`;
        this.emit('failed', err);
      });
      child.on('exit', () => {
        if (this.child === child) this.child = null; // re-taken on the next check
      });
      this.child = child;
      this.emit('holding');
    } catch (err) {
      this.reason = `couldn't keep the laptop awake: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  private release(): void {
    const child = this.child;
    this.child = null;
    if (child && child.exitCode === null) {
      try {
        child.kill('SIGTERM');
      } catch {
        /* already gone */
      }
      this.emit('released');
    }
  }
}
