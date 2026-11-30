import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import fc from 'fast-check';
import {
  ADDABLE, addCriterion, DEFAULT_RISK_PATHS, assumeProblem, assumptionBlocker, ATTEMPT_LIMIT, attemptProblem, attemptsOf, classifyRisk, DEFAULT_CONFIG, initCriteria, isCriterionId,
  isFeatureName, makeEvidence, MAX_CRITERIA, parseConfig, parseCriteria, parseEvidence, reportOf, riskAtBegin, sha256, tailOf, verdictOf,
  type Config, type Criteria, type EvidenceFile, type VerdictInput,
} from '../../plugins/h7/scripts/goal-core.ts';
import type { JournalEvent } from '../../plugins/h7/scripts/run-journal-core.ts';
import { runs } from '../../scripts/test/helpers.ts';

const NOW = new Date('2026-11-30T10:00:00.000Z');
const HEAD = 'a'.repeat(40);
const config = (patch: Partial<Config> = {}): Config => ({ ...structuredClone(DEFAULT_CONFIG), check: 'npm run check', ...patch });
const low = { level: 'low' as const, reasons: [] };

function goal(extra: Array<{ id: string; kind?: 'check' | 'e2e'; covers?: string[] }> = [{ id: 'hello' }], begun: string | null = NOW.toISOString()): Criteria {
  let c = initCriteria('add hello', config(), low, NOW);
  for (const item of extra) c = addCriterion(c, { id: item.id, text: 't', kind: item.kind ?? 'check', proof: 'node x.js', covers: item.covers ?? [] }, NOW);
  return { ...c, run: begun === null ? null : 'run-1', begun };
}

function proven(ids: string[], patch: Partial<EvidenceFile['records'][string]> = {}): EvidenceFile {
  return { version: 1, records: Object.fromEntries(ids.map((id) => [id, { ...makeEvidence(id, 'cmd', 0, 'ok', HEAD, false, NOW, 5, `/logs/${id}.log`, false), ...patch }])) };
}

const ev = (phase: JournalEvent['phase'], data: Record<string, unknown>, ts = NOW.toISOString()): JournalEvent => ({ ts, phase, data });

function input(patch: Partial<VerdictInput> = {}): VerdictInput {
  return { criteria: goal(), evidence: proven(['suite', 'integrity', 'hello']), head: HEAD, dirty: false, changed: [], events: [], config: config(), now: NOW, ...patch };
}

describe('goal config', () => {
  it('defaults when nothing is configured', () => {
    assert.deepEqual(parseConfig(null), { config: DEFAULT_CONFIG, errors: [] });
    assert.deepEqual(parseConfig(undefined).errors, []);
    assert.deepEqual(parseConfig('x').errors, ['config must be a JSON object']);
    assert.deepEqual(parseConfig([]).errors, ['config must be a JSON object']);
  });

  it('takes every valid field', () => {
    const raw = { check: 'make check', risk: { paths: ['db/**'], keywords: ['Money'] }, budget: { hours: 2, rounds: 7 }, ship: { mode: 'pr', autoMerge: true }, features: [{ name: 'login', paths: ['src/login/**'], e2e: 'npm run e2e -- login' }] };
    const { config: c, errors } = parseConfig(raw);
    assert.deepEqual(errors, []);
    assert.deepEqual(c, { check: 'make check', risk: { paths: ['db/**'], keywords: ['money'] }, budget: { hours: 2, rounds: 7 }, ship: { mode: 'pr', autoMerge: true }, features: raw.features });
    assert.equal(parseConfig({ check: null }).config.check, null);
    assert.deepEqual(parseConfig({ risk: {}, budget: {}, ship: {} }).errors, []);
  });

  it('lists every bad field and keeps its default', () => {
    const { config: c, errors } = parseConfig({ check: '', risk: { paths: [1], keywords: 'x' }, budget: { hours: 0, rounds: 101 }, ship: { mode: 'yolo', autoMerge: 'yes' }, features: [{ name: 'Bad Name', paths: ['a'], e2e: 'x' }] });
    assert.deepEqual(errors, [
      'check must be a command string or null', 'risk.paths must be an array of globs', 'risk.keywords must be an array of words', 'budget.hours must be an integer from 1 to 72',
      'budget.rounds must be an integer from 1 to 100', 'ship.mode must be one of pr, push, none', 'ship.autoMerge must be true or false', 'features must be an array of {name, paths: [globs], e2e: command}',
    ]);
    assert.deepEqual(c, DEFAULT_CONFIG);
    assert.deepEqual(parseConfig({ risk: 1, budget: [], ship: null }).errors, ['risk must be an object', 'budget must be an object', 'ship must be an object']);
    assert.equal(parseConfig({ budget: { hours: 72, rounds: 100 } }).errors.length, 0);
    assert.equal(parseConfig({ budget: { hours: 73 } }).errors.length, 1);
    assert.equal(parseConfig({ budget: { hours: 1.5 } }).errors.length, 1);
    assert.equal(parseConfig({ features: [{ name: 'a', paths: [], e2e: 'x' }] }).errors.length, 1);
    assert.equal(parseConfig({ features: 'x' }).errors.length, 1);
    assert.equal(parseConfig({ features: [1] }).errors.length, 1);
    assert.equal(parseConfig({ features: [{ name: 'a', paths: ['p'], e2e: '' }] }).errors.length, 1);
    assert.equal(parseConfig({ check: 'x'.repeat(2001) }).errors.length, 1);
    assert.equal(parseConfig({ risk: { paths: Array(101).fill('a') } }).errors.length, 1);
  });

  it('ids and feature names are single safe tokens', () => {
    for (const ok of ['a', 'e2e:login', 'x_1-2', 'a'.repeat(48)]) assert.ok(isCriterionId(ok), ok);
    for (const bad of ['', 'A', '-a', 'a:b:c', 'a b', 'a/b', 'a'.repeat(49), 'e2e:', 1]) assert.ok(!isCriterionId(bad), String(bad));
    assert.ok(isFeatureName('login-1'));
    for (const bad of ['', 'Login', 'a:b', 'a'.repeat(49), null]) assert.ok(!isFeatureName(bad));
  });
});

