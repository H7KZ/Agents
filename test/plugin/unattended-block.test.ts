import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import fc from 'fast-check';
import { run, type Deps } from '../../plugins/h7/scripts/guard-core.ts';
import type { Runner } from '../../plugins/h7/scripts/git.ts';
import { evaluateDeploy } from '../../plugins/h7/scripts/rules-deploy.ts';
import { pickDecision } from '../../plugins/h7/scripts/scan.ts';
import { ask, askOrBlockUnattended, block } from '../../plugins/h7/scripts/types.ts';
import type { Probe } from '../../plugins/h7/scripts/unattended.ts';
import { cleanupTmp, runs, tmpDir } from '../../scripts/test/helpers.ts';
import { repoDisk } from './support.ts';

cleanupTmp();

const attended: Probe = { kind: () => null, head: () => null };
const runner: Runner = (args) => (args[0] === 'rev-parse' ? { status: 0, stdout: '/repo\n' } : { status: 128, stdout: '' });
const home = tmpDir();
const deps = (over: Partial<Deps> = {}): Deps => ({
  platform: 'posix',
  runner,
  realpath: (p) => p,
  disk: repoDisk,
  homedir: home,
  tmpdir: '/nonexistent-tmp',
  fallbackCwd: '/fallback',
  now: () => new Date('2026-02-03T04:05:06.000Z'),
  probe: attended,
  readConfig: () => null,
  ...over,
});
const input = (command: string, permission_mode?: string) => JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: '/repo', permission_mode });
const allowed = (r: { code: number; stdout: string }): boolean => r.code === 0 && !r.stdout.includes('"ask"');

describe('askOrBlockUnattended', () => {
  it('is an ask carrying the unattended-block mark; plain ask and block do not carry it', () => {
    assert.deepEqual(askOrBlockUnattended('r', 'why'), { decision: 'ask', rule: 'r', reason: 'why', unattendedBlock: true });
    assert.equal(ask('r', 'why').unattendedBlock, undefined);
    assert.equal(block('r', 'why').unattendedBlock, undefined);
  });

  it('pickDecision: a block still wins, and the strict ask is never hidden behind a plain ask', () => {
    const plain = ask('plain', 'p');
    const strict = askOrBlockUnattended('strict', 's');
    const hard = block('hard', 'h');
    assert.equal(pickDecision([plain, strict]), strict);
    assert.equal(pickDecision([strict, hard]), hard);
    assert.equal(pickDecision([plain, ask('other', 'o')]), plain);
    assert.equal(pickDecision([]), null);
  });

  it('terraform and pulumi apply/destroy/up use it; other deploy asks stay plain', () => {
    for (const command of [['terraform', 'apply'], ['terraform', 'destroy'], ['tofu', 'apply'], ['pulumi', 'up'], ['pulumi', 'destroy']]) {
      const [name, sub] = command as [string, string];
      const decision = evaluateDeploy({ name, argv: [sub], env: {}, raw: name });
      assert.equal(decision?.unattendedBlock, true, command.join(' '));
      assert.equal(decision?.rule, 'deploy-publish');
      assert.match(decision?.reason ?? '', /changes real infrastructure/);
    }
    assert.equal(evaluateDeploy({ name: 'npm', argv: ['publish'], env: {}, raw: 'npm' })?.unattendedBlock, undefined);
    assert.equal(evaluateDeploy({ name: 'terraform', argv: ['plan'], env: {}, raw: 'terraform' }), null);
  });
});

