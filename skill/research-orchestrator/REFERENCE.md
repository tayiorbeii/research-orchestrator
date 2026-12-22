# Research request reference

Start with the [readiness check](SKILL.md#1-check-readiness). Set `runner` to the
absolute path of the installed skill's `scripts/run-research.sh`.

## Writing the request

Every question needs all six fields; its **obligation facts become the search terms**:

```json
{
  "goal": "Implement email magic-link sign-in with Convex Auth and Resend",
  "questions": [{
    "id": "q1",
    "statement": "How do repositories configure the Resend provider for Convex Auth?",
    "intentHints": ["library_usage"],
    "required": true,
    "answerScope": "One repository that depends on @convex-dev/auth and configures Resend.",
    "obligations": [{
      "facts": [
        { "kind": "dependency", "packageName": "@convex-dev/auth" },
        { "kind": "quotation", "signals": ["Resend"], "claimScope": "implemented" }
      ],
      "combine": "all",
      "scope": "same_repository"
    }]
  }]
}
```

- `intentHints`: `library_usage` | `implementation_behavior` | `architecture_pattern` | `feature_exploration`.
- Fact kinds: `dependency {packageName, file?}` (reads the manifest, default `package.json`),
  `config {keyPath, file?}`, `workflow {command, file?}`, `quotation {signals[], path?, claimScope?}`
  (`claimScope`: `implemented` | `advertised` | `proposed` | `tested`). `combine`: `all` | `any`;
  `scope`: `same_repository` | `across_examples`.
- **Signals must be distinctive code tokens** — symbols, type names, config keys (`McpTool`,
  `updatedToolOutput`, `convexAuthNextjsMiddleware`). Code search drops punctuation, so
  `"type": "mcp_tool"` searches for `type mcp_tool` and `"continue": false` for `continue false`;
  numbers and common words (`10,000`, `limit`) match unrelated files. Prefer `mcp_tool` over the
  quoted JSON.
- **Ask what a quotation can prove.** The engine proves that a file states the signals, not that
  behavior happens. Phrase a behavior question around the code token that implements it, and
  expect to confirm the behavior yourself from the cited lines.
- **`implemented` scope** accepts source code plus Dockerfiles, compose/k8s YAML, JSON exports,
  TOML, Terraform, shell scripts, and `.env.example`. A README or `docs/` hit is a lead: the
  assessment names it ("…README.md states the signals outside that scope"). Use
  `claimScope: "advertised"` when documentation itself is the answer.
- **Quotation signals** must appear within 12 lines on either side of the cited anchor.
  Each additional signal in a fact must be within 12 lines of the first. The engine also
  runs one combined search for them. A dependency and a quotation in one obligation can be
  proven from different files.
- **`path`** on a quotation restricts which file counts as proof. An exact path also helps
  scope the GitHub search and tells the engine what to read in seeded repositories.
  `claimScope: "tested"` requires an exact, recognized test-source path. It establishes
  published test assertions only, with no evidence that the tests ran or passed.
  Inline Rust tests in implementation files are outside automatic proof. If a brief names
  the exact implementation file, inspect it at the read revision and record a manual citation
  and any separate execution evidence. A matching symbol or attribute alone cannot prove a test assertion.
- **Known repos**: add `"seeds": [{"repo": "openai/codex", "origin": "user_supplied"}]`.
  A seed is opened at the paths its facts name, so give a quotation fact on a seeded repo a
  `path` (e.g. `gspread/http_client.py`); without one the seed is read at `README.md` only and the
  run warns `Seed … is only read at README.md`. **Fact paths apply to every seed**, so with several
  seeds give each its own `"paths": ["gspread/worksheet.py"]` (that seed is read there only); otherwise
  one repo's path 404s on the others and the run warns `Fact paths are tried on every seed repository`.
  A file over 8 KB is kept as up to six hit clusters (one observation each, densest first), so
  questions can share a file. With explicit `questions`, search terms come from
  the facts (signals, `packageName`, `keyPath`, `command`); the goal sentence is only the fallback.
- **Local context**: `localArtifacts: [{"path": "..."}]` or inline `snippets`; only those files are
  read, and private names stay out of outbound queries unless
  `egressPolicy.allowRestrictedLocalTerms` is true.
- **`languages`**: omit it unless exactly one language matters. With one language it scopes
  source-code quotation searches. Dependency, config, and workflow facts are never
  language-filtered. Several languages apply no filter.
- Keep to at most six required questions.

## Lookup round trip (`needs_input`)

The brief lists `lookupNeeds` per question. Do only lookups the user approves (primary docs, the
project's own files) and never invent package or product names. Submit what you found, including
failures; a term becomes `observed` only when its `sourceRefs` match a succeeded outcome:

```json
{ "terms": [{ "id": "t-ruff-diff", "text": "ruff check --diff", "kind": "cli_token",
              "origin": "remote_source_derived", "status": "observed",
              "questionIds": ["q1"], "sourceRefs": ["https://docs.astral.sh/ruff/linter/"] }],
  "lookupOutcomes": [{ "questionId": "q1", "status": "succeeded",
                       "sourceRef": "https://docs.astral.sh/ruff/linter/", "termIdsGained": ["t-ruff-diff"] },
                     { "questionId": "q1", "status": "failed", "sourceRef": "https://example.com/denied",
                       "termIdsGained": [], "detail": "403" }] }
```

```bash
bash "$runner" plan --brief brief.json --submit submission.json --out brief-r2.json
```

Check readiness again. Use brief-r2.json in the find command. A revision cannot change question statements. Continue a cached run with the same provider only using
`find --resume <run-id> --brief brief-r2.json …` (budget consumption carries forward).

## Budgets and flags

| | Live default | Mock |
|---|---|---|
| Deadline (whole run) | 30 min | 1 min |
| Searches (`queryUnits`) | 32 | 16 |
| File reads / per repo | 150 / 16 | 48 / 12 |
| Candidate repos | 40 | 25 |

- Override with `--deadline-minutes N`, `--budget queryUnits=48,fileReads=200,...`, and
  `--max-candidates N`. A brief cannot raise its own budget (`budget_explicitly_raised`); only these
  operator flags can. The CLI prints the effective budgets to stderr.
- The engine runs one search per fact term plus combined searches, then keeps reading unopened
  search hits (and promotes hit repositories beyond the candidate cap) while required questions
  are unresolved and read budget remains; the *Budget receipt* shows what was spent.
- `--mode github` (default) uses authenticated `gh` or a REST token. `--mode gh` requires the
  GitHub CLI. Both pin repository reads to a commit SHA. `--mode mock` is an offline smoke test.
  The wrapper also accepts a flag-only `--goal` invocation that defaults to mock mode.
- Before live `find`, run `doctor` and read the `quota:` line. Run at most two live finds at once
  per GitHub identity or stagger starts around 60 seconds apart. Quota waits fit within the
  run deadline. If neither GitHub route is ready, verify manually at authorized primary sources.
- `--slug` overrides a caller-supplied brief ID and the goal-derived key. It is lowercased and
  limited to 80 characters using letters, digits, hyphens, and underscores. Set
  `--out <project>/docs/research/<slug>/` separately. Create that directory, set `out` to
  its path, and append `> "$out/find.log" 2>&1` to log the command's output.
- Cache root precedence is `--cache-dir`, `RESEARCH_ORCHESTRATOR_CACHE_DIR`,
  `$XDG_CACHE_HOME/research-orchestrator`, `~/Library/Caches/research-orchestrator` on macOS,
  `%LOCALAPPDATA%\research-orchestrator` on Windows when set, then `~/.cache/research-orchestrator`.
  By default `find` writes only artifacts in the project or `--out`. Use `--no-cache` to bypass
  the evidence cache and skip saving the run.
- Other flags include `--max-repos-to-prove N` and `--allow-inconclusive`.

## MCP server

Register once (server name `research-orchestrator`):

```json
{ "mcpServers": { "research-orchestrator": { "command": "node", "args": ["<KIT>/dist/cli.js", "mcp"] } } }
```

Tools include `research.planResearch`, `research.findImplementations` (accepts `slug` and
`budgetOverrides` with the same live defaults), `research.scoreRepos`,
`research.explainRepoPattern`, and `research.writePlanArtifact`. The caller chooses the
artifact directory.
Full runs can exceed MCP request timeouts, so prefer the CLI for them.

## References

- `<KIT>/docs/RUNBOOK.md` — full CLI reference, MCP config, troubleshooting
- `<KIT>/docs/03_research_workflow.md` — pipeline stages
- `<KIT>/docs/08_mcp_tool_spec.md` — MCP tool contracts
