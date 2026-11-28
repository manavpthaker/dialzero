// The Mac rebooted (a kernel panic at night can leave nothing running until someone logs in). On the first server
// start after a boot, note the boot time, when the assistant came back, and whether a panic report was written. For
// a day after, the morning check-in and every owner reply lead with one line, so a reboot never passes quietly.
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { getMemory, setMemory } from './db.js';
import { getBotName, getTimezone } from './config.js';

const GROUP = 'reboot';
const PANIC_DIR = '/Library/Logs/DiagnosticReports';
export interface Reboot { boot: string; back: string; crashed: boolean; why: string | null }

export function bootTime(): Date | null {
  try {
    const m = execFileSync('sysctl', ['-n', 'kern.boottime'], { encoding: 'utf8' }).match(/sec = (\d+)/);
    return m ? new Date(Number(m[1]) * 1000) : null;
  } catch { return null; }
}

/** A panic report written since the boot (macOS writes it at the next login): the reason line, shortened. */
export function panicSince(boot: Date, dir = PANIC_DIR): { crashed: boolean; why: string | null } {
  let files: string[] = [];
  try { files = readdirSync(dir).filter((f) => /^panic-full-.*\.panic$/.test(f)); } catch { return { crashed: false, why: null }; }
  const fresh = files.map((f) => join(dir, f)).filter((p) => { try { return statSync(p).mtimeMs >= boot.getTime() - 60_000; } catch { return false; } });
  if (!fresh.length) return { crashed: false, why: null };
  let why: string | null = null;
  try {
    const head = readFileSync(fresh[0], 'utf8').slice(0, 200_000);
    const s = head.match(/"panicString"\s*:\s*"([^"\\]*(?:\\.[^"\\]*)*)"/)?.[1] ?? '';
    const flat = s.replace(/\\n/g, ' ');
    // The reason after "panic(cpu N caller …): ", e.g. "watchdog timeout: no checkins from watchdogd in 94 seconds".
    why = (flat.match(/watchdog timeout[^,(]*/i)?.[0] ?? flat.match(/^panic\([^)]*\):\s*([^,(]{1,100})/)?.[1] ?? null)?.trim().slice(0, 100) ?? null;
  } catch { /* no reason line */ }
  return { crashed: true, why };
}

/** Call once at server start. Records the boot the first time this boot is seen. */
export function noteStart(now = new Date(), boot = bootTime(), dir = PANIC_DIR): Reboot | null {
  if (!boot) return null;
  const prev = getMemory(GROUP, 'last');
  try { if (prev && (JSON.parse(prev) as Reboot).boot === boot.toISOString()) return null; } catch { /* rewrite it */ }
  const p = panicSince(boot, dir);
  const r: Reboot = { boot: boot.toISOString(), back: now.toISOString(), crashed: p.crashed, why: p.why };
  setMemory(GROUP, 'last', JSON.stringify(r));
  return r;
}

/** The core start key: note this boot and log it. */
export function startRebootWatch(): void {
  const r = noteStart();
  if (r) console.log(`[reboot] booted ${r.boot}, back ${r.back}${r.crashed ? `, crashed: ${r.why ?? 'panic report'}` : ''}`);
}

const at = (iso: string) => new Date(iso).toLocaleString('en-US', { timeZone: getTimezone(), weekday: 'short', hour: 'numeric', minute: '2-digit' });
/** The line for the morning check-in and replies, for 24 hours after the assistant came back; null otherwise. */
export function rebootLine(now = Date.now()): string | null {
  let r: Reboot;
  try { r = JSON.parse(getMemory(GROUP, 'last') ?? '') as Reboot; } catch { return null; }
  if (!r?.boot || now - Date.parse(r.back) > 24 * 3_600_000) return null;
  const gap = Date.parse(r.back) - Date.parse(r.boot);
  const waited = gap > 15 * 60_000 ? `, and ${getBotName()} was off until ${at(r.back)} (waiting for a login)` : '';
  const how = r.crashed ? `crashed${r.why ? ` (${r.why})` : ''} and restarted` : 'restarted';
  return `This Mac ${how} at ${at(r.boot)}${waited}`;
}
