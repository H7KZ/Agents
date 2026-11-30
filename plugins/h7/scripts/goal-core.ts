import { createHash } from 'node:crypto';
import { globToRegExp } from './formal-drift.ts';
import { progressOf, redactText, type JournalEvent } from './run-journal-core.ts';

/**
 * Pure core of /h7:goal (ADR 0016): machine config, risk class, frozen criteria, HEAD-bound evidence and the one verdict that the
 * Stop gate, `goal.ts done` and the report all share, so they can never disagree.
 */

export const KINDS = ['check', 'e2e', 'suite', 'integrity'] as const;
export type Kind = (typeof KINDS)[number];
/** Kinds the agent may add; `suite` and `integrity` are created by init and cannot be added or replaced. */
export const ADDABLE: readonly Kind[] = ['check', 'e2e'];
export const SHIP_MODES = ['pr', 'push', 'none'] as const;
export type ShipMode = (typeof SHIP_MODES)[number];
/** Distinct failing hypotheses after which a criterion is parked (decision 9). */
export const ATTEMPT_LIMIT = 3;
export const TAIL_LINES = 20;
export const MAX_CRITERIA = 100;
const MAX_TEXT = 500;
const MAX_PROOF = 2000;
const MAX_GLOBS = 100;

export interface Feature {
  name: string;
  paths: string[];
  e2e: string;
}

export interface Config {
  /** The repo's full local check: the `suite` criterion's proof. Null means not derivable; init refuses until it is set. */
  check: string | null;
  risk: { paths: string[]; keywords: string[] };
  budget: { hours: number; rounds: number };
  ship: { mode: ShipMode; autoMerge: boolean };
  features: Feature[];
}

export const DEFAULT_RISK_PATHS = [
  '**/migrations/**', '**/migrate/**', '**/*.sql', '**/auth/**', '**/security/**', '**/payment*/**', '**/billing/**', '**/infra/**',
  '**/terraform/**', '**/*.tf', '.github/workflows/**', '**/Dockerfile', '**/docker-compose*.yml', '**/k8s/**', '**/helm/**', '**/.env*',
  '**/secrets/**', '**/schema.prisma', '**/openapi*.yaml', '**/openapi*.yml', '**/openapi*.json',
];
export const DEFAULT_RISK_KEYWORDS = [
  'migrat', 'drop table', 'delete', 'auth', 'password', 'payment', 'billing', 'schema', 'deploy', 'secret', 'credential', 'permission',
  'production', 'public api', 'breaking',
];

export const DEFAULT_CONFIG: Config = {
  check: null,
  risk: { paths: DEFAULT_RISK_PATHS, keywords: DEFAULT_RISK_KEYWORDS },
  budget: { hours: 4, rounds: 15 },
  ship: { mode: 'none', autoMerge: false },
  features: [],
};

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isText = (value: unknown, max = MAX_TEXT): value is string => typeof value === 'string' && value.trim() !== '' && value.length <= max;
const isStrings = (value: unknown, max = MAX_GLOBS): value is string[] => Array.isArray(value) && value.length <= max && value.every((item) => isText(item));
const isCount = (value: unknown, max: number): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= max;

