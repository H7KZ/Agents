import { join } from 'node:path';
import type { Simple } from './command.ts';
import { globToRegExp } from './formal-drift.ts';
import { isDeleter, parseDeleteArgs } from './rules-delete.ts';
import { askOrBlockUnattended, expandIn, type Ctx, type Decision } from './types.ts';

export const BASELINE_RULE = 'goal-baseline';
/** Largest baseline file read; a bigger one is not trusted (asked). */
export const MAX_BASELINE_BYTES = 4 * 1024 * 1024;
const MOVERS = new Set(['mv', 'move-item', 'mi', 'move']);
const GLOB = /[*?[]/;

/** Commands whose targets this rule checks: deleters, unlink, and movers (a move takes the file away from where it was). */
export const isBaselineCommand = (name: string): boolean => isDeleter(name) || name === 'unlink' || MOVERS.has(name);

/** The paths a command removes from where they are: delete targets, or every operand of a move but the destination. */
export function removedPaths(simple: Simple): string[] {
  if (isDeleter(simple.name)) return parseDeleteArgs(simple.name, simple.argv).targets;
  const operands = simple.argv.filter((arg) => !arg.startsWith('-'));
  return simple.name === 'unlink' ? operands : operands.slice(0, -1);
}

const MAX_UP = 64;

/**
 * The nearest ancestor of cwd holding a goal baseline, read from disk (never by spawning git: plain deletes must not run git), with its files;
 * null when there is none, files 'bad' when the file cannot be trusted. Repo mode only (.h7/goal).
 */
function baseline(ctx: Ctx, cwd: string): { root: string; files: string[] | 'bad' } | null {
  let dir = ctx.paths.resolve(cwd, '.');
  for (let i = 0; i < MAX_UP; i += 1) {
    const text = ctx.disk.read(join(dir, '.h7', 'goal', 'baseline.json'));
    if (text !== null) return { root: dir, files: parseBaseline(text) };
    const parent = ctx.paths.resolve(dir, '..');
    if (parent === dir) return null;
    dir = parent;
  }
  return null;
}

function parseBaseline(text: string): string[] | 'bad' {
  if (text.length > MAX_BASELINE_BYTES) return 'bad';
  try {
    const raw = JSON.parse(text) as { version?: unknown; files?: unknown };
    return raw.version === 1 && Array.isArray(raw.files) && raw.files.every((f) => typeof f === 'string') ? (raw.files as string[]) : 'bad';
  } catch {
    return 'bad';
  }
}

/** Every directory prefix of a relative path and the path itself: a/b/c gives a, a/b, a/b/c. */
const prefixes = (path: string): string[] => path.split('/').map((_, i, parts) => parts.slice(0, i + 1).join('/'));

/**
 * ADR 0016 decision 10: during a goal run, deleting or moving away a file that existed (untracked or a precious ignored file) when the goal
 * began is the person's call: asked attended, blocked unattended. A directory holding one counts, globs are matched against the baseline, and a
 * target that cannot be resolved (variables) fails closed. Paths outside the repository are left to the other delete rules.
 */
export function evaluateBaseline(simple: Simple, cwd: string, ctx: Ctx): Decision | null {
  const found = baseline(ctx, cwd);
  if (found === null) return null;
  const { root, files } = found;
  if (files === 'bad') return askOrBlockUnattended(BASELINE_RULE, 'the goal deletion baseline (.h7/goal/baseline.json) is unreadable, so no delete can be checked against it. Ask the user.');
  for (const word of removedPaths(simple)) {
    const expanded = expandIn(ctx, word);
    if (expanded === null || expanded.includes('$')) return askOrBlockUnattended(BASELINE_RULE, `cannot tell whether "${word}" names a file that existed before this goal run. Use a literal path.`);
    const rel = ctx.paths.relative(root, ctx.paths.resolve(cwd, expanded));
    if (rel === null) continue;
    const hit = GLOB.test(rel)
      ? files.find((file) => prefixes(file).some((prefix) => globToRegExp(rel).test(prefix)))
      : files.find((file) => rel === '' || file === rel || file.startsWith(`${rel}/`));
    if (hit !== undefined) return askOrBlockUnattended(BASELINE_RULE, `"${word}" ${MOVERS.has(simple.name) ? 'moves away' : 'deletes'} ${hit}, which existed before this goal run started and was not created by it. Ask the user.`);
  }
  return null;
}
