import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { changedPaths, configPath, currentVerdict, deriveCheck, goalDir, guardCheck, main, readGateState, realEnv, saveGateState, shellExec, type Exec, type GoalEnv } from '../../plugins/h7/scripts/goal.ts';
import { goalGate, MAX_IDLE_BLOCKS } from '../../plugins/h7/scripts/goal-gate.ts';
import type { JournalIo, Stat } from '../../plugins/h7/scripts/run-journal.ts';
import { placeOf } from '../../plugins/h7/scripts/workspace.ts';
import { git, initRepo, tmpDir } from '../../scripts/test/helpers.ts';

const NOW = new Date('2026-11-30T10:00:00.000Z');
const ROOT = join('/', 'repo');
const HOME = join('/', 'home', 'u');
const p = (...parts: string[]): string => join(ROOT, ...parts);
const HEAD = 'c'.repeat(40);
const CRITERIA = p('.h7', 'goal', 'criteria.json');
const EVIDENCE = p('.h7', 'goal', 'evidence.json');
const CONFIG = configPath(HOME, ROOT);

interface World extends GoalEnv {
  files: Record<string, string>;
  dirs: Set<string>;
  outs: string[];
  errs: string[];
  head: string;
  status: string;
  /** Status reported after the next exec (a proof that changes the tree). */
  statusAfterExec: string | null;
  untracked: string;
  ignored: string;
  gitFails: boolean;
  results: Exec[];
  execs: string[];
  refuse: string | null;
  changedPaths: string[];
  clock: Date;
  away: boolean;
}

function world(files: Record<string, string> = {}): World {
  const w: World = {
    files: { [p('package.json')]: '{"scripts":{"check":"node check.js"}}', ...files },
    dirs: new Set([ROOT, p('.git')]),
    outs: [],
    errs: [],
    head: HEAD,
    status: '',
    statusAfterExec: null,
    untracked: 'notes.txt\0',
    ignored: 'node_modules/x.js\0.env\0data/app.sqlite\0',
    gitFails: false,
    results: [],
    execs: [],
    refuse: null,
    changedPaths: [],
    clock: NOW,
    away: false,
    unattended: () => w.away,
    io: undefined as unknown as JournalIo,
    home: HOME,
    git: (args) => {
      if (w.gitFails) return { status: 128, stdout: '' };
      const key = args.join(' ');
      if (key === 'rev-parse HEAD') return { status: 0, stdout: `${w.head}\n` };
      if (key.startsWith('status')) return { status: 0, stdout: w.status };
      if (key.includes('--ignored')) return { status: 0, stdout: w.ignored };
      if (key.startsWith('ls-files')) return { status: 0, stdout: w.untracked };
      return { status: 1, stdout: '' };
    },
    exec: (command) => {
      w.execs.push(command);
      if (w.statusAfterExec !== null) w.status = w.statusAfterExec;
      return w.results.shift() ?? { status: 0, output: 'ok\n', ms: 3 };
    },
    guard: () => w.refuse,
    changed: () => w.changedPaths,
    scripts: join('/', 'plugin', 'scripts'),
    node: 'node',
    out: (t) => w.outs.push(t),
    err: (t) => w.errs.push(t),
    stdin: () => '{}',
    cwd: ROOT,
  };
  w.io = {
    now: () => w.clock,
    lstat(path): Stat | null {
      const dir = w.dirs.has(path);
      if (!dir && !(path in w.files)) return null;
      return { isSymbolicLink: () => false, isDirectory: () => dir };
    },
    mkdir: (path) => void w.dirs.add(path),
    read: (path) => w.files[path] ?? null,
    readdir: (path) => [...w.dirs].filter((d) => d !== path && join(d, '..') === path).map((d) => d.slice(path.length + 1)),
    pathProblem: () => null,
    write: (path, text) => void (w.files[path] = text),
    append: (path, line) => void (w.files[path] = `${w.files[path] ?? ''}${line}\n`),
    excludePath: () => p('.git', 'info', 'exclude'),
  };
  return w;
}

function run(w: World, ...args: string[]): number {
  w.outs.length = 0;
  w.errs.length = 0;
  return main(args, w);
}

const last = (w: World): Record<string, unknown> => JSON.parse(w.outs.at(-1) as string) as Record<string, unknown>;
const criteria = (w: World): { criteria: Array<{ id: string; proof: string | null }>; confirmed: boolean; run: string | null; risk: { level: string; reasons: string[] }; accepted: string[] } => JSON.parse(w.files[CRITERIA] as string);
const evidence = (w: World): { records: Record<string, { passed: boolean; dirty: boolean; rerun: boolean; head: string }> } => JSON.parse(w.files[EVIDENCE] as string);

/** A begun low-risk goal with one task criterion. */
function begun(w = world()): World {
  assert.equal(run(w, 'init', '--task', 'add hello'), 0);
  assert.equal(run(w, 'add', '--id', 'hello', '--text', 'prints hi', '--proof', 'node hello.js'), 0);
  assert.equal(run(w, 'begin'), 0, w.errs.join());
  return w;
}