/** Effective config: defaults overlaid with a parsed file. Every problem is listed; a field with a problem keeps its default. */
export function parseConfig(raw: unknown): { config: Config; errors: string[] } {
  const errors: string[] = [];
  const config: Config = structuredClone(DEFAULT_CONFIG);
  if (raw === null || raw === undefined) return { config, errors };
  if (!isObject(raw)) return { config, errors: ['config must be a JSON object'] };
  if ('check' in raw) {
    if (raw.check === null || isText(raw.check, MAX_PROOF)) config.check = raw.check;
    else errors.push('check must be a command string or null');
  }
  if ('risk' in raw) {
    const risk = raw.risk;
    if (!isObject(risk)) errors.push('risk must be an object');
    else {
      if ('paths' in risk) {
        if (isStrings(risk.paths)) config.risk.paths = risk.paths;
        else errors.push('risk.paths must be an array of globs');
      }
      if ('keywords' in risk) {
        if (isStrings(risk.keywords)) config.risk.keywords = risk.keywords.map((word) => word.toLowerCase());
        else errors.push('risk.keywords must be an array of words');
      }
    }
  }
  if ('budget' in raw) {
    const budget = raw.budget;
    if (!isObject(budget)) errors.push('budget must be an object');
    else {
      if ('hours' in budget) {
        if (isCount(budget.hours, 72)) config.budget.hours = budget.hours;
        else errors.push('budget.hours must be an integer from 1 to 72');
      }
      if ('rounds' in budget) {
        if (isCount(budget.rounds, 100)) config.budget.rounds = budget.rounds;
        else errors.push('budget.rounds must be an integer from 1 to 100');
      }
    }
  }
  if ('ship' in raw) {
    const ship = raw.ship;
    if (!isObject(ship)) errors.push('ship must be an object');
    else {
      if ('mode' in ship) {
        if ((SHIP_MODES as readonly unknown[]).includes(ship.mode)) config.ship.mode = ship.mode as ShipMode;
        else errors.push(`ship.mode must be one of ${SHIP_MODES.join(', ')}`);
      }
      if ('autoMerge' in ship) {
        if (typeof ship.autoMerge === 'boolean') config.ship.autoMerge = ship.autoMerge;
        else errors.push('ship.autoMerge must be true or false');
      }
    }
  }
  if ('features' in raw) {
    const features = raw.features;
    const valid = Array.isArray(features) && features.length <= MAX_GLOBS && features.every((f) => isObject(f) && isFeatureName(f.name) && isStrings(f.paths) && (f.paths as string[]).length > 0 && isText(f.e2e, MAX_PROOF));
    if (valid) config.features = (features as Feature[]).map((f) => ({ name: f.name, paths: f.paths, e2e: f.e2e }));
    else errors.push('features must be an array of {name, paths: [globs], e2e: command}');
  }
  return { config, errors };
}

export const isFeatureName = (value: unknown): value is string => typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,47}$/.test(value);
export const isCriterionId = (value: unknown): value is string => typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,47}(?::[a-z0-9][a-z0-9_-]{0,47})?$/.test(value);

const matcher = (globs: string[]): ((path: string) => boolean) => {
  const res = globs.map(globToRegExp);
  return (path) => res.some((re) => re.test(path));
};

export interface Risk {
  level: 'low' | 'risky';
  reasons: string[];
}

/** Deterministic floor (task keywords, risky paths) plus reasons the agent raised; the agent can only add reasons, never remove them. */
export function classifyRisk(task: string, paths: string[], config: Config, raised: string[]): Risk {
  const lower = task.toLowerCase();
  const reasons = config.risk.keywords.filter((word) => lower.includes(word)).map((word) => `task mentions "${word}"`);
  const risky = matcher(config.risk.paths);
  for (const path of paths) if (risky(path)) reasons.push(`touches ${path}`);
  for (const reason of raised) reasons.push(`agent: ${reason}`);
  return { level: reasons.length > 0 ? 'risky' : 'low', reasons };
}

export interface Criterion {
  id: string;
  text: string;
  kind: Kind;
  /** Shell command run by `goal.ts prove`; null for `integrity`, whose proof is the bundled integrity check. */
  proof: string | null;
  /** Risky globs this criterion is allowed to touch (the tripwire ignores them). */
  covers: string[];
  added: string;
}

export interface Criteria {
  version: 1;
  task: string;
  created: string;
  risk: Risk;
  /** A human confirmed the criteria (needed to begin a risky goal). */
  confirmed: boolean;
  /** Risky paths a human accepted after the tripwire fired. */
  accepted: string[];
  /** Run journal id, set by `begin`; null while the criteria are a draft. */
  run: string | null;
  begun: string | null;
  criteria: Criterion[];
}

export function initCriteria(task: string, config: Config, risk: Risk, now: Date): Criteria {
  if (config.check === null) throw new Error('no check command: set it with goal.ts config --set \'{"check":"<full local check>"}\'');
  const at = now.toISOString();
  return {
    version: 1,
    task,
    created: at,
    risk,
    confirmed: false,
    accepted: [],
    run: null,
    begun: null,
    criteria: [
      { id: 'suite', text: 'The repo\'s full local check passes at the final HEAD', kind: 'suite', proof: config.check, covers: [], added: at },
      { id: 'integrity', text: 'No test was deleted, skipped, weakened or suppressed', kind: 'integrity', proof: null, covers: [], added: at },
    ],
  };
}

export interface NewCriterion {
  id: string;
  text: string;
  kind: Kind;
  proof: string;
  covers: string[];
}

