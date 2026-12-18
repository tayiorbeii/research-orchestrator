# Runbook — Research Orchestrator

End-to-end instructions for installing, building, running, testing, and operating
the Research Orchestrator. Every command below is verified against the actual
source (`src/cli.ts`, `package.json`, `bridges/`).

> **TL;DR** — after `npm install`, this works with **zero configuration** in mock
> mode (deterministic, no network):
> ```bash
> npm install
> npx tsx src/cli.ts find \
>   --goal "Next.js + Convex app with email magic links via Resend" \
>   --out .research/out
> ```
> Artifacts land in `.research/out/` (`research.md`, `plan.md`, `evidence.json`,
> `implementation-checklist.md`).

---

## 1. Prerequisites

### Source evidence and test evidence

For known upstream APIs, name the exact source paths in quotation facts and add
the repository as a seed. A seed supplies a candidate to inspect; it does not
make a global search repository-scoped or establish support on its own. Avoid
generic signals such as `controller` when the actual API name is available.

Large source files retain multiple contiguous evidence windows. Each window has
its own observation id, original line range, revision, and content hash. Facts
from distant regions remain available independently; the collector never joins
those regions into invented adjacent code. Large-file hit collection is bounded
to 25 occurrences per signal, so support beyond that bound can remain unresolved.

Use `claimScope: "tested"` for a quotation from a specific test-source file:

```json
{
  "kind": "quotation",
  "path": "packages/core/test/clock.test.ts",
  "signals": ["clock.increment", "toEqual"],
  "claimScope": "tested"
}
```

This scope requires an exact path, not a glob. It establishes only that published
test code contains the assertion. It does **not** establish that the test ran or
passed. Test files, including colocated `.test` and `.spec` files, cannot satisfy
`implemented` scope; runtime claims still need implementation source and suitable
execution evidence. Do not relabel test files as `advertised` just to pass a
runtime implementation question.

| Requirement | Version | Notes |
| --- | --- | --- |
| **Node.js** | **24.x** | Current validation runtime; ESM project (`"type": "module"`), NodeNext resolution. |
| **npm** | 10+ (ships with Node) | Used for install + scripts. `pnpm`/`yarn` work but commands below use `npm`. |
| **Git** | any recent | Only needed to clone. |
| **TypeScript runner** | bundled (`tsx` devDep) | No global installs required. |

**Optional**, only for live modes:
- An **Octocode MCP server** reachable via stdio / SSE / HTTP (for `--mode octocode`).
- GitHub authentication via `gh auth login` or `GITHUB_TOKEN`/`GH_TOKEN` (for live GitHub/Octocode modes).

---

## 2. Install

```bash
git clone https://github.com/tayiorbeii/research-orchestrator.git
cd research-orchestrator
npm install
```

Lightweight install: the research engine's runtime dependencies are just
`@modelcontextprotocol/sdk` and `zod`, plus dev tools (`tsx`, `typescript`,
`vitest`, `@types/node`). No postinstall scripts.

---

## 3. The two ways to run

The CLI lives in `src/cli.ts`. You can run it **without building** (via `tsx`) or
**after building** (via `node`). Both are fully supported.

| Mode | Command | When to use |
| --- | --- | --- |
| **Dev (no build)** | `npx tsx src/cli.ts <args>` | Fastest feedback while editing; no compile step. |
| **Built** | `node dist/cli.js <args>` | Production / CI / installed globally. Requires `npm run build` first. |

The npm helper `npm run cli -- <args>` is shorthand for `tsx src/cli.ts <args>`
(note the `--` so flags pass through to the CLI, not npm).

---

## 4. CLI reference

### Preflight

From your project root run `bash "$KIT/scripts/doctor.sh"` with KIT pointing
to the checkout. For a built installation run `research-orchestrator doctor`.
The script checks Node and whether the compiled CLI loads. If the build is
missing, it prints a repair command for the checkout. It makes no repairs.