describe('goal helpers', () => {
  it('derives the check command from package.json scripts, then a Makefile', () => {
    assert.equal(deriveCheck('{"scripts":{"check":"x","test":"y"}}', null), 'npm run check');
    assert.equal(deriveCheck('{"scripts":{"test":"y"}}', 'check:\n'), 'npm test');
    assert.equal(deriveCheck('{"scripts":{}}', 'build:\ncheck: lint\n'), 'make check');
    assert.equal(deriveCheck('not json', 'check:'), 'make check');
    assert.equal(deriveCheck(null, 'build:'), null);
    assert.equal(deriveCheck('null', null), null);
    assert.equal(deriveCheck('{"scripts":{"check":1}}', null), null);
  });

  it('keeps config on the machine, keyed by folder name and path hash', () => {
    const path = configPath(HOME, join('/', 'src', 'My App!'));
    assert.match(path.split(/[\\/]/).slice(-2).join('/'), /^my-app--[0-9a-f]{10}\/config\.json$/);
    assert.ok(path.startsWith(join(HOME, '.h7', 'repos')));
    assert.notEqual(configPath(HOME, join('/', 'a', 'x')), configPath(HOME, join('/', 'b', 'x')));
    assert.match(configPath(HOME, join('/', '!!!')), /repos[\\/]--[0-9a-f]{10}/);
    assert.match(configPath(HOME, join('/')), /repos[\\/]repo-[0-9a-f]{10}/);
  });

  it('runs proofs through the shell and never throws', () => {
    let at = 100;
    const clock = (): number => (at += 50);
    const spawn = ((cmd: string, opts: Record<string, unknown>) => {
      assert.equal(opts.shell, true);
      assert.equal(opts.timeout, 9);
      return cmd === 'ok' ? { status: 0, stdout: 'out\n', stderr: 'err\n' } : { status: null, stdout: undefined, stderr: undefined, error: new Error('timed out') };
    }) as never;
    assert.deepEqual(shellExec('ok', ROOT, 9, spawn, clock), { status: 0, output: 'out\nerr\n', ms: 50 });
    assert.deepEqual(shellExec('slow', ROOT, 9, spawn, clock), { status: 124, output: '\n[h7] timed out', ms: 50 });
  });

  it('asks the guard as an unattended agent with asks denied', () => {
    let seen: { stdin: string; env: Record<string, string | undefined> } | null = null;
    const allow = ((stdin: string, env: Record<string, string | undefined>) => ((seen = { stdin, env }), { code: 0, stdout: '', stderr: '' })) as never;
    assert.equal(guardCheck('node x.js', ROOT, allow), null);
    const s = seen as unknown as { stdin: string; env: Record<string, string | undefined> };
    assert.deepEqual(JSON.parse(s.stdin).tool_input, { command: 'node x.js' });
    assert.deepEqual([s.env.H7_GUARD_ASK, s.env.H7_UNATTENDED, s.env.H7_GUARD], ['deny', '1', 'on']);
    assert.equal(guardCheck('x', ROOT, (() => ({ code: 2, stdout: '', stderr: 'blocked [x]\n' })) as never), 'blocked [x]');
    assert.match(guardCheck('x', ROOT, (() => ({ code: 0, stdout: '{"permissionDecision":"ask"}\n', stderr: '' })) as never) as string, /ask/);
    assert.match(guardCheck('git push --force origin main', ROOT) as string, /force-push/);
  });

  it('the real environment points at this plugin', () => {
    const env = realEnv(ROOT);
    assert.equal(env.cwd, ROOT);
    assert.match(env.scripts, /scripts$/);
    assert.equal(env.node, process.execPath);
    assert.equal(typeof env.exec, 'function');
    assert.equal(typeof env.stdin, 'function');
  });
});

describe('goal init and add', () => {
  it('needs a repository, a known command and a task', () => {
    const w = world();
    assert.equal(main(['init', '--task', 'x'], { ...w, cwd: join('/', 'nowhere') }), 2);
    assert.equal(run(w, 'nope'), 2);
    assert.match(w.errs[0] as string, /^usage: goal.ts init/);
    assert.equal(run(w), 2);
    assert.equal(run(w, 'init'), 2);
    assert.match(w.errs[0] as string, /needs --task/);
    assert.equal(run(w, 'init', '--task', '  '), 2);
    assert.equal(run(w, 'init', '--bogus', 'x'), 2);
    assert.match(w.errs[0] as string, /unknown option --bogus/);
    assert.equal(run(w, 'init', '--task'), 2);
    assert.match(w.errs[0] as string, /missing value for --task/);
  });

  it('excludes .h7, then writes the draft with suite and integrity', () => {
    const w = world();
    assert.equal(run(w, 'init', '--task', 'add hello'), 0);
    assert.equal(w.files[p('.git', 'info', 'exclude')], '.h7/\n');
    assert.deepEqual(last(w), { risk: { level: 'low', reasons: [] }, criteria: ['suite', 'integrity'], next: 'add the task criteria with goal.ts add, then begin' });
    assert.deepEqual(criteria(w).criteria.map((c) => [c.id, c.proof]), [['suite', 'npm run check'], ['integrity', null]]);
    assert.deepEqual(evidence(w), { version: 1, records: {} });
  });

  it('classifies risk from the task, planned paths and agent reasons', () => {
    const w = world();
    assert.equal(run(w, 'init', '--task', 'tweak', '--paths', 'src/a.ts, db/migrations/1.sql,', '--raise', 'money', '--raise', 'pii'), 0);
    assert.deepEqual(criteria(w).risk, { level: 'risky', reasons: ['touches db/migrations/1.sql', 'agent: money', 'agent: pii'] });
  });

  it('replaces a draft only on request and never a running goal', () => {
    const w = world();
    run(w, 'init', '--task', 'a');
    assert.equal(run(w, 'init', '--task', 'b'), 2);
    assert.match(w.errs[0] as string, /pass --replace/);
    assert.equal(run(w, 'init', '--task', 'b', '--replace'), 0);
    begun(world());
    const r = begun();
    assert.equal(run(r, 'init', '--task', 'c', '--replace'), 2);
    assert.match(r.errs[0] as string, /a goal is running here/);
    r.files[CRITERIA] = 'garbage';
    assert.equal(run(r, 'init', '--task', 'c', '--replace'), 2);
  });

  it('refuses without a check command and with a broken config', () => {
    const w = world({ [p('package.json')]: '{}' });
    assert.equal(run(w, 'init', '--task', 'x'), 2);
    assert.match(w.errs[0] as string, /no check command/);
    w.files[CONFIG] = '{';
    assert.equal(run(w, 'init', '--task', 'x'), 2);
    assert.match(w.errs[0] as string, /is not valid JSON/);
    w.files[CONFIG] = '{"budget":{"hours":0}}';
    assert.equal(run(w, 'init', '--task', 'x'), 2);
    assert.match(w.errs[0] as string, /budget.hours/);
    w.files[CONFIG] = '{"check":"make all"}';
    assert.equal(run(w, 'init', '--task', 'x'), 0);
    assert.equal(criteria(w).criteria[0]?.proof, 'make all');
  });

  it('adds criteria the guard allows and reports every refusal', () => {
    const w = world();
    assert.equal(run(w, 'add', '--id', 'x', '--text', 't', '--proof', 'p'), 2);
    assert.match(w.errs[0] as string, /no goal here/);
    run(w, 'init', '--task', 'x');
    assert.equal(run(w, 'add', '--id', 'hello', '--text', 't', '--proof', 'node hello.js'), 0);
    assert.deepEqual(last(w), { added: 'hello', criteria: 3 });
    assert.equal(run(w, 'add', '--id', 'e2e:login', '--text', 't', '--proof', 'npm run e2e', '--kind', 'e2e', '--covers', 'src/auth/**'), 0);
    assert.equal(run(w, 'add', '--id', 'hello', '--text', 't', '--proof', 'p'), 2);
    assert.match(w.errs[0] as string, /add-only/);
    assert.equal(run(w, 'add', '--id', 'y', '--text', 't'), 2);
    assert.match(w.errs[0] as string, /proof must be/);
    w.refuse = 'h7 guard blocked [force-push]: no';
    assert.equal(run(w, 'add', '--id', 'z', '--text', 't', '--proof', 'git push -f'), 2);
    assert.match(w.errs[0] as string, /refused by the safety guard: h7 guard blocked \[force-push\]/);
    w.files[CRITERIA] = '{}';
    assert.equal(run(w, 'show'), 2);
    assert.match(w.errs[0] as string, /malformed/);
  });
});