/** Criteria are add-only: an existing id is never replaced, and `suite`/`integrity` are init's alone. */
export function addCriterion(criteria: Criteria, item: NewCriterion, now: Date): Criteria {
  if (!isCriterionId(item.id)) throw new Error(`bad criterion id: ${JSON.stringify(item.id)} (lowercase letters, digits, - and _, optional one ":" part)`);
  if (!ADDABLE.includes(item.kind)) throw new Error(`kind must be one of ${ADDABLE.join(', ')}`);
  if (item.kind === 'e2e' && !item.id.startsWith('e2e:')) throw new Error('an e2e criterion id starts with "e2e:"');
  if (item.kind !== 'e2e' && item.id.startsWith('e2e:')) throw new Error('ids starting with "e2e:" are for kind e2e');
  if (!isText(item.text)) throw new Error(`text must be 1 to ${MAX_TEXT} characters`);
  if (!isText(item.proof, MAX_PROOF)) throw new Error(`proof must be a command of 1 to ${MAX_PROOF} characters`);
  if (!isStrings(item.covers)) throw new Error('covers must be globs');
  // Covers pre-authorise risky paths, so a human must see them: only before begin, and they make the goal risky (see coversRisk).
  if (item.covers.length > 0 && criteria.begun !== null) throw new Error('covers can only be set before begin; park the risky path for a human instead');
  if (criteria.criteria.some((c) => c.id === item.id)) throw new Error(`criterion ${item.id} exists; criteria are add-only, add a new id instead`);
  if (criteria.criteria.length >= MAX_CRITERIA) throw new Error(`at most ${MAX_CRITERIA} criteria`);
  // Before begin a confirmation covers the list as it was shown: any addition needs a fresh one.
  const confirmed = criteria.begun === null ? false : criteria.confirmed;
  return { ...criteria, confirmed, criteria: [...criteria.criteria, { ...item, added: now.toISOString() }] };
}

/** Risk at begin: the init risk plus one reason per criterion that pre-authorises risky paths. */
export function riskAtBegin(criteria: Criteria): Risk {
  const reasons = [...criteria.risk.reasons];
  for (const c of criteria.criteria) if (c.covers.length > 0) reasons.push(`criterion ${c.id} covers ${c.covers.join(', ')}`);
  return { level: reasons.length > 0 ? 'risky' : 'low', reasons };
}

const isRisk = (value: unknown): value is Risk => isObject(value) && (value.level === 'low' || value.level === 'risky') && Array.isArray(value.reasons) && value.reasons.every((r) => typeof r === 'string');
const isCriterion = (value: unknown): value is Criterion =>
  isObject(value) && isCriterionId(value.id) && typeof value.text === 'string' && (KINDS as readonly unknown[]).includes(value.kind) && (value.proof === null || typeof value.proof === 'string') && Array.isArray(value.covers) && value.covers.every((g) => typeof g === 'string') && typeof value.added === 'string';

/** A criteria file, or null when it is not one. Built-in criteria must be present exactly once with their kinds. */
export function parseCriteria(text: string): Criteria | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObject(raw) || raw.version !== 1 || typeof raw.task !== 'string' || typeof raw.created !== 'string' || !isRisk(raw.risk) || typeof raw.confirmed !== 'boolean') return null;
  if (!Array.isArray(raw.accepted) || !raw.accepted.every((p) => typeof p === 'string')) return null;
  if (!(raw.run === null || typeof raw.run === 'string') || !(raw.begun === null || typeof raw.begun === 'string')) return null;
  if (!Array.isArray(raw.criteria) || !raw.criteria.every(isCriterion)) return null;
  const list = raw.criteria as Criterion[];
  const ids = new Set(list.map((c) => c.id));
  if (ids.size !== list.length) return null;
  for (const kind of ['suite', 'integrity'] as const) if (list.filter((c) => c.kind === kind).length !== 1) return null;
  return raw as unknown as Criteria;
}

export interface Evidence {
  id: string;
  command: string;
  exit: number;
  passed: boolean;
  /** Last lines of output, redacted. */
  tail: string;
  /** sha256 of the full output. */
  hash: string;
  head: string;
  /** The tree had uncommitted changes when the proof ran: the evidence is bound to no commit. */
  dirty: boolean;
  at: string;
  ms: number;
  log: string;
  /** A failing suite was rerun once and this is the rerun's result. */
  rerun: boolean;
}