Doctor reports only configured, placeholder or missing for the kit's `.env`.
The unedited example contains usable stdio defaults. Environment overrides and
existing gh authentication can make a live mode available even without a file.
Doctor checks the effective GitHub credential with GET /user. It initializes
the bundled bridge and lists tools without calling them. For npx it uses
offline mode and declines installation, so an uncached server may need manual
setup. Custom bridge modules are left unprobed. A handshake cannot guarantee
search quota or repository access.

Exit 0 gives a live recommendation and commands. Exit 1 from the checkout
script means fix Node or the build. Exit 2 means verify manually. Never print,
source or edit credentials to diagnose startup. Keep the caller's cwd for files.
Only npx starts in the bridge directory so npm ignores caller package overrides.

### Interpreting results and switching providers

Check `readiness.status` in plan output before running find. If Octocode cannot
start, use the same ready brief with `--mode github` and a fresh output directory
when permitted. Omit `--resume` when changing providers. The kit does not
automatically switch providers or send a second batch of requests. If GitHub
is unavailable, use authorized primary sources and report the limitation.

A partial 2/6 means two questions passed and some required questions remain open.
Complete 5/6 is possible when one is optional. A transport warning can refer to
a single request. `provider_rate_limited` means the provider rejected a query
for lack of quota. Use primary sources or wait for the quota to reset. Keep
the request itself out of `localArtifacts`. The CLI ignores self-references
so JSON keys do not become search terms. Check decisive findings at their cited revisions and use
unsatisfied facts and next reads to target gaps. Preserve the original status.
Finish with a citation or an explicit unresolved decision and next step for
each required question.


```
Usage:
  research-orchestrator find --goal "<goal>" --out <dir> [options]
  research-orchestrator plan --request <request.json> --out <brief.json>
  research-orchestrator plan --brief <draft.json> --submit <submission.json> --out <revised.json>
  research-orchestrator find --brief <brief.json> --out <dir> [options]
  research-orchestrator find --resume <run-id> --brief <brief.json> --out <dir> [options]
  research-orchestrator eval [--out <file.json>]
  research-orchestrator mcp
  research-orchestrator --help
```

### `find` — run the full research pipeline

Turns a goal into grounded planning artifacts.

| Flag | Required | Default | Description |
| --- | --- | --- | --- |
| `--goal <string>` | ✅ | — | Research goal in plain English. |
| `--out <dir>` | ✅ | — | Output directory for artifacts (created if missing). |
| `--mode <mode>` | — | `mock` | `mock` \| `octocode` \| `github`. |
| `--mock` | — | — | Shorthand for `--mode mock` (deterministic, no network). |
| `--max-candidates <n>` | — | `40` live, `25` mock | Cap how many candidate repos are collected. |
| `--max-repos-to-prove <n>` | — | unset | Cap deep proof reads (limits Octocode calls / cost). |
| `--deadline-minutes <n>` | — | 30 live / 1 mock | Wall-clock limit for the whole run. A full multi-question live run can take tens of minutes; raise it rather than letting reads stop with `run deadline reached`. |
| `--budget <k=n,...>` | — | live: queryUnits 32, fileReads 150, 16/repo; mock: 16/48/12 | Operator budget overrides, e.g. `fileReads=120,fileReadsPerRepo=16,queryUnits=32`. Keys: `maxQuestions queryUnits reconnaissanceReads fileReads fileReadsPerRepo refinementRounds refinementProbes deadlineMs`. A brief itself cannot raise budgets (`budget_explicitly_raised`); these flags can. |
| `--no-cache` | — | off | Skip reading/writing `.research-cache/`. |
| `--allow-inconclusive` | — | off | Exit `0` for an inconclusive run instead of `2`. |
| `--brief <file>` | — | — | Execute a structured, validated research brief. |
| `--resume <run-id>` | — | — | Carry prior budget consumption forward; requires `--brief`. |

Brief runs allocate the first query opportunity to each required question, then
send additional queries and candidate reads toward questions with fewer useful
search leads. The shared ledger counts logical query units once, physical
requests separately, and file reads across repositories. When limits or the
deadline leave work unfinished, `budgetLedger.exhaustion` identifies affected
questions, repositories, and referenced files with reasons. Search outcomes
distinguish empty results, transport failures, access denials, and provider
pagination limits. Access denials are not retried or routed through another
provider.