describe('goal risk', () => {
  it('is low with nothing to flag', () => assert.deepEqual(classifyRisk('add a button', ['src/ui/button.ts'], config(), []), low));

  it('flags task keywords, risky paths and agent reasons, in that order', () => {
    const risk = classifyRisk('Fix AUTH login', ['src/auth/login.ts', 'db/migrations/1.sql', 'src/ok.ts'], config(), ['touches billing math']);
    assert.equal(risk.level, 'risky');
    assert.deepEqual(risk.reasons, ['task mentions "auth"', 'touches src/auth/login.ts', 'touches db/migrations/1.sql', 'agent: touches billing math']);
  });

  it('the agent can only raise it', () => {
    fc.assert(fc.property(fc.string(), fc.array(fc.string({ minLength: 1 }), { minLength: 1 }), (task, raised) => classifyRisk(task, [], config(), raised).level === 'risky'), { numRuns: runs(100) });
  });

  it('covers make a goal risky at begin', () => {
    assert.deepEqual(riskAtBegin(goal()), low);
    const risky = riskAtBegin(goal([{ id: 'mig', covers: ['db/migrations/**'] }], null));
    assert.deepEqual(risky, { level: 'risky', reasons: ['criterion mig covers db/migrations/**'] });
  });
});

describe('goal criteria', () => {
  it('init builds suite and integrity, and needs a check command', () => {
    const c = initCriteria('t', config(), low, NOW);
    assert.deepEqual(c.criteria.map((x) => [x.id, x.kind, x.proof]), [['suite', 'suite', 'npm run check'], ['integrity', 'integrity', null]]);
    assert.equal(c.confirmed, false);
    assert.equal(c.run, null);
    assert.throws(() => initCriteria('t', config({ check: null }), low, NOW), /no check command/);
  });

  it('adds criteria and never replaces one', () => {
    const c = goal([{ id: 'hello' }, { id: 'e2e:login', kind: 'e2e' }], null);
    assert.deepEqual(c.criteria.map((x) => x.id), ['suite', 'integrity', 'hello', 'e2e:login']);
    const base = { text: 't', kind: 'check' as const, proof: 'p', covers: [] };
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ id: 'Bad' }, /bad criterion id/],
      [{ id: 'x', kind: 'suite' }, /kind must be one of check, e2e/],
      [{ id: 'x', kind: 'e2e' }, /starts with "e2e:"/],
      [{ id: 'e2e:x' }, /are for kind e2e/],
      [{ id: 'x', text: '' }, /text must be/],
      [{ id: 'x', proof: '' }, /proof must be/],
      [{ id: 'x', covers: [1] }, /covers must be globs/],
      [{ id: 'hello' }, /criteria are add-only/],
      [{ id: 'suite' }, /criteria are add-only/],
    ];
    for (const [patch, error] of cases) assert.throws(() => addCriterion(c, { ...base, ...patch } as never, NOW), error);
    assert.deepEqual(ADDABLE, ['check', 'e2e']);
  });

  it('caps the list', () => {
    let c = goal([], null);
    for (let i = c.criteria.length; i < MAX_CRITERIA; i += 1) c = addCriterion(c, { id: `c${i}`, text: 't', kind: 'check', proof: 'p', covers: [] }, NOW);
    assert.throws(() => addCriterion(c, { id: 'one-more', text: 't', kind: 'check', proof: 'p', covers: [] }, NOW), /at most 100/);
  });

  it('a draft addition drops the confirmation; covers only before begin', () => {
    const draft = { ...goal([], null), confirmed: true };
    assert.equal(addCriterion(draft, { id: 'x', text: 't', kind: 'check', proof: 'p', covers: ['db/**'] }, NOW).confirmed, false);
    const running = { ...goal(), confirmed: true };
    assert.equal(addCriterion(running, { id: 'x', text: 't', kind: 'check', proof: 'p', covers: [] }, NOW).confirmed, true);
    assert.throws(() => addCriterion(running, { id: 'y', text: 't', kind: 'check', proof: 'p', covers: ['db/**'] }, NOW), /covers can only be set before begin/);
  });

  it('add-only, every earlier criterion survives any sequence of additions unchanged', () => {
    fc.assert(
      fc.property(fc.array(fc.stringMatching(/^[a-z][a-z0-9]{0,6}$/), { maxLength: 15 }), (ids) => {
        let c = goal([], null);
        for (const id of ids) {
          const before = structuredClone(c.criteria);
          try {
            c = addCriterion(c, { id, text: 't', kind: 'check', proof: 'p', covers: [] }, NOW);
          } catch {
            // duplicates are refused; the list must be unchanged
          }
          assert.deepEqual(c.criteria.slice(0, before.length), before);
        }
      }),
      { numRuns: runs(100) },
    );
  });

  it('parses only well-formed criteria files', () => {
    const c = goal();
    assert.deepEqual(parseCriteria(JSON.stringify(c)), c);
    const bad: unknown[] = [
      'nope', null, { ...c, version: 2 }, { ...c, task: 1 }, { ...c, created: 1 }, { ...c, risk: { level: 'x', reasons: [] } }, { ...c, risk: { level: 'low', reasons: [1] } }, { ...c, risk: null },
      { ...c, confirmed: 'yes' }, { ...c, accepted: 'x' }, { ...c, accepted: [1] }, { ...c, run: 1 }, { ...c, begun: 1 }, { ...c, criteria: 'x' },
      { ...c, criteria: [...c.criteria, c.criteria[2]] }, { ...c, criteria: c.criteria.filter((x) => x.kind !== 'suite') }, { ...c, criteria: [...c.criteria, { ...c.criteria[1], id: 'integrity2' }] },
      { ...c, criteria: [{ ...c.criteria[0], kind: 'x' }] }, { ...c, criteria: [{ ...c.criteria[0], proof: 1 }] }, { ...c, criteria: [{ ...c.criteria[0], covers: [1] }] }, { ...c, criteria: [{ ...c.criteria[0], covers: 'x' }] },
      { ...c, criteria: [{ ...c.criteria[0], text: 1 }] }, { ...c, criteria: [{ ...c.criteria[0], added: 1 }] }, { ...c, criteria: [{ ...c.criteria[0], id: 'Bad' }] }, { ...c, criteria: [1] },
    ];
    for (const item of bad) assert.equal(parseCriteria(typeof item === 'string' ? item : JSON.stringify(item)), null, JSON.stringify(item).slice(0, 80));
  });
});

