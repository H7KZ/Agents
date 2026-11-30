import assert from 'node:assert/strict';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { cleanupTmp, git, initRepo, runNode, SLOW, tmpDir } from '../../scripts/test/helpers.ts';
import { changedPaths, realEnv } from '../../plugins/h7/scripts/goal.ts';

cleanupTmp();

const scripts = join(import.meta.dirname, '../../plugins/h7/scripts');
const goal = join(scripts, 'goal.ts');
const gate = join(scripts, 'goal-gate.ts');

/** A temp repo on a feature branch with a passing check script, and a private H7_HOME. */
function fixture(): { repo: string; env: Record<string, string> } {
  const repo = initRepo(tmpDir());
  writeFileSync(join(repo, 'package.json'), '{"scripts":{"check":"node check.js"}}\n');
  writeFileSync(join(repo, 'check.js'), 'console.log("check ok");\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'check');
  git(repo, 'switch', '-q', '-c', 'feat');
  writeFileSync(join(repo, 'notes.txt'), 'mine\n');
  return { repo, env: { H7_HOME: tmpDir(), H7_UNATTENDED: '', H7_GUARD_ASK: '' } };
}

describe('goal end to end (real git, real processes)', SLOW, () => {
  it('drives a goal from init to DONE, with the Stop gate blocking until then', () => {
    const { repo, env } = fixture();
    const g = (...args: string[]) => runNode(goal, args, { cwd: repo, env });
    const stop = () => runNode(gate, [], { cwd: repo, env, input: JSON.stringify({ cwd: repo, stop_hook_active: true }) });

    assert.equal(g('init', '--task', 'add a hello script').status, 0);
    assert.match(readFileSync(join(repo, '.git', 'info', 'exclude'), 'utf8'), /\.h7\//);
    const refused = g('add', '--id', 'push', '--text', 't', '--proof', 'git push --force origin main');
    assert.equal(refused.status, 2);
    assert.match(refused.stderr, /refused by the safety guard/);
    assert.equal(g('add', '--id', 'hello', '--text', 'hello.js prints hi', '--proof', 'node hello.js').status, 0);
    const begun = g('begin');
    assert.equal(begun.status, 0, begun.stderr);
    assert.deepEqual(JSON.parse(readFileSync(join(repo, '.h7', 'goal', 'baseline.json'), 'utf8')).files, ['notes.txt']);

    assert.equal(JSON.parse(stop().stdout).decision, 'block');
    writeFileSync(join(repo, 'hello.js'), 'console.log("hi");\n');
    unlinkSync(join(repo, 'notes.txt'));
    git(repo, 'add', 'hello.js');
    git(repo, 'commit', '-q', '-m', 'feat: hello');

    const proved = g('prove', '--all');
    assert.equal(proved.status, 0, proved.stdout + proved.stderr);
    assert.deepEqual(proved.stdout.trim().split('\n').map((l) => JSON.parse(l).passed), [true, true, true]);
    const done = g('done');
    assert.equal(done.status, 0, done.stdout);
    assert.equal(JSON.parse(done.stdout).headline, 'DONE');
    assert.deepEqual(stop(), { status: 0, stdout: '', stderr: 'h7 goal: DONE. Print the report: goal.ts report\n' });
    const report = g('report');
    assert.match(report.stdout, /^DONE\n/);
    assert.match(report.stdout, /\| hello \| proven \| `node hello.js` \| 0 \|/);

    writeFileSync(join(repo, 'hello.js'), 'console.log("hi!");\n');
    assert.equal(g('done').status, 1);
    git(repo, 'commit', '-q', '-am', 'tweak');
    const stale = JSON.parse(g('done').stdout) as { reasons: string[] };
    assert.ok(stale.reasons.every((r) => r.includes('stale')));
  });

  it('the integrity criterion fails a change that skips a test', () => {
    const { repo, env } = fixture();
    writeFileSync(join(repo, 'a.test.js'), "test('a', () => { assert(1) })\n");
    git(repo, 'add', 'a.test.js');
    git(repo, 'commit', '-q', '-m', 'test');
    git(repo, 'switch', '-q', 'main');
    git(repo, 'merge', '-q', 'feat');
    git(repo, 'switch', '-q', 'feat');
    const g = (...args: string[]) => runNode(goal, args, { cwd: repo, env });
    g('init', '--task', 'x');
    g('add', '--id', 'hello', '--text', 't', '--proof', 'node check.js');
    g('begin');
    // The marker is split so this file never trips the integrity check it exercises.
    writeFileSync(join(repo, 'a.test.js'), "test.sk~ip('a', () => { assert(1) })\n".replace('~', ''));
    git(repo, 'commit', '-q', '-am', 'skip it');
    const r = g('prove', 'integrity');
    assert.equal(r.status, 1);
    assert.match(JSON.parse(r.stdout).tail, /skip-added/);
  });

  it('the real environment reads git, the guard and the unattended flag', () => {
    const { repo } = fixture();
    writeFileSync(join(repo, 'x.ts'), 'x\n');
    assert.deepEqual(changedPaths(repo), ['notes.txt', 'x.ts']);
    const env = realEnv(repo);
    assert.deepEqual(env.changed(repo), ['notes.txt', 'x.ts']);
    assert.equal(env.exec('node check.js', repo, 60000).status, 0);
    assert.equal(env.guard('node check.js', repo), null);
    assert.equal(env.unattended(), false);
    assert.equal(env.git(['rev-parse', '--is-inside-work-tree'], repo).stdout.trim(), 'true');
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
    assert.ok(!existsSync(join(repo, '.h7')));
  });

  it('stdin feeds assume and attempt', () => {
    const { repo, env } = fixture();
    const g = (args: string[], input = '') => runNode(goal, args, { cwd: repo, env, input });
    g(['init', '--task', 'x']);
    g(['add', '--id', 'hello', '--text', 't', '--proof', 'node check.js']);
    g(['begin']);
    const r = g(['attempt', '-'], JSON.stringify({ criterion: 'hello', hypothesis: 'h', change: 'c' }));
    assert.equal(r.status, 0, r.stderr);
  });
});
