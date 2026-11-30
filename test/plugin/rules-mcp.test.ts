import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import fc from 'fast-check';
import { run, type Deps } from '../../plugins/h7/scripts/guard-core.ts';
import type { Runner } from '../../plugins/h7/scripts/git.ts';
import { logPath } from '../../plugins/h7/scripts/log.ts';
import { classifyMcpTool, MCP_EXTERNAL_VERBS, MCP_LOCAL_ALLOW, MCP_MUTATING_VERBS, MCP_NOUN_VERBS, MCP_READ_VERBS, mcpTokens } from '../../plugins/h7/scripts/rules-mcp.ts';
import type { Probe } from '../../plugins/h7/scripts/unattended.ts';
import { cleanupTmp, runs, tmpDir } from '../../scripts/test/helpers.ts';
import { repoDisk } from './support.ts';

cleanupTmp();

const kind = (name: string): string => {
  const decision = classifyMcpTool(name);
  if (decision === null) return 'allow';
  assert.equal(decision.decision, 'ask');
  assert.equal(decision.unattendedBlock, true);
  assert.equal(decision.rule, 'mcp-tool');
  return /external effect/.test(decision.reason) ? 'external' : 'unknown';
};

describe('mcpTokens', () => {
  it('splits on _, -, dots, spaces and camelCase, lowercased', () => {
    assert.deepEqual(mcpTokens('send_message'), ['send', 'message']);
    assert.deepEqual(mcpTokens('create-digital-product'), ['create', 'digital', 'product']);
    assert.deepEqual(mcpTokens('getPageText'), ['get', 'page', 'text']);
    assert.deepEqual(mcpTokens('HTTPRequest2Send'), ['http', 'request2', 'send']);
    assert.deepEqual(mcpTokens('a..b  c'), ['a', 'b', 'c']);
    assert.deepEqual(mcpTokens(''), []);
  });
});

describe('classifyMcpTool', () => {
  it('allows read verbs as the first token, even when a later token is an external noun', () => {
    for (const name of [
      'mcp__plugin_small-business_gmail__get_message',
      'mcp__plugin_small-business_gmail__list_labels',
      'mcp__plugin_small-business_gmail__search_threads',
      'mcp__plugin_small-business_google-drive__download_file_content',
      'mcp__ccd_session_mgmt__export_transcript',
      'mcp__claude-in-chrome__read_page',
      'mcp__f28afdaf__whoami',
      'mcp__shop__get-shop-info',
      'mcp__x__getPageText',
      'mcp__x__screenshot',
    ]) {
      assert.equal(kind(name), 'allow', name);
    }
  });

  it('asks (strict) for external-effect verbs anywhere in the name, naming the verb', () => {
    for (const [name, verb] of [
      ['mcp__plugin_small-business_gmail__send_message', 'send'],
      ['mcp__LinkedIn_MCP_Server__connect_with_person', 'connect'],
      ['mcp__plugin_small-business_google-drive__trash_file', 'trash'],
      ['mcp__plugin_small-business_shopify__bulk-update-product-status', 'update'],
      ['mcp__plugin_small-business_shopify__theme_publish', 'publish'],
      ['mcp__ccd_session_mgmt__delete_session', 'delete'],
      ['mcp__x__chargeCustomer', 'charge'],
    ] as const) {
      const decision = classifyMcpTool(name);
      assert.equal(kind(name), 'external', name);
      assert.match(decision?.reason ?? '', new RegExp(`MCP tool ${name} has an external effect \\(${verb}\\)`));
    }
  });

  it('knows exactly this list of external verbs (a literal copy, so a dropped verb fails here)', () => {
    const expected = [
      'send', 'reply', 'forward', 'post', 'publish', 'connect', 'pay', 'charge', 'refund', 'transfer', 'invoice', 'create', 'update', 'delete', 'trash',
      'remove', 'share', 'invite', 'upload', 'label', 'mark', 'respond', 'apply', 'set', 'move', 'copy', 'commit', 'push', 'merge', 'deploy', 'cancel',
      'archive', 'schedule', 'submit', 'book', 'order', 'purchase', 'subscribe', 'email', 'message', 'notify', 'write', 'edit', 'rename',
    ];
    assert.deepEqual([...MCP_EXTERNAL_VERBS], expected);
    for (const verb of expected) assert.match(classifyMcpTool(`mcp__srv__x_${verb}`)?.reason as string, new RegExp(`external effect \\(${verb}\\)`), verb);
  });

  it('no read verb is a mutating verb (classifyMcpTool checks every token, the read verb too)', () => {
    for (const verb of MCP_READ_VERBS) assert.ok(!MCP_MUTATING_VERBS.has(verb), verb);
  });

  it('treats tools with neither kind of verb as an unknown effect', () => {
    for (const name of ['mcp__claude-in-chrome__computer', 'mcp__claude-in-chrome__navigate', 'mcp__shop__graphql_query', 'mcp__x__', 'mcp__bare']) {
      assert.equal(kind(name), 'unknown', name);
      assert.match(classifyMcpTool(name)?.reason ?? '', /^unknown MCP tool effect: /);
    }
  });

  it('allows the local/context servers in MCP_LOCAL_ALLOW, matched on whole server parts only', () => {
    assert.deepEqual([...MCP_LOCAL_ALLOW], ['context-mode', 'ccd_turn', 'ccd_view', 'ccd_session', 'visualize', 'terminal__read_terminal']);
    for (const name of [
      'mcp__plugin_context-mode_context-mode__ctx_execute',
      'mcp__context-mode__ctx_purge',
      'mcp__ccd_turn__update_plan',
      'mcp__ccd_view__close_pane',
      'mcp__ccd_session__start_session',
      'mcp__visualize__show_widget',
      'mcp__terminal__read_terminal',
    ]) {
      assert.equal(kind(name), 'allow', name);
    }
    for (const name of ['mcp__ccd_session_mgmt__delete_session', 'mcp__terminal__run_in_terminal', 'mcp__my-context-mode2__ctx_purge', 'mcp__visualizer__send']) {
      assert.notEqual(kind(name), 'allow', name);
    }
  });

  const token = fc.stringMatching(/^[a-z][a-z0-9]{0,7}$/);
  const server = fc.stringMatching(/^[a-z][a-z0-9-]{0,10}$/).filter((s) => !MCP_LOCAL_ALLOW.some((entry) => s === entry || s.endsWith(`_${entry}`)));

  it('property: a read verb as the first token, with no mutating verb after it, is never asked', () => {
    fc.assert(
      fc.property(server, fc.constantFrom(...MCP_READ_VERBS), fc.array(fc.oneof(token, fc.constantFrom(...[...MCP_EXTERNAL_VERBS].filter((v) => !MCP_MUTATING_VERBS.has(v)))), { maxLength: 4 }), fc.constantFrom('_', '-'), (srv, verb, rest, sep) => {
        fc.pre(!rest.some((t) => MCP_MUTATING_VERBS.has(t)));
        assert.equal(classifyMcpTool(`mcp__${srv}__${[verb, ...rest].join(sep)}`), null);
      }),
      { numRuns: runs(300) },
    );
  });

  it('property: any external verb, with no read verb first, is a strict ask', () => {
    fc.assert(
      fc.property(server, fc.array(token, { maxLength: 3 }), fc.constantFrom(...MCP_EXTERNAL_VERBS), fc.array(token, { maxLength: 3 }), (srv, before, verb, after) => {
        fc.pre(!MCP_READ_VERBS.has(before[0] ?? verb));
        const decision = classifyMcpTool(`mcp__${srv}__${[...before, verb, ...after].join('_')}`);
        assert.equal(decision?.unattendedBlock, true);
      }),
      { numRuns: runs(300) },
    );
  });
});