describe('goal confirm and begin', () => {
  it('needs a task criterion, and a confirmation for a risky goal', () => {
    const w = world();
    run(w, 'init', '--task', 'touch auth');
    assert.equal(run(w, 'begin'), 2);
    assert.match(w.errs[0] as string, /add at least one task criterion/);
    run(w, 'add', '--id', 'hello', '--text', 't', '--proof', 'p', '--covers', 'db/**');
    assert.equal(run(w, 'begin'), 2);
    assert.match(w.errs[0] as string, /risky goal \(task mentions "auth"; criterion hello covers db\/\*\*\): show the criteria/);
    assert.equal(criteria(w).risk.reasons.length, 2);
    assert.equal(run(w, 'confirm'), 0);
    assert.deepEqual(last(w), { confirmed: true });
    assert.equal(run(w, 'begin'), 0);
    assert.equal(run(w, 'begin'), 2);
    assert.match(w.errs[0] as string, /already begun/);
  });

  it('records the deletion baseline, starts an unattended journal and freezes the run id', () => {
    const w = begun();
    const out = last(w);
    assert.equal(out.risk, 'low');
    assert.deepEqual(out.criteria, ['suite', 'integrity', 'hello']);
    assert.deepEqual(JSON.parse(w.files[p('.h7', 'goal', 'baseline.json')] as string), { version: 1, files: ['.env', 'data/app.sqlite', 'notes.txt'] });
    const c = criteria(w);
    assert.equal(c.run, out.run);
    const journal = w.files[p('.h7', 'runs', c.run as string, 'journal.jsonl')] as string;
    assert.match(journal, /"event":"start".*"unattended":true/);
  });

  it('confirm after begin accepts the risky paths the tripwire found', () => {
    const w = begun();
    w.changedPaths = ['src/auth/x.ts', 'src/ok.ts'];
    assert.equal(run(w, 'confirm'), 0);
    assert.deepEqual(last(w), { accepted: ['src/auth/x.ts'] });
    assert.deepEqual(criteria(w).accepted, ['src/auth/x.ts']);
    run(w, 'confirm');
    assert.deepEqual(criteria(w).accepted, ['src/auth/x.ts']);
  });

  it('a git failure is an error, never a pass', () => {
    const w = world();
    run(w, 'init', '--task', 'x');
    run(w, 'add', '--id', 'hello', '--text', 't', '--proof', 'p');
    w.gitFails = true;
    assert.equal(run(w, 'begin'), 2);
    assert.match(w.errs[0] as string, /git ls-files .* failed \(exit 128\)/);
  });
});

describe('goal prove', () => {
  it('needs a begun goal, ids and a sane timeout', () => {
    const w = world();
    run(w, 'init', '--task', 'x');
    assert.equal(run(w, 'prove', 'suite'), 2);
    assert.match(w.errs[0] as string, /begin the goal/);
    begun(w.files[CRITERIA] === undefined ? world() : world());
    const b = begun();
    assert.equal(run(b, 'prove'), 2);
    assert.match(b.errs[0] as string, /name the criteria/);
    assert.equal(run(b, 'prove', 'nope'), 2);
    assert.match(b.errs[0] as string, /no criterion nope/);
    for (const bad of ['0', '1.5', 'x']) assert.equal(run(b, 'prove', 'suite', '--timeout', bad), 2);
  });

  it('runs each proof itself, logs it and binds the evidence to HEAD', () => {
    const w = begun();
    w.results = [{ status: 0, output: 'all good\n', ms: 10 }, { status: 0, output: '{"clean":true}\n', ms: 2 }, { status: 1, output: 'boom\nat line 3\n', ms: 4 }];
    assert.equal(run(w, 'prove', '--all', '--timeout', '60'), 1);
    assert.deepEqual(w.execs, ['npm run check', `"node" "${join('/', 'plugin', 'scripts', 'integrity.ts')}" --json`, 'node hello.js']);
    const outs = w.outs.map((o) => JSON.parse(o) as Record<string, unknown>);
    assert.deepEqual(outs.map((o) => [o.id, o.passed]), [['suite', true], ['integrity', true], ['hello', false]]);
    assert.equal(outs[2]?.tail, 'boom\nat line 3');
    assert.equal(outs[0]?.tail, undefined);
    const e = evidence(w).records;
    assert.equal(e.suite?.head, HEAD);
    assert.equal(e.hello?.passed, false);
    const log = (outs[0] as { log: string }).log;
    assert.equal(w.files[log], 'all good\n');
    assert.ok(log.startsWith(join(goalDir(placeOf(ROOT, undefined, HOME)), 'logs', 'suite-2026-11-30T10-00-00-000Z')));
  });

  it('reruns a failing suite once, and only the suite', () => {
    const w = begun();
    w.results = [{ status: 1, output: 'flake', ms: 1 }, { status: 0, output: 'ok', ms: 1 }];
    assert.equal(run(w, 'prove', 'suite'), 0);
    assert.equal(last(w).rerun, true);
    assert.equal(evidence(w).records.suite?.rerun, true);
    w.results = [{ status: 1, output: 'real', ms: 1 }, { status: 1, output: 'real', ms: 1 }];
    assert.equal(run(w, 'prove', 'suite'), 1);
    w.execs.length = 0;
    w.results = [{ status: 1, output: 'x', ms: 1 }];
    assert.equal(run(w, 'prove', 'hello'), 1);
    assert.equal(w.execs.length, 1);
    assert.equal(last(w).rerun, undefined);
  });

  it('evidence from a dirty tree, or a proof that changed the tree, is bound to no commit', () => {
    const w = begun();
    w.status = ' M src/a.ts\n';
    run(w, 'prove', 'hello');
    assert.equal(evidence(w).records.hello?.dirty, true);
    w.status = '';
    w.statusAfterExec = '?? out.txt\n';
    run(w, 'prove', 'suite');
    assert.equal(evidence(w).records.suite?.dirty, true);
    w.statusAfterExec = null;
    w.status = '';
    run(w, 'prove', 'suite');
    assert.equal(evidence(w).records.suite?.dirty, false);
    w.files[EVIDENCE] = 'x';
    assert.equal(run(w, 'prove', 'suite'), 2);
    assert.match(w.errs[0] as string, /evidence.json is malformed/);
  });
});

