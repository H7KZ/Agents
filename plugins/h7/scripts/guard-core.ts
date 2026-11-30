import { readFileSync, realpathSync } from 'node:fs';
import { join, posix } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { createGit, snapshotRunner, spawnRunner, type Runner } from './git.ts';
import { realDisk, type Disk } from './gitfiles.ts';
import { appendDisabledOnce, appendLog, type LogEntry } from './log.ts';
import { makePaths, type Realpath } from './paths.ts';
import { isReadOnly } from './readonly-command.ts';
import { withScratch } from './workspace.ts';
import { classifyMcpTool } from './rules-mcp.ts';
import { pickDecision, scan } from './scan.ts';
import { takeSnapshot } from './snapshot.ts';
import { newState, IGNORED_LOSS, type Ctx, type Decision } from './types.ts';
import { isUnattended, realProbe, type Probe } from './unattended.ts';

export interface Deps {
  /** Filesystem view; defaults to the real disk. */
  disk?: Disk;
  platform: string;
  runner: Runner;
  realpath: Realpath;
  homedir: string;
  tmpdir: string;
  fallbackCwd: string;
  now: () => Date;
  /** Reads <home>/.h7/guard.json; returns null when absent. Defaults to the real file. */
  readConfig?: (home: string) => string | null;
  /** Disk view for the unattended check; defaults to the real disk. */
  probe?: Probe;
  /** Runner for the recovery snapshot (longer timeout); defaults to `runner`. */
  snapshotRunner?: Runner;
}

/** What an ASK decision becomes: a prompt (default), silently allowed, or turned into a block. */
export type AskMode = 'prompt' | 'allow' | 'deny';

const ASK_MODES: readonly string[] = ['prompt', 'allow', 'deny'];

function readGuardConfig(home: string): string | null {
  try {
    return readFileSync(join(home, '.h7', 'guard.json'), 'utf8');
  } catch {
    return null;
  }
}

/**
 * H7_GUARD_ASK wins over ~/.h7/guard.json {"ask": ...}; an unknown value or an unreadable file means prompt.
 * With nothing configured the guard follows the session: allow under bypassPermissions (the user already chose to
 * trust the agent, so the guard does not add its own prompts), else prompt. Hard blocks never change.
 */
export function askMode(env: Record<string, string | undefined>, home: string, read: (home: string) => string | null, bypass = false): AskMode {
  const unset: AskMode = bypass ? 'allow' : 'prompt';
  const fromEnv = env.H7_GUARD_ASK;
  if (fromEnv !== undefined) return ASK_MODES.includes(fromEnv) ? (fromEnv as AskMode) : 'prompt';
  const text = read(home);
  if (text === null) return unset;
  try {
    const value = (JSON.parse(text.replace(/^﻿/, '')) as { ask?: unknown }).ask;
    if (value === undefined) return unset;
    return typeof value === 'string' && ASK_MODES.includes(value) ? (value as AskMode) : 'prompt';
  } catch {
    return 'prompt';
  }
}

/** Everything the guard needs, as one object (used by tests that build whole inputs). */
export interface GuardIo extends Deps {
  stdin: string;
  env: Record<string, string | undefined>;
}

export interface GuardResult {
  code: 0 | 2;
  stdout: string;
  stderr: string;
}

const ALLOW: GuardResult = { code: 0, stdout: '', stderr: '' };

interface HookInput {
  tool_name?: unknown;
  tool_input?: { command?: unknown; file_path?: unknown; notebook_path?: unknown };
  cwd?: unknown;
  permission_mode?: unknown;
}

function askResult(reason: string, note: string, mode: AskMode): GuardResult {
  if (mode === 'allow') return { code: 0, stdout: '', stderr: note === '' ? '' : `${note.trim()}
` };
  if (mode === 'deny') {
    return { code: 2, stdout: '', stderr: `${reason} (h7 guard ask mode is deny: find another way or leave it for the user)${note}
` };
  }
  const output = { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: reason } };
  return { code: 0, stdout: `${JSON.stringify(output)}
`, stderr: note === '' ? '' : `${note.trim()}
` };
}

/** An ask in an unattended run: nobody is there to answer, so it is refused at once and the agent parks it. */
function unattendedResult(reason: string, note: string): GuardResult {
  return { code: 2, stdout: '', stderr: `${reason} (unattended run: this needs a human; park it, record it in the journal with run-journal.ts park, continue with other work)${note}
` };
}