An empty scoped search may receive one bounded broadening probe when query and
refinement budget remain. The original and revised probes remain in history;
transport failures are not rewritten. Resume carries consumption, skips probes
already attempted, re-reads source leads before current claim assessment, and
requires the same provider and evidence policy as the parent run.

**Exit codes** are `0` for complete, `2` for partial, inconclusive or needs_input,
and `1` for execution or configuration errors. The `--allow-inconclusive`
flag changes exit 2 to 0 without changing the recorded status. Structured `ResearchError` failures are printed to stderr.

> **Novel-domain behavior:** the deterministic normalizer mines named systems
> and behavior concepts from unfamiliar goals. If it cannot derive trustworthy
> proof signals, it rejects the goal as under-specified. A run with missing
> candidates, anchors, or required proof roles is `inconclusive`, not proof of
> absence. Add structured `hints` (`requiredConcepts`, `likelyFiles`, and
> `proofRequirements`) as shown in §13 when domain vocabulary needs correction.

`find --goal` is now a compatibility path through the same conservative brief
engine. This intentionally tightens old behavior: vague input returns
`needs_input` rather than issuing generic word searches. Exit code `2` marks
`needs_input` unless `--allow-inconclusive` is set; invalid briefs exit `1` and
include issue codes. No provider calls occur for a `needs_input` brief.

### `plan` — prepare a brief without researching

The request JSON contains a `goal` and may include structured questions,
vocabulary, seeds, source policy, and budgets. `plan` writes the brief to
`--out` and prints readiness plus question-scoped lookup needs. It does not
imply that web research or vocabulary lookups happened.

When the request has `questions`, search vocabulary comes from each question's
obligation facts (quotation signals, dependency packages, config keys, workflow
commands), structural tokens such as `BackOffHTTPClient` first; goal words are
only the fallback. A bland goal is `ready` if the facts name a distinctive
token. A seed repository is opened at the paths its facts name (`path`,
`file`, or the manifest default), even when a search hit also found it, so a
quotation fact on a seeded repo needs a `path` to read a source file; otherwise
the run warns that the seed is only read at `README.md`.

Fact paths apply to every seed. With several seeds, give each its own
`"paths": [...]` (`{"repo": "burnash/gspread", "origin": "user_supplied",
"paths": ["gspread/worksheet.py"]}`): that seed is read at those files only, so
one repository's path is not tried (and 404'd) on the others. Without `paths`
and with two or more fact paths, the run warns that every seed gets all of them.

A source file larger than 8 KB is kept as its hit clusters, not whole. Each
cluster (hits within 12 lines of each other, at most 80 lines, at most six per
file, the densest first) is its own observation with its original line range and
hash, so questions that share a file do not displace each other. Windows are
never joined: a fact whose signals sit in different windows stays unproven.

For an abstract goal,
the host can perform approved lookups and submit acquired terms plus successful
and failed lookup receipts as a new brief revision:

```json
{"goal":"Find examples using the Acme API"}
```

```sh
npx tsx src/cli.ts plan --request request.json --out brief.json
npx tsx src/cli.ts plan --brief brief.json --submit submission.json --out revised-brief.json
npx tsx src/cli.ts find --brief revised-brief.json --out .research/run --mode mock
```

The submission JSON has `terms` and `lookupOutcomes`. A term needs a
`sourceRefs` entry matching a successful outcome for its question to become
`observed`; otherwise it stays a proposed hypothesis. Failed or denied lookups
remain planning gaps. The revision preserves every original question statement
and records its parent brief id/revision. `plan --request` may include only
explicit local artifact paths or inline snippets; private fingerprints are
restricted from provider probes unless the request explicitly allows them.

Resume carries engine consumption forward into a new run linked to its parent.
Larger limits must appear explicitly in the revised brief. Host-performed
reconnaissance is provenance and is not measured or charged by the engine.

### `eval` — run the benchmark harness

```bash
npx tsx src/cli.ts eval [--out report.json]
```

