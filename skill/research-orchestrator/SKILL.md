---
name: research-orchestrator
description: Find public implementation examples on GitHub and produce source-backed research and planning artifacts. Use for a grounded implementation plan or when the user requests the Research Orchestrator kit.
---

# Research Orchestrator

Use this kit to find public code examples for an implementation plan. For official API behavior, read the vendor docs first and use code as corroboration. For a single lookup or a diff review, use primary sources directly unless the user requests the kit.

## 1. Check readiness

From the caller's project root, set `runner` to the absolute path of this skill's `scripts/run-research.sh`. Use the same shell variables in the examples below.

```bash
bash "$runner" doctor
```

The wrapper uses the kit location recorded by the installer. Set `RESEARCH_ORCHESTRATOR_HOME` to use another built kit.

Read **Recommended mode** and the `quota:` line before each live run. The quota line shows remaining code-search and core requests and the search reset time when available. Doctor warns below three remaining code-search requests. GitHub is the only live search provider. Use `github` when authenticated `gh` or a REST token is ready. If neither route is ready, verify manually against authorized primary sources. Mock runs are synthetic smoke tests.

## 2. Write the request and plan

Use one question per decision, a distinctive public code symbol per quotation fact, and an exact path for each known seed. Mark optional questions `required: false`. Keep private data out of queries. List only relevant source material in `localArtifacts` and leave the request file out.

```json
{
  "goal": "Find the Express router entry point",
  "seeds": [{"repo": "expressjs/express", "origin": "user_supplied", "paths": ["lib/application.js"]}],
  "questions": [{
    "id": "q1", "statement": "Where does Express define app.handle?",
    "intentHints": ["implementation_behavior"], "required": true,
    "answerScope": "The definition in Express source.",
    "obligations": [{"facts": [{"kind": "quotation", "signals": ["app.handle"], "path": "lib/application.js", "claimScope": "implemented"}],
      "combine": "all", "scope": "same_repository"}]
  }]
}
```

Save the request as `req.json` in the project and run the planning command.

```bash
bash "$runner" plan --request req.json --out brief.json
```

Expect JSON with `researchPerformed: false`. Check `readiness.status` even on exit 0. Proceed when it is `ready`. For `needs_input`, perform the requested authorized lookup and [submit sourced terms](REFERENCE.md#lookup-round-trip-needs_input), or report what is missing.

## 3. Run the brief

Use a fresh `--out <project>/docs/research/<slug>/` directory and pass the topic as `--slug`. The slug overrides a caller-supplied brief ID and the goal-derived key in the run ID. Create the directory before redirecting output into `find.log`.

```bash
slug=express-routing
out="docs/research/$slug"
mkdir -p "$out"
bash "$runner" find --brief brief.json --slug "$slug" --out "$out" --mode github > "$out/find.log" 2>&1
```

Run at most two live `find` commands concurrently per GitHub identity or stagger starts about 60 seconds apart. Quota waits happen only within the run deadline. Give the command enough time to reach its deadline (30 minutes by default for live runs). For an offline installation check, use `--mode mock` with its own output directory.

Read the log for the run ID, mode, status, and artifact paths. Exit 0 means complete, exit 2 means partial, inconclusive, or needs input, and exit 1 means an error. Check the advisory `quota:` line when shared quota is known. If live research fails or leaves gaps, use authorized primary sources and preserve the kit's original status. Resume only with a compatible cached run and the same provider. Keep credentials out of logs.

## 4. Verify and report

Read `research.md` by question. Partial 2/6 means two questions met their evidence rules and at least one required question is open. Complete 5/6 is possible when the remaining question is optional. Inconclusive means no required question passed.

Check decisive citations at their pinned revisions. Use **Unsatisfied facts** and **Next reads** to guide verification. Every required decision needs a verified citation or an explicit gap with its impact and next action.

Return the run ID, mode, status, coverage, verified claims with links, leads, assumptions, and gaps. Preserve `research.md`, `plan.md`, `evidence.json`, and `implementation-checklist.md` when produced. Record manual checks separately.

See [REFERENCE.md](REFERENCE.md) for request fields, lookup submissions, budgets, caching, and MCP.
