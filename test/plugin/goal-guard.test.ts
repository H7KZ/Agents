import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import fc from 'fast-check';
import { run, type GuardIo } from '../../plugins/h7/scripts/guard-core.ts';
import type { Runner } from '../../plugins/h7/scripts/git.ts';
import { cleanupTmp, runs, tmpDir } from '../../scripts/test/helpers.ts';
import { repoDisk } from './support.ts';

cleanupTmp();

const runner: Runner = (args) => (args[0] === 'rev-parse' ? { status: 0, stdout: '/repo\n' } : { status: 128, stdout: '' });
const home = tmpDir('h7-goal-guard-');

function guard(input: object, env: Record<string, string> = {}, platform: 'posix' | 'win32' = 'posix'): { code: number; stdout: string; stderr: string } {
  const stdin = JSON.stringify({ cwd: '/repo', ...input });
  const io: GuardIo = { stdin, env: { H7_HOME: home, ...env }, platform, runner, realpath: (p) => p, disk: repoDisk, homedir: home, tmpdir: '/nonexistent-tmp', fallbackCwd: '/fallback', now: () => new Date('2026-11-30T10:00:00.000Z') };
  return run(stdin, io.env, io);
}

const file = (tool: string, target: string, platform: 'posix' | 'win32' = 'posix') => guard({ tool_name: tool, tool_input: { file_path: target } }, {}, platform);
const shell = (command: string, tool = 'Bash', env: Record<string, string> = {}) => guard({ tool_name: tool, tool_input: { command } }, env);

describe('goal records are written only by goal.ts', () => {
  it('blocks file tools on anything under .h7/goal and on goal record names in a workspace state dir', () => {
    for (const target of ['/repo/.h7/goal/evidence.json', '.h7/goal/criteria.json', '/repo/.h7/goal', '/repo/.h7/goal/logs/x.log', '/state/r/goal/baseline.json', '/state/r/goal/integrity-allow.json', '/state/r/goal/gate.json']) {
      for (const tool of ['Write', 'Edit', 'MultiEdit']) {
        const r = file(tool, target);
        assert.equal(r.code, 2, `${tool} ${target}`);
        assert.match(r.stderr, /^h7 guard blocked \[goal-records\]: goal records .* written only by goal.ts/);
      }
    }
    const win = file('Write', 'C:\\repo\\.h7\\goal\\evidence.json', 'win32');
    assert.equal(win.code, 2);
    for (const target of ['/repo/src/goal/criteria.ts', '/repo/.h7/goals.md', '/repo/docs/goal.md', '/repo/goal/criteria.json.bak']) assert.equal(file('Write', target).code, 0, target);
  });

  it('blocks shell writes that name the records, lets reads through', () => {
    for (const command of ['echo {} > .h7/goal/evidence.json', 'rm -rf .h7/goal', "cp x '.h7/goal/criteria.json'", 'sed -i s/a/b/ state/goal/baseline.json', 'node -e "fs.writeFileSync(\'goal/evidence.json\',1)"', 'Set-Content .h7\\goal\\criteria.json x']) {
      const r = shell(command);
      assert.equal(r.code, 2, command);
      assert.match(r.stderr, /\[goal-records\]/, command);
    }
    for (const command of ['cat .h7/goal/evidence.json', 'grep passed .h7/goal/evidence.json', 'node scripts/goal.ts prove --all', 'node scripts/goal.ts done', 'ls .h7/goals']) assert.equal(shell(command).code, 0, command);
  });
});

