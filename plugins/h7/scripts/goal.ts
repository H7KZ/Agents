import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { spawnRunner, type Runner } from './git.ts';
import {
  addCriterion, assumeProblem, assumptionBlocker, attemptProblem, classifyRisk, initCriteria, isCriterionId, makeEvidence, parseConfig, parseCriteria,
  parseEvidence, reportOf, riskAtBegin, sha256, verdictOf, type Config, type Criteria, type EvidenceFile, type Kind, type Verdict,
} from './goal-core.ts';
import { defaultDeps, run as guardRun } from './guard-core.ts';
import { appendValidated, excludeState, findRoot, readRun, realJournalIo, startRun, type Env as JournalEnv, type JournalIo } from './run-journal.ts';
import { computeScope } from './verify-scope.ts';
import { isUnattended } from './unattended.ts';
import { defaultHome, placeOf, settings, WorkspaceError, type FsIo, type Place } from './workspace.ts';

/** Result of running one proof command. */
export interface Exec {
  status: number;
  output: string;
  ms: number;
}

export interface GoalEnv {
  io: JournalIo;
  /** Test seams for the workspace lookup. */
  fs?: FsIo;
  home: string;
  git: Runner;
  /** Runs a proof command through the shell in cwd, never throwing. */
  exec(command: string, cwd: string, timeoutMs: number): Exec;
  /** Why the guard would not let an agent run this command (block or ask), or null. */
  guard(command: string, cwd: string): string | null;
  /** True in an unattended run (guard semantics): human-only commands refuse. */
  unattended(): boolean;
  /** Changed paths against the base, or throws when git cannot say. */
  changed(cwd: string): string[];
  scripts: string;
  node: string;
  out(text: string): void;
  err(text: string): void;
  stdin(): string;
  cwd: string;
}

class Failure extends Error {}

const USAGE = [
  'usage: goal.ts init --task <text> [--paths <p1,p2>] [--raise <reason>]... [--replace]',
  '       goal.ts add --id <id> --text <text> --proof <command> [--kind check|e2e] [--covers <glob>]...',
  '       goal.ts confirm            (a human, after reading the criteria)',
  '       goal.ts begin',
  '       goal.ts prove <id>... | --all [--timeout <seconds>]',
  '       goal.ts done | report | show',
  "       goal.ts assume <json | -> | attempt <json | ->",
  "       goal.ts config [--set <json>]",
].join('\n');

const DEFAULT_TIMEOUT_S = 1800;

export const goalDir = (place: Place): string => join(place.state, 'goal');
const file = (place: Place, name: string): string => join(goalDir(place), name);

/** Machine-local config path (ADR 0017): never in the repo. Keyed by the repo folder name and a hash of its real path. */
export function configPath(home: string, root: string): string {
  const name = basename(root).toLowerCase().replace(/[^a-z0-9._-]+/g, '-').slice(0, 40) || 'repo';
  return join(home, '.h7', 'repos', `${name}-${sha256(root).slice(0, 10)}`, 'config.json');
}

/** The repo's full check when the config does not name one: `check`, then `test` npm scripts, then a Makefile `check` target. */
export function deriveCheck(packageJson: string | null, makefile: string | null): string | null {
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(packageJson ?? 'null');
  } catch {
    // Not JSON: fall through to the Makefile.
  }
  const scripts = (parsed as { scripts?: Record<string, unknown> } | null)?.scripts;
  if (typeof scripts?.check === 'string') return 'npm run check';
  if (typeof scripts?.test === 'string') return 'npm test';
  return makefile !== null && /^check\s*:/m.test(makefile) ? 'make check' : null;
}

function flags(args: string[], single: string[], multi: string[] = [], bare: string[] = []): { values: Record<string, string>; lists: Record<string, string[]>; set: Set<string>; rest: string[] } {
  const values: Record<string, string> = {};
  const lists: Record<string, string[]> = {};
  const set = new Set<string>();
  const rest: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] as string;
    if (bare.includes(arg)) {
      set.add(arg);
      continue;
    }
    if (!arg.startsWith('--')) {
      rest.push(arg);
      continue;
    }
    const value = args[i + 1];
    if (!single.includes(arg) && !multi.includes(arg)) throw new Failure(`unknown option ${arg}\n${USAGE}`);
    if (value === undefined) throw new Failure(`missing value for ${arg}`);
    if (multi.includes(arg)) (lists[arg] ??= []).push(value);
    else values[arg] = value;
    i += 1;
  }
  return { values, lists, set, rest };
}

