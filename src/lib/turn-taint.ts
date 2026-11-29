// A turn that read outside content (a web page, a search, an email, the record) can't let an "always" rule act on
// its own: the content might be what asked for the action. Those turns still run what the owner's own words asked
// for; a rule-covered action the owner didn't ask for comes back as "Go?" instead.

const seen = new Map<string, number>();
const KEEP_MS = 30 * 60_000;

/** Tools whose results carry words someone other than the owner wrote. Erring wide only costs a "Go?". */
const OUTSIDE_TOOL = /web|search|fetch|browse|browser|page|site|email|mail|inbox|gmail|recall|record|omi|transcript|imessage_history|read_|messages/i;

export function noteToolResult(turnId: string | undefined, toolName: string, output: unknown): void {
  if (!turnId) return;
  const text = typeof output === 'string' ? output : '';
  if (OUTSIDE_TOOL.test(toolName) || text.includes('<untrusted source=')) {
    seen.set(turnId, Date.now());
    for (const [k, at] of seen) if (Date.now() - at > KEEP_MS) seen.delete(k);
  }
}

export function turnReadOutside(turnId: string | undefined): boolean {
  return !!turnId && seen.has(turnId);
}

/** Tests only. */
export function clearTurnTaint(): void { seen.clear(); }