Runs the frozen synthetic replay corpus and prints separate per-task and total
metrics to stdout (and to `--out` if given). Confirmed flags: optional
`--out <file.json>` only. The report names the mock replay lane, lists tuning and
held-out fixtures, and is not a live-provider evaluation. The replay never
selects a live provider. Run `npm run eval` for the supported package command.

The committed corpus contains library API invocation, bounded retry and
cancellation, projection rebuilding, advertised versus proposed tool features,
a mixed request, and an under-specified request. Three fixtures are held out
from tuning: review-tool capabilities, the mixed request, and the
under-specified request. A known source-kind defect is preserved in the
feature-exploration labels and reported explicitly until the parallel fix is
integrated.

### `mcp` — start the MCP server (stdio)

```bash
npx tsx src/cli.ts mcp
```

Starts a stdio MCP server (server name `research-orchestrator` v0.1.0) exposing
**22 tools**: the five workflow tools (**`research.planResearch`**, **`research.findImplementations`**,
**`research.scoreRepos`**, **`research.explainRepoPattern`**, **`research.writePlanArtifact`**)
and 17 owned capability tools (`research.plan`, `research.find`, `research.artifacts`,
`gh.searchCode`, `gh.searchRepos`, `gh.getFile`, `gh.getTree`, `gh.getPr`,
`gh.searchIssues`, `gh.getIssue`, `repo.explain`, `repo.map`, `repo.callGraph`,
`cache.clear`, `system.doctor`, `system.eval`, `system.schema`). See §11 for client wiring.

### `--help`

```bash
npx tsx src/cli.ts --help
npx tsx src/cli.ts            # no args also prints help (exits 1)
```

---

## 5. The three modes

| Mode | Network? | Config needed | What it does |
| --- | --- | --- | --- |
| **`mock`** (default) | ❌ none | none | Deterministic synthetic fixture evidence; it is not live repository research. **Start here for offline validation.** |
| **`octocode`** | ✅ live | env vars (see §7) | Real `OctocodeEvidenceProvider` over the live bridge. Searches/proves against public repos. |
| **`github`** | ✅ live | `gh auth login` or `GITHUB_TOKEN`/`GH_TOKEN` | Built-in GitHub REST provider. |

Mock mode is the only mode that works with zero configuration. Use it to verify
your install, iterate on prompts/templates, and run the test suite. Every run
and artifact labels mock evidence as synthetic.

---

## 6. Running in mock mode (zero config, offline)

```bash
# Dev (no build):
npx tsx src/cli.ts find \
  --goal "Next.js + Convex app with email magic links via Resend" \
  --out .research/mock-run

# Or with the npm helper:
npm run cli -- find --goal "..." --out .research/mock-run
```

Inspect the output:

```bash
ls .research/mock-run/
# evidence.json  implementation-checklist.md  plan.md  research.md
```

- `research.md` — narrative summary with selected repos.
- `plan.md` — staged implementation plan.
- `evidence.json` — machine-readable evidence anchors (repo + path + line + snippet).
- `implementation-checklist.md` — actionable build checklist.

Mock output is deterministic, so this is exactly what the golden-snapshot tests
lock down (see §9).

---

## 7. Running in Octocode mode (live)

This connects the orchestrator to a **real Octocode MCP server** through the
live bridge module (`bridges/octocode-mcp.ts` → `dist/bridges/octocode-mcp.js`).

### 7.1 One-time setup

```bash
# Build the core and bridge after installing dependencies
npm run build
bash scripts/doctor.sh
```

For a new setup, the owner can use `.env.example` as a starting point.
Preserve existing files. The CLI loads the kit file automatically. Sourcing
it in the caller shell can make relative bridge paths resolve from the wrong
directory. See §7.4 for the transport settings.

The canonical current server package is `@octocodeai/mcp@latest` (the older
`@octocode/mcp-server` name does not exist on npm). The server requires Node
20 or newer.

### 7.2 stdio transport (spawn the Octocode server as a subprocess)