function loadConfig(env: GoalEnv, root: string): { config: Config; path: string } {
  const path = configPath(env.home, root);
  let raw: unknown;
  try {
    // A missing file reads as null: the defaults.
    raw = JSON.parse(env.io.read(path) ?? 'null');
  } catch {
    throw new Failure(`config ${path} is not valid JSON`);
  }
  const { config, errors } = parseConfig(raw);
  if (errors.length > 0) throw new Failure(`config ${path}: ${errors.join('; ')}`);
  config.check ??= deriveCheck(env.io.read(join(root, 'package.json')), env.io.read(join(root, 'Makefile')));
  return { config, path };
}

function readCriteria(place: Place, env: GoalEnv): Criteria {
  const text = env.io.read(file(place, 'criteria.json'));
  if (text === null) throw new Failure('no goal here: start one with goal.ts init --task "<task>"');
  const criteria = parseCriteria(text);
  if (criteria === null) throw new Failure(`${file(place, 'criteria.json')} is malformed; it is written only by goal.ts`);
  return criteria;
}

function readEvidence(place: Place, env: GoalEnv): EvidenceFile {
  const text = env.io.read(file(place, 'evidence.json'));
  if (text === null) return { version: 1, records: {} };
  const evidence = parseEvidence(text);
  if (evidence === null) throw new Failure(`${file(place, 'evidence.json')} is malformed; it is written only by goal.ts`);
  return evidence;
}

const save = (place: Place, name: string, value: unknown, env: GoalEnv): void => {
  env.io.mkdir(goalDir(place));
  env.io.write(file(place, name), `${JSON.stringify(value, null, 2)}\n`, place.contain);
};

function gitText(env: GoalEnv, root: string, args: string[]): string {
  const result = env.git(args, root);
  if (result.status !== 0) throw new Failure(`git ${args.join(' ')} failed (exit ${result.status ?? 'none'})`);
  return result.stdout;
}

const headOf = (env: GoalEnv, root: string): string => gitText(env, root, ['rev-parse', 'HEAD']).trim();
const statusOf = (env: GoalEnv, root: string): string => gitText(env, root, ['status', '--porcelain', '--untracked-files=normal']);

function init(place: Place, args: string[], env: GoalEnv): void {
  const { values, lists, set } = flags(args, ['--task', '--paths'], ['--raise'], ['--replace']);
  const task = values['--task'];
  if (task === undefined || task.trim() === '') throw new Failure('init needs --task "<task>"');
  const existing = env.io.read(file(place, 'criteria.json'));
  if (existing !== null) {
    const parsed = parseCriteria(existing);
    if (parsed?.begun !== null || !set.has('--replace')) throw new Failure(parsed?.begun === null ? 'a draft goal exists: pass --replace to start over' : 'a goal is running here: finish it (goal.ts report) before starting another');
  }
  const { config } = loadConfig(env, place.root);
  excludeState(place, env.io, file(place, 'criteria.json'));
  const paths = (values['--paths'] ?? '').split(',').map((p) => p.trim()).filter((p) => p !== '');
  const risk = classifyRisk(task, paths, config, lists['--raise'] ?? []);
  let criteria: Criteria;
  try {
    criteria = initCriteria(task, config, risk, env.io.now());
  } catch (error) {
    throw new Failure((error as Error).message);
  }
  save(place, 'criteria.json', criteria, env);
  save(place, 'evidence.json', { version: 1, records: {} }, env);
  env.out(JSON.stringify({ risk, criteria: criteria.criteria.map((c) => c.id), next: 'add the task criteria with goal.ts add, then begin' }));
}

