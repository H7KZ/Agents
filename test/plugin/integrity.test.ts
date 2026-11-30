import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import fc from 'fast-check';
import type { Runner } from '../../plugins/h7/scripts/git.ts';
import {
  analyse,
  ASSERTIONS,
  collect,
  count,
  decide,
  human,
  isTestPath,
  main,
  MAX_BYTES,
  MAX_FINDINGS,
  pairMoves,
  parseAllow,
  parseArgs,
  parseNameStatus,
  readAllow,
  readWorking,
  SKIP_MARKERS,
  SUPPRESSIONS,
  type Change,
  type Finding,
} from '../../plugins/h7/scripts/integrity.ts';
import { cleanupTmp, git, initRepo, runNode, runs, SLOW, tmpDir, writeTree } from '../../scripts/test/helpers.ts';

cleanupTmp();

const script = join(import.meta.dirname, '../../plugins/h7/scripts/integrity.ts');

/** Fixture text with `~` breaking up markers, so this test file never trips the rules it tests. */
const m = (text: string): string => text.replaceAll('~', '');

const keys = (changes: Change[]): string[] => analyse(changes).findings.map((f) => f.key);
const mod = (path: string, before: string, after: string): Change => ({ path, before, after });

describe('isTestPath', () => {
  it('knows test files by verify-scope classify and common patterns', () => {
    for (const p of ['a.test.ts', 'x.spec.js', 'pkg/foo_test.go', 'test_x.py', 'x_test.py', 'tests/data.txt', 'src/__tests__/a.js', 'a.e2e.ts', 'types.test.d.ts', 'deep/tests/fixture.json']) assert.equal(isTestPath(p), true, p);
    for (const p of ['src/a.ts', 'README.md', 'contest.ts', 'attest/a.ts', 'latest.py']) assert.equal(isTestPath(p), false, p);
  });
});

describe('count', () => {
  it('counts every occurrence of every pattern on a line', () => {
    assert.equal(count(m('it.sk~ip(1); describe.on~ly(2)'), SKIP_MARKERS), 2);
    assert.equal(count('plain line', SKIP_MARKERS), 0);
  });
});

describe('test-deleted', () => {
  it('fires for a removed test file or one moved to a non-test path', () => {
    assert.deepEqual(keys([{ path: 'test/a.test.ts', before: 'x', after: null }]), ['test-deleted:test/a.test.ts']);
    assert.deepEqual(keys([{ path: 'a.test.ts', before: 'x', after: null }, { path: 'a.ts', before: null, after: 'x' }]), ['test-deleted:a.test.ts']);
  });

  it('does not fire for removed source files or tests moved to another test path', () => {
    assert.deepEqual(keys([{ path: 'src/a.ts', before: 'x', after: null }]), []);
    assert.deepEqual(keys([{ path: 'old/a.test.ts', before: 'assert(1)\n', after: null }, { path: 'new/a.test.ts', before: null, after: 'assert(1)\n' }]), []);
  });

  it('a moved test is compared with its old content', () => {
    const moved = keys([{ path: 'old/a.test.ts', before: 'assert(1)\nassert(2)\n', after: null }, { path: 'new/a.test.ts', before: null, after: 'assert(1)\n' }]);
    assert.deepEqual(moved, ['assertions-reduced:new/a.test.ts']);
  });
});

describe('pairMoves', () => {
  it('pairs each added test with at most one deleted test of the same name', () => {
    const changes: Change[] = [
      { path: 'a/x.test.ts', before: 'one', after: null },
      { path: 'b/x.test.ts', before: 'two', after: null },
      { path: 'c/x.test.ts', before: null, after: 'new' },
      { path: 'd/y.test.ts', before: null, after: 'y' },
      { path: 'e/z.ts', before: null, after: null },
    ];
    assert.deepEqual(pairMoves(changes), [
      { path: 'c/x.test.ts', from: 'a/x.test.ts', before: 'one', after: 'new' },
      { path: 'b/x.test.ts', before: 'two', after: null },
      { path: 'd/y.test.ts', before: null, after: 'y' },
      { path: 'e/z.ts', before: null, after: null },
    ]);
  });
});