```bash
RESEARCH_OCTOCODE_BRIDGE=./dist/bridges/octocode-mcp.js \
RESEARCH_OCTOCODE_COMMAND=npx \
RESEARCH_OCTOCODE_ARGS='["-y","@octocodeai/mcp@latest"]' \
  npx tsx src/cli.ts find \
    --goal "Next.js + Convex app with email magic links via Resend" \
    --out .research/live \
    --mode octocode \
    --max-repos-to-prove 3
```

### 7.3 SSE / HTTP transport (server already running elsewhere)

```bash
RESEARCH_OCTOCODE_BRIDGE=./dist/bridges/octocode-mcp.js \
RESEARCH_OCTOCODE_TRANSPORT=sse \
RESEARCH_OCTOCODE_URL=http://localhost:3001/sse \
RESEARCH_OCTOCODE_API_KEY="$OCTOCODE_API_KEY" \
  npx tsx src/cli.ts find \
    --goal "..." --out .research/live --mode octocode
```

### 7.4 Bridge configuration reference

All settings are read from `process.env` at first call (lazy connect).

| Variable | Values | Default | Notes |
| --- | --- | --- | --- |
| `RESEARCH_OCTOCODE_BRIDGE` | path to compiled module | — | **Required** for octocode mode. Point at `./dist/bridges/octocode-mcp.js`. |
| `RESEARCH_OCTOCODE_TRANSPORT` | `stdio` \| `sse` \| `http` | `stdio` | |
| `RESEARCH_OCTOCODE_COMMAND` | executable (stdio) | — | e.g. `npx`, `node`. |
| `RESEARCH_OCTOCODE_ARGS` | JSON array `["-y","pkg"]` **or** space-split string | `[]` | |
| `RESEARCH_OCTOCODE_CWD` | working dir (stdio) | bridge directory for npx, inherited otherwise | |
| `RESEARCH_OCTOCODE_URL` | server URL (sse/http) | — | |
| `RESEARCH_OCTOCODE_API_KEY` | bearer token | — | Sent as `Authorization: Bearer …`. |
| `RESEARCH_OCTOCODE_MAX_RETRIES` | int ≥ 0 | `3` | Transient failures only. |
| `RESEARCH_OCTOCODE_BASE_BACKOFF_MS` | int ≥ 0 | `500` | Jittered exponential backoff base. |
| `RESEARCH_OCTOCODE_TIMEOUT_MS` | per-call ms | `60000` | |
| `RESEARCH_OCTOCODE_CLIENT_NAME` | string | `research-orchestrator` | Advertised in the MCP handshake. |
| `RESEARCH_OCTOCODE_DEBUG` | `1` / `true` | off | Emits bridge diagnostics to **stderr**. |

> **Security:** `.env` is gitignored. `.env.example` contains **placeholders
> only** — never put real tokens there. See `bridges/README.md` for the full
> contract (lazy connect, transparent reconnect, result unwrapping, error
> classification).

---

## 8. Building the project

```bash
npm run build           # core (src/ -> dist/) AND bridges (-> dist/bridges/)
npm run build:core      # src/ -> dist/ only
npm run build:bridges   # bridges/ -> dist/bridges/ only
```

Output layout:

```
dist/
├── cli.js               ← bin entry (research-orchestrator)
├── index.js             ← library entry (exports)
├── adapters/ core/ ...  ← compiled core
└── bridges/
    └── octocode-mcp.js  ← live bridge module (loadable via env)
```

TypeScript config: `target: ES2022`, `module/moduleResolution: NodeNext`,
`strict: true`, `declaration` + `sourceMap` on. The bridge has its own
`bridges/tsconfig.json` (separate compile unit so it never enters the core
library graph).

Run the built CLI directly:

```bash
node dist/cli.js find --goal "..." --out .research/out --mock
```

Or install globally and use the bin name:

```bash
npm install -g .
research-orchestrator --help
```

---

## 9. Running the test suite

```bash
npm test           # vitest run (single pass, exits)
npm run test:watch # vitest in watch mode
```