function add(place: Place, args: string[], env: GoalEnv): void {
  const { values, lists } = flags(args, ['--id', '--text', '--proof', '--kind'], ['--covers']);
  const criteria = readCriteria(place, env);
  const proof = values['--proof'] ?? '';
  const refused = proof === '' ? null : env.guard(proof, place.root);
  if (refused !== null) throw new Failure(`proof command refused by the safety guard: ${refused}`);
  let next: Criteria;
  try {
    next = addCriterion(criteria, { id: values['--id'] ?? '', text: values['--text'] ?? '', kind: (values['--kind'] ?? 'check') as Kind, proof, covers: lists['--covers'] ?? [] }, env.io.now());
  } catch (error) {
    throw new Failure((error as Error).message);
  }
  save(place, 'criteria.json', next, env);
  env.out(JSON.stringify({ added: values['--id'], criteria: next.criteria.length }));
}

function confirm(place: Place, env: GoalEnv): void {
  // A confirmation is a human's: refused inside an unattended run, where no human is watching the agent's commands.
  if (env.unattended()) throw new Failure('confirm is refused in an unattended run: the user runs goal.ts confirm in their own terminal after reading the criteria');
  const criteria = readCriteria(place, env);
  if (criteria.begun === null) {
    save(place, 'criteria.json', { ...criteria, confirmed: true }, env);
    env.out(JSON.stringify({ confirmed: true }));
    return;
  }
  const { config } = loadConfig(env, place.root);
  const verdict = verdictOf({ criteria, evidence: readEvidence(place, env), head: headOf(env, place.root), dirty: false, changed: env.changed(place.root), events: [], config, now: env.io.now() });
  const accepted = [...new Set([...criteria.accepted, ...verdict.tripwire])];
  save(place, 'criteria.json', { ...criteria, accepted }, env);
  env.out(JSON.stringify({ accepted: verdict.tripwire }));
}

function baselineFiles(env: GoalEnv, root: string): string[] {
  const untracked = gitText(env, root, ['ls-files', '--others', '--exclude-standard', '--full-name', '-z']).split('\0');
  const ignored = gitText(env, root, ['ls-files', '--others', '--ignored', '--exclude-standard', '--full-name', '-z']).split('\0');
  // Ignored files are mostly build output; keep the ones that usually hold data (env files, local databases, keys).
  const precious = /(?:^|\/)(?:\.env[^/]*|[^/]+\.(?:db|sqlite3?|pem|key|p12|pfx))$/i;
  return [...new Set([...untracked, ...ignored.filter((p) => precious.test(p))])].filter((p) => p !== '').sort();
}

function begin(place: Place, env: GoalEnv): void {
  const criteria = readCriteria(place, env);
  if (criteria.begun !== null) throw new Failure(`goal already begun (run ${criteria.run})`);
  if (!criteria.criteria.some((c) => c.kind === 'check' || c.kind === 'e2e')) throw new Failure('add at least one task criterion (goal.ts add) before begin');
  const risk = riskAtBegin(criteria);
  if (risk.level === 'risky' && !criteria.confirmed) {
    save(place, 'criteria.json', { ...criteria, risk }, env);
    throw new Failure(`risky goal (${risk.reasons.join('; ')}): show the criteria to the user, and after their yes run goal.ts confirm, then begin`);
  }
  save(place, 'baseline.json', { version: 1, files: baselineFiles(env, place.root) }, env);
  const journalEnv: JournalEnv = { io: env.io, fs: env.fs, home: env.home, out: env.out, err: env.err, stdin: env.stdin, cwd: place.root };
  const run = startRun(place, criteria.task, journalEnv);
  const begun = env.io.now().toISOString();
  save(place, 'criteria.json', { ...criteria, risk, run, begun }, env);
  env.out(JSON.stringify({ run, begun, risk: risk.level, criteria: criteria.criteria.map((c) => c.id), resume: `/h7:goal resume` }));
}

function proofCommand(env: GoalEnv, proof: string | null): string {
  return proof ?? `"${env.node}" "${join(env.scripts, 'integrity.ts')}" --json`;
}

