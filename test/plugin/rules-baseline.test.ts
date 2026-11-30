import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import fc from 'fast-check';
import { evaluateBaseline, isBaselineCommand, MAX_BASELINE_BYTES, removedPaths } from '../../plugins/h7/scripts/rules-baseline.ts';
import { runs } from '../../scripts/test/helpers.ts';
import { decide, makeCtx, ruleOf, type Options } from './support.ts';

const BASELINE = '/repo/.h7/goal/baseline.json';
const files = (list: string[]) => ({ [BASELINE]: JSON.stringify({ version: 1, files: list }) });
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
    for (const bad of ['{', '{"version":2,"files":[]}', '{"version":1,"files":[1]}', '{"version":1}', 'x'.repeat(MAX_BASELINE_BYTES + 1)]) {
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