describe('goal evidence', () => {
  it('records the proof, binds it to HEAD and redacts the tail', () => {
    const e = makeEvidence('x', 'cmd', 1, `${'line\n'.repeat(30)}token ghp_${'a'.repeat(36)}\n`, HEAD, true, NOW, 7, '/l', true);
    assert.equal(e.passed, false);
    assert.equal(e.tail.split('\n').length, 20);
    assert.match(e.tail, /\[REDACTED\]/);
    assert.equal(e.hash, sha256(`${'line\n'.repeat(30)}token ghp_${'a'.repeat(36)}\n`));
    assert.equal(e.at, NOW.toISOString());
    assert.deepEqual([e.dirty, e.rerun, e.ms, e.head], [true, true, 7, HEAD]);
    assert.equal(tailOf('a\n\n  \nb', 1), 'b');
    assert.equal(makeEvidence('x', 'c', 0, '', HEAD, false, NOW, 0, '', false).passed, true);
  });

  it('parses only well-formed evidence', () => {
    const e = proven(['suite']);
    assert.deepEqual(parseEvidence(JSON.stringify(e)), e);
    const record = e.records.suite as unknown as Record<string, unknown>;
    for (const key of Object.keys(record)) assert.equal(parseEvidence(JSON.stringify({ version: 1, records: { suite: { ...record, [key]: Symbol.name === key ? 1 : key === 'id' ? 'other' : undefined } } })), null, key);
    for (const bad of ['x', 'null', '{"version":2,"records":{}}', '{"version":1,"records":[]}', '{"version":1}']) assert.equal(parseEvidence(bad), null, bad);
  });
});

