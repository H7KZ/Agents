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

/**
 * The paths a command removes from where they are: delete targets, or every operand of a move but the destination.
 * Null when a move's options cannot be parsed, so the caller fails closed.
 */
export function removedPaths(simple: Simple): string[] | null {
  if (isDeleter(simple.name)) return parseDeleteArgs(simple.name, simple.argv).targets;
  if (simple.name === 'unlink') return simple.argv.filter((arg) => !arg.startsWith('-'));
  if (simple.name !== 'mv') return psMoved(simple.name === 'move' ? simple.argv.filter((arg) => !/^\/-?y$/i.test(arg)) : simple.argv);
  // mv is also a PowerShell alias of Move-Item: every reading that parses counts, so the stricter union is checked.
  const gnu = gnuMoved(simple.argv);
  const ps = psMoved(simple.argv);
  if (gnu === null) return ps;
  return ps === null ? gnu : [...new Set([...gnu, ...ps])];
}

/**
 * The one name `given` stands for among `names`: the only one it abbreviates (or spells out); null when unknown or ambiguous.
 * No name in either table is a prefix of another, so an exact name is always its only match.
 */
function resolveName(given: string, names: readonly string[]): string | null {
  const matches = names.filter((name) => name.startsWith(given));
  return matches.length === 1 ? (matches[0] as string) : null;
}

/** GNU mv long options: 'req' takes a value (joined or next word), 'opt' only a joined one, 'none' none. */
const GNU_LONG: Record<string, 'req' | 'opt' | 'none'> = {
  backup: 'opt', context: 'opt', debug: 'none', exchange: 'none', force: 'none', help: 'none', interactive: 'none', 'no-clobber': 'none',
  'no-copy': 'none', 'no-target-directory': 'none', 'strip-trailing-slashes': 'none', suffix: 'req', 'target-directory': 'req', update: 'opt',
  verbose: 'none', version: 'none',
};
const GNU_SHORT_FLAGS = new Set(['b', 'f', 'i', 'n', 'u', 'v', 'T', 'Z']);
const GNU_SHORT_VALUE = new Set(['S', 't']);

/** The operands GNU mv moves away: all of them with -t, else all but the last. Null on an option getopt would reject. */
function gnuMoved(argv: string[]): string[] | null {
  const operands: string[] = [];
  let target = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === '--') {
      operands.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const name = resolveName(eq === -1 ? arg.slice(2) : arg.slice(2, eq), Object.keys(GNU_LONG));
      if (name === null) return null;
      const kind = GNU_LONG[name];
      if (kind === 'none' && eq !== -1) return null;
      if (kind === 'req' && eq === -1 && ++i >= argv.length) return null;
      if (name === 'target-directory') target = true;
    } else if (arg.startsWith('-') && arg !== '-') {
      for (let j = 1; j < arg.length; j++) {
        const letter = arg[j] as string;
        if (GNU_SHORT_VALUE.has(letter)) {
          if (j === arg.length - 1 && ++i >= argv.length) return null;
          if (letter === 't') target = true;
          break;
        }
        if (!GNU_SHORT_FLAGS.has(letter)) return null;
      }
    } else {
      operands.push(arg);
    }
  }
  return target ? operands : operands.slice(0, -1);
}

/** Move-Item parameters (with the common ones): true when it takes a value. Matched case-insensitively, exact or by unique prefix. */
const PS_PARAMS: Record<string, boolean> = {
  path: true, literalpath: true, destination: true, filter: true, include: true, exclude: true, credential: true, force: false, passthru: false,
  whatif: false, confirm: false, usetransaction: false, verbose: false, debug: false, erroraction: true, warningaction: true,
  informationaction: true, progressaction: true, errorvariable: true, warningvariable: true, informationvariable: true, outvariable: true,
  outbuffer: true, pipelinevariable: true,
};
const PS_ALIASES: Record<string, string> = {
  pspath: 'literalpath', lp: 'literalpath', wi: 'whatif', cf: 'confirm', usetx: 'usetransaction', vb: 'verbose', db: 'debug', ea: 'erroraction',
  wa: 'warningaction', infa: 'informationaction', proga: 'progressaction', ev: 'errorvariable', wv: 'warningvariable', iv: 'informationvariable',
  ov: 'outvariable', ob: 'outbuffer', pv: 'pipelinevariable',
};

const PS_DASH = /^[\u2013\u2014\u2015]/;

/** The paths Move-Item moves away: -Path/-LiteralPath values (comma lists split) or the first positional. Null on what it cannot bind. */
function psMoved(argv: string[]): string[] | null {
  // Parameter name to its value; a switch is bound with no value.
  const bound = new Map<string, string | undefined>();
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const word = argv[i] as string;
    // PowerShell takes an en dash, em dash or horizontal bar for the parameter dash.
    const arg = PS_DASH.test(word) ? `-${word.slice(1)}` : word;
    if (arg === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    // A GNU-style long option is no PowerShell parameter: this reading does not parse it.
    if (arg.startsWith('--')) return null;
    if (!/^-[a-z]/i.test(arg)) {
      positional.push(arg);
      continue;
    }
    const colon = arg.indexOf(':');
    const given = (colon === -1 ? arg.slice(1) : arg.slice(1, colon)).toLowerCase();
    const name = PS_ALIASES[given] ?? resolveName(given, Object.keys(PS_PARAMS));
    if (name === null || bound.has(name)) return null;
    let value: string | undefined;
    if (colon !== -1) value = arg.slice(colon + 1);
    else if (PS_PARAMS[name] === true) {
      if (++i >= argv.length) return null;
      value = argv[i] as string;
    }
    bound.set(name, value);
  }
  const paths = [bound.get('path'), bound.get('literalpath')].filter((value) => value !== undefined);
  if (paths.length === 0 && positional.length > 0) paths.push(positional.shift() as string);
  // Shifting an empty list is a no-op, so no length check is needed.
  if (!bound.has('destination')) positional.shift();
  if (positional.length > 0) return null;
  return paths.flatMap((value) => value.split(',')).filter((path) => path !== '');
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
  const removed = removedPaths(simple);
  if (removed === null) return askOrBlockUnattended(BASELINE_RULE, `cannot parse the options of "${simple.raw}", so the files it moves away cannot be checked against the goal deletion baseline. Ask the user.`);
  // Nothing named: the paths come from piped input (Get-Item x | Move-Item -Destination y) and cannot be checked.
  if (removed.length === 0) return askOrBlockUnattended(BASELINE_RULE, `"${simple.raw}" names no path (piped input?), so what it ${MOVERS.has(simple.name) ? 'moves away' : 'deletes'} cannot be checked against the goal deletion baseline. Name the paths literally.`);
  for (const word of removed) {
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