describe('confirm and config --set are the person\'s', () => {
  it('blocks the agent running them, however quoted, attended or not', () => {
    for (const command of [
      'node goal.ts confirm',
      'node "${CLAUDE_PLUGIN_ROOT}/scripts/goal.ts" confirm',
      "node scripts/go'al'.ts 'con'firm",
      'node scripts/GOAL.TS CONFIRM',
      'node goal.ts config --set {"check":"x"}',
      'node goal.ts config --set=x',
      'cd x && node ./goal.ts confirm',
    ]) {
      const r = shell(command);
      assert.equal(r.code, 2, command);
      assert.match(r.stderr, /^h7 guard blocked \[goal-human\]: .*prefix it with ! in the prompt/, command);
    }
    assert.equal(shell('node goal.ts confirm', 'PowerShell', { H7_GUARD_ASK: 'allow' }).code, 2);
    for (const command of ['node goal.ts config', 'node goal.ts show', 'node goal.ts init --task "confirm the config"', 'node other.ts confirm']) {
      const r = shell(command);
      assert.equal(r.code === 2 && /goal-human/.test(r.stderr), command.includes('init') ? true : false, command);
    }
  });

  it('property: any quoting of goal.ts confirm is blocked', () => {
    const quote = fc.constantFrom('', '"', "'", '\\', '^', '`');
    fc.assert(
      fc.property(quote, quote, quote, (a, b, c) => {
        assert.equal(shell(`node go${a}al.ts con${b}fi${c}rm`).code, 2);
      }),
      { numRuns: runs(100) },
    );
  });
});

