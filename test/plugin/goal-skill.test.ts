import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { lintSkill } from '../../scripts/lint-skills.ts';

const plugin = join(import.meta.dirname, '../../plugins/h7');
const skillDir = join(plugin, 'skills/goal');
const skill = readFileSync(join(skillDir, 'SKILL.md'), 'utf8').replace(/\r/g, '');

describe('goal skill', () => {
  it('passes the skill linter and stays small (it sequences scripts, it does not restate them)', () => {
    assert.deepEqual(lintSkill(skillDir, plugin), []);
    assert.ok(skill.split('\n').length <= 120);
  });

  it('replaces /h7:work', () => {
    assert.ok(!existsSync(join(plugin, 'skills/work')));
    assert.match(skill, /Replaces \/h7:work/);
  });

  it('registers the goal gate in its own frontmatter, in exec form, never globally', () => {
    assert.match(skill, /hooks:\n {2}Stop:\n {4}- hooks:\n {8}- type: command\n {10}command: node\n {10}args: \["\$\{CLAUDE_PLUGIN_ROOT\}\/scripts\/goal-gate.ts"\]/);
    assert.ok(!readFileSync(join(plugin, 'hooks/hooks.json'), 'utf8').includes('goal-gate'));
  });

  it('uses scripts and phase skills that exist', () => {
    for (const m of skill.matchAll(/\$\{CLAUDE_PLUGIN_ROOT\}\/((?:scripts|skills)\/[\w./-]+)/g)) assert.ok(existsSync(join(plugin, m[1] as string)), m[1]);
  });

  it('names every goal.ts command it relies on, and each exists in the CLI usage', () => {
    const usage = readFileSync(join(plugin, 'scripts/goal.ts'), 'utf8');
    for (const cmd of ['init', 'add', 'begin', 'prove', 'done', 'report', 'show', 'assume', 'attempt', 'config', 'confirm']) {
      assert.ok(skill.includes(`G ${cmd}`) || skill.includes(`goal.ts" ${cmd}`), cmd);
      assert.ok(usage.includes(`goal.ts ${cmd}`) || usage.includes(`| ${cmd}`), cmd);
    }
  });

  it('keeps the governance rules of the autonomous prompt', () => {
    for (const phrase of [
      'Done is `G done` exiting 0', 'Never weaken a test', 'Fix root causes', 'Never edit `.h7/goal/`', 'ask the user nothing', 'park', 'Work reversibly', 'Never merge a risky goal',
      'failing test first', 'model: "opus"', 'at most 15 lines', '3 distinct failing hypotheses', 'committed e2e command', 'never a manual observation', 'NOT DONE', 'at most 5 lines',
      '! node "${CLAUDE_PLUGIN_ROOT}/scripts/goal.ts" confirm', 'gh pr create --draft', '`none` (default)', 'stale',
    ]) {
      assert.ok(skill.includes(phrase), phrase);
    }
  });

  it('ship reads the goal config for goal runs and drafts risky ones', () => {
    const ship = readFileSync(join(plugin, 'skills/ship/SKILL.md'), 'utf8');
    for (const phrase of ['Read from `/h7:goal`', '`ship.autoMerge`', 'gh pr create --draft', 'never merged']) assert.ok(ship.includes(phrase), phrase);
  });
});