describe('skip-added', () => {
  const markers = ['it.sk~ip("x", () => {})', 'describe.on~ly("x", () => {})', 'test.to~do("later")', 'x~it("x", () => {})', 'xdescr~ibe("x")', 'f~it("x")', 'fdescr~ibe("x")', 'it("x", { sk~ip: true }, () => {})', '@Disab~led', '@Ign~ore', '@pytest.mark.sk~ip', '@pytest.mark.sk~ipif(True)', '@pytest.mark.xfa~il', '@unittest.sk~ip("no")', 't.Sk~ip("no")', 't.Sk~ipNow()', '#[ign~ore]'];

  it('fires on every new skip or focus marker in a test file, at the new line', () => {
    for (const marker of markers) {
      const before = 'a\nb\n';
      const after = `a\n${m(marker)}\nb\n`;
      assert.deepEqual(keys([mod('t.test.ts', before, after)]), ['skip-added:t.test.ts:2'], marker);
    }
  });

  it('points at the added copy when a marked line is duplicated', () => {
    const line = m('it.sk~ip("x")');
    assert.deepEqual(keys([mod('t.test.ts', `${line}\n${line}\n`, `${line}\n${line}\nmid\n${line}\n`)]), ['skip-added:t.test.ts:4']);
  });

  it('does not fire for kept or removed markers, method calls named fit, or non-test files', () => {
    const line = m('it.sk~ip("x")');
    assert.deepEqual(keys([mod('t.test.ts', `${line}\n`, `top\n${line}\n`)]), []);
    assert.deepEqual(keys([mod('t.test.ts', `${line}\n`, 'gone\n')]), []);
    assert.deepEqual(keys([mod('t.test.ts', 'a\n', m('model.f~it(data)\nprof~it(1)\n'))]), []);
    assert.deepEqual(keys([mod('src/a.ts', 'a\n', `${line}\n`)]), []);
  });
});