const attended: Probe = { kind: () => null, head: () => null };
const runner: Runner = () => ({ status: 128, stdout: '' });
const deps = (home: string): Deps => ({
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
});
const call = (tool: string, permission_mode?: string, cwd: unknown = '/repo') => JSON.stringify({ tool_name: tool, tool_input: { to: 'a@b.c' }, cwd, permission_mode });
const allowed = (r: { code: number; stdout: string }): boolean => r.code === 0 && !r.stdout.includes('"ask"');

describe('guard: MCP tool calls', () => {
  const send = 'mcp__plugin_small-business_gmail__send_message';

  it('attended: asks for an external tool, allows read and local tools silently, logs the ask', () => {
    const home = tmpDir();
    const result = run(call(send), { H7_HOME: home }, deps(home));
    assert.equal(result.code, 0);
    assert.equal(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision, 'ask');
    assert.match(JSON.parse(result.stdout).hookSpecificOutput.permissionDecisionReason, /^h7 guard \[mcp-tool\]: MCP tool .*send_message has an external effect \(send\)/);
    const [line] = readFileSync(logPath(home), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(line, { ts: '2026-02-03T04:05:06.000Z', decision: 'ask', rule: 'mcp-tool', command: send, cwd: '/repo' });
    assert.deepEqual(run(call('mcp__plugin_small-business_gmail__get_message'), { H7_HOME: home }, deps(home)), { code: 0, stdout: '', stderr: '' });
    assert.deepEqual(run(call('mcp__ccd_turn__update_plan'), { H7_HOME: home }, deps(home)), { code: 0, stdout: '', stderr: '' });
  });

  it('attended: ask mode allow and bypass allow it, deny blocks it', () => {
    const home = tmpDir();
    assert.deepEqual(run(call(send), { H7_HOME: home, H7_GUARD_ASK: 'allow' }, deps(home)), { code: 0, stdout: '', stderr: '' });
    assert.deepEqual(run(call(send, 'bypassPermissions'), { H7_HOME: home }, deps(home)), { code: 0, stdout: '', stderr: '' });
    assert.equal(run(call(send), { H7_HOME: home, H7_GUARD_ASK: 'deny' }, deps(home)).code, 2);
  });

  it('unattended: blocks external and unknown tools even under ask mode allow and bypass; reads still pass', () => {
    const home = tmpDir();
    for (const tool of [send, 'mcp__claude-in-chrome__computer']) {
      for (const env of [{ H7_GUARD_ASK: 'allow' }, { H7_GUARD_ASK: 'deny' }, {}]) {
        for (const mode of [undefined, 'bypassPermissions']) {
          const result = run(call(tool, mode), { H7_HOME: home, H7_UNATTENDED: '1', ...env }, deps(home));
          assert.equal(result.code, 2, `${tool} ${JSON.stringify(env)} ${mode}`);
          assert.match(result.stderr, /^h7 guard blocked \[mcp-tool\]: .*unattended run: never allowed without a human/);
        }
      }
    }
    assert.deepEqual(run(call('mcp__x__list_events'), { H7_HOME: home, H7_UNATTENDED: '1' }, deps(home)), { code: 0, stdout: '', stderr: '' });
  });

  it('uses the fallback cwd when the hook input has none, and still answers when the log cannot be written', () => {
    const home = tmpDir();
    run(call(send, undefined, ''), { H7_HOME: home }, deps(home));
    assert.equal(JSON.parse(readFileSync(logPath(home), 'utf8').trim()).cwd, '/fallback');
    const logless = tmpDir();
    writeFileSync(join(logless, '.h7'), 'a file');
    const result = run(call(send), { H7_HOME: logless, H7_UNATTENDED: '1' }, deps(logless));
    assert.equal(result.code, 2);
    assert.match(result.stderr, /could not write guard log/);
  });

  it('property: an unattended run never allows a tool the classifier did not allow', () => {
    const home = tmpDir();
    const names = fc.tuple(fc.stringMatching(/^[a-z][a-z0-9_-]{0,12}$/), fc.stringMatching(/^[a-zA-Z][a-zA-Z0-9_-]{0,16}$/)).map(([s, t]) => `mcp__${s}__${t}`);
    fc.assert(
      fc.property(names, fc.constantFrom(undefined, 'prompt', 'allow', 'deny'), fc.constantFrom(undefined, 'bypassPermissions'), (name, ask, mode) => {
        const result = run(call(name, mode), { H7_HOME: home, H7_UNATTENDED: '1', H7_GUARD_ASK: ask }, deps(home));
        assert.equal(allowed(result), classifyMcpTool(name) === null, name);
      }),
      { numRuns: runs(100) },
    );
  });
});

describe('mcp mutating verbs after a read verb', () => {
  it('a mutating verb after a read verb is still asked; noun-like verbs are not', () => {
    for (const name of ['mcp__x__get_or_create_user', 'mcp__x__find_and_delete', 'mcp__x__fetchAndUpdate', 'mcp__x__list-then-send']) assert.equal(classifyMcpTool(name)?.unattendedBlock, true, name);
    for (const name of ['mcp__x__get_message', 'mcp__x__list_orders', 'mcp__x__search_email', 'mcp__x__get_invoice']) assert.equal(classifyMcpTool(name), null, name);
  });

  it('property: a read verb followed by any mutating verb is a strict ask', () => {
    fc.assert(
      fc.property(fc.constantFrom(...MCP_READ_VERBS), fc.constantFrom(...MCP_MUTATING_VERBS), (read, mutate) => {
        assert.equal(classifyMcpTool(`mcp__srv__${read}_${mutate}`)?.unattendedBlock, true);
      }),
      { numRuns: runs(100) },
    );
  });

  it('every mutating verb is an external verb', () => {
    for (const verb of MCP_MUTATING_VERBS) assert.ok(MCP_EXTERNAL_VERBS.has(verb), verb);
  });
});

describe('mcp read set stays narrow', () => {
  it('query, select and index are not read verbs; doc lookups pass by exact name; unknown external verbs after a read verb mutate', () => {
    for (const name of ['mcp__db__query', 'mcp__db__query_sql', 'mcp__db__select_rows', 'mcp__s__index_docs', 'mcp__x__get_and_share', 'mcp__x__list_then_forward', 'mcp__x__find_and_set']) assert.equal(classifyMcpTool(name)?.unattendedBlock, true, name);
    for (const name of ['mcp__aa8a87ef__query-docs', 'mcp__plugin_context7_context7__query_docs', 'mcp__x__get_order', 'mcp__x__list_posts_schedule']) assert.equal(classifyMcpTool(name), null, name);
  });

  it('mutating verbs are exactly the external verbs that are not nouns', () => {
    for (const verb of MCP_EXTERNAL_VERBS) assert.equal(MCP_MUTATING_VERBS.has(verb), !MCP_NOUN_VERBS.has(verb), verb);
    for (const noun of MCP_NOUN_VERBS) assert.ok(MCP_EXTERNAL_VERBS.has(noun), noun);
  });
});