describe('goal verdict', () => {
  it('is DONE only when every criterion is proven at HEAD on a clean tree with nothing for a human', () => {
    const v = verdictOf(input());
    assert.equal(v.state, 'done');
    assert.equal(v.headline, 'DONE');
    assert.deepEqual(v.reasons, []);
    assert.deepEqual(v.items.map((i) => i.status), ['proven', 'proven', 'proven']);
    assert.match(v.items[0]?.detail as string, /^exit 0 at a{12}$/);
  });

  it('reports failing, stale, unproven and rerun evidence', () => {
    const evidence = proven(['suite', 'integrity']);
    evidence.records.suite = { ...(evidence.records.suite as EvidenceFile['records'][string]), passed: false, exit: 3 };
    evidence.records.integrity = { ...(evidence.records.integrity as EvidenceFile['records'][string]), head: 'b'.repeat(40) };
    const v = verdictOf(input({ evidence }));
    assert.equal(v.state, 'open');
    assert.deepEqual(v.items.map((i) => `${i.id}:${i.status}`), ['suite:failing', 'integrity:stale', 'hello:unproven']);
    assert.equal(v.headline, 'NOT DONE (0 parked, 3 failing)');
    assert.match(v.reasons[0] as string, /suite: failing \(exit 3; log \/logs\/suite.log\)/);
    assert.match(v.reasons[1] as string, /proven at b{12}, HEAD is a{12}/);
    const dirty = verdictOf(input({ evidence: proven(['suite', 'integrity', 'hello'], { dirty: true }) }));
    assert.match(dirty.reasons[0] as string, /proven on uncommitted changes/);
    const rerun = verdictOf(input({ evidence: proven(['suite', 'integrity', 'hello'], { rerun: true }) }));
    assert.match(rerun.items[0]?.detail as string, /after one rerun/);
  });

  it('an uncommitted tree is never done', () => {
    const v = verdictOf(input({ dirty: true }));
    assert.equal(v.state, 'open');
    assert.deepEqual(v.reasons, ['uncommitted changes: commit, then prove again at the new HEAD']);
  });

  it('three distinct failing hypotheses park a criterion; a proven one stays proven', () => {
    const events = ['a', 'b', 'B ', 'c'].map((h) => ev('attempt', { criterion: 'hello', hypothesis: h, change: 'x' }));
    const evidence = proven(['suite', 'integrity']);
    const v = verdictOf(input({ evidence, events }));
    assert.equal(v.items[2]?.status, 'exhausted');
    assert.equal(v.state, 'halted');
    assert.equal(v.headline, 'NOT DONE (1 parked, 1 failing)');
    assert.equal(verdictOf(input({ events })).items[2]?.status, 'proven');
    assert.equal(verdictOf(input({ evidence, events: events.slice(0, 2) })).items[2]?.status, 'unproven');
    assert.equal(ATTEMPT_LIMIT, 3);
  });

  it('features the change touches need an e2e criterion', () => {
    const cfg = config({ features: [{ name: 'login', paths: ['src/login/**'], e2e: 'npm run e2e' }, { name: 'cart', paths: ['src/cart/**'], e2e: 'x' }] });
    const v = verdictOf(input({ config: cfg, changed: ['src/login/form.ts'] }));
    assert.deepEqual(v.missing.map((f) => f.name), ['login']);
    assert.equal(v.state, 'open');
    assert.deepEqual(v.reasons, ['e2e:login: missing (the change touches this feature)']);
    const has = goal([{ id: 'hello' }, { id: 'e2e:login', kind: 'e2e' }]);
    assert.deepEqual(verdictOf(input({ criteria: has, config: cfg, changed: ['src/login/form.ts'], evidence: proven(['suite', 'integrity', 'hello', 'e2e:login']) })).missing, []);
  });

  it('risky paths nobody covered or accepted trip the wire and need a human', () => {
    const v = verdictOf(input({ changed: ['db/migrations/2.sql', 'src/a.ts'] }));
    assert.deepEqual(v.tripwire, ['db/migrations/2.sql']);
    assert.equal(v.state, 'halted');
    assert.equal(v.headline, 'NOT DONE (1 parked, 0 failing)');
    const covered = { ...goal([{ id: 'hello', covers: ['db/migrations/**'] }]), confirmed: true };
    assert.deepEqual(verdictOf(input({ criteria: covered, changed: ['db/migrations/2.sql'] })).tripwire, []);
    const accepted = { ...goal(), accepted: ['db/migrations/2.sql'] };
    assert.deepEqual(verdictOf(input({ criteria: accepted, changed: ['db/migrations/2.sql'] })).tripwire, []);
  });

  it('parked items, budget and the brake halt the run; open work keeps it open until the budget ends', () => {
    const parked = verdictOf(input({ events: [ev('park', { need: 'api key' })] }));
    assert.equal(parked.state, 'halted');
    assert.deepEqual(parked.parked, [{ ts: NOW.toISOString(), need: 'api key' }]);
    const openWithPark = verdictOf(input({ dirty: true, events: [ev('park', { need: 'x' })] }));
    assert.equal(openWithPark.state, 'open');
    const late = new Date(NOW.getTime() + 4 * 3_600_000 + 1);
    const timeUp = verdictOf(input({ dirty: true, now: late }));
    assert.equal(timeUp.state, 'halted');
    assert.ok(timeUp.budget.exceeded);
    assert.equal(timeUp.budget.elapsedHours, 4);
    assert.match(timeUp.reasons.at(-1) as string, /budget exceeded \(4\.0 of 4 h, 0 of 15 rounds\)/);
    assert.equal(verdictOf(input({ dirty: true, now: new Date(NOW.getTime() + 4 * 3_600_000) })).state, 'open');
    const loops = Array.from({ length: 16 }, (_, i) => ev('loop', { round: i + 1, failing: 0, unresolved: 0 }));
    assert.ok(verdictOf(input({ dirty: true, events: loops })).budget.exceeded);
    assert.ok(!verdictOf(input({ dirty: true, events: loops.slice(0, 15) })).budget.exceeded);
    const stuck = Array.from({ length: 5 }, (_, i) => ev('loop', { round: i + 1, failing: 2, unresolved: 0 }));
    const braked = verdictOf(input({ dirty: true, events: stuck }));
    assert.ok(braked.brake);
    assert.equal(braked.state, 'halted');
    const draft = verdictOf(input({ criteria: goal(undefined, null) }));
    assert.equal(draft.budget.elapsedHours, 0);
  });

  it('a risky goal nobody confirmed needs a human', () => {
    const risky = { ...goal(), risk: { level: 'risky' as const, reasons: ['x'] } };
    const v = verdictOf(input({ criteria: risky }));
    assert.ok(v.needsConfirm);
    assert.equal(v.state, 'halted');
    assert.deepEqual(v.reasons, ['risky goal: a human must confirm the criteria']);
    assert.equal(verdictOf(input({ criteria: { ...risky, confirmed: true } })).state, 'done');
  });

  it('done exactly when all criteria are proven and nothing needs a human (property)', () => {
    fc.assert(
      fc.property(fc.array(fc.boolean(), { minLength: 3, maxLength: 3 }), fc.boolean(), fc.boolean(), (provenMask, dirty, parked) => {
        const ids = ['suite', 'integrity', 'hello'].filter((_, i) => provenMask[i]);
        const v = verdictOf(input({ evidence: proven(ids), dirty, events: parked ? [ev('park', { need: 'x' })] : [] }));
        const expectDone = ids.length === 3 && !dirty && !parked;
        assert.equal(v.state === 'done', expectDone);
        assert.equal(v.headline === 'DONE', expectDone);
      }),
      { numRuns: runs(64) },
    );
  });
});