export interface EvidenceFile {
  version: 1;
  records: Record<string, Evidence>;
}

const isEvidence = (value: unknown): value is Evidence =>
  isObject(value) && typeof value.id === 'string' && typeof value.command === 'string' && typeof value.exit === 'number' && typeof value.passed === 'boolean' && typeof value.tail === 'string' && typeof value.hash === 'string' && typeof value.head === 'string' && typeof value.dirty === 'boolean' && typeof value.at === 'string' && typeof value.ms === 'number' && typeof value.log === 'string' && typeof value.rerun === 'boolean';

/** Evidence on disk, or null when the file is not one (callers treat that as an error, never as "no evidence"). */
export function parseEvidence(text: string): EvidenceFile | null {
  try {
    const raw = JSON.parse(text) as unknown;
    if (!isObject(raw) || raw.version !== 1 || !isObject(raw.records)) return null;
    for (const [id, item] of Object.entries(raw.records)) if (!isEvidence(item) || item.id !== id) return null;
    return raw as unknown as EvidenceFile;
  } catch {
    return null;
  }
}

export const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/** The last `lines` non-empty lines of output, redacted. */
export function tailOf(output: string, lines = TAIL_LINES): string {
  const kept = output.split(/\r?\n/).filter((line) => line.trim() !== '');
  return redactText(kept.slice(-lines).join('\n'));
}

export function makeEvidence(id: string, command: string, exit: number, output: string, head: string, dirty: boolean, at: Date, ms: number, log: string, rerun: boolean): Evidence {
  return { id, command, exit, passed: exit === 0, tail: tailOf(output), hash: sha256(output), head, dirty, at: at.toISOString(), ms, log, rerun };
}

export type ItemStatus = 'proven' | 'failing' | 'stale' | 'unproven' | 'exhausted';

export interface Item {
  id: string;
  kind: Kind;
  status: ItemStatus;
  detail: string;
}

export interface Verdict {
  state: 'done' | 'open' | 'halted';
  /** First report line: computed, never chosen by the agent. */
  headline: string;
  items: Item[];
  /** Features whose paths the change touches but that have no `e2e:<name>` criterion yet. */
  missing: Feature[];
  /** Risky paths the change touches that no criterion covers and no human accepted. */
  tripwire: string[];
  parked: Array<Record<string, unknown>>;
  dirty: boolean;
  budget: { hours: number; elapsedHours: number; rounds: number; usedRounds: number; exceeded: boolean };
  brake: boolean;
  needsConfirm: boolean;
  reasons: string[];
}

export interface VerdictInput {
  criteria: Criteria;
  evidence: EvidenceFile;
  head: string;
  dirty: boolean;
  /** Paths changed against the base (committed, uncommitted and untracked). */
  changed: string[];
  events: JournalEvent[];
  config: Config;
  now: Date;
}

const norm = (text: string): string => text.toLowerCase().replace(/\s+/g, ' ').trim();

/** Distinct hypotheses tried per criterion, from `attempt` events. */
export function attemptsOf(events: JournalEvent[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const event of events) {
    if (event.phase !== 'attempt') continue;
    const { criterion, hypothesis } = event.data;
    if (typeof criterion !== 'string' || typeof hypothesis !== 'string') continue;
    const list = out.get(criterion) ?? [];
    if (!list.includes(norm(hypothesis))) list.push(norm(hypothesis));
    out.set(criterion, list);
  }
  return out;
}

function itemOf(c: Criterion, evidence: EvidenceFile, head: string, tried: number): Item {
  const e = evidence.records[c.id];
  if (e !== undefined && e.passed && e.head === head && !e.dirty) return { id: c.id, kind: c.kind, status: 'proven', detail: `exit 0 at ${head.slice(0, 12)}${e.rerun ? ' (after one rerun)' : ''}` };
  if (tried >= ATTEMPT_LIMIT) return { id: c.id, kind: c.kind, status: 'exhausted', detail: `${tried} distinct hypotheses failed: parked for a human` };
  if (e === undefined) return { id: c.id, kind: c.kind, status: 'unproven', detail: 'never proven' };
  if (e.head !== head || e.dirty) return { id: c.id, kind: c.kind, status: 'stale', detail: e.dirty ? 'proven on uncommitted changes' : `proven at ${e.head.slice(0, 12)}, HEAD is ${head.slice(0, 12)}` };
  return { id: c.id, kind: c.kind, status: 'failing', detail: `exit ${e.exit}; log ${e.log}` };
}