describe('goal done, report and show', () => {
  it('exit 0 only when done, 1 while open, 3 when halted', () => {
    const w = begun();
    assert.equal(run(w, 'done'), 1);
    assert.equal(last(w).headline, 'NOT DONE (0 parked, 3 failing)');
    run(w, 'prove', '--all');
    assert.equal(run(w, 'done'), 0);
    assert.deepEqual(last(w), { state: 'done', headline: 'DONE', reasons: [] });
    assert.equal(run(w, 'report'), 0);
    assert.match(w.outs[0] as string, /^DONE\n/);
    w.changedPaths = ['src/auth/x.ts'];
    assert.equal(run(w, 'done'), 3);
    w.head = 'd'.repeat(40);
    w.changedPaths = [];
    assert.equal(run(w, 'done'), 1);
  });

  it('adds the e2e criterion of a touched feature from the machine config', () => {
    const w = world({ [CONFIG]: JSON.stringify({ features: [{ name: 'login', paths: ['src/login/**'], e2e: 'npm run e2e:login' }] }) });
    begun(w);
    w.changedPaths = ['src/login/form.ts'];
    assert.equal(run(w, 'done'), 1);
    assert.deepEqual(criteria(w).criteria.at(-1), { ...criteria(w).criteria.at(-1), id: 'e2e:login', proof: 'npm run e2e:login' });
    assert.equal(run(w, 'report'), 1);
    assert.match(w.outs[0] as string, /\| e2e:login \| unproven \| `npm run e2e:login` \|/);
    assert.match(w.outs[0] as string, /Resume: \/h7:goal resume/);
  });

  it('show prints the frozen criteria compactly; a draft has no journal yet', () => {
    const w = world();
    run(w, 'init', '--task', 'x');
    assert.equal(run(w, 'done'), 1);
    assert.equal(run(w, 'show'), 0);
    assert.deepEqual(Object.keys(last(w)), ['task', 'risk', 'confirmed', 'run', 'criteria']);
  });
});

describe('goal assume and attempt', () => {
  const good = { question: 'q', looked_up: ['docs'], asked_subagent: true, choice: 'c', alternatives: ['d'], reversible: true, undo: 'u', touches: ['src/a.ts'] };

  it('journals a full assumption and parks a risky one instead', () => {
    const w = begun();
    const run_ = criteria(w).run as string;
    const journal = p('.h7', 'runs', run_, 'journal.jsonl');
    assert.equal(run(w, 'assume', JSON.stringify(good)), 0);
    assert.deepEqual(last(w), { run: run_, phase: 'assume' });
    assert.match(w.files[journal] as string, /"phase":"assume"/);
    assert.equal(run(w, 'assume', JSON.stringify({ ...good, touches: ['db/migrations/x.sql'] })), 1);
    assert.match(w.errs[0] as string, /not assumed: the choice touches risky path db\/migrations\/x.sql.*park --run/);
    assert.equal(run(w, 'assume', JSON.stringify({ ...good, looked_up: [] })), 2);
    assert.match(w.errs[0] as string, /looked_up/);
    for (const bad of [['{'], ['[1]'], ['null'], [], ['{}', 'extra']]) assert.equal(run(w, 'assume', ...bad), 2, bad.join(' '));
    w.stdin = () => JSON.stringify(good);
    assert.equal(run(w, 'assume', '-'), 0);
  });

  it('attempts need a new hypothesis per criterion', () => {
    const w = begun();
    const a = { criterion: 'hello', hypothesis: 'h', change: 'c' };
    assert.equal(run(w, 'attempt', JSON.stringify(a)), 0);
    assert.equal(run(w, 'attempt', JSON.stringify(a)), 2);
    assert.match(w.errs[0] as string, /already tried/);
  });

  it('needs a begun goal', () => {
    const w = world();
    run(w, 'init', '--task', 'x');
    assert.equal(run(w, 'attempt', '{}'), 2);
    assert.match(w.errs[0] as string, /begin the goal first/);
  });
});

describe('goal config', () => {
  it('shows the effective config and merges validated changes into the machine file', () => {
    const w = world();
    assert.equal(run(w, 'config'), 0);
    assert.equal((last(w).config as { check: string }).check, 'npm run check');
    assert.equal(last(w).path, CONFIG);
    assert.equal(run(w, 'config', '--set', '{"budget":{"hours":2}}'), 0);
    assert.equal(run(w, 'config', '--set', '{"ship":{"mode":"pr"}}'), 0);
    assert.deepEqual(JSON.parse(w.files[CONFIG] as string), { budget: { hours: 2 }, ship: { mode: 'pr' } });
    for (const bad of ['{', '[1]', 'null']) {
      assert.equal(run(w, 'config', '--set', bad), 2);
      assert.match(w.errs[0] as string, /needs a JSON object/);
    }
    assert.equal(run(w, 'config', '--set', '{"ship":{"mode":"yolo"}}'), 2);
    assert.match(w.errs[0] as string, /ship.mode/);
  });
});

