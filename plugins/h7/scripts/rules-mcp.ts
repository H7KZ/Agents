import { askOrBlockUnattended, type Decision } from './types.ts';

export const MCP_RULE = 'mcp-tool';

/**
 * Local or context-only MCP servers whose tools always pass: the context-mode sandbox, the Claude Code desktop turn, view and session panels,
 * inline widgets, and reading the user's terminal. An entry without `__` names a server and matches the whole server segment or its last
 * `_`-separated part (so `ccd_session` does not match `ccd_session_mgmt`); an entry with `__` is a `server__tool` suffix of the full name.
 */
export const MCP_LOCAL_ALLOW: readonly string[] = ['context-mode', 'ccd_turn', 'ccd_view', 'ccd_session', 'visualize', 'terminal__read_terminal'];

/** First-token verbs that only read (export and download copy data out to the agent, they change nothing remote). */
export const MCP_READ_VERBS: ReadonlySet<string> = new Set([
  'get', 'list', 'search', 'read', 'fetch', 'find', 'describe', 'show', 'view', 'preview', 'resolve', 'whoami', 'status', 'stats',
  'download', 'export', 'suggest', 'explain', 'doctor', 'context', 'insight', 'tabs', 'screenshot',
]);

/** Verbs with an effect outside this machine, matched on any token of the tool name. */
export const MCP_EXTERNAL_VERBS: ReadonlySet<string> = new Set([
  'send', 'reply', 'forward', 'post', 'publish', 'connect', 'pay', 'charge', 'refund', 'transfer', 'invoice', 'create', 'update', 'delete', 'trash',
  'remove', 'share', 'invite', 'upload', 'label', 'mark', 'respond', 'apply', 'set', 'move', 'copy', 'commit', 'push', 'merge', 'deploy', 'cancel',
  'archive', 'schedule', 'submit', 'book', 'order', 'purchase', 'subscribe', 'email', 'message', 'notify', 'write', 'edit', 'rename',
]);

/**
 * External verbs that also name things a read tool returns (get_message, list_labels, list_orders): after a read verb they are nouns. The short,
 * explicit list is the allowlist; every other external verb after a read verb counts as mutating (deny by default).
 */
export const MCP_NOUN_VERBS: ReadonlySet<string> = new Set(['message', 'email', 'label', 'order', 'invoice', 'transfer', 'post', 'reply', 'schedule', 'book']);

/** External verbs that override a read verb in front: every external verb that is not a known noun. */
export const MCP_MUTATING_VERBS: ReadonlySet<string> = new Set([...MCP_EXTERNAL_VERBS].filter((verb) => !MCP_NOUN_VERBS.has(verb)));

/** Exact read-only tool names whose verb is not a read verb (documentation lookups the goal ladder relies on). */
export const MCP_READ_TOOLS: ReadonlySet<string> = new Set(['query-docs', 'query_docs']);

/** The tool part of `mcp__<server>__<tool>` (after the last `__`) split on `_`, `-` and camelCase, lowercased. */
export function mcpTokens(tool: string): string[] {
  return tool
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1_$2')
    .toLowerCase()
    .split(/[_\-\s.]/)
    .filter((token) => token !== '');
}

function isLocal(name: string, server: string): boolean {
  return MCP_LOCAL_ALLOW.some((entry) => (entry.includes('__') ? name.endsWith(`__${entry}`) : server === entry || server.endsWith(`_${entry}`)));
}

/**
 * Classifies an MCP tool call by the verb in its name. Allowed (null): a local/context server from MCP_LOCAL_ALLOW, or a tool whose first token is
 * a read verb followed by no MCP_MUTATING_VERBS token. Everything else is askOrBlockUnattended: asked while a human is there, blocked in an unattended run. An external-effect verb anywhere
 * in the name is named in the reason; a tool with neither kind of verb is an unknown effect.
 */
export function classifyMcpTool(name: string): Decision | null {
  // Callers pass names starting with mcp__, so there is always a `__`; with only that one the server part is empty.
  const cut = name.lastIndexOf('__');
  const server = name.slice(5, Math.max(5, cut));
  const tool = name.slice(cut + 2);
  if (isLocal(name, server) || MCP_READ_TOOLS.has(tool)) return null;
  const tokens = mcpTokens(tool);
  // A read verb in front allows the call unless a clearly mutating verb follows (get_or_create_x creates; get_message reads).
  // No read verb is a mutating verb, so checking every token (the read verb too) is the same as checking those after it.
  if (MCP_READ_VERBS.has(tokens[0] as string) && !tokens.some((token) => MCP_MUTATING_VERBS.has(token))) return null;
  const verb = tokens.find((token) => MCP_EXTERNAL_VERBS.has(token));
  if (verb !== undefined) {
    return askOrBlockUnattended(MCP_RULE, `MCP tool ${name} has an external effect (${verb}): it can reach people or systems outside this machine. Confirm with the user before calling it.`);
  }
  return askOrBlockUnattended(MCP_RULE, `unknown MCP tool effect: ${name} is not a known read-only tool. Confirm with the user before calling it.`);
}
