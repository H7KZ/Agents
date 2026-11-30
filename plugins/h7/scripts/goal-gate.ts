import { currentVerdict, readGateState, realEnv, saveGateState, type GoalEnv } from './goal.ts';
import { readAll } from './guard-core.ts';

/** Consecutive blocks with nothing changed (same evidence, HEAD, journal length and reasons) after which the gate lets the session stop. */
export const MAX_IDLE_BLOCKS = 5;
const MAX_REASONS = 6;

export interface GateResult {
  stdout: string;
  stderr: string;
}

/**
 * Stop hook registered by /h7:goal's frontmatter. Blocks while the goal's verdict is `open` (something the agent can still do);
 * lets the session stop when it is `done` or `halted` (only a human can move it on), printing the computed headline.
 * Ignores stop_hook_active (true on every continuation a Stop hook caused); bounded instead by MAX_IDLE_BLOCKS without progress.
 * Fails open on internal errors: a broken gate must never trap the session.
 */
export function goalGate(input: string, makeEnv: (cwd: string) => GoalEnv = realEnv, fallbackCwd: string = process.cwd()): GateResult {
  try {
    const parsed = JSON.parse(input) as { cwd?: unknown };
    const cwd = typeof parsed.cwd === 'string' && parsed.cwd !== '' ? parsed.cwd : fallbackCwd;
    const env = makeEnv(cwd);
    const current = currentVerdict(env);
    if (current === null) return { stdout: '', stderr: '' };
    const { verdict, place, fingerprint } = current;
    if (verdict.state !== 'open') {
      saveGateState(place, { fingerprint: '', blocks: 0 }, env);
      return { stdout: '', stderr: `h7 goal: ${verdict.headline}. Print the report: goal.ts report\n` };
    }
    const last = readGateState(place, env);
    const blocks = last.fingerprint === fingerprint ? last.blocks + 1 : 1;
    if (blocks > MAX_IDLE_BLOCKS) {
      saveGateState(place, { fingerprint, blocks: 0 }, env);
      return { stdout: '', stderr: `h7 goal: ${MAX_IDLE_BLOCKS} stops in a row with no progress; allowing stop. ${verdict.headline}\n` };
    }
    saveGateState(place, { fingerprint, blocks }, env);
    const shown = verdict.reasons.slice(0, MAX_REASONS).join('; ');
    const more = verdict.reasons.length > MAX_REASONS ? ` (+${verdict.reasons.length - MAX_REASONS} more: goal.ts done)` : '';
    const reason = `${verdict.headline}: ${shown}${more}. Keep going: fix, commit, goal.ts prove <id>, goal.ts done. Park what needs a human (run-journal.ts park).`;
    return { stdout: JSON.stringify({ decision: 'block', reason }), stderr: '' };
  } catch (error) {
    return { stdout: '', stderr: `h7 goal gate: ${(error as Error).message}, allowing stop\n` };
  }
}

if (import.meta.main) {
  const result = goalGate(await readAll(process.stdin));
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
}
