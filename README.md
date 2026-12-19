# Research Orchestrator

**Evidence-grounded implementation research.** Give it a research brief (or a
goal sentence it drafts into one) — it searches GitHub, reads source at pinned
revisions, assesses every fact against every repository it read, keeps spending
its budget on unresolved questions, and writes planning artifacts
(`research.md`, `plan.md`, `evidence.json`, `implementation-checklist.md`) that
cite file and line. Runs as a CLI and as an MCP server, backed by owned GitHub
evidence adapters (`GitHubEvidenceProvider` / `GhGitHubEvidenceProvider`) and
optional DeepWiki enrichment.

> "Find examples of a Next.js + Convex app using email magic links, extract
> the implementation pattern, and produce a grounded plan."

Every run uses a validated v2 research brief and a
question-scoped claim ledger: a repository is *selected* only when the engine
supported at least one of its claims from source.

One run does the following (see `docs/01_architecture.md`):

1. Validate the brief (or draft one from a goal sentence) and resolve its budgets.
2. Compile one GitHub search per distinctive term, plus a combined search
   for each multi-signal fact.
3. Select candidate repositories fairly across questions and read their matched
   files at a pinned commit.
4. Assess every fact against every repository that was read (the claim ledger) and
   derive per-question coverage.
5. Reinvest unspent budget: read unopened hits and promote further hit repositories
   while required questions remain unresolved.
6. Optionally enrich with DeepWiki when available and fresh (MCP `explainRepoPattern`).
7. Write `research.md`, `plan.md`, `implementation-checklist.md` and `evidence.json`
   from one report model, and cache the run for `--resume`.

## Install

```bash
npm install -g research-orchestrator   # or: npx research-orchestrator
```

### Requirements

- **Node 24+** (enforced via `engines` and `.nvmrc`, with built-in `node:sqlite`)
- **GitHub authentication** (`gh auth login` or `GITHUB_TOKEN`/`GH_TOKEN`) plus network access for live `github` / `gh` modes; **no config, no network for `--mock`**
- Runtime deps built on `effect` (`effect/Schema`, `@effect/platform-node`) and `@modelcontextprotocol/sdk`

### Check live readiness