describe('goal report', () => {
  it('starts with the computed headline and lists evidence, assumptions, needs, attempts and budget', () => {
    const criteria = { ...goal(), risk: { level: 'risky' as const, reasons: ['task mentions "auth"'] }, confirmed: true, task: 'fix | auth' };
    const events = [
      ev('assume', { question: 'which | lib', choice: 'node:test', undo: 'switch back' }),
      ev('attempt', { criterion: 'hello', hypothesis: 'h1' }),
      ev('park', { need: 'api key' }),
      ev('park', { other: 1 }),
    ];
    const evidence = proven(['suite', 'integrity']);
    const v = verdictOf(input({ criteria, events, evidence, changed: ['db/migrations/x.sql'], config: config({ features: [{ name: 'login', paths: ['db/**'], e2e: 'e2e' }] }) }));
    const text = reportOf(v, criteria, evidence, events, '/h7:goal resume');
    const lines = text.split('\n');
    assert.equal(lines[0], v.headline);
    assert.match(text, /Task: fix \\\| auth/);
    assert.match(text, /Risk: risky \(task mentions "auth"\)/);
    assert.match(text, /\| suite \| proven \| `npm run check` \| 0 \| a{12} \| \/logs\/suite.log \|/);
    assert.match(text, /\| integrity \| proven \| `integrity.ts` \|/);
    assert.match(text, /\| hello \| unproven \| `node x.js` \| - \| - \| - \|/);
    assert.match(text, /\| e2e:login \| missing \| `e2e` \|/);
    assert.match(text, /Assumptions \(1\):\n- which \\\| lib -> node:test \(undo: switch back\)/);
    assert.match(text, /Needs a human \(3\):\n- api key\n- \{"other":1\}\n- confirm risky path db\/migrations\/x.sql/);
    assert.match(text, /Attempts: hello 1/);
    assert.match(text, /Budget: 0 of 4 h, 0 of 15 rounds\n/);
    assert.match(text, /Resume: \/h7:goal resume\n$/);
  });

  it('a done report has no open section; exhausted, unconfirmed, budget and brake show', () => {
    const v = verdictOf(input());
    const text = reportOf(v, goal(), proven(['suite', 'integrity', 'hello']), [], 'r');
    assert.ok(!text.includes('Open:'));
    assert.match(text, /Risk: low\n/);
    assert.match(text, /Attempts: none/);
    const risky = { ...goal(), risk: { level: 'risky' as const, reasons: [] } };
    const stuck = [...Array.from({ length: 5 }, (_, i) => ev('loop', { round: i + 1, failing: 1, unresolved: 0 })), ...['a', 'b', 'c'].map((h) => ev('attempt', { criterion: 'hello', hypothesis: h }))];
    const late = verdictOf(input({ criteria: risky, events: stuck, evidence: proven(['suite', 'integrity']), now: new Date(NOW.getTime() + 5 * 3_600_000) }));
    const t2 = reportOf(late, risky, proven(['suite', 'integrity']), stuck, 'r');
    assert.match(t2, /- hello: 3 distinct hypotheses failed/);
    assert.match(t2, /- confirm the criteria of this risky goal/);
    assert.match(t2, /\(exceeded\); stagnation brake fired/);
  });
});

