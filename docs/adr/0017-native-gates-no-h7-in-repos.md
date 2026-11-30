# 0017. Governance lives in native repo tooling; nothing h7 in target repos
Status: accepted (2026-11-30), partly implemented. Supersedes 0004; makes workspace mode's "nothing written in the repo" the only mode.
Done: /h7:goal config and state are machine-local (`~/.h7/repos/`, git-excluded `.h7/` or the workspace state dir), the check command is derived from package.json or a Makefile, setup step 7b proposes the goal config, a GEMINI.md pointer, the CI check and MCP deny rules. Open: verify, ship, review and retro still read `docs/agents/verification.md` and `.claude/skills/verify-<app>/` when present; the integrity check is not yet vendored as a repo script for CI.
## Context
Engineers who clone the user's repos do not know h7 and may use any agent (Codex, Cursor, Copilot, Gemini CLI) or none. Committed h7 files (`docs/agents/verification.md`, `.claude/skills/verify-<app>/`, an `h7.json`) tie repos to a tool they do not have. Hooks are agent-specific; text standards (AGENTS.md, Agent Skills) and CI are not.
## Decision
`/h7:setup` writes governance into what every repo already has, with no h7 name:
- Rules and the definition of done: prose in `AGENTS.md`, plus one-line pointers `CLAUDE.md` (`@AGENTS.md`; Claude Code skips AGENTS.md when any CLAUDE.md exists) and `GEMINI.md` (Gemini CLI defaults to it). Agent hook semantics differ (Cursor ignores `ask`, Copilot cloud treats it as deny), so CI is the only uniform enforcer (research note, "Cross-agent portability").
- Commands: ordinary `package.json` / Makefile scripts (`check`, `test:e2e`).
- Thresholds: the tools' own configs (coverage, Stryker `break`, linters), so each tool fails by itself.
- Enforcement for everyone: CI workflow plus git hooks through the repo's existing hook tool (husky, lefthook, pre-commit).
- Checks with no native tool (test integrity): small dependency-free scripts committed as normal repo code.
h7's own config and state (risk globs, budgets, ship mode, feature map, criteria, evidence, journal) live on the user's machine (`~/.h7/repos/<repo>/`), derived from those files and never committed.
## Alternatives considered
- Committed `h7.json` (one clear file, but couples repos to h7).
- Purely personal h7 with no repo changes (only the user's runs are governed).
## Consequences
- Same gates for every person and agent; dropping h7 leaves the repo governed.
- h7 per-repo state is regenerable from repo files, so machines need no sync.
- `docs/agents/verification.md` and `.claude/skills/verify-<app>/` are retired; `/h7:setup`, `/h7:ship` and `doctor` move to the native files and the machine state dir.
- Committed `.claude/settings.json` marketplace settings (offering h7 to Claude Code teammates) are not written by default; only on explicit request per repo.