Run `bash scripts/doctor.sh` from a checkout, or `research-orchestrator doctor`
after installation. The checkout script also diagnoses missing Node, dependencies
or build output. Run it by absolute path from another project. Before starting
live research, read its `gh CLI`, `REST token`, and `quota:` lines. The quota
line shows remaining code-search and core requests and the search reset time
when available. Doctor warns when fewer than three code-search requests remain.
See [preflight](docs/RUNBOOK.md#preflight).

GitHub is the only live search provider. The default `github` mode uses an
authenticated `gh` CLI or a REST token. When neither route is ready, verify the
claims manually against authorized primary sources.

### Per-mode configuration

| Mode | Needs |
| --- | --- |
| `github` (default, live GitHub evidence) | `gh auth login` (uses `GhGitHubEvidenceProvider`) or `GITHUB_TOKEN`/`GH_TOKEN` (uses REST `GitHubEvidenceProvider`) |
| `gh` (live GitHub CLI provider) | Authenticated `gh` CLI (`gh auth login`) |
| `mock` (`--mock` or `--mode mock`) | Nothing — offline, deterministic synthetic fixtures |

If needed, copy `.env.example` → `.env` at the package root (the CLI self-loads it regardless of cwd; explicit env vars always win). When `gh auth login` is configured, no `.env` is required.

Full variable reference: [`.env.example`](.env.example) and
[`docs/RUNBOOK.md`](docs/RUNBOOK.md) §7.

### Claude Code skill

From a built checkout, run `bash scripts/install-skill.sh` to install the
[research-orchestrator skill](skill/research-orchestrator/SKILL.md) in
`${CLAUDE_SKILLS_DIR:-$HOME/.claude/skills}`. The installer records the kit path
for the skill's CLI wrapper. Set `RESEARCH_ORCHESTRATOR_HOME` to use a different
built checkout. Reinstalling backs up the previous skill directory to
`${CLAUDE_SKILL_BACKUP_DIR:-$HOME/.claude/skill-backups}/research-orchestrator.<timestamp>-<pid>`.
Keep the backup directory outside the skills discovery directory.

## Quickstart

```bash
# 1. Offline smoke run — no config, deterministic
research-orchestrator find \
  --goal "Next.js + Convex app with email magic links via Resend" \
  --out ./my-research --mock

# 2. Read the artifacts
ls ./my-research   # research.md plan.md evidence.json implementation-checklist.md

# 3. Check live providers before writing a request and running plan and find
research-orchestrator doctor
```

The CLI self-loads a `.env` at the package root (see `.env.example`) when
present; explicit environment variables always win. Live modes (`github`, `gh`)
fail closed with `provider_not_configured` when unauthenticated and never fall
back silently to mock. Exit codes:
`find` exits 0 for complete, 2 for partial, inconclusive or needs_input,
and 1 for errors. Check `plan` JSON for `readiness.status` even on exit 0.

> **Full details** — [`docs/RUNBOOK.md`](docs/RUNBOOK.md) covers the verified
> mock-mode quickstart, live GitHub setup, MCP server registration, tests,
> output artifacts, and troubleshooting.

## Brief-based research

Use `plan` to validate a structured request before provider calls, then execute
the resulting brief. A `needs_input` result includes vocabulary work for a host
to perform and cite; planning itself does not claim that a lookup occurred.

```sh
npm run cli -- plan --request request.json --out brief.json
npm run cli -- find --brief brief.json --out .research/run --mode mock
npm run cli -- find --resume RUN_ID --brief revised-brief.json --out .research/resume --mode mock
```

Write questions with obligation facts: a `dependency` fact (`packageName`), `quotation` signals
(exact symbols), `config` keys, or `workflow` commands. Those facts become the search terms, and
a dependency fact also schedules the repository's `package.json` for proof. Live runs default to a
30-minute deadline, 32 searches, and 150 file reads (16 per repository); pass `--deadline-minutes <n>` or `--budget fileReads=120,...` to change the
run's limits (the same overrides are `budgetOverrides` on the MCP find tool).

`languages` is a narrow filter: with exactly one language it scopes source-code quotation
searches (`language:X`); dependency, config, and workflow facts are never language-filtered
(manifests are JSON/YAML), and listing several languages applies no filter.

Quotation evidence checks signals within 12 lines on either side of the cited
anchor. Import/use/require lines alone yield a partial lead. For a fact with
several signals, each additional signal must be within 12 lines of the first.
The engine also runs one combined search for all of them. It skips standalone
searches for generic words such as `draft` and `reply`. Avoid generic signals
(numbers, common words). Code search drops punctuation, so
`"continue": false` searches for "continue false".

`claimScope: "implemented"` accepts source code and the files that configure a running system:
Dockerfiles, compose/k8s/Helm YAML, JSON exports, TOML, Terraform/HCL, shell scripts, Makefiles,
SQL, and `.env.example`-style templates. README, CHANGELOG, and `docs/` files are `advertised`;
when they state the signals, the assessment names them as leads.

`find --goal` drafts a brief from the goal sentence (one quotation fact per
distinctive word, any of which satisfies the question) and runs it on the same
path as `--brief`; it is the weakest way to write a brief, not a different
engine. Mock is synthetic fixture data, not live repository research; its mode
and synthetic origin are shown in receipts.

After the first proving pass the run reinvests unspent budget: while required
questions are unresolved it reads the search hits nobody opened, promotes hit
repositories beyond the candidate cap, and reassesses, until the questions are
satisfied or the search/read/deadline budgets run out. Both live GitHub adapters
(`github` and `gh`) pin repository reads to an immutable commit SHA natively, so
findings cite a verifiable commit revision.

`research.md` reports, per question: supported findings (repository, `path:line`,
quoted text, link, revision), leads (files that state the signals but cannot
count, such as documentation or imports), unsatisfied facts, and unopened search
hits to read next — followed by the search table, candidates, the budget receipt
and grouped diagnostics. `evidence.json` carries every observation and claim;
each claim names its fact (`questionId`, obligation and fact index, kind).

## Live run output and concurrency

From the project root, use one `--out <project>/docs/research/<slug>/` directory
per run. Use `--slug` to identify the topic in the run ID. The CLI flag (or
the MCP `slug` input) takes precedence over a caller-supplied brief ID, then
the goal-derived key. Brief IDs starting with `goal-` are treated as auto-generated
and leave the goal-derived key in effect. Use `--slug` or a brief ID with a different
prefix to override that key. Slugs are lowercased and limited to 80 characters using
letters, digits, hyphens, and underscores. The output directory is set independently.

```bash
research-orchestrator doctor
# Continue when doctor reports a ready route and you've checked the quota line.
slug=express-routing
out="docs/research/$slug"
mkdir -p "$out"
research-orchestrator find --brief brief.json --slug "$slug" --out "$out" --mode github > "$out/find.log" 2>&1
```

Run at most two live `find` commands concurrently per GitHub identity or
stagger starts about 60 seconds apart. `find` logs an advisory `quota:` line to
stderr when shared quota is known and waits for quota only within the run deadline.

The only files `find` writes to the project or `--out` by default are the four
artifacts. The shell creates `find.log` via redirection. Cached runs, evidence,
and quota state use the first applicable absolute cache root below.

1. CLI `--cache-dir <dir>`.
2. `RESEARCH_ORCHESTRATOR_CACHE_DIR`.
3. `$XDG_CACHE_HOME/research-orchestrator` when set.
4. `~/Library/Caches/research-orchestrator` on macOS.
5. `%LOCALAPPDATA%\research-orchestrator` on Windows when set.
6. `~/.cache/research-orchestrator` otherwise.

The OS cache variables `XDG_CACHE_HOME` and `LOCALAPPDATA` must be absolute paths, with a drive letter or UNC share on Windows.

## Capability CLI & MCP surfaces

In addition to `plan`, `find`, `artifacts`, `doctor`, and `eval`, the unified CLI
projects direct capability subcommands under strict Effect Schema contracts:

- **GitHub (`gh`):** `gh search-code`, `gh search-repos`, `gh tree`, `gh file`,
  `gh pr`, `gh search-issues`, `gh issue`
- **Repository (`repo`):** `repo explain` (unverified DeepWiki orientation),
  `repo map` (PageRank AST repository map), `repo call-graph` (semantic + AST call hierarchy)
- **Cache & schema:** `cache clear`, `schema [--view summary|full]`

Both stdio (`research-orchestrator mcp`) and `createServer()` expose **22 MCP tools**
with strict schemas (`additionalProperties: false`): the 5 workflow tools
(`research.planResearch`, `research.findImplementations`, `research.scoreRepos`,
`research.explainRepoPattern`, `research.writePlanArtifact`) plus 17 owned capability tools
(`research.plan`, `research.find`, `research.artifacts`, `gh.searchCode`,
`gh.searchRepos`, `gh.getFile`, `gh.getTree`, `gh.getPr`, `gh.searchIssues`,
`gh.getIssue`, `repo.explain`, `repo.map`, `repo.callGraph`, `cache.clear`,
`system.doctor`, `system.eval`, `system.schema`).

## Offline evaluation

`npm run eval` replays six frozen synthetic corpora, reports separate discovery,
support precision, unsupported verification, coverage, costs, provider events,
and compatibility-loss metrics, and labels tuning versus held-out fixtures.
It makes no live provider calls. See [`docs/10_eval_benchmarks.md`](docs/10_eval_benchmarks.md)
and committed demo receipts under `examples/receipts/`.

## Suggested reading order

1. `docs/RUNBOOK.md`
2. `PROMPT_FOR_CODING_AGENT.md`
3. `docs/00_project_brief.md`
4. `docs/01_architecture.md`
5. `docs/02_mvp_roadmap.md`
6. `docs/03_research_workflow.md`
7. `docs/08_mcp_tool_spec.md`
8. `docs/12_build_tasks.md`

## Directory map

```text
.
├── src/            # TypeScript source (core engine, adapters, MCP server, schemas)
│   ├── core/       # brief drafting/validation, probe compilation, run engine, claim ledger, report
│   ├── adapters/   # evidence providers (GitHub REST, gh CLI, DeepWiki, SQLite cache, mock)
│   ├── mcp/        # MCP server exposing the research.* tools
│   ├── cache/      # run cache
│   └── eval/       # deterministic eval harness
├── tests/          # vitest suite (unit + golden snapshots) and fixtures
├── scripts/        # preflight doctor, skill installer, boundary lint, and receipts
├── skill/          # versioned Claude Code skill
├── docs/           # RUNBOOK + design docs (00–12)
├── schemas/        # JSON schemas for feature specs and artifacts
├── templates/      # artifact templates
├── examples/       # sample feature spec, probes, and research run
├── prompts/        # subagent prompts used by the workflow
└── backlog/        # roadmap: milestones and issues
```

## Implementation bias

Start with a TypeScript/Node project exposing:

- a CLI for local/manual iteration
- a small library core
- an MCP server after the first vertical slice works
- file-based run cache and SQLite evidence cache

Keep core orchestration decoupled behind `EvidenceProvider` and layer scoring,
claim verification, and artifact generation on top of the owned GitHub adapters.

## Acknowledgments

Research Orchestrator stands on the shoulders of:

- **[Octocode](https://github.com/bgauryy/octocode)** — the project whose
  thin-interface/engine-split design originally shaped this architecture.
  Studying Octocode's workflow boundaries drove the decision to layer
  orchestration, scoring, and artifact generation behind a clean
  `EvidenceProvider` seam (now implemented directly by our owned GitHub REST
  and `gh` CLI adapters). Design notes in [`docs/SOURCE_NOTES.md`](docs/SOURCE_NOTES.md).
- **[DeepWiki](https://deepwiki.com/)** — optional repo-explanation
  enrichment. Useful when a repo wiki is indexed and fresh; never treated as
  proof — critical claims are always verified against exact source.
- **[Model Context Protocol](https://modelcontextprotocol.io/)** — the MCP
  server (`research.scoreRepos`, `research.explainRepoPattern`,
  `research.writePlanArtifact`) is built on the official MCP TypeScript SDK.
- **[GitHub code search](https://docs.github.com/en/search-github/github-code-search/understanding-github-code-search-syntax)** —
  its practical limits (result caps, rate limits, snippets-aren't-proof)
  directly informed probe sharding, result caching, and the proof-grade
  evidence-anchor model.

## License

[MIT](LICENSE)