describe('goal verdict for the Stop gate', () => {
  it('is null without a begun goal and stable while nothing changes', () => {
    const w = world();
    assert.equal(currentVerdict({ ...w, cwd: join('/', 'nowhere') }), null);
    assert.equal(currentVerdict(w), null);
    run(w, 'init', '--task', 'x');
    assert.equal(currentVerdict(w), null);
    begun(world());
    const b = begun();
    const one = currentVerdict(b);
    assert.equal(one?.verdict.state, 'open');
    assert.equal(currentVerdict(b)?.fingerprint, one?.fingerprint);
    run(b, 'prove', 'suite');
    assert.notEqual(currentVerdict(b)?.fingerprint, one?.fingerprint);
  });

  it('gate state survives garbage', () => {
    const b = begun();
    const place = placeOf(ROOT, undefined, HOME);
    assert.deepEqual(readGateState(place, b), { fingerprint: '', blocks: 0 });
    b.files[join(goalDir(place), 'gate.json')] = '{';
    assert.deepEqual(readGateState(place, b), { fingerprint: '', blocks: 0 });
    b.files[join(goalDir(place), 'gate.json')] = '{"fingerprint":1}';
    assert.deepEqual(readGateState(place, b), { fingerprint: '', blocks: 0 });
    saveGateState(place, { fingerprint: 'f', blocks: 2 }, b);
    assert.deepEqual(readGateState(place, b), { fingerprint: 'f', blocks: 2 });
  });
});

describe('goal Stop gate', () => {
  const gate = (w: World, input: Record<string, unknown> = { cwd: ROOT }): { stdout: string; stderr: string } => goalGate(JSON.stringify(input), (cwd) => ({ ...w, cwd }));

  it('stays silent without a goal and fails open on errors', () => {
    assert.deepEqual(gate(world()), { stdout: '', stderr: '' });
    assert.deepEqual(goalGate('{}', () => world(), join('/', 'nowhere')), { stdout: '', stderr: '' });
    assert.match(goalGate('not json', () => world()).stderr, /h7 goal gate: .*allowing stop/);
    const b = begun();
    b.gitFails = true;
    assert.equal(gate(b).stdout, '');
    assert.match(gate(b).stderr, /allowing stop/);
  });

  it('blocks while open even on a stop-hook continuation, and says what is left', () => {
    const b = begun();
    const r = gate(b, { cwd: ROOT, stop_hook_active: true });
    const out = JSON.parse(r.stdout) as { decision: string; reason: string };
    assert.equal(out.decision, 'block');
    assert.match(out.reason, /^NOT DONE \(0 parked, 3 failing\): suite: unproven.*Keep going: fix, commit, goal.ts prove <id>/);
  });

  it('lets the session stop after MAX_IDLE_BLOCKS stops with no progress, then starts counting again', () => {
    const b = begun();
    for (let i = 0; i < MAX_IDLE_BLOCKS; i += 1) assert.equal(JSON.parse(gate(b).stdout).decision, 'block');
    const freed = gate(b);
    assert.equal(freed.stdout, '');
    assert.match(freed.stderr, /5 stops in a row with no progress/);
    assert.equal(JSON.parse(gate(b).stdout).decision, 'block');
  });

  it('progress resets the count', () => {
    const b = begun();
    for (let i = 0; i < MAX_IDLE_BLOCKS; i += 1) gate(b);
    run(b, 'prove', 'suite');
    assert.equal(JSON.parse(gate(b).stdout).decision, 'block');
  });

  it('allows stopping when done or when only a human can move it on', () => {
    const b = begun();
    run(b, 'prove', '--all');
    assert.deepEqual(gate(b), { stdout: '', stderr: 'h7 goal: DONE. Print the report: goal.ts report\n' });
    b.changedPaths = ['src/auth/x.ts'];
    assert.match(gate(b).stderr, /NOT DONE \(1 parked, 0 failing\)/);
  });

  it('caps the reasons it prints', () => {
    const w = world();
    run(w, 'init', '--task', 'x');
    for (let i = 0; i < 8; i += 1) run(w, 'add', '--id', `c${i}`, '--text', 't', '--proof', 'p');
    run(w, 'begin');
    assert.match(JSON.parse(gate(w).stdout).reason, /\(\+4 more: goal.ts done\)/);
  });

  it('prints exactly the first six reasons, joined by "; ", and the overflow count only past six', () => {
    const withTasks = (n: number): World => {
      const w = world();
      run(w, 'init', '--task', 'x');
      for (let i = 0; i < n; i += 1) run(w, 'add', '--id', `c${i}`, '--text', 't', '--proof', 'p');
      run(w, 'begin');
      return w;
    };
    const six = gate(withTasks(4));
    assert.equal(six.stderr, '');
    const sixReason = JSON.parse(six.stdout).reason as string;
    assert.equal(sixReason, 'NOT DONE (0 parked, 6 failing): suite: unproven (never proven); integrity: unproven (never proven); c0: unproven (never proven); c1: unproven (never proven); c2: unproven (never proven); c3: unproven (never proven). Keep going: fix, commit, goal.ts prove <id>, goal.ts done. Park what needs a human (run-journal.ts park).');
    const seven = JSON.parse(gate(withTasks(5)).stdout).reason as string;
    assert.equal(seven.split('; ').length, 6);
    assert.ok(!seven.includes('c4:'), seven);
    assert.match(seven, /c3: unproven \(never proven\) \(\+1 more: goal.ts done\)\. Keep going/);
  });

  it('reads cwd from the hook input only when it is a non-empty string', () => {
    const seen: string[] = [];
    const spy = (cwd: string): GoalEnv => {
      seen.push(cwd);
      return { ...world(), cwd: join('/', 'nowhere') };
    };
    for (const input of ['{"cwd":""}', '{"cwd":5}', '{}']) goalGate(input, spy, '/fallback');
    goalGate('{"cwd":"/given"}', spy, '/fallback');
    assert.deepEqual(seen, ['/fallback', '/fallback', '/fallback', '/given']);
  });

  it('resets the stored gate state when it lets the session stop', () => {
    const place = placeOf(ROOT, undefined, HOME);
    const file = join(goalDir(place), 'gate.json');
    const b = begun();
    for (let i = 0; i < MAX_IDLE_BLOCKS; i += 1) gate(b);
    const blocked = JSON.parse(b.files[file] as string) as { fingerprint: string; blocks: number };
    assert.equal(blocked.blocks, MAX_IDLE_BLOCKS);
    gate(b);
    assert.deepEqual(JSON.parse(b.files[file] as string), { fingerprint: blocked.fingerprint, blocks: 0 });
    run(b, 'prove', '--all');
    gate(b);
    assert.deepEqual(JSON.parse(b.files[file] as string), { fingerprint: '', blocks: 0 });
  });
});