/** The single done predicate (ADR 0016). `halted` means nothing is left that the agent may do alone: the run stops and reports NOT DONE. */
export function verdictOf(input: VerdictInput): Verdict {
  const { criteria, evidence, head, dirty, changed, events, config, now } = input;
  const tried = attemptsOf(events);
  const items = criteria.criteria.map((c) => itemOf(c, evidence, head, (tried.get(c.id) ?? []).length));
  const ids = new Set(criteria.criteria.map((c) => c.id));
  const missing = config.features.filter((f) => !ids.has(`e2e:${f.name}`) && changed.some(matcher(f.paths)));
  const risky = matcher(config.risk.paths);
  // covers are globs a human saw before begin; accepted are exact paths a human confirmed later (literal match: a path holding * is not a glob).
  const coveredGlob = matcher(criteria.criteria.flatMap((c) => c.covers));
  const accepted = new Set(criteria.accepted);
  const covered = (p: string): boolean => accepted.has(p) || coveredGlob(p);
  const tripwire = changed.filter((p) => risky(p) && !covered(p));
  const parked = events.filter((e) => e.phase === 'park').map((e) => ({ ts: e.ts, ...e.data }));
  const progress = progressOf(events);
  const startTs = criteria.begun === null ? now.getTime() : Date.parse(criteria.begun);
  const elapsedHours = Math.max(0, (now.getTime() - startTs) / 3_600_000);
  const usedRounds = progress.rounds.length;
  const exceeded = elapsedHours > config.budget.hours || usedRounds > config.budget.rounds;
  const needsConfirm = criteria.risk.level === 'risky' && !criteria.confirmed;
  const count = (status: ItemStatus): number => items.filter((i) => i.status === status).length;
  const actionable = count('failing') + count('stale') + count('unproven') + missing.length + (dirty ? 1 : 0);
  const humanNeeds = parked.length + count('exhausted') + tripwire.length + (needsConfirm ? 1 : 0);
  const reasons: string[] = [];
  for (const item of items) if (item.status !== 'proven') reasons.push(`${item.id}: ${item.status} (${item.detail})`);
  for (const f of missing) reasons.push(`e2e:${f.name}: missing (the change touches this feature)`);
  for (const p of tripwire) reasons.push(`tripwire: ${p} is risky and no criterion covers it`);
  if (dirty) reasons.push('uncommitted changes: commit, then prove again at the new HEAD');
  if (needsConfirm) reasons.push('risky goal: a human must confirm the criteria');
  if (exceeded) reasons.push(`budget exceeded (${elapsedHours.toFixed(1)} of ${config.budget.hours} h, ${usedRounds} of ${config.budget.rounds} rounds)`);
  if (progress.stop) reasons.push(progress.reason);
  let state: Verdict['state'];
  if (actionable === 0 && humanNeeds === 0) state = 'done';
  else if (exceeded || progress.stop || actionable === 0) state = 'halted';
  else state = 'open';
  const notProven = items.length - count('proven') + missing.length;
  const headline = state === 'done' ? 'DONE' : `NOT DONE (${parked.length + count('exhausted') + tripwire.length + (needsConfirm ? 1 : 0)} parked, ${notProven} failing)`;
  return { state, headline, items, missing, tripwire, parked, dirty, budget: { hours: config.budget.hours, elapsedHours: Math.round(elapsedHours * 10) / 10, rounds: config.budget.rounds, usedRounds, exceeded }, brake: progress.stop, needsConfirm, reasons };
}

const cell = (text: string): string => text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

