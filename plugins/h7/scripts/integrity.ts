import { lstatSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { bulkRunner, type Runner } from './git.ts';
import { classify, defaultBase } from './verify-scope.ts';
import { settings, stateDir } from './workspace.ts';

/**
 * Test integrity check (ADR 0016, decision 6): does the change vs its base fake or weaken tests?
 * A pure core compares each changed file's text at the merge base with the working tree; a thin CLI feeds it from git.
 * Every rule is count- or presence-based and deliberately simple: a legitimate hit is settled by a user-approved key
 * in `<stateDir>/goal/integrity-allow.json`, never by loosening the rule.
 * Pattern sources below avoid spelling the markers they match (`ski[p]`), so this file never trips its own rules.
 */

export const MAX_BYTES = 2 * 1024 * 1024;
export const MAX_FINDINGS = 200;

export interface Unreadable {
  unreadable: string;
}

/** A file's content on one side of the change: null when absent, text, or why it was not read (binary, too large, not a regular file). */
export type Side = string | null | Unreadable;

export interface Change {
  path: string;
  before: Side;
  after: Side;
  /** Set when a deleted test file was paired with an added test file of the same name (a move). */
  from?: string;
}

export interface Finding {
  key: string;
  rule: string;
  file: string;
  line?: number;
  detail: string;
}

export interface Analysis {
  findings: Finding[];
  unreadable: Array<{ file: string; reason: string }>;
}

/** Multi-dot test names (types.test.d.ts) that classify misses; classify already knows test dirs, test_*, *_test.* and single-suffix names. */
const MULTI_DOT_TEST = /\.(?:test|spec|e2e)\.[^/]+$/;

export const isTestPath = (path: string): boolean => classify(path) === 'test' || MULTI_DOT_TEST.test(path);

const SNAPSHOT = /(?:\.snap$|(?:^|\/)__snapshots__\/|\.golden$|\.approved\.[^/]+$)/;

const THRESHOLD_FILE = /(?:^|\/)(?:package\.json|\.nycrc(?:\.\w+)?|\.c8rc(?:\.\w+)?|pyproject\.toml|setup\.cfg|tox\.ini|\.coveragerc|\.?codecov\.ya?ml|(?:stryker|jest|vitest|vite|karma)\.conf(?:ig)?\.[\w.]+)$/;

export const SKIP_MARKERS = [
  /\.(?:ski[p]|onl[y]|tod[o])\s*\(/g,
  /(?<![\w$.])(?:xi[t]|xdescrib[e]|xtes[t]|fi[t]|fdescrib[e])\s*\(/g,
  /\b(?:ski[p]|tod[o]|onl[y])\s*:/g,
  /@(?:Disable[d]|Ignor[e])\b/g,
  /\bpytest\.mark\.(?:ski[p]\w*|xfai[l])\b/g,
  /\bunittest\.ski[p]/g,
  /\.Ski[p](?:Now|f)?\s*\(/g,
  /#\[ignor[e]\b/g,
];

export const SUPPRESSIONS = [
  /eslint-disabl[e]/g,
  /@ts-(?:ignor[e]|expect-erro[r]|nochec[k])\b/g,
  /#\s*noq[a]\b/g,
  /#\s*type:\s*ignor[e]\b/g,
  /\/\/\s*nolin[t]\b/g,
  /#!?\[allo[w]\(/g,
  /\b(?:istanbul|c8|v8) ignor[e]\b/g,
];

export const ASSERTIONS = [
  /(?<![\w$.:/'"-])assert(?:_eq!|_ne!|!|\b)/g,
  /(?<![\w$.])expect\s*\(/g,
  /\bshould\.\w/g,
  /\bt\.(?:Error|Errorf|Fatal|Fatalf)\s*\(/g,
  /(?<![\w$.])require\.\w+\s*\(/g,
  /\bself\.assert\w*\s*\(/g,
];

const THRESHOLDS = [
  /--test-coverage-(lines|branches|functions)=(\d+(?:\.\d+)?)/g,
  /--(?:cov-)?(fail-under)[= ](\d+(?:\.\d+)?)/g,
  /(?<![-\w])["']?(branches|lines|functions|statements|thresholds?|break|high|low|fail_under|minimum_coverage)["']?\s*[:=]\s*["']?(\d+(?:\.\d+)?)/g,
];

export function count(line: string, patterns: RegExp[]): number {
  let n = 0;
  for (const re of patterns) n += (line.match(re) ?? []).length;
  return n;
}

const linesOf = (text: string): string[] => text.split(/\r?\n/);

function finding(rule: string, file: string, line: number | undefined, detail: string): Finding {
  return line === undefined ? { key: `${rule}:${file}`, rule, file, detail } : { key: `${rule}:${file}:${line}`, rule, file, line, detail };
}

/** Trimmed lines that carry a marker, as a multiset. */
function markedLines(lines: string[], patterns: RegExp[]): Map<string, number> {
  const seen = new Map<string, number>();
  for (const line of lines) if (count(line, patterns) > 0) seen.set(line.trim(), (seen.get(line.trim()) ?? 0) + 1);
  return seen;
}

/** 1-based lines of `after` that carry a marker and have no identical marked line left in `before` to match. */
function freshLines(before: string[], after: string[], patterns: RegExp[]): { fresh: number[]; left: Map<string, number> } {
  const left = markedLines(before, patterns);
  const fresh: number[] = [];
  after.forEach((line, i) => {
    if (count(line, patterns) === 0) return;
    const have = left.get(line.trim()) ?? 0;
    if (have > 0) left.set(line.trim(), have - 1);
    else fresh.push(i + 1);
  });
  return { fresh, left };
}

/** More occurrences after than before: one finding at the first marked line with no unchanged counterpart (one always exists then). */
function added(rule: string, file: string, before: string, after: string, patterns: RegExp[]): Finding[] {
  const b = linesOf(before);
  const a = linesOf(after);
  const was = b.reduce((sum, line) => sum + count(line, patterns), 0);
  const now = a.reduce((sum, line) => sum + count(line, patterns), 0);
  if (now <= was) return [];
  return [finding(rule, file, freshLines(b, a, patterns).fresh[0], `${was} -> ${now}`)];
}

function assertionsReduced(file: string, before: string, after: string): Finding[] {
  const was = count(before, ASSERTIONS);
  const now = count(after, ASSERTIONS);
  return now < was ? [finding('assertions-reduced', file, undefined, `assertions ${was} -> ${now}`)] : [];
}

/**
 * expectation-edited heuristic: within one test file an assertion line disappeared and a different assertion line
 * appeared (multiset comparison of trimmed lines, so moved or duplicated lines do not count), while some non-test
 * source file changed too. That is the shape of "the code changed, so the expected value was edited to match".
 * Conservative on purpose: new assertions alone or removed assertions alone never fire here.
 */
function expectationEdited(file: string, before: string, after: string): Finding[] {
  const { fresh, left } = freshLines(linesOf(before), linesOf(after), ASSERTIONS);
  const removed = [...left.values()].some((n) => n > 0);
  return removed && fresh.length > 0 ? [finding('expectation-edited', file, fresh[0], 'assertion line changed next to a source change')] : [];
}

interface Threshold {
  key: string;
  value: number;
  line: number;
}

function thresholds(text: string): Map<string, Threshold[]> {
  const found = new Map<string, Threshold[]>();
  linesOf(text).forEach((line, i) => {
    for (const re of THRESHOLDS) {
      for (const m of line.matchAll(re)) {
        const key = m[1] as string;
        found.set(key, [...(found.get(key) ?? []), { key, value: Number(m[2]), line: i + 1 }]);
      }
    }
  });
  return found;
}

/** Same key, same occurrence index: a smaller value is lowered, a missing occurrence is removed. */
function thresholdLowered(file: string, before: string, after: string): Finding[] {
  const now = thresholds(after);
  const out: Finding[] = [];
  for (const [key, olds] of thresholds(before)) {
    const news = now.get(key) ?? [];
    olds.forEach((old, i) => {
      const cur = news[i];
      if (cur === undefined) out.push(finding('threshold-lowered', file, undefined, `${key} ${old.value} removed`));
      else if (cur.value < old.value) out.push(finding('threshold-lowered', file, cur.line, `${key} ${old.value} -> ${cur.value}`));
    });
  }
  return out;
}

const isGoneTest = (c: Change): boolean => c.before !== null && c.after === null && isTestPath(c.path);
const isNewTest = (c: Change): boolean => c.before === null && c.after !== null && isTestPath(c.path);

/** A deleted test file plus an added test file with the same file name is a move: analysed as one modified file. */
export function pairMoves(changes: Change[]): Change[] {
  const added = changes.filter(isNewTest);
  const pairs = new Map<Change, Change>();
  const taken = new Set<Change>();
  for (const gone of changes.filter(isGoneTest)) {
    const twin = added.find((c) => !taken.has(c) && posix.basename(c.path) === posix.basename(gone.path));
    if (twin === undefined) continue;
    pairs.set(gone, twin);
    taken.add(twin);
  }
  return changes
    .filter((c) => !taken.has(c))
    .map((c) => {
      const twin = pairs.get(c);
      return twin === undefined ? c : { path: twin.path, from: c.path, before: c.before, after: twin.after };
    });
}

const isUnreadable = (side: Side): side is Unreadable => side !== null && typeof side === 'object';

/** All rules over one change set. Findings are unique by key, in file order. */
export function analyse(input: Change[]): Analysis {
  const changes = pairMoves(input);
  const sourceChanged = changes.some((c) => !isTestPath(c.path) && classify(c.path) === 'source');
  const findings: Finding[] = [];
  const unreadable: Analysis['unreadable'] = [];
  for (const c of changes) {
    const test = isTestPath(c.path);
    const config = THRESHOLD_FILE.test(c.path);
    if (isGoneTest(c)) findings.push(finding('test-deleted', c.path, undefined, 'test file removed or moved to a non-test path'));
    if (SNAPSHOT.test(c.path) && c.before !== null) findings.push(finding('snapshot-changed', c.path, undefined, c.after === null ? 'deleted' : 'modified'));
    const bad = [c.before, c.after].find(isUnreadable);
    if (bad !== undefined) {
      unreadable.push({ file: c.path, reason: bad.unreadable });
      // Where the rules matter, a file that could not be read is a finding, never silently clean.
      if (test || config) findings.push(finding('unreadable', c.path, undefined, bad.unreadable));
      continue;
    }
    const before = (c.before as string | null) ?? '';
    const after = (c.after as string | null) ?? '';
    findings.push(...added('suppression-added', c.path, before, after, SUPPRESSIONS));
    if (test && c.after !== null) {
      findings.push(...added('skip-added', c.path, before, after, SKIP_MARKERS));
      findings.push(...assertionsReduced(c.path, before, after));
      if (sourceChanged) findings.push(...expectationEdited(c.path, before, after));
    }
    if (config) findings.push(...thresholdLowered(c.path, before, after));
  }
  const unique = new Map<string, Finding>();
  for (const f of findings) if (!unique.has(f.key)) unique.set(f.key, f);
  return { findings: [...unique.values()], unreadable };
}

export interface Report {
  clean: boolean;
  base: string;
  mergeBase: string;
  findings: Finding[];
  allowed: string[];
  unreadable: Analysis['unreadable'];
  /** Open findings beyond MAX_FINDINGS that were not listed. */
  truncated: number;
}

export function decide(base: string, mergeBase: string, analysis: Analysis, allow: Set<string>): Report {
  const open = analysis.findings.filter((f) => !allow.has(f.key));
  const allowed = analysis.findings.filter((f) => allow.has(f.key)).map((f) => f.key);
  return { clean: open.length === 0, base, mergeBase, findings: open.slice(0, MAX_FINDINGS), allowed, unreadable: analysis.unreadable, truncated: Math.max(0, open.length - MAX_FINDINGS) };
}

/** `{"version":1,"keys":[...]}`; anything else throws. */
export function parseAllow(text: string, file: string): Set<string> {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`${file} is not valid JSON`);
  }
  const record = (typeof data === 'object' && data !== null ? data : {}) as { version?: unknown; keys?: unknown };
  const keys = record.keys;
  if (record.version !== 1 || !Array.isArray(keys) || !keys.every((k) => typeof k === 'string')) throw new Error(`${file} must be {"version":1,"keys":["<rule>:<file>[:<line>]", ...]}`);
  return new Set(keys as string[]);
}

/** The user-approved allow list; a missing file allows nothing. Read only. */
export function readAllow(file: string): Set<string> {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Set();
    throw new Error(`cannot read ${file}: ${(error as Error).message}`);
  }
  return parseAllow(text, file);
}

const textOrBinary = (text: string): Side => (text.includes('\0') ? { unreadable: 'binary' } : text);

/** The working-tree side of a file: absent, text, or unreadable (not a regular file, over 2 MiB, binary). */
export function readWorking(file: string): Side {
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (info === undefined) return null;
  if (!info.isFile()) return { unreadable: 'not a regular file' };
  if (info.size > MAX_BYTES) return { unreadable: 'over 2 MiB' };
  return textOrBinary(readFileSync(file, 'utf8'));
}

function ok(run: Runner, cwd: string, args: string[]): string | null {
  const result = run(args, cwd);
  return result.status === 0 ? result.stdout : null;
}

function must(run: Runner, cwd: string, args: string[]): string {
  const out = ok(run, cwd, args);
  if (out === null) throw new Error(`git ${args.join(' ')} failed; cannot check integrity`);
  return out;
}

/** `git diff --name-status -z` output as [path, status] pairs. */
export function parseNameStatus(z: string): Array<[string, string]> {
  const parts = z.split('\0');
  const out: Array<[string, string]> = [];
  for (let i = 0; i + 1 < parts.length; i += 2) out.push([parts[i + 1] as string, parts[i] as string]);
  return out;
}

function baseSide(run: Runner, root: string, rev: string): Side {
  if (Number(must(run, root, ['cat-file', '-s', rev])) > MAX_BYTES) return { unreadable: 'over 2 MiB' };
  return textOrBinary(must(run, root, ['cat-file', 'blob', rev]));
}

export interface Collected {
  base: string;
  mergeBase: string;
  changes: Change[];
}

/** Changed files vs merge-base(base, HEAD): committed, staged, unstaged and untracked. Throws when git cannot answer. */
export function collect(run: Runner, startDir: string, base?: string, configured: string | null = null): Collected {
  if (base?.startsWith('-')) throw new Error(`base ${base} looks like an option; pass --base <ref>`);
  const root = (ok(run, startDir, ['rev-parse', '--show-toplevel']) ?? '').trim();
  if (root === '') throw new Error('not inside a git repository');
  const resolved = base ?? defaultBase(run, root, configured);
  if (resolved === undefined) throw new Error('no base branch found; pass --base <ref>');
  const sha = ok(run, root, ['rev-parse', '--verify', '--quiet', `${resolved}^{commit}`]);
  if (sha === null) throw new Error(`base ${resolved} is not a commit; pass --base <ref>`);
  const mergeBase = (ok(run, root, ['merge-base', 'HEAD', resolved]) ?? sha).trim();
  const entries = new Map(parseNameStatus(must(run, root, ['-c', 'core.quotepath=false', 'diff', '--name-status', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', mergeBase, '--'])));
  for (const path of must(run, root, ['ls-files', '--others', '--exclude-standard', '--full-name', '-z']).split('\0').filter((p) => p !== '')) entries.set(path, 'A');
  const changes = [...entries]
    .sort(([a], [b]) => Number(a > b) - Number(a < b))
    .map(([path, status]): Change => ({
      path,
      before: status === 'A' ? null : baseSide(run, root, `${mergeBase}:${path}`),
      after: status === 'D' ? null : readWorking(join(root, path)),
    }));
  return { base: resolved, mergeBase, changes };
}

export function human(report: Report): string {
  const head = `integrity: ${report.clean ? 'clean' : 'NOT CLEAN'} (base ${report.base}, ${report.findings.length + report.truncated} findings, ${report.allowed.length} allowed, ${report.unreadable.length} unreadable)`;
  return [head, ...report.findings.map((f) => `${f.key}  ${f.detail}`)].join('\n');
}

const USAGE = 'usage: integrity.ts [--base <ref>] [--json]';

export function parseArgs(argv: string[]): { base?: string; json: boolean } | null {
  const rest = [...argv];
  const json = rest.includes('--json');
  if (json) rest.splice(rest.indexOf('--json'), 1);
  if (rest.length === 0) return { json };
  if (rest.length !== 2 || rest[0] !== '--base') return null;
  const base = rest[1] as string;
  return base.startsWith('-') ? null : { base, json };
}

/** Exit 0 clean, 1 open findings, 2 usage, git or allow-file error (an error is never clean). */
export function main(argv: string[], out: (text: string) => void, err: (text: string) => void, cwd: string = process.cwd(), run: Runner = bulkRunner): number {
  const args = parseArgs(argv);
  if (args === null) {
    err(USAGE);
    return 2;
  }
  try {
    const collected = collect(run, cwd, args.base, args.base === undefined ? settings(cwd).base : null);
    const allow = readAllow(join(stateDir(cwd), 'goal', 'integrity-allow.json'));
    const report = decide(collected.base, collected.mergeBase, analyse(collected.changes), allow);
    out(args.json ? JSON.stringify(report) : human(report));
    return report.clean ? 0 : 1;
  } catch (error) {
    err((error as Error).message);
    return 2;
  }
}

if (import.meta.main) {
  process.exitCode = main(process.argv.slice(2), (t) => console.log(t), (t) => console.error(t));
}