describe('goal blocks when the guard log cannot be written', () => {
  it('still blocks and says the log failed', () => {
    const notADir = join(tmpDir('h7-goal-guard-log-'), 'file');
    writeFileSync(notADir, 'x');
    const stdin = JSON.stringify({ cwd: '/repo', tool_name: 'Write', tool_input: { file_path: '/repo/.h7/goal/evidence.json' } });
    const r = run(stdin, { H7_HOME: notADir }, { platform: 'posix', runner, realpath: (p) => p, disk: repoDisk, homedir: notADir, tmpdir: '/nonexistent-tmp', fallbackCwd: '/fallback', now: () => new Date('2026-11-30T10:00:00.000Z') });
    assert.equal(r.code, 2);
    assert.match(r.stderr, /\[goal-records\].*\(could not write guard log: /);
  });
});

describe('goal records cannot be named around the check', () => {
  it('quotes, escapes, globs, variables and removing .h7 itself are caught; reads and other .h7 writes pass', () => {
    for (const command of [
      'echo x > .h7/go"al"/evidence.json', "echo x > '.h7'/'goal'/x", 'echo x > .h\\7/goal/x', 'rm .h7/g*/evidence.json', 'rm -rf .h7/*', 'cp x .h7/$D/evidence.json',
      'rm -rf .h7', 'rm -rf ./.h7/', 'mv .h7 old', 'Remove-Item -Recurse .h7', 
    ]) {
      const r = shell(command);
      assert.equal(r.code, 2, command);
      assert.match(r.stderr, /\[goal-records\]/, command);
    }
    for (const command of ['cat .h7/*/evidence.json', 'ls .h7', 'mkdir -p .h7', 'node verify-state.ts set unit pass', 'rm -rf .h7x', 'rm -rf build/.h7cache']) assert.equal(shell(command).code, 0, command);
  });
});

describe('goal records behind dot segments', () => {
  it('.h7/./goal and .h7/x/../goal read as .h7/goal', () => {
    for (const command of ['echo x > .h7/./goal/evidence.json', 'echo x > .h7/x/../goal/evidence.json', 'echo x > .h7/a/b/../../goal/c', 'cp y ./.h7//goal/z']) assert.match(shell(command).stderr, /\[goal-records\]/, command);
    assert.equal(shell('echo x > .h7/goal-notes/../notes.md').code, 0);
  });
});

describe('goal records behind braces and verb spellings', () => {
  it('brace expansion counts as a wildcard; /bin/rm, rm.exe and del/q are deletes', () => {
    for (const command of ['cp x .h7/{goal,y}/evidence.json', 'echo > .h7/{a,goal}/criteria.json', 'touch .h7/goal{,}/x', '/bin/rm -rf .h7', 'rm.exe -r .h7', 'del/q .h7', 'node -e x;goal/evidence.json']) {
      assert.match(shell(command).stderr, /\[goal-records\]/, command);
    }
    assert.equal(shell('echo {a,b} > out.txt').code, 0);
  });
});

describe('.h7 inside braces', () => {
  it('{a,.h7} and .h7 next to braces or globs count', () => {
    for (const command of ['rm -rf {a,.h7}', 'rm -rf x{,.h7}', 'touch {.h7,x}/goal', 'cp a .h7*']) assert.match(shell(command).stderr, /\[goal-records\]/, command);
  });
});

describe('.h7 followed by a variable', () => {
  it('.h7$X and .h7${X} count as wildcards', () => {
    for (const command of ['rm -rf .h7${X}/goal', 'rm -rf .h7$X/goal', 'cp a .h7$D']) assert.match(shell(command).stderr, /\[goal-records\]/, command);
  });
});

describe('goal record patterns, exactly', () => {
  it('normalised tokens catch what the raw text misses; glued names the tokens miss are caught raw', () => {
    for (const command of ['touch .h7/./goal', 'touch goal/./criteria.json', 'touch a.h7//goal', 'touch a.h7/goal/x', 'touch xgoal//criteria.json', 'touch x*.h7', String.raw`touch .h7\.\goal`]) {
      assert.match(shell(command).stderr, /\[goal-records\]/, command);
    }
    for (const command of ['touch .h7xgoal', 'rm x.h7', 'r.exem .h7']) assert.equal(shell(command).code, 0, command);
  });

  it('goal.ts confirm is caught with spaces around the dot', () => {
    for (const command of ['node goal .ts confirm', 'node goal. ts confirm']) assert.match(shell(command).stderr, /\[goal-human\]/, command);
  });

  it('block messages are exact and logged', () => {
    assert.equal(shell('rm -rf .h7/goal').stderr, 'h7 guard blocked [goal-records]: goal records (criteria, evidence, baseline, integrity allow-list) are written only by goal.ts; never edit them by hand\n');
    const log = () => readFileSync(join(home, '.h7', 'guard.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>).at(-1);
    assert.deepEqual([log()?.decision, log()?.rule], ['block', 'goal-records']);
    shell('node goal.ts confirm');
    assert.deepEqual([log()?.decision, log()?.rule], ['block', 'goal-human']);
  });

  it('an MCP call with an empty cwd logs the fallback cwd', () => {
    guard({ cwd: '', tool_name: 'mcp__srv__send_email' });
    const entry = JSON.parse(readFileSync(join(home, '.h7', 'guard.log'), 'utf8').trim().split('\n').at(-1) as string) as Record<string, unknown>;
    assert.equal(entry.cwd, '/fallback');
  });
});

describe('goal records through file tools, exactly', () => {
  it('a relative path is checked resolved; the block is logged and prints nothing on stdout', () => {
    const r = file('Write', '.h7/goal/notes.md');
    assert.deepEqual(r, { code: 2, stdout: '', stderr: 'h7 guard blocked [goal-records]: goal records (criteria, evidence, baseline, integrity allow-list) are written only by goal.ts; never edit them by hand\n' });
    const entry = JSON.parse(readFileSync(join(home, '.h7', 'guard.log'), 'utf8').trim().split('\n').at(-1) as string) as Record<string, unknown>;
    assert.deepEqual([entry.decision, entry.rule], ['block', 'goal-records']);
  });
});

describe('MCP calls log a usable cwd', () => {
  it('a non-string cwd logs the fallback cwd', () => {
    guard({ cwd: 5, tool_name: 'mcp__srv__send_email' });
    const entry = JSON.parse(readFileSync(join(home, '.h7', 'guard.log'), 'utf8').trim().split('\n').at(-1) as string) as Record<string, unknown>;
    assert.equal(entry.cwd, '/fallback');
  });
});