describe('goal journal events', () => {
  const good = { question: 'q', looked_up: ['docs'], asked_subagent: true, choice: 'c', alternatives: ['d'], reversible: true, undo: 'u', touches: [] };

  it('assume needs the whole ladder on record', () => {
    assert.equal(assumeProblem(good), null);
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ question: '' }, /"question"/], [{ looked_up: [] }, /"looked_up"/], [{ looked_up: 'x' }, /"looked_up"/], [{ asked_subagent: 'no' }, /"asked_subagent"/],
      [{ choice: 1 }, /"choice"/], [{ alternatives: [] }, /"alternatives"/], [{ reversible: 1 }, /"reversible"/], [{ undo: '' }, /"undo"/], [{ touches: 'x' }, /"touches"/], [{ touches: [1] }, /"touches"/],
    ];
    for (const [patch, error] of cases) assert.match(assumeProblem({ ...good, ...patch }) as string, error);
  });

  it('irreversible, public-contract and risky-path choices are parked, not assumed', () => {
    assert.equal(assumptionBlocker(good, config()), null);
    assert.equal(assumptionBlocker({ ...good, reversible: false }, config()), 'irreversible');
    assert.equal(assumptionBlocker({ ...good, public: true }, config()), 'changes a public contract');
    assert.equal(assumptionBlocker({ ...good, touches: ['src/a.ts', 'src/auth/x.ts'] }, config()), 'touches risky path src/auth/x.ts');
  });

  it('attempts name a criterion, a new hypothesis and a change', () => {
    const ids = ['suite', 'hello'];
    const ok = { criterion: 'hello', hypothesis: 'race in setup', change: 'await init' };
    assert.equal(attemptProblem(ok, [], ids), null);
    assert.match(attemptProblem({ ...ok, criterion: 'nope' }, [], ids) as string, /one of suite, hello/);
    assert.match(attemptProblem({ ...ok, criterion: 1 }, [], ids) as string, /"criterion"/);
    assert.match(attemptProblem({ ...ok, hypothesis: '' }, [], ids) as string, /"hypothesis"/);
    assert.match(attemptProblem({ ...ok, change: '' }, [], ids) as string, /"change"/);
    assert.match(attemptProblem(ok, [ev('attempt', { criterion: 'hello', hypothesis: 'Race  in setup ' })], ids) as string, /already tried/);
    assert.equal(attemptProblem(ok, [ev('attempt', { criterion: 'suite', hypothesis: 'race in setup' })], ids), null);
  });

  it('attemptsOf ignores malformed events and other phases', () => {
    const map = attemptsOf([ev('attempt', { criterion: 1, hypothesis: 'x' }), ev('attempt', { criterion: 'a' }), ev('note', { criterion: 'a', hypothesis: 'x' }), ev('attempt', { criterion: 'a', hypothesis: 'X' })]);
    assert.deepEqual([...map], [['a', ['x']]]);
  });
});

describe('goal accepted paths', () => {
  it('match literally, never as globs', () => {
    const accepted = { ...goal(), accepted: ['db/migrations/*'] };
    assert.deepEqual(verdictOf(input({ criteria: accepted, changed: ['db/migrations/2.sql', 'db/migrations/*'] })).tripwire, ['db/migrations/2.sql']);
  });
});

