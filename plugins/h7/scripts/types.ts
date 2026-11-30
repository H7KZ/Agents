import type { Git } from './git.ts';
import type { Disk } from './gitfiles.ts';
import type { Paths } from './paths.ts';

export interface Decision {
  decision: 'block' | 'ask';
  rule: string;
  reason: string;
  /** The directory the command acts in, resolved per call (-C and cd included); absent when it cannot be trusted. */
  dir?: string;
  /** Set by askOrBlockUnattended: an ask that is a hard block in an unattended run, whatever the ask mode or permission mode. */
  unattendedBlock?: true;
}

export interface TempInfo {
  /** Canonical temporary directories; deletes strictly inside them are allowed. */
  dirs: string[];
}

export interface Ctx {
  cwd: string;
  home: string;
  paths: Paths;
  git: Git;
  disk: Disk;
  /** Shared and sticky: set once HOME or USERPROFILE is mentioned anywhere, so ~ cannot be trusted. */
  taint: { home: boolean };
  tmp: TempInfo;
}

/** What earlier commands in the same chain have already changed. */
export interface ScanState {
  cwd: string;
  /** True after a cd whose target could not be resolved; relative deletes and cwd-dependent git ask. */
  cwdUnknown?: boolean;
  /** Other directories the shell may be in after `cd x || ...`. */
  alt: string[];
  env: Record<string, string>;
  /** Current branch after `git checkout|switch`; null means unknown or detached. Undefined: ask git. */
  branch?: string | null;
  /** Set once an earlier command in the chain stashed, reset or committed tracked changes away. */
  trackedClean?: boolean;
  untrackedClean?: boolean;
  /** The repository root each flag above was learned in; a flag only counts for exactly that root, any other repository is asked about again. */
  trackedRoot?: string | null;
  untrackedRoot?: string | null;
  /** Paths added to the index earlier in the chain. */
  staged: string[];
  /** Git aliases defined earlier in the chain. */
  aliases: Record<string, string>;
}

export function newState(cwd: string, env: Record<string, string> = {}): ScanState {
  return { cwd, alt: [], cwdUnknown: false, env, staged: [], aliases: {} };
}

export function cloneState(state: ScanState): ScanState {
  return { ...state, alt: [...state.alt], env: { ...state.env }, staged: [...state.staged], aliases: { ...state.aliases } };
}

export function block(rule: string, reason: string): Decision {
  return { decision: 'block', rule, reason };
}

export function ask(rule: string, reason: string): Decision {
  return { decision: 'ask', rule, reason };
}

/**
 * An ask while a human is there, a BLOCK in an unattended run (H7_UNATTENDED=1 or an unattended run journal). A plain ask can become an allow
 * (ask mode allow, or a bypassPermissions session); this one cannot while unattended: ask mode allow, deny or bypass never turn it back into an
 * allow, so a goal run (always unattended) can never take these actions. Attended, it follows the ask mode like any ask. Blocks still win.
 */
export function askOrBlockUnattended(rule: string, reason: string): Decision {
  return { decision: 'ask', rule, reason, unattendedBlock: true };
}

/** Expands a leading ~ unless the command assigns HOME; variable references always stay unresolved (null). */
export function expandIn(ctx: Ctx, word: string): string | null {
  return ctx.paths.expand(word, ctx.taint.home ? null : ctx.home);
}

/** Marks a destructive-git-dirty reason whose loss includes ignored files: a snapshot cannot hold those, so the block stays. */
export const IGNORED_LOSS = ' (includes ignored files, which no snapshot can hold)';