describe('guard: askOrBlockUnattended through run', () => {
  it('attended: follows the ask mode like any ask (prompt asks, allow and bypass allow, deny blocks)', () => {
    assert.match(run(input('terraform apply'), { H7_HOME: home }, deps()).stdout, /"permissionDecision":"ask"/);
    assert.deepEqual(run(input('terraform apply'), { H7_HOME: home, H7_GUARD_ASK: 'allow' }, deps()), { code: 0, stdout: '', stderr: '' });
    assert.deepEqual(run(input('terraform apply', 'bypassPermissions'), { H7_HOME: home }, deps()), { code: 0, stdout: '', stderr: '' });
    assert.match(run(input('terraform apply'), { H7_HOME: home, H7_GUARD_ASK: 'deny' }, deps()).stderr, /ask mode is deny/);
  });

  it('unattended: blocks whatever the ask mode or permission mode', () => {
    for (const ask of [undefined, 'prompt', 'allow', 'deny']) {
      for (const mode of [undefined, 'default', 'bypassPermissions']) {
        const result = run(input('terraform apply', mode), { H7_HOME: home, H7_GUARD_ASK: ask, H7_UNATTENDED: '1' }, deps());
        assert.equal(result.code, 2, `${ask} ${mode}`);
        assert.equal(result.stdout, '');
        assert.match(result.stderr, /^h7 guard blocked \[deploy-publish\]: terraform apply changes real infrastructure.*\(unattended run: never allowed without a human; park it/);
      }
    }
  });

  it('a plain ask keeps the old unattended behaviour: ask mode allow and bypass still allow it', () => {
    const env = { H7_HOME: home, H7_UNATTENDED: '1' };
    assert.deepEqual(run(input('npm publish'), { ...env, H7_GUARD_ASK: 'allow' }, deps()), { code: 0, stdout: '', stderr: '' });
    assert.deepEqual(run(input('npm publish', 'bypassPermissions'), env, deps()), { code: 0, stdout: '', stderr: '' });
  });

  it('notes a guard log it could not write', () => {
    const logless = tmpDir();
    writeFileSync(join(logless, '.h7'), 'a file');
    const result = run(input('pulumi up'), { H7_HOME: logless, H7_UNATTENDED: '1' }, deps({ homedir: logless }));
    assert.equal(result.code, 2);
    assert.match(result.stderr, /could not write guard log/);
  });

  it('property: unattended never allows a strict ask; attended it behaves exactly like the plain ask of the same mode', () => {
    const asks = [undefined, 'prompt', 'allow', 'deny'];
    const modes = [undefined, 'default', 'bypassPermissions'];
    fc.assert(
      fc.property(fc.constantFrom('terraform apply', 'tofu destroy', 'pulumi up', 'pulumi destroy'), fc.constantFrom(...asks), fc.constantFrom(...modes), (command, askMode, mode) => {
        const env = { H7_HOME: home, H7_GUARD_ASK: askMode };
        assert.equal(allowed(run(input(command, mode), { ...env, H7_UNATTENDED: '1' }, deps())), false);
        const strict = run(input(command, mode), env, deps());
        const plain = run(input('npm publish', mode), env, deps());
        assert.equal(strict.code, plain.code);
        assert.equal(allowed(strict), allowed(plain));
      }),
      { numRuns: runs(100) },
    );
  });
});

describe('infra verbs fail closed', () => {
  const decide = (raw: string) => {
    const [name, ...argv] = raw.split(' ');
    return evaluateDeploy({ name: name as string, argv, env: {}, raw });
  };

  it('global options before the subcommand and every alias still count', () => {
    for (const raw of ['pulumi --stack prod up', 'pulumi -s x destroy', 'pulumi update', 'pulumi u', 'pulumi down', 'pulumi dn', 'pulumi --cwd infra --yes up', 'terraform -chdir=infra apply', 'terraform -chdir infra destroy', 'tofu -chdir=x apply']) {
      const d = decide(raw);
      assert.equal(d?.unattendedBlock, true, raw);
      assert.match(d?.reason as string, /changes real infrastructure/);
    }
    for (const raw of ['pulumi preview', 'pulumi stack ls', 'pulumi --stack prod preview', 'terraform plan', 'terraform -chdir=infra plan', 'tofu init']) assert.equal(decide(raw), null, raw);
  });

  it('blocks those commands in an unattended run even under bypass', () => {
    const r = run(input('pulumi --stack prod up', 'bypassPermissions'), { H7_HOME: home, H7_GUARD_ASK: 'allow', H7_UNATTENDED: '1' }, deps());
    assert.equal(r.code, 2);
    assert.match(r.stderr, /pulumi up changes real infrastructure/);
  });

  it('property: options placed before an infra verb never hide it', () => {
    const tool = fc.constantFrom(['pulumi', 'up'], ['pulumi', 'destroy'], ['pulumi', 'down'], ['terraform', 'apply'], ['tofu', 'destroy']);
    const option = fc.oneof(fc.stringMatching(/^--?[a-z][a-z-]{0,10}(=[a-z0-9]{1,6})?$/), fc.constantFrom('-s', '--stack', '-C', '--cwd', '-chdir'));
    const value = fc.stringMatching(/^[a-z0-9][a-z0-9-]{0,8}$/);
    fc.assert(
      fc.property(tool, fc.array(fc.tuple(option, fc.option(value, { nil: undefined })), { maxLength: 4 }), ([name, verb], opts) => {
        const argv = [...opts.flatMap(([o, v]) => (v === undefined ? [o] : [o, v])), verb as string];
        assert.equal(evaluateDeploy({ name: name as string, argv, env: {}, raw: '' })?.unattendedBlock, true);
      }),
      { numRuns: runs(200) },
    );
  });
});