The suite runs unit + golden-snapshot tests across the core stages, including:
- **Golden-snapshot tests** (`goldenArtifacts.test.ts`) — lock the mock-mode
  output of `research.md` / `plan.md` / `evidence.json` /
  `implementation-checklist.md`. Update with `npx vitest -u` after intentional
  template changes.
- **Bridge tests** (`octocodeBridge.test.ts`, 26 tests) — config parsing, result
  unwrapping, retry classification, all three export shapes, and an in-process
  MCP round-trip via `InMemoryTransport` (no subprocess/network).
- Core unit tests: `claimLedger`, `briefReport`, `reinvestment`, `excerptPolicy`,
  `revisionSeam`, `executeBrief`, `languageScope`, `normalizeFeatureSpec`,
  `scoreCandidate`, `writeArtifacts`, `redact`, `schemas`, `pipeline`,
  `octocodeProvider`, `hybridExplainer`.

---

## 10. Verifying the bridge wiring (octocode mode)

Two scripts validate the live path. **Run `npm run build` first** (both load
the compiled bridge from `dist/bridges/`).

### 10.1 End-to-end wiring (no network needed)

```bash
npx tsx scripts/verify-bridge-wiring.ts
```

Loads the compiled bridge through the **production** env-var loader
(`loadOctocodeToolCallerFromEnv`), wires it into the **real**
`OctocodeEvidenceProvider`, and drives `searchCode` + `getFile` against an
in-memory mock MCP server. Prints `✓ …` lines and exits 0. This proves the
loader → bridge → adapter chain works without touching the network.

### 10.2 Live smoke test (hits a real server)

```bash
npm run smoke:octocode
# equivalent to:
#   npx tsx scripts/smoke-octocode-bridge.ts
```

Requires the same `RESEARCH_OCTOCODE_*` env vars as §7. Makes one real
`ghSearchCode` call and reports whether the response unwrapped into the
shape the adapter expects. Exit 0 = plumbing OK; 1 = server unreachable.

---

## 11. Running as an MCP server

Start the server (stdio transport):

```bash
npx tsx src/cli.ts mcp      # dev
node dist/cli.js mcp        # built
```

It speaks MCP over stdio and exposes **22 strict-schema tools**:

| Tool | Purpose |
| --- | --- |
| `research.planResearch` | Draft or validate a brief and return vocabulary needs without provider calls. |
| `research.findImplementations` | Execute a brief or conservative goal input; supports resume and budget overrides. |
| `research.scoreRepos` | Score candidate repos against a feature spec. |
| `research.explainRepoPattern` | Extract the implementation pattern from evidence. |
| `research.writePlanArtifact` | Render a plan/checklist from a research run. |
| `research.plan` / `research.find` / `research.artifacts` | Owned capability equivalents for planning, brief discovery, and artifact rendering. |
| `gh.searchCode` / `gh.searchRepos` / `gh.getFile` / `gh.getTree` / `gh.getPr` | Direct GitHub code, repository, commit-pinned file/tree, and pull request reads. |
| `gh.searchIssues` / `gh.getIssue` | GitHub issue search and single-issue retrieval. |
| `repo.explain` / `repo.map` / `repo.callGraph` | DeepWiki orientation (`verified: false`), PageRank AST map, and TypeScript/AST call hierarchy. |
| `cache.clear` / `system.doctor` / `system.eval` / `system.schema` | Local SQLite/cache management, preflight diagnostics, offline eval, and schema catalog. |

### Connecting from an MCP client (e.g. Claude Desktop)

Add this to your client's server config (path must be absolute):

```jsonc
{
  "mcpServers": {
    "research-orchestrator": {
      "command": "node",
      "args": ["/absolute/path/to/research-orchestrator/dist/cli.js", "mcp"]
    }
  }
}
```

For octocode-backed runs, pass the bridge env on the server:

```jsonc
{
  "mcpServers": {
    "research-orchestrator": {
      "command": "node",
      "args": ["/abs/path/dist/cli.js", "mcp"],
      "env": {
        "RESEARCH_OCTOCODE_BRIDGE": "/abs/path/dist/bridges/octocode-mcp.js",
        "RESEARCH_OCTOCODE_TRANSPORT": "stdio",
        "RESEARCH_OCTOCODE_COMMAND": "npx",
        "RESEARCH_OCTOCODE_ARGS": "[\"-y\",\"@octocodeai/mcp@latest\"]"
      }
    }
  }
}
```