describe('goal human-only steps and guarded proofs', () => {
  it('re-checks every proof with the guard right before running it, including config-sourced ones', () => {
    const w = world({ [CONFIG]: JSON.stringify({ check: 'git push --force origin main' }) });
    begun(w);
    let asked: string[] = [];
    w.guard = (command) => {
      asked.push(command);
      return command.startsWith('git push') ? 'h7 guard blocked [force-push-protected]: no' : null;
    };
    assert.equal(run(w, 'prove', '--all'), 2);
    assert.match(w.errs[0] as string, /proof of suite refused by the safety guard: h7 guard blocked \[force-push-protected\].*nothing was run/);
    assert.deepEqual(w.execs, []);
    assert.deepEqual(asked, ['git push --force origin main']);
    asked = [];
    assert.equal(run(w, 'prove', 'integrity', 'hello'), 0);
    assert.deepEqual(asked, ['node hello.js']);
  });

  it('confirm and config --set are refused in an unattended run', () => {
    const w = world();
    run(w, 'init', '--task', 'x');
    w.away = true;
    assert.equal(run(w, 'confirm'), 2);
    assert.match(w.errs[0] as string, /confirm is refused in an unattended run/);
    assert.equal(run(w, 'config', '--set', '{"check":"x"}'), 2);
    assert.match(w.errs[0] as string, /config changes are refused in an unattended run/);
    assert.equal(run(w, 'config'), 0);
  });

  it('config --set is refused while a goal is running', () => {
    const w = begun();
    assert.equal(run(w, 'config', '--set', '{"check":"x"}'), 2);
    assert.match(w.errs[0] as string, /refused while a goal is running/);
    w.files[CRITERIA] = 'garbage';
    assert.equal(run(w, 'config', '--set', '{"budget":{"rounds":3}}'), 0);
  });
});

describe('goal edge inputs', () => {
  it('missing evidence counts as none; add without id or text is refused', () => {
    const w = begun();
    delete w.files[EVIDENCE];
    assert.equal(run(w, 'done'), 1);
    assert.equal(currentVerdict(w)?.verdict.items[0]?.status, 'unproven');
    assert.equal(run(w, 'add', '--text', 't', '--proof', 'p'), 2);
    assert.match(w.errs[0] as string, /bad criterion id: ""/);
    assert.equal(run(w, 'add', '--id', 'n', '--proof', 'p'), 2);
    assert.match(w.errs[0] as string, /text must be/);
  });
});

