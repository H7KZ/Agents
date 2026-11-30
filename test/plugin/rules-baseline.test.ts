import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import fc from 'fast-check';
import { evaluateBaseline, isBaselineCommand, MAX_BASELINE_BYTES, removedPaths } from '../../plugins/h7/scripts/rules-baseline.ts';
import { runs } from '../../scripts/test/helpers.ts';
import { decide, makeCtx, ruleOf, type Options } from './support.ts';

const BASELINE = '/repo/.h7/goal/baseline.json';
const files = (list: string[]) => ({ [BASELINE]: JSON.stringify({ version: 1, files: list }) });
/** A valid baseline listing notes.txt, padded with spaces to exactly `size` characters. */
const padded = (size: number): string => {
  const text = JSON.stringify({ version: 1, files: ['notes.txt'] });
  return text + ' '.repeat(size - text.length);
};
const run = (command: string, list = ['notes.txt', 'data/app.sqlite', '.env'], options: Options = {}) => ruleOf(command, { files: files(list), ...options });

describe('goal deletion baseline', () => {
  it('asks to delete or move away a file that existed before the run, or a directory holding one', () => {
    for (const command of ['rm notes.txt', 'rm -f ./notes.txt', 'rm -rf data', 'rmdir data', 'unlink .env', 'mv notes.txt /tmp/x', 'mv -f notes.txt a.txt', 'Remove-Item notes.txt', 'del notes.txt', 'rm src/../notes.txt', 'rm data/app.sqlite', 'rm *.txt', 'rm -r da*', 'rm .', 'rm -rf "$PWD"']) {
      assert.equal(run(command), 'ask:goal-baseline', command);
    }
    const d = decide('rm notes.txt', { files: files(['notes.txt']) });
    assert.equal(d?.unattendedBlock, true);
    assert.match(d?.reason as string, /"notes.txt" deletes notes.txt, which existed before this goal run/);
    assert.match(decide('mv notes.txt b', { files: files(['notes.txt']) })?.reason as string, /moves away notes.txt/);
  });

  it('leaves files the run created, moves onto a baseline name, and paths outside the repo alone', () => {
    for (const command of ['rm hello.js', 'rm -rf dist', 'mv a.txt notes.txt', 'rm notes.txt.bak', 'rm *.js', 'rm datum', 'cp notes.txt b', 'rm /elsewhere/notes.txt']) assert.equal(run(command), null, command);
  });

  it('is off without a baseline, outside a repository, and fails closed on an unreadable baseline', () => {
    assert.equal(ruleOf('rm notes.txt'), null);
    assert.equal(ruleOf('rm notes.txt', { files: files(['notes.txt']), cwd: '/other' }), null);
    assert.equal(ruleOf('rm notes.txt', { files: files(['notes.txt']), cwd: '/repo/a/b/c' }), null);
    assert.equal(ruleOf('rm ../../../notes.txt', { files: files(['notes.txt']), cwd: '/repo/a/b/c' }), 'ask:goal-baseline');
    const deep = '/' + Array.from({ length: 70 }, (_, i) => 'd' + i).join('/');
    assert.equal(ruleOf('rm x', { files: files(['x']), cwd: deep }), null);
    for (const bad of ['{', '{"version":2,"files":[]}', '{"version":1,"files":[1]}', '{"version":1,"files":["a",1]}', '{"version":1}', 'x'.repeat(MAX_BASELINE_BYTES + 1), padded(MAX_BASELINE_BYTES + 1)]) {
      const d = decide('rm anything', { files: { [BASELINE]: bad } });
      assert.equal(d?.rule, 'goal-baseline', bad.slice(0, 30));
      assert.match(d?.reason as string, /unreadable/);
    }
  });

  it('fails closed on targets it cannot resolve', () => {
    const d = decide('rm $X', { files: files(['notes.txt']) });
    assert.equal(d?.rule, 'goal-baseline');
    assert.match(d?.reason as string, /cannot tell whether "\$X"/);
  });

  it('knows its commands and their removed operands', () => {
    for (const name of ['rm', 'remove-item', 'del', 'rmdir', 'unlink', 'mv', 'move-item', 'mi', 'move']) assert.ok(isBaselineCommand(name), name);
    for (const name of ['cp', 'touch', 'git']) assert.ok(!isBaselineCommand(name), name);
    assert.deepEqual(removedPaths({ name: 'mv', argv: ['-f', 'a', 'b', 'dest'], raw: 'mv', env: {} }), ['a', 'b']);
    assert.deepEqual(removedPaths({ name: 'unlink', argv: ['a'], raw: 'unlink', env: {} }), ['a']);
    assert.deepEqual(removedPaths({ name: 'rm', argv: ['-rf', 'a'], raw: 'rm', env: {} }), ['a']);
  });

  it('evaluates against each candidate cwd directly', () => {
    const ctx = makeCtx({ files: files(['sub/x.txt']) });
    assert.equal(evaluateBaseline({ name: 'rm', argv: ['x.txt'], raw: 'rm', env: {} }, '/repo/sub', ctx)?.rule, 'goal-baseline');
    assert.equal(evaluateBaseline({ name: 'rm', argv: ['x.txt'], raw: 'rm', env: {} }, '/repo', ctx), null);
  });

  it('reads the move destination from -t, --target-directory and -Destination, not from the last operand', () => {
    for (const command of ['mv -t dest notes.txt', 'mv --target-directory=dest notes.txt', 'mv --target-directory dest notes.txt', 'mv -tdest notes.txt', 'mv -ft dest notes.txt', 'mv --target dest notes.txt', 'mv notes.txt -t dest']) {
      assert.equal(run(command), 'ask:goal-baseline', command);
    }
    for (const command of ['Move-Item notes.txt -Destination x', 'Move-Item -Destination x notes.txt', 'Move-Item -Destination:x -Path notes.txt', 'Move-Item -Dest x -LiteralPath notes.txt', 'mi -Force notes.txt x', 'move /Y notes.txt x', 'Move-Item a.txt,notes.txt x']) {
      assert.equal(run(command, undefined, { dialect: 'ps' }), 'ask:goal-baseline', command);
    }
    assert.equal(run('mv notes.txt -Destination x'), 'ask:goal-baseline');
    for (const command of ['mv -t notes.txt a.txt', 'mv --target-directory=notes.txt a.txt', 'mv -T a.txt notes.txt', 'mv -S .bak a.txt notes.txt', 'mv --suffix=.bak --backup=numbered -bfinuvZ a.txt notes.txt', 'mv --update=older --context a.txt notes.txt', 'mv - notes.txt']) {
      assert.equal(run(command), null, command);
    }
    for (const command of ['Move-Item -Destination notes.txt a.txt', 'Move-Item a.txt notes.txt -Force:$true -WhatIf', 'Move-Item -Path a.txt -Filter *.txt notes.txt', 'Move-Item a.txt -ea Stop notes.txt -ErrorVariable:e']) {
      assert.equal(run(command, undefined, { dialect: 'ps' }), null, command);
    }
  });

  it('reads PowerShell en, em and horizontal-bar dashes as parameter dashes', () => {
    for (const dash of ['–', '—', '―']) {
      for (const command of [`Move-Item ${dash}Destination:x notes.txt`, `Move-Item ${dash}Destination x notes.txt`, `mv ${dash}Destination:x notes.txt`]) {
        assert.equal(run(command, undefined, { dialect: 'ps' }), 'ask:goal-baseline', command);
      }
    }
    assert.deepEqual(removedPaths({ name: 'move-item', argv: ['–Destination:x', 'a'], raw: 'Move-Item', env: {} }), ['a']);
  });

  it('fails closed on a move or delete that names no path (piped input)', () => {
    for (const command of ['Get-Item notes.txt | Move-Item -Destination x', 'Get-ChildItem notes.txt | Remove-Item', 'Get-ChildItem | Remove-Item -Force', 'Get-Item notes.txt | mi -Force -Destination x']) {
      const d = decide(command, { files: files(['notes.txt']), dialect: 'ps' });
      assert.equal(d?.rule, 'goal-baseline', command);
      assert.equal(d?.unattendedBlock, true, command);
      assert.match(d?.reason as string, /names no path/, command);
    }
    assert.equal(ruleOf('Get-ChildItem | Remove-Item', { dialect: 'ps' }), null);
  });

  it('honors -- in moves: every later word is an operand', () => {
    assert.equal(run('mv -- -t notes.txt dest'), 'ask:goal-baseline');
    assert.equal(run('mv -- -t a.txt notes.txt'), null);
    assert.deepEqual(removedPaths({ name: 'mv', argv: ['--', '-t', 'a', 'dest'], raw: 'mv', env: {} }), ['-t', 'a']);
    assert.deepEqual(removedPaths({ name: 'move-item', argv: ['--', '-Destination', 'b'], raw: 'Move-Item', env: {} }), ['-Destination']);
  });

  it('knows exactly which operands a move takes away', () => {
    const moved = (name: string, ...argv: string[]) => removedPaths({ name, argv, raw: name, env: {} });
    assert.deepEqual(moved('mv', '-t', 'dest', 'a', 'b'), ['a', 'b']);
    assert.deepEqual(moved('mv', '--target-directory=dest', 'a'), ['a']);
    assert.deepEqual(moved('mv', 'a', 'b', 'dest'), ['a', 'b']);
    assert.deepEqual(moved('mv', 'a'), ['a'], 'the Move-Item reading moves it into the current directory');
    assert.deepEqual(moved('mv', '-v', 'a'), ['a']);
    assert.deepEqual(moved('move-item', 'a', '-Destination', 'x'), ['a']);
    assert.deepEqual(moved('move-item', '-Destination', 'x', 'a'), ['a']);
    assert.deepEqual(moved('move-item', '-LP', 'a', 'x'), ['a']);
    assert.deepEqual(moved('move-item', 'a,b', 'x'), ['a', 'b']);
    assert.deepEqual(moved('move-item', 'a'), ['a']);
    assert.deepEqual(moved('move', '/y', 'a', 'x'), ['a']);
    assert.deepEqual(moved('mv', 'a', '-Destination', 'x'), ['a']);
  });

  it('fails closed on move options it cannot parse', () => {
    for (const command of ['mv --bogus notes2 x', 'mv -q a b', 'mv -t', 'mv --target-directory', 'mv --no a b', 'mv --force=yes a b', 'mv -S']) {
      const d = decide(command, { files: files(['notes.txt']) });
      assert.equal(d?.rule, 'goal-baseline', command);
      assert.equal(d?.unattendedBlock, true, command);
      assert.match(d?.reason as string, /cannot parse the options/, command);
    }
    for (const command of ['Move-Item -Bogus a b', 'Move-Item -P a b', 'Move-Item a b c', 'Move-Item a -Destination', 'Move-Item -Path a -Path:b -Destination x y']) {
      assert.equal(decide(command, { files: files(['notes.txt']), dialect: 'ps' })?.rule, 'goal-baseline', command);
    }
    assert.equal(removedPaths({ name: 'mv', argv: ['--bogus', 'a', 'b'], raw: 'mv', env: {} }), null);
    assert.equal(removedPaths({ name: 'move-item', argv: ['-D', 'x', 'a'], raw: 'Move-Item', env: {} }), null);
    assert.equal(ruleOf('mv --bogus a b'), null);
  });

  it('trusts a baseline of exactly the size limit, and checks globs against nested baseline paths', () => {
    assert.match(decide('rm notes.txt', { files: { [BASELINE]: padded(MAX_BASELINE_BYTES) } })?.reason as string, /deletes notes.txt/);
    assert.equal(run('rm data/app.*'), 'ask:goal-baseline');
  });

  it('looks up at most MAX_UP directories for the baseline, and stops at the filesystem root', () => {
    const at = (depth: number) => '/repo/' + Array.from({ length: depth }, (_, i) => 'd' + i).join('/');
    assert.equal(ruleOf('rm /repo/x', { files: files(['x']), cwd: at(63) }), 'ask:goal-baseline');
    assert.equal(ruleOf('rm /repo/x', { files: files(['x']), cwd: at(64) }), null);
    const ctx = makeCtx({ cwd: '/a' });
    const reads: string[] = [];
    const read = ctx.disk.read;
    ctx.disk.read = (path) => {
      reads.push(path);
      return read(path);
    };
    assert.equal(evaluateBaseline({ name: 'rm', argv: ['x'], raw: 'rm', env: {} }, '/a', ctx), null);
    assert.equal(reads.length, 2, reads.join());
  });

  it('leaves a path outside the repository alone whatever the baseline lists', () => {
    assert.equal(run('rm /elsewhere/x', ['null/x']), null);
  });

  it('says whether a pathless command moves or deletes', () => {
    assert.match(decide('Get-Item notes.txt | Move-Item -Destination x', { files: files(['notes.txt']), dialect: 'ps' })?.reason as string, /so what it moves away cannot be checked/);
    assert.match(decide('Get-ChildItem | Remove-Item', { files: files(['notes.txt']), dialect: 'ps' })?.reason as string, /so what it deletes cannot be checked/);
  });

  it('every option spelled out in full resolves (no option name is a prefix of another)', () => {
    const moved = (name: string, ...argv: string[]) => removedPaths({ name, argv, raw: name, env: {} });
    for (const flag of ['--backup', '--context', '--debug', '--exchange', '--force', '--interactive', '--no-clobber', '--no-copy', '--no-target-directory', '--strip-trailing-slashes', '--update', '--verbose']) {
      assert.deepEqual(moved('mv', flag, 'a', 'b'), ['a'], flag);
    }
    for (const param of ['-Force', '-PassThru', '-WhatIf', '-Confirm', '-UseTransaction', '-Verbose', '-Debug']) assert.deepEqual(moved('move-item', param, 'a', 'b'), ['a'], param);
    for (const param of ['-Filter', '-Include', '-Exclude', '-Credential', '-ErrorAction', '-WarningAction', '-InformationAction', '-ProgressAction', '-ErrorVariable', '-WarningVariable', '-InformationVariable', '-OutVariable', '-OutBuffer', '-PipelineVariable']) {
      assert.deepEqual(moved('move-item', param, 'v', 'a', 'b'), ['a'], param);
    }
  });

  it('parses the edges of GNU mv and Move-Item options exactly', () => {
    const moved = (name: string, ...argv: string[]) => removedPaths({ name, argv, raw: name, env: {} });
    // A GNU-only flag with a value it must not take: the Move-Item reading fails on the --, so only the GNU reading decides.
    const gnuOnly = (flag: string) => moved('mv', flag, 'a', 'b');
    assert.deepEqual(moved('unlink', 'a', 'b'), ['a', 'b']);
    assert.deepEqual(moved('unlink', '-x', 'a'), ['a']);
    assert.deepEqual(moved('move-item', '/y', 'x'), ['/y']);
    assert.deepEqual(moved('move', '/yes', 'x'), ['/yes']);
    assert.deepEqual(moved('move', 'a/y', 'x'), ['a/y']);
    assert.deepEqual(moved('move', '/-Y', 'a', 'x'), ['a']);
    assert.equal(moved('mv', '--forcex', 'a', 'b'), null);
    assert.deepEqual(moved('mv', '-', 'a', 'dest'), ['-', 'a']);
    assert.deepEqual(moved('mv', '-tdest', 'a', 'b'), ['a', 'b']);
    assert.deepEqual(moved('move-item', 'a', '-wa', 'w', '-wv', 'w', '-iv', 'i', '-ov', 'o', '-ob', '1', '-pv', 'p', '-ev', 'e', '-infa', 'i', '-proga', 'p', 'b'), ['a']);
    assert.deepEqual(moved('move-item', 'a–b', 'x'), ['a–b']);
    assert.deepEqual(moved('move-item', 'a-b', 'x'), ['a-b']);
    assert.deepEqual(moved('move-item', '-Path:a', 'x'), ['a']);
    assert.deepEqual(moved('move-item', '-LiteralPath:a,b', '-Destination:x'), ['a', 'b']);
    assert.equal(moved('move-item', '-Path', 'a', '-Destination', 'x', 'b'), null);
    assert.deepEqual(moved('move-item', 'a,', 'x'), ['a']);
    for (const command of ['mv --verbose a.txt notes.txt', 'mv --suffix=.bak a.txt notes.txt']) assert.equal(run(command), null, command);
    for (const flag of ['--no-copy=x', '--no-target-directory=x', '--strip-trailing-slashes=x', '--verbose=x']) assert.equal(gnuOnly(flag), null, flag);
    assert.deepEqual(moved('mv', '--suffix', '.bak', 'a', 'b'), ['a']);
    assert.deepEqual(moved('mv', '--target-directory', 'dest', 'a'), ['a']);
    assert.deepEqual(moved('move-item', '-PassThru', 'a', 'b'), ['a']);
    assert.deepEqual(moved('move-item', 'a', '-Exclude', 'x', '-Credential', 'c', '-Include', 'i', '-Filter', 'f', 'b'), ['a']);
    assert.deepEqual(moved('move-item', '-WhatIf', '-Confirm', '-Verbose', '-Debug', '-UseTransaction', 'a', 'b'), ['a']);
  });

  it('property: whatever its options, a move with a parsed result never drops a baseline operand that is not the destination', () => {
    const opt = fc.constantFrom('-f', '-i', '-n', '-v', '-b', '-u', '-T', '-Z', '--force', '--verbose', '--backup=t', '--update', '--no-clobber');
    fc.assert(
      fc.property(fc.array(opt, { maxLength: 4 }), fc.nat({ max: 3 }), (opts, at) => {
        const words = ['a.txt', 'notes.txt', 'dest'];
        const argv = [...words];
        argv.splice(Math.min(at, argv.length), 0, ...opts);
        assert.equal(run(`mv ${argv.join(' ')}`), 'ask:goal-baseline');
      }),
      { numRuns: runs(100) },
    );
  });

  it('property: deleting any baseline file by its exact path is never silently allowed', () => {
    const seg = fc.stringMatching(/^[a-z][a-z0-9_.-]{0,6}$/).filter((s) => !s.includes('..') && !/[*?[]/.test(s));
    fc.assert(
      fc.property(fc.array(seg, { minLength: 1, maxLength: 3 }), (parts) => {
        const path = parts.join('/');
        assert.equal(run(`rm ${path}`, [path]), 'ask:goal-baseline');
      }),
      { numRuns: runs(100) },
    );
  });
});