function prove(place: Place, args: string[], env: GoalEnv): number {
  const { values, set, rest } = flags(args, ['--timeout'], [], ['--all']);
  const criteria = readCriteria(place, env);
  if (criteria.begun === null) throw new Failure('begin the goal before proving');
  const seconds = values['--timeout'] === undefined ? DEFAULT_TIMEOUT_S : Number(values['--timeout']);
  if (!Number.isInteger(seconds) || seconds < 1) throw new Failure('--timeout must be a positive integer of seconds');
  const ids = set.has('--all') ? criteria.criteria.map((c) => c.id) : rest;
  if (ids.length === 0) throw new Failure('name the criteria to prove, or --all');
  for (const id of ids) if (!criteria.criteria.some((c) => c.id === id)) throw new Failure(`no criterion ${id}`);
  // Every proof passes the guard right before it runs, whatever wrote it (agent, machine config, feature map): the guard only
  // sees `node goal.ts prove`, never the command inside. The bundled integrity check (proof null) is the plugin's own code.
  for (const id of ids) {
    const c = criteria.criteria.find((x) => x.id === id) as Criteria['criteria'][number];
    const refused = c.proof === null ? null : env.guard(c.proof, place.root);
    if (refused !== null) throw new Failure(`proof of ${id} refused by the safety guard: ${refused}. Park it for a human; nothing was run.`);
  }
  let evidence = readEvidence(place, env);
  let failed = false;
  for (const id of ids) {
    const c = criteria.criteria.find((x) => x.id === id) as Criteria['criteria'][number];
    const command = proofCommand(env, c.proof);
    const head = headOf(env, place.root);
    const before = statusOf(env, place.root);
    let result = env.exec(command, place.root, seconds * 1000);
    // A flaky suite gets exactly one rerun; failing twice is a real failure (decision 12).
    const rerun = result.status !== 0 && c.kind === 'suite';
    if (rerun) result = env.exec(command, place.root, seconds * 1000);
    const after = statusOf(env, place.root);
    const at = env.io.now();
    const log = join(goalDir(place), 'logs', `${id.replace(':', '-')}-${at.toISOString().replace(/[:.]/g, '-')}.log`);
    env.io.mkdir(join(goalDir(place), 'logs'));
    env.io.write(log, result.output, place.contain);
    const record = makeEvidence(id, command, result.status, result.output, head, before !== '' || after !== before, at, result.ms, log, rerun);
    evidence = { version: 1, records: { ...evidence.records, [id]: record } };
    save(place, 'evidence.json', evidence, env);
    if (!record.passed) failed = true;
    env.out(JSON.stringify({ id, passed: record.passed, exit: record.exit, ms: record.ms, dirty: record.dirty, ...(rerun ? { rerun: true } : {}), log, ...(record.passed ? {} : { tail: record.tail }) }));
  }
  return failed ? 1 : 0;
}

function verdict(place: Place, env: GoalEnv, autoAdd: boolean): { verdict: Verdict; criteria: Criteria; evidence: EvidenceFile; events: ReturnType<typeof readRun> } {
  let criteria = readCriteria(place, env);
  const { config } = loadConfig(env, place.root);
  const events = criteria.run === null ? [] : readRun(place, criteria.run, env.io);
  const evidence = readEvidence(place, env);
  const head = headOf(env, place.root);
  const dirty = statusOf(env, place.root) !== '';
  const changed = env.changed(place.root);
  let result = verdictOf({ criteria, evidence, head, dirty, changed, events, config, now: env.io.now() });
  if (autoAdd && result.missing.length > 0 && criteria.begun !== null) {
    // Features the change touches get their e2e criterion automatically (decision 11); the proof comes from the machine config.
    for (const f of result.missing) criteria = addCriterion(criteria, { id: `e2e:${f.name}`, text: `End-to-end flow ${f.name} works`, kind: 'e2e', proof: f.e2e, covers: [] }, env.io.now());
    save(place, 'criteria.json', criteria, env);
    result = verdictOf({ criteria, evidence, head, dirty, changed, events, config, now: env.io.now() });
  }
  return { verdict: result, criteria, evidence, events };
}