/** The generated report (decision 13). The agent may add at most five lines below it, never edit it. */
export function reportOf(verdict: Verdict, criteria: Criteria, evidence: EvidenceFile, events: JournalEvent[], resume: string): string {
  const lines = [verdict.headline, '', `Task: ${cell(criteria.task)}`, `Risk: ${criteria.risk.level}${criteria.risk.reasons.length > 0 ? ` (${cell(criteria.risk.reasons.join('; '))})` : ''}`, ''];
  lines.push('| Criterion | Status | Proof | Exit | HEAD | Log |', '|---|---|---|---|---|---|');
  for (const item of verdict.items) {
    const c = criteria.criteria.find((x) => x.id === item.id) as Criterion;
    const e = evidence.records[item.id];
    lines.push(`| ${item.id} | ${item.status} | \`${cell(c.proof ?? 'integrity.ts')}\` | ${e === undefined ? '-' : e.exit} | ${e === undefined ? '-' : e.head.slice(0, 12)} | ${e === undefined ? '-' : cell(e.log)} |`);
  }
  for (const f of verdict.missing) lines.push(`| e2e:${f.name} | missing | \`${cell(f.e2e)}\` | - | - | - |`);
  const assumptions = events.filter((e) => e.phase === 'assume');
  lines.push('', `Assumptions (${assumptions.length}):`);
  for (const a of assumptions) lines.push(`- ${cell(String(a.data.question))} -> ${cell(String(a.data.choice))} (undo: ${cell(String(a.data.undo))})`);
  const needs = [...verdict.parked.map((p) => cell(String(p.need ?? JSON.stringify({ ...p, ts: undefined })))), ...verdict.items.filter((i) => i.status === 'exhausted').map((i) => `${i.id}: ${i.detail}`), ...verdict.tripwire.map((p) => `confirm risky path ${p}`), ...(verdict.needsConfirm ? ['confirm the criteria of this risky goal'] : [])];
  lines.push('', `Needs a human (${needs.length}):`);
  for (const need of needs) lines.push(`- ${need}`);
  const tried = attemptsOf(events);
  lines.push('', `Attempts: ${[...tried].map(([id, list]) => `${id} ${list.length}`).join(', ') || 'none'}`);
  lines.push(`Budget: ${verdict.budget.elapsedHours} of ${verdict.budget.hours} h, ${verdict.budget.usedRounds} of ${verdict.budget.rounds} rounds${verdict.budget.exceeded ? ' (exceeded)' : ''}${verdict.brake ? '; stagnation brake fired' : ''}`);
  if (verdict.state !== 'done') lines.push('', 'Open:', ...verdict.reasons.map((r) => `- ${cell(r)}`), '', `Resume: ${resume}`);
  return `${lines.join('\n')}\n`;
}

/** Why an assumption must be parked instead of taken, or null. Irreversible, risky-path and public-contract choices are a human's. */
export function assumptionBlocker(data: Record<string, unknown>, config: Config): string | null {
  if (data.reversible === false) return 'irreversible';
  if (data.public === true) return 'changes a public contract';
  const risky = matcher(config.risk.paths);
  const hit = (data.touches as string[]).find((p) => risky(p));
  return hit === undefined ? null : `touches risky path ${hit}`;
}

/** Shape problems of an `assume` event (decision 5), or null. */
export function assumeProblem(data: Record<string, unknown>): string | null {
  if (!isText(data.question)) return 'assume needs "question"';
  if (!isStrings(data.looked_up, 50) || data.looked_up.length === 0) return 'assume needs "looked_up": the sources checked first (non-empty array)';
  if (typeof data.asked_subagent !== 'boolean') return 'assume needs "asked_subagent": true or false';
  if (!isText(data.choice)) return 'assume needs "choice"';
  if (!isStrings(data.alternatives, 20) || data.alternatives.length === 0) return 'assume needs "alternatives" (non-empty array)';
  if (typeof data.reversible !== 'boolean') return 'assume needs "reversible": true or false';
  if (!isText(data.undo)) return 'assume needs "undo": how to reverse the choice';
  if (!Array.isArray(data.touches) || !data.touches.every((p) => typeof p === 'string')) return 'assume needs "touches": the paths it affects (array, may be empty)';
  return null;
}

/** Shape problems of an `attempt` event (decision 9), or null. A hypothesis already tried for the criterion is rejected. */
export function attemptProblem(data: Record<string, unknown>, events: JournalEvent[], ids: string[]): string | null {
  if (!isCriterionId(data.criterion) || !ids.includes(data.criterion)) return `attempt needs "criterion": one of ${ids.join(', ')}`;
  if (!isText(data.hypothesis)) return 'attempt needs "hypothesis"';
  if (!isText(data.change)) return 'attempt needs "change": what you will change to test it';
  if ((attemptsOf(events).get(data.criterion) ?? []).includes(norm(data.hypothesis))) return `hypothesis already tried for ${data.criterion}: try a different one`;
  return null;
}