describe('goal core, exactly', () => {
  it('default risk paths, ship and built-in criteria texts are exactly these', () => {
    assert.deepEqual(DEFAULT_RISK_PATHS, [
      '**/migrations/**', '**/migrate/**', '**/*.sql', '**/auth/**', '**/security/**', '**/payment*/**', '**/billing/**', '**/infra/**',
      '**/terraform/**', '**/*.tf', '.github/workflows/**', '**/Dockerfile', '**/docker-compose*.yml', '**/k8s/**', '**/helm/**', '**/.env*',
      '**/secrets/**', '**/schema.prisma', '**/openapi*.yaml', '**/openapi*.yml', '**/openapi*.json',
    ]);
    assert.deepEqual(DEFAULT_CONFIG.ship, { mode: 'none', autoMerge: false });
    assert.deepEqual(initCriteria('x', config(), low, NOW).criteria.map((c) => c.text), ["The repo's full local check passes at the final HEAD", 'No test was deleted, skipped, weakened or suppressed']);
  });

  it('text, glob-list and count limits are inclusive, blank text is not text', () => {
    assert.deepEqual(parseConfig({ check: '   ' }).errors, ['check must be a command string or null']);
    assert.deepEqual(parseConfig({ check: null }).errors, []);
    assert.deepEqual(parseConfig({ budget: { hours: 1, rounds: 1 } }).errors, []);
    const c = goal([], null);
    assert.equal(addCriterion(c, { id: 'x', text: 't'.repeat(500), kind: 'check', proof: 'p', covers: [] }, NOW).criteria.length, 3);
    assert.throws(() => addCriterion(c, { id: 'x', text: 't'.repeat(501), kind: 'check', proof: 'p', covers: [] }, NOW), /text must be/);
    assert.equal(addCriterion(c, { id: 'x', text: 't', kind: 'check', proof: 'p', covers: Array.from({ length: 100 }, (_, i) => `g${i}/**`) }, NOW).criteria.length, 3);
    const feature = (i: number) => ({ name: `f${i}`, paths: ['a/**'], e2e: 'e' });
    assert.deepEqual(parseConfig({ features: Array.from({ length: 100 }, (_, i) => feature(i)) }).errors, []);
    assert.equal(parseConfig({ features: Array.from({ length: 101 }, (_, i) => feature(i)) }).errors.length, 1);
    assert.equal(parseConfig({ features: [feature(0), { name: 'x' }] }).errors.length, 1);
  });

  it('names every covered glob in the begin risk', () => {
    assert.deepEqual(riskAtBegin(goal([{ id: 'db', covers: ['db/**', 'sql/**'] }], null)).reasons, ['criterion db covers db/**, sql/**']);
  });

  it('parseCriteria rejects any malformed criterion, and keeps accepted paths', () => {
    const base = goal();
    const good = base.criteria[2] as unknown as Record<string, unknown>;
    const withCriterion = (patch: Record<string, unknown> | number) => JSON.stringify({ ...base, criteria: [...base.criteria.slice(0, 2), typeof patch === 'number' ? patch : { ...good, ...patch }] });
    assert.notEqual(parseCriteria(withCriterion({})), null);
    for (const patch of [5, { id: 'Bad Id' }, { text: 1 }, { kind: 'x' }, { proof: 1 }, { covers: 'x' }, { covers: [1] }, { added: 1 }]) assert.equal(parseCriteria(withCriterion(patch)), null, JSON.stringify(patch));
    assert.equal(parseCriteria(withCriterion({ proof: null }))?.criteria[2]?.proof, null);
    assert.deepEqual(parseCriteria(JSON.stringify({ ...base, accepted: ['db/x.sql'] }))?.accepted, ['db/x.sql']);
  });

  it('parseEvidence rejects a non-object record or a non-string id', () => {
    const ok = proven(['suite']);
    assert.notEqual(parseEvidence(JSON.stringify(ok)), null);
    assert.equal(parseEvidence(JSON.stringify({ version: 1, records: { suite: 5 } })), null);
    assert.equal(parseEvidence(JSON.stringify({ version: 1, records: { suite: { ...ok.records.suite, id: 1 } } })), null);
  });

  it('the tail drops whitespace-only lines', () => {
    assert.equal(tailOf('a\n   \nb\n'), 'a\nb');
  });

  it('attempts: only attempt events, whitespace-normalized, each distinct once', () => {
    const tried = attemptsOf([ev('attempt', { criterion: 'c', hypothesis: 'a b' }), ev('attempt', { criterion: 'c', hypothesis: 'ab' }), ev('attempt', { criterion: 'c', hypothesis: ' A  B ' }), ev('park', { criterion: 'c', hypothesis: 'z' })]);
    assert.deepEqual([...tried], [['c', ['a b', 'ab']]]);
  });

  it('item details name what is wrong', () => {
    const other = 'b'.repeat(40);
    const v = verdictOf(input({ evidence: proven(['suite', 'integrity']), events: [] }));
    assert.equal(v.items[2]?.detail, 'never proven');
    const stale = verdictOf(input({ evidence: proven(['suite', 'integrity', 'hello'], { head: other }) }));
    assert.equal(stale.items[2]?.detail, `proven at ${'b'.repeat(12)}, HEAD is ${'a'.repeat(12)}`);
  });

  it('a feature counts as touched when any changed path is in it', () => {
    const v = verdictOf(input({ changed: ['src/login/a.ts', 'README.md'], config: config({ features: [{ name: 'login', paths: ['src/login/**'], e2e: 'e' }] }) }));
    assert.deepEqual(v.missing.map((f) => f.name), ['login']);
  });

  it('counts actionable and human work by adding every kind', () => {
    const feature = config({ features: [{ name: 'login', paths: ['src/**'], e2e: 'e' }] });
    const oneEach = verdictOf(input({ evidence: proven(['suite', 'integrity']), changed: ['src/a.ts'], config: feature }));
    assert.equal(oneEach.state, 'open');
    assert.equal(oneEach.headline, 'NOT DONE (0 parked, 2 failing)');
    const failingAndStale = proven(['suite', 'integrity', 'hello']);
    failingAndStale.records.suite = { ...(failingAndStale.records.suite as EvidenceFile['records'][string]), passed: false, exit: 1 };
    failingAndStale.records.hello = { ...(failingAndStale.records.hello as EvidenceFile['records'][string]), head: 'b'.repeat(40) };
    assert.equal(verdictOf(input({ evidence: failingAndStale })).state, 'open');
    const onlyFailing = proven(['suite', 'integrity', 'hello']);
    onlyFailing.records.hello = { ...(onlyFailing.records.hello as EvidenceFile['records'][string]), passed: false, exit: 1 };
    assert.equal(verdictOf(input({ evidence: onlyFailing })).state, 'open');
    const risky = { ...goal(), risk: { level: 'risky' as const, reasons: ['x'] } };
    const confirmAndTrip = verdictOf(input({ criteria: risky, changed: ['db/migrations/1.sql'] }));
    assert.equal(confirmAndTrip.state, 'halted');
    assert.equal(confirmAndTrip.headline, 'NOT DONE (2 parked, 0 failing)');
    assert.deepEqual(confirmAndTrip.reasons, ['tripwire: db/migrations/1.sql is risky and no criterion covers it', 'risky goal: a human must confirm the criteria']);
    const tries = ['a', 'b', 'c'].map((h) => ev('attempt', { criterion: 'hello', hypothesis: h }));
    const parkedAndExhausted = verdictOf(input({ evidence: proven(['suite', 'integrity']), events: [ev('park', { need: 'x' }), ...tries] }));
    assert.equal(parkedAndExhausted.state, 'halted');
    assert.equal(parkedAndExhausted.headline, 'NOT DONE (2 parked, 1 failing)');
  });

  it('the brake names its reason', () => {
    const stuck = Array.from({ length: 5 }, (_, i) => ev('loop', { round: i + 1, failing: 2, unresolved: 0 }));
    const v = verdictOf(input({ dirty: true, events: stuck }));
    assert.equal(v.reasons.length, 2);
    assert.match(v.reasons[1] as string, /round/);
  });

  it('the whole report, exactly', () => {
    let c = initCriteria('fix | auth\nnow', config(), { level: 'risky', reasons: ['r1', 'r|2'] }, NOW);
    c = addCriterion(c, { id: 'hello', text: 't', kind: 'check', proof: 'node x.js', covers: [] }, NOW);
    c = addCriterion(c, { id: 'bye', text: 't', kind: 'check', proof: 'node y.js', covers: [] }, NOW);
    c = { ...c, run: 'run-1', begun: NOW.toISOString(), confirmed: true };
    const evidence: EvidenceFile = { version: 1, records: { suite: makeEvidence('suite', 'cmd', 0, 'ok', HEAD, false, NOW, 5, '/logs/suite.log', false), integrity: makeEvidence('integrity', 'cmd', 1, 'no', HEAD, false, NOW, 5, '/logs/i.log', false) } };
    const events = [ev('attempt', { criterion: 'hello', hypothesis: 'h1' }), ev('attempt', { criterion: 'bye', hypothesis: 'h2' }), ev('attempt', { criterion: 'bye', hypothesis: 'h3' })];
    const v = verdictOf({ criteria: c, evidence, head: HEAD, dirty: false, changed: [], events, config: config(), now: NOW });
    assert.equal(
      reportOf(v, c, evidence, events, 'resume here'),
      'NOT DONE (0 parked, 3 failing)\n\nTask: fix \\| auth now\nRisk: risky (r1; r\\|2)\n\n| Criterion | Status | Proof | Exit | HEAD | Log |\n|---|---|---|---|---|---|\n' +
        '| suite | proven | `npm run check` | 0 | aaaaaaaaaaaa | /logs/suite.log |\n| integrity | failing | `integrity.ts` | 1 | aaaaaaaaaaaa | /logs/i.log |\n' +
        '| hello | unproven | `node x.js` | - | - | - |\n| bye | unproven | `node y.js` | - | - | - |\n\nAssumptions (0):\n\nNeeds a human (0):\n\nAttempts: hello 1, bye 2\n' +
        'Budget: 0 of 4 h, 0 of 15 rounds\n\nOpen:\n- integrity: failing (exit 1; log /logs/i.log)\n- hello: unproven (never proven)\n- bye: unproven (never proven)\n\nResume: resume here\n',
    );
  });
});