/** The verdict of the begun goal in cwd's repo, read only (no criteria are added); null when there is no begun goal. Throws on errors. */
export function currentVerdict(env: GoalEnv): { verdict: Verdict; place: Place; fingerprint: string } | null {
  const root = findRoot(env.cwd, env.io);
  if (root === null) return null;
  const place = placeOf(root, env.fs, env.home);
  if (env.io.read(file(place, 'criteria.json')) === null) return null;
  const criteria = readCriteria(place, env);
  if (criteria.begun === null || criteria.run === null) return null;
  const { verdict: v, events } = verdict(place, env, false);
  const fingerprint = sha256(`${env.io.read(file(place, 'evidence.json')) ?? ''}|${headOf(env, root)}|${events.length}|${v.reasons.join('|')}`);
  return { verdict: v, place, fingerprint };
}

export const saveGateState = (place: Place, state: { fingerprint: string; blocks: number }, env: GoalEnv): void => save(place, 'gate.json', state, env);
export const readGateState = (place: Place, env: GoalEnv): { fingerprint: string; blocks: number } => {
  let raw: { fingerprint?: unknown; blocks?: unknown } | null;
  try {
    raw = JSON.parse(env.io.read(file(place, 'gate.json')) ?? 'null') as { fingerprint?: unknown; blocks?: unknown } | null;
  } catch {
    return { fingerprint: '', blocks: 0 };
  }
  return typeof raw?.fingerprint === 'string' && typeof raw.blocks === 'number' ? { fingerprint: raw.fingerprint, blocks: raw.blocks } : { fingerprint: '', blocks: 0 };
};

/** The real environment, for the CLI and the Stop hook. */
export function realEnv(cwd: string): GoalEnv {
  return {
    io: realJournalIo,
    home: defaultHome(),
    git: spawnRunner,
    exec: (command, dir, timeoutMs) => shellExec(command, dir, timeoutMs),
    guard: (command, dir) => guardCheck(command, dir),
    changed: (dir) => changedPaths(dir),
    unattended: () => isUnattended(process.env, cwd),
    scripts: import.meta.dirname,
    node: process.execPath,
    out: (t) => console.log(t),
    err: (t) => console.error(t),
    stdin: () => readFileSync(0, 'utf8'),
    cwd,
  };
}

const exitOf = (v: Verdict): number => (v.state === 'done' ? 0 : v.state === 'open' ? 1 : 3);

function journalEvent(place: Place, phase: 'assume' | 'attempt', args: string[], env: GoalEnv): number {
  const [json, ...extra] = args;
  if (json === undefined || extra.length > 0) throw new Failure(USAGE);
  let data: unknown;
  try {
    data = JSON.parse(json === '-' ? env.stdin() : json);
  } catch {
    throw new Failure('data is not valid JSON');
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) throw new Failure(`${phase} data must be a JSON object`);
  const record = data as Record<string, unknown>;
  const criteria = readCriteria(place, env);
  if (criteria.run === null) throw new Failure('begin the goal first');
  const events = readRun(place, criteria.run, env.io);
  if (phase === 'assume') {
    const problem = assumeProblem(record);
    if (problem !== null) throw new Failure(problem);
    const blocker = assumptionBlocker(record, loadConfig(env, place.root).config);
    if (blocker !== null) {
      env.err(`not assumed: the choice ${blocker}, so it is a human's. Park it (run-journal.ts park --run ${criteria.run} '{"need":"...","why":"...","tried":"..."}') and continue with other work.`);
      return 1;
    }
  } else {
    const problem = attemptProblem(record, events, criteria.criteria.map((c) => c.id));
    if (problem !== null) throw new Failure(problem);
  }
  appendValidated(place, criteria.run, phase, record, env.io);
  env.out(JSON.stringify({ run: criteria.run, phase }));
  return 0;
}