describe('goal.ts, exactly', () => {
  it('prints the whole usage for an unknown command or a malformed assume', () => {
    const usage = [
      'usage: goal.ts init --task <text> [--paths <p1,p2>] [--raise <reason>]... [--replace]',
      '       goal.ts add --id <id> --text <text> --proof <command> [--kind check|e2e] [--covers <glob>]...',
      '       goal.ts confirm            (a human, after reading the criteria)',
      '       goal.ts begin',
      '       goal.ts prove <id>... | --all [--timeout <seconds>]',
      '       goal.ts done | report | show',
      '       goal.ts assume <json | -> | attempt <json | ->',
      '       goal.ts config [--set <json>]',
    ].join('\n');
    const w = begun();
    assert.equal(run(w, 'nope'), 2);
    assert.deepEqual(w.errs, [usage]);
    assert.equal(run(w, 'assume'), 2);
    assert.deepEqual(w.errs, [usage]);
    assert.equal(run(w, 'attempt', '{}', 'extra'), 2);
    assert.deepEqual(w.errs, [usage]);
  });

  it('config paths cut long folder names at 40 characters', () => {
    assert.match(configPath(HOME, join('/', 'x', 'a'.repeat(50))), new RegExp(`[\\\\/]${'a'.repeat(40)}-[0-9a-f]{10}[\\\\/]config\\.json$`));
  });

  it('derives the check from a Makefile target at the start of a line, spaces allowed before the colon', () => {
    assert.equal(deriveCheck(null, 'check :\n\tnpm test\n'), 'make check');
    assert.equal(deriveCheck(null, 'precheck:\n'), null);
    assert.equal(deriveCheck('null', null), null);
    const w = world();
    delete w.files[p('package.json')];
    w.files[p('Makefile')] = 'check:\n\tgo test ./...\n';
    assert.equal(run(w, 'init', '--task', 'x'), 0);
    assert.equal(criteria(w).criteria[0]?.proof, 'make check');
  });

  it('names every config problem, and a malformed criteria file', () => {
    const w = world({ [CONFIG]: JSON.stringify({ check: '', budget: { hours: 0 } }) });
    assert.equal(run(w, 'init', '--task', 'x'), 2);
    assert.equal(w.errs[0], `config ${CONFIG}: check must be a command string or null; budget.hours must be an integer from 1 to 72`);
    const b = begun();
    b.files[CRITERIA] = '{}';
    assert.equal(run(b, 'show'), 2);
    assert.equal(b.errs[0], `${CRITERIA} is malformed; it is written only by goal.ts`);
    b.files[CRITERIA] = 'not json';
    assert.equal(run(b, 'init', '--task', 'again'), 2);
    assert.equal(b.errs[0], 'a goal is running here: finish it (goal.ts report) before starting another');
  });

  it('init makes the goal folder, checks the criteria path, trims and splits --paths', () => {
    const w = world();
    assert.equal(run(w, 'init', '--task', 'x', '--paths', 'src/a.ts, .github/workflows/ci.yml,,'), 0);
    assert.ok(w.dirs.has(p('.h7', 'goal')));
    assert.ok(criteria(w).risk.reasons.some((r) => r.includes('.github/workflows/ci.yml')), JSON.stringify(criteria(w).risk));
    const v = world();
    v.io.pathProblem = (path) => (path === CRITERIA ? 'criteria path is a link' : null);
    assert.equal(run(v, 'init', '--task', 'x'), 2);
    assert.match(v.errs[0] as string, /criteria path is a link; nothing written/);
  });

  it('add checks only a non-empty proof with the guard', () => {
    const w = world();
    run(w, 'init', '--task', 'x');
    w.refuse = 'blocked';
    assert.equal(run(w, 'add', '--id', 'a', '--text', 't'), 2);
    assert.match(w.errs[0] as string, /proof must be a command/);
  });

  it('asks git exactly for status and the baseline, and keeps only precious ignored files', () => {
    const w = world();
    const calls: string[] = [];
    const git = w.git;
    w.git = (args, cwd) => {
      calls.push(args.join(' '));
      return git(args, cwd);
    };
    w.ignored = '.envrc\0x.db.bak\0node_modules/a.js\0keys/id.pem\0';
    begun(w);
    assert.ok(calls.includes('ls-files --others --exclude-standard --full-name -z'), calls.join('\n'));
    assert.ok(calls.includes('ls-files --others --ignored --exclude-standard --full-name -z'), calls.join('\n'));
    assert.deepEqual(JSON.parse(w.files[p('.h7', 'goal', 'baseline.json')] as string).files, ['.envrc', 'keys/id.pem', 'notes.txt']);
    run(w, 'prove', 'hello');
    assert.ok(calls.includes('status --porcelain --untracked-files=normal'), calls.join('\n'));
  });

  it('begin prints the resume command', () => {
    const w = world();
    run(w, 'init', '--task', 'x');
    run(w, 'add', '--id', 'hello', '--text', 't', '--proof', 'p');
    assert.equal(run(w, 'begin'), 0);
    assert.equal(last(w).resume, '/h7:goal resume');
  });

  it('prove: timeout in milliseconds (also for the rerun), 1 second allowed, log names without colons', () => {
    const w = begun();
    const timeouts: number[] = [];
    const exec = w.exec;
    w.exec = (command, dir, ms) => {
      timeouts.push(ms);
      return exec(command, dir, ms);
    };
    w.results = [{ status: 1, output: 'flaky', ms: 1 }, { status: 0, output: 'ok', ms: 1 }];
    assert.equal(run(w, 'prove', 'suite', '--timeout', '1'), 0);
    assert.deepEqual(timeouts, [1000, 1000]);
    assert.equal(run(w, 'prove', 'hello', '--timeout', '0'), 2);
    assert.equal(w.errs[0], '--timeout must be a positive integer of seconds');
    run(w, 'add', '--id', 'e2e:login', '--text', 't', '--proof', 'e', '--kind', 'e2e');
    run(w, 'prove', 'e2e:login');
    assert.equal(last(w).log, join(goalDir(placeOf(ROOT, undefined, HOME)), 'logs', 'e2e-login-2026-11-30T10-00-00-000Z.log'));
  });

  it('prove exits 1 when any proof fails, even after one passes', () => {
    const w = begun();
    w.results = [{ status: 1, output: 'no', ms: 1 }, { status: 0, output: 'ok', ms: 1 }];
    assert.equal(run(w, 'prove', 'hello', 'integrity'), 1);
  });

  it('done reads the journal and the tree', () => {
    const w = begun();
    for (const h of ['a', 'b', 'c']) assert.equal(run(w, 'attempt', JSON.stringify({ criterion: 'hello', hypothesis: h, change: 'x' })), 0);
    run(w, 'done');
    assert.ok((last(w).reasons as string[]).some((r) => r.startsWith('hello: exhausted')), JSON.stringify(last(w)));
    w.status = ' M a.ts\n';
    run(w, 'done');
    assert.ok((last(w).reasons as string[]).includes('uncommitted changes: commit, then prove again at the new HEAD'));
  });

  it('features the change touches get an e2e criterion from done and report, never from a draft or the Stop gate', () => {
    const features = JSON.stringify({ features: [{ name: 'login', paths: ['src/**'], e2e: 'npm run e2e' }] });
    const draft = world({ [CONFIG]: features });
    draft.changedPaths = ['src/a.ts'];
    run(draft, 'init', '--task', 'x');
    run(draft, 'done');
    assert.deepEqual(criteria(draft).criteria.map((c) => c.id), ['suite', 'integrity']);
    const b = begun(world({ [CONFIG]: features }));
    b.changedPaths = ['src/a.ts'];
    currentVerdict(b);
    assert.deepEqual(criteria(b).criteria.map((c) => c.id), ['suite', 'integrity', 'hello']);
    run(b, 'report');
    assert.deepEqual(criteria(b).criteria.map((c) => c.id), ['suite', 'integrity', 'hello', 'e2e:login']);
  });

  it('the Stop gate needs both a begun time and a run, and its fingerprint follows the evidence', () => {
    const b = begun();
    const c = criteria(b);
    b.files[CRITERIA] = JSON.stringify({ ...c, run: null });
    assert.equal(currentVerdict(b), null);
    b.files[CRITERIA] = JSON.stringify(c);
    b.results = [{ status: 1, output: 'one', ms: 1 }];
    run(b, 'prove', 'hello');
    const first = currentVerdict(b)?.fingerprint;
    b.results = [{ status: 1, output: 'two', ms: 1 }];
    run(b, 'prove', 'hello');
    assert.notEqual(currentVerdict(b)?.fingerprint, first);
  });

  it('gate state needs a string fingerprint and a number of blocks, and survives a missing file', () => {
    const b = begun();
    const place = placeOf(ROOT, undefined, HOME);
    const gate = join(goalDir(place), 'gate.json');
    assert.deepEqual(readGateState(place, b), { fingerprint: '', blocks: 0 });
    b.files[gate] = '{"fingerprint":"f"}';
    assert.deepEqual(readGateState(place, b), { fingerprint: '', blocks: 0 });
    b.files[gate] = '{"fingerprint":"f","blocks":"2"}';
    assert.deepEqual(readGateState(place, b), { fingerprint: '', blocks: 0 });
  });

  it('assume and attempt data: JSON objects only, each problem named', () => {
    const w = begun();
    assert.equal(run(w, 'assume', '{'), 2);
    assert.equal(w.errs[0], 'data is not valid JSON');
    for (const bad of ['null', '[]', '5']) {
      assert.equal(run(w, 'attempt', bad), 2);
      assert.equal(w.errs[0], 'attempt data must be a JSON object', bad);
    }
  });

  it('config --set: allowed on a draft, objects only, every problem named, written under ~/.h7', () => {
    const w = world();
    run(w, 'init', '--task', 'x');
    const writes: Array<[string, string | undefined]> = [];
    const write = w.io.write;
    w.io.write = (path, text, contain) => {
      writes.push([path, contain]);
      write(path, text, contain);
    };
    assert.equal(run(w, 'config', '--set', '[1]'), 2);
    assert.equal(w.errs[0], '--set needs a JSON object');
    assert.equal(run(w, 'config', '--set', '{"check":"","budget":{"hours":0}}'), 2);
    assert.equal(w.errs[0], 'check must be a command string or null; budget.hours must be an integer from 1 to 72');
    assert.equal(w.files[CONFIG], undefined);
    assert.equal(run(w, 'config', '--set', '{"check":"make it"}'), 0);
    assert.ok(w.dirs.has(join(CONFIG, '..')));
    assert.deepEqual(writes, [[CONFIG, join(HOME, '.h7')]]);
  });

  it('outside a repository, says so; an unexpected error is prefixed', () => {
    const w = world();
    assert.equal(main(['show'], { ...w, cwd: join('/', 'nowhere') }), 2);
    assert.deepEqual(w.errs, ['not inside a git repository']);
    const b = begun();
    b.git = () => {
      throw new Error('boom');
    };
    assert.equal(run(b, 'done'), 2);
    assert.deepEqual(b.errs, ['goal failed: boom']);
  });

  it('show lists the criteria as stored', () => {
    const w = begun();
    run(w, 'show');
    assert.deepEqual(last(w).criteria, [
      { id: 'suite', kind: 'suite', text: "The repo's full local check passes at the final HEAD", proof: 'npm run check', covers: [] },
      { id: 'integrity', kind: 'integrity', text: 'No test was deleted, skipped, weakened or suppressed', proof: null, covers: [] },
      { id: 'hello', kind: 'check', text: 'prints hi', proof: 'node hello.js', covers: [] },
    ]);
  });

  it('shellExec spawns with exactly these options', () => {
    let seen: unknown;
    shellExec('x', '/d', 5000, ((_command: string, options: unknown) => {
      seen = options;
      return { status: 0, stdout: '', stderr: '' };
    }) as never);
    assert.deepEqual(seen, { cwd: '/d', shell: true, encoding: 'utf8', timeout: 5000, maxBuffer: 256 * 1024 * 1024, windowsHide: true });
  });

  it('guardCheck asks the guard as a Bash PreToolUse call in default permission mode', () => {
    let stdin = '';
    guardCheck('ls', '/d', ((input: string) => {
      stdin = input;
      return { code: 0, stdout: '', stderr: '' };
    }) as never);
    assert.deepEqual(JSON.parse(stdin), { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' }, cwd: '/d', permission_mode: 'default' });
  });
});

describe('goal real environment (in-process so mutation runs see it; goal.e2e.ts drives the full flow)', () => {
  it('runs commands, asks the guard and git, reads the unattended flag and lists changed paths', () => {
    const repo = initRepo(tmpDir());
    writeFileSync(join(repo, 'a.txt'), 'a\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'a');
    git(repo, 'switch', '-q', '-c', 'feat');
    writeFileSync(join(repo, 'x.ts'), 'x\n');
    assert.deepEqual(changedPaths(repo), ['x.ts']);
    const env = realEnv(repo);
    assert.deepEqual(env.changed(repo), ['x.ts']);
    writeFileSync(join(repo, 'check.js'), 'process.stdout.write("hi");\n');
    assert.equal(env.exec('node check.js', repo, 60000).output, 'hi');
    assert.equal(env.guard('node check.js', repo), null);
    assert.match(env.guard('git push --force origin main', repo) as string, /force-push-protected/);
    const saved = process.env.H7_UNATTENDED;
    try {
      process.env.H7_UNATTENDED = '1';
      assert.equal(env.unattended(), true);
      delete process.env.H7_UNATTENDED;
      assert.equal(env.unattended(), false);
    } finally {
      if (saved === undefined) delete process.env.H7_UNATTENDED;
      else process.env.H7_UNATTENDED = saved;
    }
    const lines: string[] = [];
    const log = console.log;
    const error = console.error;
    console.log = (t: string) => lines.push(`out ${t}`);
    console.error = (t: string) => lines.push(`err ${t}`);
    try {
      env.out('a');
      env.err('b');
    } finally {
      console.log = log;
      console.error = error;
    }
    assert.deepEqual(lines, ['out a', 'err b']);
  });
});

describe('goal.ts, remaining edges', () => {
  it('an e2e criterion alone is enough to begin; prove makes the logs folder', () => {
    const w = world();
    run(w, 'init', '--task', 'x');
    run(w, 'add', '--id', 'e2e:login', '--text', 't', '--proof', 'e', '--kind', 'e2e');
    assert.equal(run(w, 'begin'), 0, w.errs.join());
    run(w, 'prove', 'e2e:login');
    assert.ok(w.dirs.has(join(goalDir(placeOf(ROOT, undefined, HOME)), 'logs')));
  });

  it('config --set refuses a JSON number', () => {
    const w = world();
    assert.equal(run(w, 'config', '--set', '5'), 2);
    assert.equal(w.errs[0], '--set needs a JSON object');
  });

  it('the Stop gate ignores a goal with a run but no begun time', () => {
    const b = begun();
    b.files[CRITERIA] = JSON.stringify({ ...criteria(b), begun: null });
    assert.equal(currentVerdict(b), null);
  });
});