### Connecting from Pi (pi-mcp-adapter)

Add a server entry to `~/.pi/agent/mcp.json`. The CLI self-loads the kit's
`.env` (kit root, next to `package.json`), so the bridge env comes along
automatically — explicit `env` is only needed if you keep secrets elsewhere.
Give it a generous `requestTimeoutMs`: a live octocode-backed stage call with
proof reads can take minutes.

```jsonc
{
  "mcpServers": {
    "research-orchestrator": {
      "command": "node",
      "args": ["/absolute/path/to/research-orchestrator/dist/cli.js", "mcp"],
      "lifecycle": "keep-alive",
      "requestTimeoutMs": 300000,
      "directTools": [
        "research.planResearch",
        "research.findImplementations",
        "research.scoreRepos",
        "research.explainRepoPattern",
        "research.writePlanArtifact"
      ]
    }
  }
}
```

Notes:

- Point `args[0]` at the kit checkout that has a current `dist/` build
  (`npm run build` inside the kit first).
- `directTools` registers the exposed `research.*` tools —
  `research.scoreRepos`, `research.explainRepoPattern`, and
  `research.writePlanArtifact` — individually instead of behind the proxy, so
  the agent can call them like native tools. Long live runs may still exceed a
  host's request timeout; use the CLI when that applies.
- If the bridge env is missing, octocode-backed calls fail with
  `stdio transport requires RESEARCH_OCTOCODE_COMMAND` — the kit `.env`
  supplies it; explicit `env` in this entry overrides it.
- Restart Pi (or reconnect the server) after editing `mcp.json`, then verify
  with the MCP tool list: the server should expose `research.planResearch`,
  `research.findImplementations`, `research.scoreRepos`,
  `research.explainRepoPattern`, and `research.writePlanArtifact`.

In Pi specifically, Octocode itself is CLI-only (`octocode-research` skill);
do not expect `mcp:octocode/*` tools. Route GitHub evidence through the
`research.*` tools above — the kit spawns its own Octocode bridge subprocess.

---

## 12. Output artifacts & caching

**Artifacts** (written to `--out <dir>`):

| File | Contents |
| --- | --- |
| `research.md` | Narrative: goal, summary, selected repositories, pattern. |
| `plan.md` | Staged implementation plan derived from the research. |
| `evidence.json` | Evidence anchors: repo, file path, line range, snippet, proof type. |
| `implementation-checklist.md` | Actionable build checklist. |

**Cache:** run transcripts + feature specs live in `.research-cache/`
(gitignored). Re-runs with the same goal reuse cached probes/candidates unless
you pass `--no-cache`. The `.research/` directory holds your `--out` outputs
(also gitignored).

> **Redaction:** every artifact write passes through `redactSecrets()`, which
> scrubs `ghp_/gho_/ghs_/github_pat_`, `re_…`, `sk_live_/sk_test_`, AWS keys,
> Slack tokens, etc. to `REDACTED`. Safe by construction.

---

## 13. Programmatic / library use

After `npm run build`, import the compiled library:

```ts
import { runPipeline, runAnchors, executeBrief, validateBrief, writeArtifacts } from "./dist/index.js";
import { MockEvidenceProvider } from "./dist/adapters/MockEvidenceProvider.js";
// or for live:
import { githubRevisionResolver, resolveOctocodeProvider } from "./dist/adapters/bridge.js";

const provider = new MockEvidenceProvider(); // deterministic

// A goal sentence is drafted into a brief and run on the one execution path.
const run = await runPipeline({
  goal: "Next.js + Convex app with email magic links via Resend",
  provider,
  maxCandidates: 25,
  deterministic: true,
  // For novel domains, supply the questions yourself: facts are the search
  // terms and the proof contract (see "Writing the request" in the README).
  hints: {
    questions: [{
      id: "midi", statement: "How does the browser request MIDI access and handle messages?",
      intentHints: ["implementation_behavior"], required: true, answerScope: "One source-backed example.",
      obligations: [{ facts: [{ kind: "quotation", signals: ["navigator.requestMIDIAccess", "onmidimessage"], claimScope: "implemented" }], combine: "all", scope: "same_repository" }],
    }],
  },
});

// Or execute a brief you wrote (what `find --brief` does):
// const { brief } = validateBrief(JSON.parse(await readFile("brief.json", "utf8")));
// const run = await executeBrief(brief, { provider });

await writeArtifacts(run, "./out", { evidence: runAnchors(run) });
console.log(run.outcome, run.coverage.map((q) => `${q.questionId}:${q.status}`));
```