function config(place: Place, args: string[], env: GoalEnv): void {
  const { values } = flags(args, ['--set']);
  const { path } = loadConfig(env, place.root);
  if (values['--set'] !== undefined) {
    // The config holds the check command, feature e2e commands, risk globs and budget: an agent mid-run must not rewrite its own rules.
    if (env.unattended()) throw new Failure('config changes are refused in an unattended run: the user runs goal.ts config --set in their own terminal');
    const active = env.io.read(file(place, 'criteria.json'));
    if (active !== null && parseCriteria(active)?.begun != null) throw new Failure('config changes are refused while a goal is running: finish it (goal.ts report) first');
    let patch: unknown;
    try {
      patch = JSON.parse(values['--set']);
    } catch {
      throw new Failure('--set needs a JSON object');
    }
    if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) throw new Failure('--set needs a JSON object');
    const current = JSON.parse(env.io.read(path) ?? '{}') as Record<string, unknown>;
    const merged = { ...current, ...patch };
    const { errors } = parseConfig(merged);
    if (errors.length > 0) throw new Failure(errors.join('; '));
    const dir = join(path, '..');
    env.io.mkdir(dir);
    env.io.write(path, `${JSON.stringify(merged, null, 2)}\n`, join(env.home, '.h7'));
  }
  env.out(JSON.stringify({ path, config: loadConfig(env, place.root).config }));
}

export function main(argv: string[], env: GoalEnv): number {
  const [cmd, ...args] = argv;
  try {
    const root = findRoot(env.cwd, env.io);
    if (root === null) throw new Failure('not inside a git repository');
    const place = placeOf(root, env.fs, env.home);
    switch (cmd) {
      case 'init':
        init(place, args, env);
        return 0;
      case 'add':
        add(place, args, env);
        return 0;
      case 'confirm':
        confirm(place, env);
        return 0;
      case 'begin':
        begin(place, env);
        return 0;
      case 'prove':
        return prove(place, args, env);
      case 'done': {
        const { verdict: v } = verdict(place, env, true);
        env.out(JSON.stringify({ state: v.state, headline: v.headline, reasons: v.reasons }));
        return exitOf(v);
      }
      case 'report': {
        const { verdict: v, criteria, evidence, events } = verdict(place, env, true);
        env.out(reportOf(v, criteria, evidence, events, '/h7:goal resume'));
        return exitOf(v);
      }
      case 'show': {
        const criteria = readCriteria(place, env);
        env.out(JSON.stringify({ task: criteria.task, risk: criteria.risk, confirmed: criteria.confirmed, run: criteria.run, criteria: criteria.criteria.map((c) => ({ id: c.id, kind: c.kind, text: c.text, proof: c.proof, covers: c.covers })) }));
        return 0;
      }
      case 'assume':
      case 'attempt':
        return journalEvent(place, cmd, args, env);
      case 'config':
        config(place, args, env);
        return 0;
      default:
        throw new Failure(USAGE);
    }
  } catch (error) {
    env.err(error instanceof Failure || error instanceof WorkspaceError ? error.message : `goal failed: ${(error as Error).message}`);
    return 2;
  }
}

/** Runs a proof through the platform shell; output is stdout then stderr. A timeout or spawn failure is a failing exit, never a throw. */
export function shellExec(command: string, cwd: string, timeoutMs: number, spawn: typeof spawnSync = spawnSync, clock: () => number = Date.now): Exec {
  const started = clock();
  const result = spawn(command, { cwd, shell: true, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 256 * 1024 * 1024, windowsHide: true });
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}${result.error === undefined ? '' : `\n[h7] ${result.error.message}`}`;
  const status = typeof result.status === 'number' ? result.status : 124;
  return { status, output, ms: clock() - started };
}

/** The guard's verdict for an agent running this command in an unattended run with asks denied: null only for a plain allow. */
export function guardCheck(command: string, cwd: string, check: typeof guardRun = guardRun): string | null {
  const stdin = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd, permission_mode: 'default' });
  const result = check(stdin, { ...process.env, H7_GUARD_ASK: 'deny', H7_UNATTENDED: '1', H7_GUARD: 'on' }, { ...defaultDeps(), fallbackCwd: cwd });
  return result.code === 0 && result.stdout === '' ? null : (result.stderr || result.stdout).trim();
}

/** Paths changed against the configured or default base. */
export function changedPaths(cwd: string, run: Runner = spawnRunner): string[] {
  return computeScope(run, cwd, undefined, settings(cwd).base).files.map((f) => f.path);
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2), realEnv(process.cwd()));