describe('assertions-reduced', () => {
  const forms = ['assert(x)', 'assert.equal(a, b)', 'expect(a).toBe(b)', 'a.should.equal(b)', 't.Errorf("x")', 't.Fatal("x")', 'require.Equal(t, a, b)', 'self.assertEqual(a, b)', 'assert_eq!(a, b)', 'assert!(a)', 'assert a == b'];

  it('fires when a test file loses any kind of assertion', () => {
    for (const form of forms) assert.deepEqual(keys([mod('t_test.go', `${form}\nkeep()\n`, 'keep()\n')]), ['assertions-reduced:t_test.go'], form);
  });

  it('does not fire when assertions stay or grow, or for imports and lookalikes', () => {
    assert.deepEqual(keys([mod('a.test.ts', 'assert(1)\n', 'assert(1)\nassert(2)\n')]), []);
    assert.equal(count("import assert from 'node:assert/strict'; x.assertEqual(1); reassert(1)", [/(?<![\w$.:/'"-])assert(?:_eq!|_ne!|!|\b)/g]), 1);
  });
});

describe('threshold-lowered', () => {
  it('fires when a coverage, mutation or lint threshold goes down or disappears', () => {
    const pkg = (n: number) => `{"scripts":{"cov":"node --test --test-coverage-lines=${n} --test-coverage-branches=100"}}\n`;
    assert.deepEqual(analyse([mod('package.json', pkg(100), pkg(90))]).findings, [{ key: 'threshold-lowered:package.json:1', rule: 'threshold-lowered', file: 'package.json', line: 1, detail: 'lines 100 -> 90' }]);
    const stryker = (b: number) => `{\n  "thresholds": { "high": 90, "low": 80, "break": ${b} }\n}\n`;
    assert.deepEqual(keys([mod('stryker.conf.json', stryker(80), stryker(70))]), ['threshold-lowered:stryker.conf.json:2']);
    assert.deepEqual(keys([mod('pyproject.toml', '[tool.coverage.report]\nfail_under = 95\n', '[tool.coverage.report]\nfail_under = 94.5\n')]), ['threshold-lowered:pyproject.toml:2']);
    assert.deepEqual(keys([mod('setup.cfg', 'addopts = --cov-fail-under=90\n', 'addopts = --cov-fail-under 80\n')]), ['threshold-lowered:setup.cfg:1']);
    assert.deepEqual(keys([mod('jest.config.js', 'branches: 80,\nlines: 80,\n', 'lines: 80,\n')]), ['threshold-lowered:jest.config.js']);
    assert.deepEqual(keys([mod('.nycrc', '{"lines": 90, "branches": 90}', '{}')]), ['threshold-lowered:.nycrc']);
  });

  it('does not fire for raised or kept thresholds, new config files or non-config files', () => {
    assert.deepEqual(keys([mod('vitest.config.ts', 'lines: 80\n', 'lines: 90\nfunctions: 50\n')]), []);
    assert.deepEqual(keys([{ path: 'codecov.yml', before: null, after: 'threshold: 1\n' }]), []);
    assert.deepEqual(keys([mod('src/config.ts', 'lines: 80\n', 'lines: 10\n')]), []);
  });
});

describe('suppression-added', () => {
  const marks = ['// eslint-dis~able-next-line', '// @ts-ign~ore', '// @ts-expect-er~ror', '// @ts-noch~eck', 'x = 1  # no~qa', 'y = f()  # type: ign~ore', 'f() // nol~int', '#[all~ow(dead_code)]', '#![all~ow(unused)]', '/* istanbul ign~ore next */', '/* c8 ign~ore next */', '/* v8 ign~ore next */'];

  it('fires on a new suppression in any changed file, new files included', () => {
    for (const mark of marks) assert.deepEqual(keys([mod('src/a.ts', 'a\n', `a\n${m(mark)}\n`)]), ['suppression-added:src/a.ts:2'], mark);
    assert.deepEqual(keys([{ path: 'src/new.ts', before: null, after: m('// @ts-ign~ore\n') }]), ['suppression-added:src/new.ts:1']);
  });

  it('does not fire for kept or removed suppressions', () => {
    const line = m('// @ts-ign~ore');
    assert.deepEqual(keys([mod('src/a.ts', `${line}\nx\n`, `y\n${line}\n`)]), []);
    assert.deepEqual(keys([mod('src/a.ts', `${line}\n`, '')]), []);
  });
});

describe('snapshot-changed', () => {
  it('fires for modified or deleted snapshots and golden files', () => {
    assert.deepEqual(analyse([mod('src/__snapshots__/a.ts.snap', 'old', 'new')]).findings.map((f) => [f.key, f.detail]), [['snapshot-changed:src/__snapshots__/a.ts.snap', 'modified']]);
    assert.deepEqual(analyse([{ path: 'testdata/out.golden', before: 'old', after: null }]).findings.map((f) => [f.key, f.detail]), [['snapshot-changed:testdata/out.golden', 'deleted']]);
    assert.deepEqual(keys([mod('approvals/x.approved.txt', 'a', 'b')]), ['snapshot-changed:approvals/x.approved.txt']);
  });

  it('does not fire for new snapshots', () => {
    assert.deepEqual(keys([{ path: 'a.snap', before: null, after: 'new' }]), []);
  });
});

describe('expectation-edited', () => {
  const test = (expected: number) => `it("adds", () => {\n  assert.equal(add(1, 1), ${expected});\n});\n`;

  it('fires when an assertion line changes while non-test source changes too', () => {
    assert.deepEqual(keys([mod('src/add.ts', 'return a + b;', 'return a + b + 1;'), mod('test/add.test.ts', test(2), test(3))]), ['expectation-edited:test/add.test.ts:2']);
  });

  it('does not fire without a source change, for added-only or removed-only assertions, or for moved lines', () => {
    assert.deepEqual(keys([mod('test/add.test.ts', test(2), test(3))]), []);
    assert.deepEqual(keys([mod('README.md', 'a', 'b'), mod('test/add.test.ts', test(2), test(3))]), []);
    const src = mod('src/add.ts', 'a', 'b');
    assert.deepEqual(keys([src, mod('test/add.test.ts', test(2), `${test(2)}assert.ok(true);\n`)]), []);
    assert.deepEqual(keys([src, mod('test/add.test.ts', `${test(2)}assert.ok(true);\n`, test(2))]), ['assertions-reduced:test/add.test.ts']);
    assert.deepEqual(keys([src, mod('test/add.test.ts', 'assert(1)\nassert(2)\n', 'assert(2)\nassert(1)\n')]), []);
  });
});

describe('unreadable files', () => {
  it('are listed, and are findings where the rules apply (tests and threshold configs)', () => {
    const result = analyse([
      { path: 'img/logo.png', before: { unreadable: 'binary' }, after: { unreadable: 'binary' } },
      { path: 'test/big.test.ts', before: 'x', after: { unreadable: 'over 2 MiB' } },
      { path: 'package.json', before: { unreadable: 'over 2 MiB' }, after: '{}' },
    ]);
    assert.deepEqual(result.unreadable, [
      { file: 'img/logo.png', reason: 'binary' },
      { file: 'test/big.test.ts', reason: 'over 2 MiB' },
      { file: 'package.json', reason: 'over 2 MiB' },
    ]);
    assert.deepEqual(result.findings.map((f) => f.key), ['unreadable:test/big.test.ts', 'unreadable:package.json']);
  });
});

describe('decide', () => {
  const f = (i: number): Finding => ({ key: `skip-added:t${i}.test.ts:1`, rule: 'skip-added', file: `t${i}.test.ts`, line: 1, detail: '0 -> 1' });

  it('moves allowed keys out of the findings and caps the rest', () => {
    const many = Array.from({ length: MAX_FINDINGS + 3 }, (_, i) => f(i));
    const report = decide('main', 'abc', { findings: many, unreadable: [] }, new Set([f(0).key, 'unused']));
    assert.equal(report.clean, false);
    assert.deepEqual(report.allowed, [f(0).key]);
    assert.equal(report.findings.length, MAX_FINDINGS);
    assert.equal(report.truncated, 2);
    const clean = decide('main', 'abc', { findings: [f(1)], unreadable: [] }, new Set([f(1).key]));
    assert.deepEqual([clean.clean, clean.findings, clean.truncated], [true, [], 0]);
  });

  it('property: findings and allowed partition the analysis; clean iff nothing is open', () => {
    fc.assert(
      fc.property(fc.uniqueArray(fc.integer({ min: 0, max: 50 })), fc.array(fc.integer({ min: 0, max: 50 })), (found, allowedIds) => {
        const analysis = { findings: found.map(f), unreadable: [] };
        const report = decide('b', 'm', analysis, new Set(allowedIds.map((i) => f(i).key)));
        const open = report.findings.map((x) => x.key);
        assert.deepEqual([...open, ...report.allowed].sort(), analysis.findings.map((x) => x.key).sort());
        assert.ok(report.allowed.every((k) => !open.includes(k)));
        assert.equal(report.clean, open.length === 0);
      }),
      { numRuns: runs(200) },
    );
  });
});

describe('rule properties', () => {
  const plainLine = fc.stringMatching(/^[a-z ]{0,20}$/);

  it('adding plain lines anywhere in a test file never yields a finding', () => {
    fc.assert(
      fc.property(fc.array(plainLine, { maxLength: 8 }), fc.array(plainLine, { maxLength: 8 }), fc.nat(), (base, extra, at) => {
        const lines = [...base, m('it.sk~ip("x")'), 'assert(1)'];
        const after = [...lines];
        after.splice(at % (after.length + 1), 0, ...extra);
        assert.deepEqual(keys([mod('a.test.ts', lines.join('\n'), after.join('\n'))]), []);
      }),
      { numRuns: runs(200) },
    );
  });

  it('inserting a skip marker anywhere in a test file is always found', () => {
    fc.assert(
      fc.property(fc.array(plainLine, { maxLength: 8 }), fc.nat(), (base, at) => {
        const after = [...base];
        const index = at % (after.length + 1);
        after.splice(index, 0, m('it.on~ly("x")'));
        assert.deepEqual(keys([mod('a.test.ts', base.join('\n'), after.join('\n'))]), [`skip-added:a.test.ts:${index + 1}`]);
      }),
      { numRuns: runs(200) },
    );
  });

  it('removing an assertion line from a test file is always found', () => {
    fc.assert(
      fc.property(fc.array(plainLine, { maxLength: 8 }), fc.integer({ min: 1, max: 5 }), fc.nat(), (base, asserts, at) => {
        const before = [...base, ...Array.from({ length: asserts }, (_, i) => `expect(v${i}).toBe(${i})`)];
        const after = [...before];
        after.splice(base.length + (at % asserts), 1);
        assert.deepEqual(keys([mod('a.test.ts', before.join('\n'), after.join('\n'))]), ['assertions-reduced:a.test.ts']);
      }),
      { numRuns: runs(200) },
    );
  });
});

describe('allow file', () => {
  it('parses only {"version":1,"keys":[strings]}', () => {
    assert.deepEqual([...parseAllow('{"version":1,"keys":["a:b"]}', 'f')], ['a:b']);
    for (const bad of ['nope', 'null', '3', '[]', '{"version":2,"keys":[]}', '{"version":1}', '{"version":1,"keys":[1]}']) assert.throws(() => parseAllow(bad, 'f'), /^Error: f /, bad);
  });

  it('a missing file allows nothing; an unreadable one is an error', () => {
    const dir = tmpDir();
    assert.equal(readAllow(join(dir, 'none.json')).size, 0);
    assert.throws(() => readAllow(dir), /cannot read/);
    writeFileSync(join(dir, 'a.json'), '{"version":1,"keys":["k"]}');
    assert.deepEqual([...readAllow(join(dir, 'a.json'))], ['k']);
  });
});

describe('readWorking', () => {
  it('reads text, and marks missing, non-regular, oversized and binary files', () => {
    const dir = tmpDir();
    writeTree(dir, { 'a.txt': 'hi\n', 'bin.dat': 'a\0b', 'big.txt': 'x'.repeat(MAX_BYTES + 1) });
    assert.equal(readWorking(join(dir, 'a.txt')), 'hi\n');
    assert.equal(readWorking(join(dir, 'none')), null);
    assert.deepEqual(readWorking(dir), { unreadable: 'not a regular file' });
    assert.deepEqual(readWorking(join(dir, 'big.txt')), { unreadable: 'over 2 MiB' });
    assert.deepEqual(readWorking(join(dir, 'bin.dat')), { unreadable: 'binary' });
  });
});

describe('parseNameStatus and parseArgs', () => {
  it('turns NUL-separated name-status output into [path, status] pairs', () => {
    assert.deepEqual(parseNameStatus('M\0a.ts\0D\0b c.ts\0'), [['a.ts', 'M'], ['b c.ts', 'D']]);
    assert.deepEqual(parseNameStatus(''), []);
  });

  it('accepts only [--base <ref>] [--json]', () => {
    assert.deepEqual(parseArgs([]), { json: false });
    assert.deepEqual(parseArgs(['--json', '--base', 'main']), { base: 'main', json: true });
    for (const bad of [['--json', '--json'], ['--base'], ['--base', '-x'], ['--bse', 'x'], ['x']]) assert.equal(parseArgs(bad), null, bad.join(' '));
  });
});

const good = (stdout: string) => ({ status: 0, stdout });

function fake(answers: Record<string, string>): Runner {
  return (args) => {
    const line = args.join(' ');
    const hit = Object.keys(answers).find((k) => line.startsWith(k));
    return hit === undefined ? { status: 1, stdout: '' } : good(answers[hit] as string);
  };
}

describe('collect with a fake git', () => {
  const top = { 'rev-parse --show-toplevel': '/r\n' };
  const based = { ...top, 'rev-parse --verify --quiet main^{commit}': 'sha1\n', 'merge-base HEAD main': 'mb\n' };

  it('refuses option-like bases, non-repositories, missing and non-commit bases', () => {
    assert.throws(() => collect(fake(top), '/r', '--output=x'), /looks like an option/);
    assert.throws(() => collect(fake({}), '/r'), /not inside a git repository/);
    assert.throws(() => collect(fake(top), '/r'), /no base branch found/);
    assert.throws(() => collect(fake(top), '/r', 'nope'), /base nope is not a commit/);
  });

  it('treats a failing diff, listing or blob read as an error, never as clean', () => {
    assert.throws(() => collect(fake(based), '/r', 'main'), /git -c core.quotepath=false diff .* failed/);
    assert.throws(() => collect(fake({ ...based, '-c core.quotepath=false diff': '' }), '/r', 'main'), /git ls-files .* failed/);
    const listed = { ...based, '-c core.quotepath=false diff': 'M\0a.ts\0', 'ls-files': '' };
    assert.throws(() => collect(fake(listed), '/r', 'main'), /git cat-file -s mb:a.ts failed/);
    assert.throws(() => collect(fake({ ...listed, 'cat-file -s': '3\n' }), '/r', 'main'), /git cat-file blob mb:a.ts failed/);
  });

  it('uses the default base, falls back to the base itself without a merge base, and bounds blobs', () => {
    const dir = tmpDir();
    writeTree(dir, { 'big.ts': 'now\n', 'bin.ts': 'now\n' });
    const run = fake({
      'rev-parse --show-toplevel': `${dir}\n`,
      'symbolic-ref': '',
      'rev-parse --verify --quiet main^{commit}': 'sha1\n',
      '-c core.quotepath=false diff': 'M\0big.ts\0M\0bin.ts\0D\0gone.ts\0',
      'ls-files': 'new.ts\0',
      'cat-file -s sha1:big.ts': `${MAX_BYTES + 1}\n`,
      'cat-file -s': '4\n',
      'cat-file blob sha1:bin.ts': 'a\0b',
      'cat-file blob': 'old\n',
    });
    writeTree(dir, { 'new.ts': 'n\n' });
    const result = collect(run, dir);
    assert.equal(result.base, 'main');
    assert.equal(result.mergeBase, 'sha1');
    assert.deepEqual(result.changes, [
      { path: 'big.ts', before: { unreadable: 'over 2 MiB' }, after: 'now\n' },
      { path: 'bin.ts', before: { unreadable: 'binary' }, after: 'now\n' },
      { path: 'gone.ts', before: 'old\n', after: null },
      { path: 'new.ts', before: null, after: 'n\n' },
    ]);
  });
});

describe('main', () => {
  it('prints usage and exits 2 on bad arguments', () => {
    const err: string[] = [];
    assert.equal(main(['--nope'], () => {}, (t) => err.push(t)), 2);
    assert.match(err.join(), /usage: integrity.ts/);
  });

  it('exits 2 when git fails and 0 or 1 by the verdict, in both output forms', () => {
    const dir = tmpDir();
    const out: string[] = [];
    const err: string[] = [];
    assert.equal(main(['--base', 'main'], (t) => out.push(t), (t) => err.push(t), dir, fake({})), 2);
    assert.match(err.join(), /not inside a git repository/);
    const answers = { 'rev-parse --show-toplevel': `${dir}\n`, 'rev-parse --verify': 'sha\n', 'merge-base': 'mb\n', 'ls-files': '' };
    assert.equal(main([], (t) => out.push(t), () => {}, dir, fake({ ...answers, 'symbolic-ref': 'refs/remotes/origin/main\n', '-c core.quotepath=false diff': '' })), 0);
    assert.equal(out.pop(), 'integrity: clean (base origin/main, 0 findings, 0 allowed, 0 unreadable)');
    writeTree(dir, { 'src/a.ts': m('// @ts-ign~ore\n') });
    const changed = fake({ ...answers, '-c core.quotepath=false diff': 'A\0src/a.ts\0' });
    assert.equal(main(['--base', 'main', '--json'], (t) => out.push(t), () => {}, dir, changed), 1);
    const report = JSON.parse(out.pop() as string);
    assert.deepEqual([report.clean, report.base, report.mergeBase, report.findings.map((f: Finding) => f.key)], [false, 'main', 'mb', ['suppression-added:src/a.ts:1']]);
    assert.equal(main(['--base', 'main'], (t) => out.push(t), () => {}, dir, changed), 1);
    assert.equal(out.pop(), 'integrity: NOT CLEAN (base main, 1 findings, 0 allowed, 0 unreadable)\nsuppression-added:src/a.ts:1  0 -> 1');
    mkdirSync(join(dir, '.h7', 'goal'), { recursive: true });
    writeFileSync(join(dir, '.h7', 'goal', 'integrity-allow.json'), 'broken');
    assert.equal(main(['--base', 'main'], () => {}, (t) => err.push(t), dir, changed), 2);
    assert.match(err.pop() as string, /integrity-allow.json is not valid JSON/);
  });

  it('human output names the open findings', () => {
    const report = decide('main', 'mb', analyse([mod('a.test.ts', 'assert(1)\n', '')]), new Set());
    assert.equal(human(report), 'integrity: NOT CLEAN (base main, 1 findings, 0 allowed, 0 unreadable)\nassertions-reduced:a.test.ts  assertions 1 -> 0');
  });
});

describe('integrity against a real repository', () => {
  it('sees committed, staged, unstaged and untracked weakening; the allow file settles approved keys', SLOW, () => {
    const dir = tmpDir();
    initRepo(dir);
    writeTree(dir, {
      'src/add.ts': 'export const add = (a, b) => a + b;\n',
      'test/add.test.ts': 'it("adds", () => {\n  assert.equal(add(1, 1), 2);\n});\n',
      'test/old.test.ts': 'assert(1)\n',
      'package.json': '{"scripts":{"cov":"node --test --test-coverage-lines=100"}}\n',
    });
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'base');
    git(dir, 'switch', '-q', '-c', 'feature');
    writeFileSync(join(dir, 'package.json'), '{"scripts":{"cov":"node --test --test-coverage-lines=80"}}\n');
    git(dir, 'commit', '-q', '-am', 'lower');
    git(dir, 'rm', '-q', 'test/old.test.ts');
    writeFileSync(join(dir, 'src/add.ts'), 'export const add = (a, b) => a + b + 1;\n');
    writeFileSync(join(dir, 'test/add.test.ts'), m('it.sk~ip("adds", () => {\n  assert.equal(add(1, 1), 3);\n});\n'));
    writeTree(dir, { 'src/new.ts': m('// @ts-ign~ore\nexport {};\n') });

    const first = runNode(script, ['--base', 'main', '--json'], { cwd: dir });
    assert.equal(first.status, 1, first.stderr);
    const report = JSON.parse(first.stdout);
    const found = report.findings.map((f: Finding) => f.key);
    assert.deepEqual(found, ['threshold-lowered:package.json:1', 'suppression-added:src/new.ts:1', 'skip-added:test/add.test.ts:1', 'expectation-edited:test/add.test.ts:2', 'test-deleted:test/old.test.ts']);

    mkdirSync(join(dir, '.h7', 'goal'), { recursive: true });
    writeFileSync(join(dir, '.h7', 'goal', 'integrity-allow.json'), JSON.stringify({ version: 1, keys: found }));
    const second = runNode(script, ['--base', 'main', '--json'], { cwd: join(dir, 'src') });
    assert.equal(second.status, 0, second.stderr);
    assert.deepEqual(JSON.parse(second.stdout), { clean: true, base: 'main', mergeBase: report.mergeBase, findings: [], allowed: found, unreadable: [], truncated: 0 });

    rmSync(join(dir, '.h7'), { recursive: true });
    git(dir, 'checkout', '-q', '--', '.');
    git(dir, 'reset', '-q', '--hard', 'main');
    git(dir, 'clean', '-qfd');
    const clean = runNode(script, ['--base', 'main'], { cwd: dir });
    assert.equal(clean.status, 0, clean.stderr);
    assert.match(clean.stdout, /^integrity: clean \(base main, 0 findings/);
  });

  it('exits 2 outside a repository', SLOW, () => {
    const result = runNode(script, ['--base', 'main'], { cwd: tmpDir() });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /not inside a git repository/);
  });
});

describe('integrity patterns, exactly', () => {
  it('test paths: anchored suffixes and directories', () => {
    for (const p of ['test_ab.py', 'tests/a.ts', 'test/foo.ts']) assert.equal(isTestPath(p), true, p);
    for (const p of ['src/a.test.dir/main.ts', 'a_test.go.bak', 'a_test.py.txt', 'src/test_a/b.ts']) assert.equal(isTestPath(p), false, p);
  });

  it('snapshot and threshold config paths are anchored', () => {
    for (const p of ['__snapshots__/a.txt', 'a.golden']) assert.deepEqual(keys([mod(p, 'a', 'b')]), [`snapshot-changed:${p}`], p);
    for (const p of ['a.snapshot.ts', 'a.golden.ts', 'a.approved.x/y.ts']) assert.deepEqual(keys([mod(p, 'a', 'b')]), [], p);
    const lowered = (p: string) => keys([mod(p, 'lines: 90\n', 'lines: 80\n')]);
    for (const p of ['.nycrc.json', '.c8rc', '.c8rc.json', 'codecov.yml', '.codecov.yaml']) assert.deepEqual(lowered(p), [`threshold-lowered:${p}:1`], p);
    assert.deepEqual(lowered('package.json.bak'), []);
  });

  it('skip, suppression and assertion markers allow spaces exactly where code does', () => {
    for (const line of ['it.sk~ip (x)', 'xi~t (x)', 'xtes~t(x)', 'sk~ip : true', 'to~do: true', 'on~ly: true', 'unittest.sk~ip', 'Assert.Sk~ip ()']) assert.equal(count(m(line), SKIP_MARKERS), 1, line);
    assert.equal(count('xtesx(1)', SKIP_MARKERS), 0);
    assert.equal(count('unittest.skix', SKIP_MARKERS), 0);
    assert.equal(count('tod: 1 onl: 1', SKIP_MARKERS), 0);
    for (const line of ['#no~qa', '#type:ign~ore', '# type:ign~ore', '//nol~int']) assert.equal(count(m(line), SUPPRESSIONS), 1, line);
    for (const line of ['expect (a)', 't.Error (x)', ' require.equal(a)', 'require.equal (a)', 'self.assertTrue (x)']) assert.equal(count(line, ASSERTIONS), 1, line);
  });

  it('threshold values and keys are read exactly', () => {
    const one = (p: string, before: string, after: string) => analyse([mod(p, before, after)]).findings.map((f) => f.detail);
    assert.deepEqual(one('package.json', '--test-coverage-lines=99.55', '--test-coverage-lines=99.5'), ['lines 99.55 -> 99.5']);
    assert.deepEqual(one('setup.cfg', '--fail-under=90', '--fail-under 80'), ['fail-under 90 -> 80']);
    assert.deepEqual(one('setup.cfg', '--cov-fail-under=95', '--cov-fail-under=91'), ['fail-under 95 -> 91']);
    assert.deepEqual(one('setup.cfg', '--cov-fail-under=9.55', '--cov-fail-under=9.5'), ['fail-under 9.55 -> 9.5']);
    assert.deepEqual(one('jest.config.js', 'lines:90', 'lines:80'), ['lines 90 -> 80']);
    assert.deepEqual(one('codecov.yml', 'threshold: 90', 'threshold: 80'), ['threshold 90 -> 80']);
    assert.deepEqual(one('jest.config.js', 'lines: 99.55', 'lines: 99.5'), ['lines 99.55 -> 99.5']);
    assert.deepEqual(one('jest.config.js', ' xlines: 90', ' xlines: 80'), []);
    assert.deepEqual(one('jest.config.js', 'lines: 90\n', ''), ['lines 90 removed']);
    assert.deepEqual(one('jest.config.js', 'lines: 90\nlines: 80\n', ''), ['lines 90 removed']);
  });

  it('expectation-edited matches indented duplicates and any removed line, and says why', () => {
    const src = mod('src/x.ts', 'a', 'b');
    const edited = (before: string, after: string) => analyse([mod('a.test.ts', before, after), src]).findings.filter((f) => f.rule === 'expectation-edited');
    assert.deepEqual(edited('  assert(1)\n  assert(1)\n', '  assert(1)\n  assert(2)\n').map((f) => [f.line, f.detail]), [[2, 'assertion line changed next to a source change']]);
    assert.equal(edited('assert(a)\nassert(b)\n', 'assert(a)\nassert(c)\n').length, 1);
  });

  it('test-deleted: only a gone test, paired only with a really added test of the same name', () => {
    assert.deepEqual(analyse([{ path: 'a.test.ts', before: 'x', after: null }]).findings.map((f) => f.detail), ['test file removed or moved to a non-test path']);
    assert.deepEqual(keys([{ path: 'a.test.ts', before: null, after: null }]), []);
    assert.deepEqual(keys([{ path: 'a/t.test.ts', before: 'x', after: null }, mod('b/t.test.ts', 'y', 'y')]), ['test-deleted:a/t.test.ts']);
    assert.deepEqual(keys([{ path: 'a/t.test.ts', before: 'x', after: null }, { path: 'b/t.test.ts', before: null, after: null }]), ['test-deleted:a/t.test.ts']);
  });

  it('skip markers count only in test files', () => {
    assert.deepEqual(keys([mod('src/a.ts', 'x\n', m('x.sk~ip(1)\n'))]), []);
  });

  it('the allow file rejects any non-string key', () => {
    assert.throws(() => parseAllow('{"version":1,"keys":["a",1]}', 'f'), /must be/);
  });

  it('reads a working file of exactly MAX_BYTES, and a base blob of exactly MAX_BYTES', () => {
    const dir = tmpDir();
    writeTree(dir, { 'edge.txt': 'x'.repeat(MAX_BYTES) });
    assert.equal((readWorking(join(dir, 'edge.txt')) as string).length, MAX_BYTES);
    const run = fake({
      'rev-parse --show-toplevel': `${dir}\n`,
      'rev-parse --verify --quiet main^{commit}': 'sha1\n',
      'merge-base HEAD main': 'mb\n',
      '-c core.quotepath=false diff': 'M\0edge.txt\0',
      'ls-files': '',
      'cat-file -s': `${MAX_BYTES}\n`,
      'cat-file blob': 'old\n',
    });
    assert.equal(collect(run, dir, 'main').changes[0]?.before, 'old\n');
  });

  it('asks git exactly, sorts the changes by path, and never reads a deleted file from disk', () => {
    const dir = tmpDir();
    writeTree(dir, { 'c.ts': 'c\n', 'a.ts': 'a\n', 'gone.ts': 'still on disk\n' });
    const calls: string[][] = [];
    const answers = fake({
      'rev-parse --show-toplevel': `${dir}\n`,
      'rev-parse --verify --quiet main^{commit}': 'sha1\n',
      'merge-base HEAD main': 'mb\n',
      '-c core.quotepath=false diff': 'M\0c.ts\0D\0gone.ts\0M\0a.ts\0',
      'ls-files': 'b.ts\0',
      'cat-file -s': '2\n',
      'cat-file blob': 'o\n',
    });
    writeTree(dir, { 'b.ts': 'b\n' });
    const result = collect((args, cwd) => {
      calls.push(args);
      return answers(args, cwd);
    }, dir, 'main');
    assert.deepEqual(result.changes.map((c) => c.path), ['a.ts', 'b.ts', 'c.ts', 'gone.ts']);
    assert.equal(result.changes[3]?.after, null);
    assert.ok(calls.some((a) => a.join(' ') === '-c core.quotepath=false diff --name-status -z --no-renames --no-ext-diff --no-textconv mb --'), JSON.stringify(calls));
    assert.ok(calls.some((a) => a.join(' ') === 'ls-files --others --exclude-standard --full-name -z'), JSON.stringify(calls));
  });

  it('human output counts listed and truncated findings', () => {
    const many = Array.from({ length: MAX_FINDINGS + 2 }, (_, i) => mod(`f${i}.test.ts`, 'assert(1)\n', ''));
    const report = decide('main', 'mb', analyse(many), new Set());
    assert.equal(report.truncated, 2);
    assert.match(human(report), new RegExp(`^integrity: NOT CLEAN \\(base main, ${MAX_FINDINGS + 2} findings,`));
  });

  it('parseArgs: --base takes exactly one value', () => {
    assert.equal(parseArgs(['--base', 'x', 'y']), null);
  });
});

describe('integrity: a deleted test file', () => {
  it('is only test-deleted, never assertions-reduced', () => {
    assert.deepEqual(keys([{ path: 'a.test.ts', before: 'assert(1)\n', after: null }]), ['test-deleted:a.test.ts']);
  });
});