A quotation fact with several signals needs them within 12 lines of one file; the
run also issues one combined search for them. `evidence.json` records every
observation, the claim per (fact, repository read) with its `fact` reference, and
the exact `matchedSignal` on each anchor. For live Octocode runs pass
`revisionResolver: githubRevisionResolver()` to `resolveOctocodeProvider` so reads
are pinned to a commit SHA, as the CLI does.

For live Octocode, inject the bridge exactly as the CLI does:

```ts
import { resolveOctocodeProvider } from "./dist/adapters/bridge.js";
// Reads RESEARCH_OCTOCODE_BRIDGE from process.env; throws a structured
// provider_not_configured error if unset when requireConfigured: true.
const provider = await resolveOctocodeProvider({ requireConfigured: true });
```

You can also inject a custom `OctocodeToolCaller` directly without env vars:

```ts
import { setOctocodeToolCaller } from "./dist/adapters/bridge.js";
setOctocodeToolCaller(async (name, args) => myClient.call(name, args));
```

---

## 14. Troubleshooting

| Symptom | Cause / fix |
| --- | --- |
| `provider_not_configured` (octocode mode) | `RESEARCH_OCTOCODE_BRIDGE` is unset, or the path doesn't resolve to the compiled module. Run `npm run build`, then point the env at `./dist/bridges/octocode-mcp.js`. |
| `Cannot find module ... .js` in your own code | This is ESM + NodeNext. Every relative import needs the `.js` extension even when you write `.ts` sources. |
| `unknown --mode 'foo'` | Mode must be `mock` \| `octocode` \| `github`. |
| `--goal is required` / `--out is required` | Both flags are mandatory for `find`. |
| Bridge connects but returns `missingProof` | The adapter found candidates but no hard evidence. Loosen `--max-repos-to-prove`, broaden the goal, or check server logs. |
| `dist/bridges/octocode-mcp.js` missing | Run `npm run build:bridges` (or full `npm run build`). The bridge is a separate compile unit. |
| Tests fail after editing a template | You changed golden output intentionally. Run `npx vitest -u` to refresh snapshots, then review the diff. |
| Octocode fails to connect | Run doctor. Check the command, arguments and working directory. Use a fresh GitHub run if available. |
| `gh repo clone` / push auth fails | Ensure `gh auth status` is logged in with `repo` scope (SSH or HTTPS). |

---

## 15. Environment-variable quick reference

**Bridge (octocode mode)** — see §7.4 for the full table:
`RESEARCH_OCTOCODE_BRIDGE`, `_TRANSPORT`, `_COMMAND`, `_ARGS`, `_CWD`, `_URL`,
`_API_KEY`, `_MAX_RETRIES`, `_BASE_BACKOFF_MS`, `_TIMEOUT_MS`, `_CLIENT_NAME`,
`_DEBUG`.

**Other:**
- `GITHUB_TOKEN` / `GH_TOKEN`, or `gh auth login` — for live GitHub/Octocode authentication. The stdio bridge forwards the CLI token to Octocode as `GH_TOKEN`.

The CLI loads the kit's own `.env` automatically. Explicit environment
variables take precedence. Use absolute paths for exported bridge variables.

---

*Verified against `src/cli.ts`, `package.json`, `bridges/`, and
`scripts/`. If the CLI surface changes, regenerate this file from `npx tsx
src/cli.ts --help` and the source.*