const FILE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
// Any mention of the config file name, or a .h7 path segment reached through another directory
// (~/.h7, $HOME/.h7, $X/.h7, C:\Users\me\.h7). A repo-relative ".h7/..." or "./.h7/..." is not matched.
const CONFIG_MENTION = /guard["']*\.["']*json|[^\s"'=:.\\/][\\/]+["']*\.h7(?![\w.-])/i;
// The config name anywhere in the target, plus Windows path forms the containment check cannot
// canonicalise (\\?\, \\.\, UNC shares, NTFS streams after the drive letter): fail closed on those.
const CONFIG_NAME = /guard\.json|^[\\/]{2}|^.{2,}:/i;
const RUNS_PATH = /[\\/]\.h7[\\/]runs(?:[\\/]|$)/i;
const RUNS_MENTION = /\.h7[\\/]+["']?runs(?![\w.-])/i;
// The workspace marker is guard policy too (its scratch list widens what deletes may touch): any spelling of its name, quoted, globbed or as an
// 8.3 short name. Shell commands are refused only together with a write-ish word or redirect, so reading it stays possible.
const MARKER_NAME = /h7["']*-["']*(?:w["']*o["']*r["']*k|[*?[])|h7-wor~\d/i;
// Trusting a marker is the person's decision: any command naming workspace.ts together with trust is refused, whatever the quoting. An extra layer, not the boundary (see SECURITY.md).
const TRUST_REASON = 'Trusting a workspace marker must be done by you, in your own terminal: ask the user to run the workspace.ts trust command themselves.';
const TRUST_COMMAND = (text: string): boolean => {
  const plain = text.replace(/["'`\\^]/g, '').toLowerCase();
  return /workspace\s*\.\s*ts/.test(plain) && /\btrust\b/.test(plain);
};
// Goal records (criteria, evidence, deletion baseline, gate state, integrity allow-list) are written only by goal.ts, attended or not (ADR 0016).
// The path form covers repo mode (.h7/goal) and, by file name, a workspace state dir anywhere.
const GOAL_PATH = /[\\/]\.h7[\\/]goal(?:[\\/]|$)|[\\/]goal[\\/](?:criteria|evidence|baseline|gate|integrity-allow)\.json$/i;
// Matched per token after normalisation (forward slashes, ./ and x/.. resolved), so every check is linear in the command length.
const GOAL_NAMES = /(?:^|\/)\.h7\/goal(?:\/|$)|(?:^|\/)goal\/(?:criteria|evidence|baseline|gate|integrity-allow)\.json$/i;
// The same names unanchored on the whole (de-quoted) text, so a token boundary the splitter misses (code, a glued argument) still matches.
const GOAL_RAW = /\.h7[\\/]+goal(?![\w.-])|goal[\\/]+(?:criteria|evidence|baseline|gate|integrity-allow)\.json/i;
// A glob, brace expansion or variable anywhere under .h7 could name the goal records; so could removing or moving .h7 itself.
// Two linear tests, no backtracking: the token names .h7 and holds a glob, brace or variable character anywhere.
const GOAL_WILD = { test: (t: string): boolean => /\.h7(?=[\/,{}*?[$]|$)/i.test(t) && /[*?[{}$]/.test(t) };
// .h7 itself as a path or a member of a comma list (Remove-Item a,.h7).
const H7_DIR = /(?:^|[\/,{])\.h7\/?(?=[,}]|$)/i;
const MOVE_OR_DELETE = new Set(['rm', 'rmdir', 'del', 'erase', 'rd', 'remove-item', 'ri', 'mv', 'move-item', 'move', 'mi']);
/** The verbs a command word may run: its last path segment and its part before a glued cmd switch, without .exe (`/bin/rm`, `rm.exe`, `del/q`). */
const verbsOf = (word: string): string[] => {
  const lower = word.toLowerCase();
  return [lower.split(/[\\/]/).at(-1) as string, lower.split('/')[0] as string].map((w) => w.replace(/\.exe$/, ''));
};
/**
 * Shell text naming the goal records: tokens split on shell separators after dropping quotes, backticks and carets (and once more without
 * backslash escapes, for .h\7), each path token normalised, so quoting, dot segments and repeated separators cannot hide the name. Commas are
 * not separators (brace expansion keeps its braces and counts as a wildcard).
 */
const GOAL_MENTION = (text: string): boolean => {
  const plain = text.replace(/["'`^]/g, '');
  for (const form of [plain, plain.replace(/\\(?=[^\s\\/])/g, '')]) {
    if (!/h7|goal[\\/]/i.test(form)) continue;
    if (GOAL_RAW.test(form)) return true;
    // Empty tokens (leading or trailing separators) match none of the tests below, so they need no filtering.
    const raw = form.split(/[\s;&|()<>=]+/);
    // Normalising a token without a slash changes nothing a test below looks at, so every token is normalised.
    const tokens = raw.map((t) => posix.normalize(t.replace(/\\/g, '/')));
    if (tokens.some((t) => GOAL_NAMES.test(t) || GOAL_WILD.test(t))) return true;
    if (raw.some((t) => verbsOf(t).some((v) => MOVE_OR_DELETE.has(v))) && tokens.some((t) => H7_DIR.test(t))) return true;
  }
  return false;
};
const GOAL_REASON = 'goal records (criteria, evidence, baseline, integrity allow-list) are written only by goal.ts; never edit them by hand';
// Confirming a risky goal and changing the machine config are the person's decisions: the agent never runs them. The person types
// `! node <plugin>/scripts/goal.ts confirm` (or config --set) in the prompt; that runs outside the tool hooks.
const GOAL_HUMAN = (text: string): boolean => {
  const plain = text.replace(/["'`\\^]/g, '').toLowerCase();
  return /goal\s*\.\s*ts/.test(plain) && (/\bconfirm\b/.test(plain) || (/\bconfig\b/.test(plain) && /--set\b/.test(plain)));
};
const GOAL_HUMAN_REASON = 'confirming a goal and changing the goal config are the user\'s decisions: ask the user to run that goal.ts command themselves (prefix it with ! in the prompt)';

function goalBlock(rule: string, reason: string, logError: string | null): GuardResult {
  return { code: 2, stdout: '', stderr: `h7 guard blocked [${rule}]: ${reason}${logError === null ? '' : ` (could not write guard log: ${logError})`}\n` };
}

const MARKER_REASON =
  'The h7 workspace marker (.h7-workspace.json) is guard policy: its scratch list widens what deletes may touch and it sets ship defaults. Agents must not change it. Ask the user to edit it.';
const CONFIG_REASON =
  'h7 guard state in ~/.h7 (ask-mode config, guard log) is owner-only: agents must not change their own guard policy. Ask the user to edit it.';

function markerBlock(note = ''): GuardResult {
  return { code: 2, stdout: '', stderr: `h7 guard blocked [workspace-marker]: ${MARKER_REASON}${note}\n` };
}

function configBlock(note = ''): GuardResult {
  return { code: 2, stdout: '', stderr: `h7 guard blocked [guard-config]: ${CONFIG_REASON}${note}
` };
}

/** The journal of an unattended run is what keeps the guard strict: only run-journal.ts writes it. */
function journalBlock(logError: string | null): GuardResult {
  const note = logError === null ? '' : ` (could not write guard log: ${logError})`;
  return { code: 2, stdout: '', stderr: `h7 guard blocked [unattended-journal]: the run journal of an unattended run is written only by run-journal.ts${note}\n` };
}

function respond(decision: Decision, logError: string | null, mode: AskMode, unattended: () => boolean): GuardResult {
  const note = logError === null ? '' : ` (could not write guard log: ${logError})`;
  if (decision.decision === 'block') {
    return { code: 2, stdout: '', stderr: `h7 guard blocked [${decision.rule}]: ${decision.reason}${note}
` };
  }
  // askOrBlockUnattended: in an unattended run this is a hard block whatever the ask mode (allow, deny, bypass-derived allow included).
  if (decision.unattendedBlock === true && unattended()) {
    return { code: 2, stdout: '', stderr: `h7 guard blocked [${decision.rule}]: ${decision.reason} (unattended run: never allowed without a human; park it with run-journal.ts park, continue with other work)${note}\n` };
  }
  const reason = `h7 guard [${decision.rule}]: ${decision.reason}`;
  // Stricter only: an unattended run turns a prompt into a refusal; allow, deny and bypass-derived allow are never touched.
  return mode === 'prompt' && unattended() ? unattendedResult(reason, note) : askResult(reason, note, mode);
}

const DIRTY_RULE = 'destructive-git-dirty';

/**
 * Recovery snapshots when every block in the scan is a dirty-tree destructive git command whose loss a snapshot can hold: one per distinct
 * target repository (each call carries the directory it acts in, -C and cd included). Null (keep the block) when anything else blocks, ignored
 * files are at stake, any target is unknown or not a repository, or any snapshot step fails.
 */
function snapshotsFor(found: Decision[], command: string, ctx: Ctx, io: Deps): string[] | null {
  const blocks = found.filter((d) => d.decision === 'block');
  if (blocks.length === 0 || blocks.some((d) => d.rule !== DIRTY_RULE || d.reason.includes(IGNORED_LOSS))) return null;
  const roots = blocks.map((d) => (d.dir === undefined ? null : ctx.git.repoRoot(d.dir)));
  if (roots.some((root) => root === null)) return null;
  const refs: string[] = [];
  for (const root of new Set(roots as string[])) {
    const result = takeSnapshot(root, command, { runner: io.snapshotRunner ?? io.runner, now: io.now });
    if (!result.ok) return null;
    refs.push(result.ref);
  }
  return refs;
}

export function run(stdinText: string, env: Record<string, string | undefined>, io: Deps): GuardResult {
  const home = env.H7_HOME ?? io.homedir;
  const entry = (decision: LogEntry['decision'], rule: string, command: string, cwd: string): LogEntry => ({
    ts: io.now().toISOString(),
    decision,
    rule,
    command,
    cwd,
  });
  const configured = askMode(env, home, io.readConfig ?? readGuardConfig);
  let mode = configured;
  let cwd = io.fallbackCwd;
  let command = '';
  const probe = io.probe ?? realProbe;
  const unattended = (): boolean => isUnattended(env, cwd, probe);
  try {
    if (env.H7_GUARD === 'off') {
      const logError = appendDisabledOnce(home, entry('disabled', 'h7-guard-off', '', cwd));
      return { ...ALLOW, stderr: logError === null ? '' : `h7 guard: could not write guard log: ${logError}\n` };
    }
    const input = JSON.parse(stdinText) as HookInput;
    mode = askMode(env, home, io.readConfig ?? readGuardConfig, input.permission_mode === 'bypassPermissions');
    if (typeof input.tool_name === 'string' && FILE_TOOLS.has(input.tool_name)) {
      const target = input.tool_input?.file_path ?? input.tool_input?.notebook_path;
      if (typeof target !== 'string') return ALLOW;
      const paths = makePaths(io.platform === 'win32' ? 'win32' : 'posix', io.realpath);
      const base = typeof input.cwd === 'string' && input.cwd !== '' ? input.cwd : io.fallbackCwd;
      const dir = paths.resolve(paths.resolve(base, home), '.h7');
      const resolved = paths.resolve(base, target);
      if (MARKER_NAME.test(target) || MARKER_NAME.test(resolved)) {
        const logError = appendLog(home, entry('block', 'workspace-marker', target, base));
        return markerBlock(logError === null ? '' : ` (could not write guard log: ${logError})`);
      }
      if (GOAL_PATH.test(resolved) || GOAL_PATH.test(target)) return goalBlock('goal-records', GOAL_REASON, appendLog(home, entry('block', 'goal-records', target, base)));
      if (!paths.isInside(dir, resolved) && !CONFIG_NAME.test(target)) {
        if (!RUNS_PATH.test(resolved) || !isUnattended(env, base, probe)) return ALLOW;
        return journalBlock(appendLog(home, entry('block', 'unattended-journal', target, base)));
      }
      const logError = appendLog(home, entry('block', 'guard-config', target, cwd));
      return configBlock(logError === null ? '' : ` (could not write guard log: ${logError})`);
    }
    if (typeof input.tool_name === 'string' && input.tool_name.startsWith('mcp__')) {
      cwd = typeof input.cwd === 'string' && input.cwd !== '' ? input.cwd : io.fallbackCwd;
      command = input.tool_name;
      const decision = classifyMcpTool(command);
      if (decision === null) return ALLOW;
      return respond(decision, appendLog(home, entry(decision.decision, decision.rule, command, cwd)), mode, unattended);
    }
    const text = input.tool_input?.command;
    if ((input.tool_name !== 'Bash' && input.tool_name !== 'PowerShell') || typeof text !== 'string' || text.trim() === '') {
      return ALLOW;
    }
    command = text;
    if (CONFIG_MENTION.test(text)) {
      const logError = appendLog(home, entry('block', 'guard-config', text, cwd));
      return configBlock(logError === null ? '' : ` (could not write guard log: ${logError})`);
    }
    cwd = typeof input.cwd === 'string' && input.cwd !== '' ? input.cwd : io.fallbackCwd;
    const dialect = input.tool_name === 'PowerShell' ? 'ps' : 'sh';
    if (TRUST_COMMAND(text)) {
      const logError = appendLog(home, entry('block', 'workspace-trust', text, cwd));
      return { code: 2, stdout: '', stderr: `h7 guard blocked [workspace-trust]: ${TRUST_REASON}${logError === null ? '' : ` (could not write guard log: ${logError})`}
` };
    }
    if (GOAL_HUMAN(text)) return goalBlock('goal-human', GOAL_HUMAN_REASON, appendLog(home, entry('block', 'goal-human', text, cwd)));
    if (GOAL_MENTION(text) && !isReadOnly(text, dialect)) return goalBlock('goal-records', GOAL_REASON, appendLog(home, entry('block', 'goal-records', text, cwd)));
    if (MARKER_NAME.test(text) && !isReadOnly(text, dialect)) {
      const logError = appendLog(home, entry('block', 'workspace-marker', text, cwd));
      return markerBlock(logError === null ? '' : ` (could not write guard log: ${logError})`);
    }
    if (RUNS_MENTION.test(text) && !isReadOnly(text, dialect) && unattended()) return journalBlock(appendLog(home, entry('block', 'unattended-journal', text, cwd)));
    const platform = io.platform === 'win32' ? 'win32' : 'posix';
    const paths = makePaths(platform, io.realpath);
    const disk = io.disk ?? realDisk;
    const posixTemp = platform === 'posix' ? ['/tmp', '/var/tmp'] : [];
    const candidates = [...new Set([io.tmpdir, ...posixTemp].map((dir) => paths.resolve(cwd, dir)))];
    // A temp dir that contains the working directory or the home directory must not whitelist them.
    const dirs = candidates.filter((dir) => !paths.isInside(dir, cwd) && !paths.isInside(dir, paths.resolve(cwd, home)));
    const ctx: Ctx = { cwd, home, paths, git: createGit(io.runner, disk), disk, taint: { home: false }, tmp: withScratch(dirs, cwd, paths.resolve(cwd, home)) };
    const found = scan(command, input.tool_name === 'PowerShell' ? 'ps' : 'sh', ctx, newState(cwd));
    const snapshot = snapshotsFor(found, command, ctx, io);
    // The dirty-tree block is dropped when it was snapshotted, and when a stronger unrelated block names the real reason.
    const otherBlock = found.some((d) => d.decision === 'block' && d.rule !== DIRTY_RULE);
    const decision = pickDecision(snapshot === null && !otherBlock ? found : found.filter((d) => d.rule !== DIRTY_RULE));
    if (snapshot !== null) {
      const logError = appendLog(home, { ...entry('allow', 'destructive-git-snapshot', command, cwd), ref: snapshot.join(',') });
      const note = `h7 guard: saved a recovery snapshot as ${snapshot.join(', ')} before this destructive git command; undo with: ${snapshot.map((ref) => `git restore --source=${ref} --worktree -- .`).join('; ')}${logError === null ? '' : ` (could not write guard log: ${logError})`}`;
      if (decision === null) return { ...ALLOW, stderr: `${note}
` };
      const rest = respond(decision, appendLog(home, entry(decision.decision, decision.rule, command, cwd)), mode, unattended);
      return { ...rest, stderr: `${note}
${rest.stderr}` };
    }
    if (decision === null) return ALLOW;
    return respond(decision, appendLog(home, entry(decision.decision, decision.rule, command, cwd)), mode, unattended);
  } catch (error) {
    const message = (error as Error).message;
    const logError = appendLog(home, { ...entry('error', 'internal-error', command, cwd), error: message });
    const note = logError === null ? '' : `h7 guard: could not write guard log: ${logError}`;
    if (configured === 'prompt' && unattended()) return unattendedResult(`h7 guard internal error: ${message}`, note === '' ? '' : ` (${note})`);
    return askResult(`h7 guard internal error: ${message}`, note, configured === 'prompt' ? 'prompt' : 'deny');
  }
}

export function defaultDeps(): Deps {
  return {
    platform: process.platform,
    runner: spawnRunner,
    snapshotRunner,
    realpath: realpathSync.native,
    homedir: homedir(),
    tmpdir: tmpdir(),
    fallbackCwd: process.cwd(),
    now: () => new Date(),
  };
}

export async function readAll(stream: AsyncIterable<Buffer | string>): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}
