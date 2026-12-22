import { safeDecodeStrict } from "../src/schemas/schemaHelpers.js";
import { describe, expect, it } from "vitest";
import { claimAssessorRegistry, type ClaimSpec } from "../src/core/assessment/types.js";
import type { SourceObservation } from "../src/schemas/researchContracts.js";
import { BriefFactSchema } from "../src/schemas/researchBrief.js";

const claim: ClaimSpec = {
  claimId: "role", questionId: "q1", subject: { repo: "org/repo" },
  assertion: 'source src/auth.ts states: "auth", "provider"',
  target: { kind: "quotation", path: "src/auth.ts", signals: ["auth", "provider"] },
};

function observation(id: string, excerpt: string, path = "src/auth.ts"): SourceObservation {
  return {
    id, kind: "repository_file", repo: "org/repo", path, revisionStatus: "unknown", excerpt,
    startLine: 1, endLine: 1, retrievedAt: "2026-01-01T00:00:00.000Z", retrievalMethod: "getFile",
    readStatus: "complete", origin: "synthetic",
    anchor: {
      id: `a_${id}`, provider: "mock", repo: "org/repo", path, startLine: 1, endLine: 1,
      matchText: excerpt, role: "auth", proofLevel: "partial", evidencePolicyVersion: "phase1_exact_quotation_v1",
      supportMethod: "exact_source_quotation",
    },
  };
}

describe("same-subject quotation targets", () => {
  it("keeps explicit test assertions separate from implementation and execution evidence", () => {
    const assess = claimAssessorRegistry.exact_source_quotation!;
    for (const path of ["packages/core/test/clock.test.ts", "src/clock.test.ts", "tests/test_clock.py", "clock_test.go"]) {
      const source = observation("test", "expect(clock.increment(250)).toEqual(saved);", path);
      const target = { kind: "quotation" as const, path, signals: ["clock.increment", "toEqual"], claimScope: "tested" as const };
      expect(assess({ ...claim, target }, [source])).toMatchObject({
        status: "supported", limitations: expect.arrayContaining([expect.stringContaining("does not establish that the tests ran or passed")]),
      });
      expect(assess({ ...claim, target: { ...target, claimScope: "implemented" } }, [source]).status).not.toBe("supported");
      expect(assess({ ...claim, target: { ...target, path: undefined } }, [source]).status).not.toBe("supported");
      expect(assess({ ...claim, target: { ...target, path: "tests/*.ts" } }, [source]).status).not.toBe("supported");
    }
    expect(safeDecodeStrict(BriefFactSchema, { kind: "quotation", signals: ["expect"], claimScope: "tested" })._tag).toBe("Failure");
    expect(safeDecodeStrict(BriefFactSchema, { kind: "quotation", path: "tests/*.ts", signals: ["expect"], claimScope: "tested" })._tag).toBe("Failure");
    expect(safeDecodeStrict(BriefFactSchema, { kind: "quotation", path: "tests/clock.test.ts", signals: ["expect"], claimScope: "tested" })._tag).toBe("Success");
    expect(assess({ ...claim, target: { kind: "quotation", path: "src/auth.ts", signals: ["auth"], claimScope: "tested" } }, [observation("runtime", "auth()")]).status).not.toBe("supported");
  });

  it("requires every signal in one observation from the requested path", () => {
    const assess = claimAssessorRegistry.exact_source_quotation!;
    const together = assess(claim, [observation("one", 'const auth = configure("provider");')]);
    expect(together).toMatchObject({ status: "supported", evidenceOrigin: "synthetic" });

    const split = assess(claim, [observation("auth", "const auth = true;"), observation("provider", "provider = true;")]);
    expect(split.status).toBe("unsupported");
    expect(assess(claim, [observation("other", 'auth("provider")', "README.md")]).status).toBe("unsupported");
    expect(assess({ ...claim, target: { kind: "quotation", signals: [] } }, [observation("empty", "anything")]).status).toBe("unsupported");
  });

  it.each([
    ["inline test", "#[cfg(test)] mod tests { #[test] fn checks_clock() { assert_eq!(tick(), 1); } }"],
    ["main-file attribute", "#[cfg(test)] fn checks_clock() { assert_eq!(tick(), 1); }"],
    ["unannotated helper", "fn checks_clock() { assert_eq!(tick(), 1); }"],
    ["commented attribute", "/* #[test] */ fn checks_clock() { assert_eq!(tick(), 1); }"],
    ["ignored inline test", "#[test] #[ignore] fn checks_clock() { assert_eq!(tick(), 1); }"],
  ])("requires manual verification for a Rust %s in an implementation file", (id, excerpt) => {
    const assess = claimAssessorRegistry.exact_source_quotation!;
    const path = "src/clock.rs";
    const target = { kind: "quotation" as const, path, signals: ["assert_eq!(tick(), 1)"], claimScope: "tested" as const };
    const result = assess({ ...claim, target }, [observation(id, excerpt, path)]);
    expect(result).toMatchObject({
      status: "not_assessed", requiredObservationIds: [],
      rationale: expect.stringContaining("recognized test-source path"),
      remainingObligations: ["Manually inspect src/clock.rs at the read revision for embedded Rust test assertions."],
    });
    const wrongPath = assess({ ...claim, target }, [observation(id, excerpt, "src/other.rs")]);
    expect(wrongPath.remainingObligations).not.toContain(result.remainingObligations[0]);
  });

  it("supports a published Rust integration assertion even if ignored without inferring execution", () => {
    const path = "tests/clock.rs";
    const excerpt = "#[test] #[ignore] fn checks_clock() { assert_eq!(tick(), 1); }";
    const target = { kind: "quotation" as const, path, signals: ["assert_eq!(tick(), 1)"], claimScope: "tested" as const };
    expect(claimAssessorRegistry.exact_source_quotation!({ ...claim, target }, [observation("integration", excerpt, path)])).toMatchObject({
      status: "supported",
      limitations: expect.arrayContaining([expect.stringContaining("does not establish that the tests ran or passed")]),
    });
  });

  it("limits changelog quotations to explicitly advertised historical wording", () => {
    const assess = claimAssessorRegistry.exact_source_quotation!;
    const changelog = observation("history", "Added auth provider support", "CHANGELOG.md");
    expect(assess({ ...claim, assertion: "implemented: auth", target: { kind: "quotation", path: "CHANGELOG.md", signals: ["auth", "provider"], claimScope: "implemented" } }, [changelog]).status).toBe("not_assessed");
    expect(assess({ ...claim, assertion: "auth was advertised", target: { kind: "quotation", path: "CHANGELOG.md", signals: ["auth", "provider"], claimScope: "advertised" } }, [changelog]).status).toBe("supported");
    expect(assess({ ...claim, target: { kind: "quotation", path: "CHANGELOG.md", signals: ["auth", "provider"] } }, [changelog]).status).toBe("unsupported");
  });

  it("treats deployment and configuration files as implementation sources", () => {
    // idla q1: datawranglerai's Dockerfile says FROM docker.n8n.io/n8nio/n8n:latest and was reported "No observation was available".
    const assess = claimAssessorRegistry.exact_source_quotation!;
    const image = (path: string) => ({ ...claim, assertion: "implemented: n8n image", target: { kind: "quotation" as const, signals: ["docker.n8n.io/n8nio/n8n"], claimScope: "implemented" as const } });
    for (const path of ["Dockerfile", "deploy/Dockerfile.prod", "docker-compose.yml", "compose.yaml", "k8s/n8n.yaml", "infra/main.tf", "scripts/start.sh", ".env.example", "workflows/support.json"]) {
      expect(assess(image(path), [observation(path, "FROM docker.n8n.io/n8nio/n8n:latest", path)]).status, path).toBe("supported");
    }
    for (const path of ["README.md", "docs/compose.yaml", "package-lock.json"]) {
      expect(assess(image(path), [observation(path, "FROM docker.n8n.io/n8nio/n8n:latest", path)]).status, path).not.toBe("supported");
    }
  });

  it("names out-of-scope observations instead of claiming none were available", () => {
    const assess = claimAssessorRegistry.exact_source_quotation!;
    const implemented = { ...claim, assertion: "implemented: key", target: { kind: "quotation" as const, signals: ["N8N_ENCRYPTION_KEY"], claimScope: "implemented" as const } };
    const result = assess(implemented, [observation("readme", "N8N_ENCRYPTION_KEY=generate-a-random-key-here", "README.md")]);
    expect(result.status).toBe("not_assessed");
    expect(result.rationale).toMatch(/1 observation\(s\) were read.*"implemented" scope; README\.md states the signals/);
    expect(assess(implemented, []).rationale).toBe("No observation was available for the claim's repository and revision context.");
  });

  it("accepts .gitignore as implementation evidence only for claims that name it", () => {
    const assess = claimAssessorRegistry.exact_source_quotation!;
    const ignoreRule = { ...claim, assertion: 'implemented: source .gitignore states: "dist/"', target: { kind: "quotation" as const, path: ".gitignore", signals: ["dist/"], claimScope: "implemented" as const } };
    expect(assess(ignoreRule, [observation("ignore", "dist/", ".gitignore")]).status).toBe("supported");
    // A path-less implementation claim must not be satisfied by an ignore file that merely mentions the signal.
    const pathless = { ...claim, assertion: 'implemented: source states: "ruff"', target: { kind: "quotation" as const, signals: ["ruff"], claimScope: "implemented" as const } };
    expect(assess(pathless, [observation("cache", ".ruff_cache/", ".gitignore")]).status).not.toBe("supported");
  });

  it("allows issue proposals only for proposed claims and annotates closed issues", () => {
    const assess = claimAssessorRegistry.exact_source_quotation!;
    const issue = {
      ...observation("issue", "Proposal: planned support for custom rules", "issues/17"),
      kind: "issue_proposal" as const, url: "https://example.invalid/issues/17", issueState: "closed" as const,
      revisionStatus: "moving_ref" as const,
      anchor: {
        id: "issue-anchor", provider: "mock" as const, repo: "org/repo", path: "issues/17", startLine: 1, endLine: 1,
        matchText: "Proposal: planned support for custom rules", role: "proposed", proofLevel: "partial" as const,
        evidencePolicyVersion: "phase1_exact_quotation_v1" as const, supportMethod: "exact_source_quotation" as const,
      },
    };
    const proposed = { ...claim, assertion: "proposed custom rules", target: { kind: "quotation" as const, path: "issues/17", signals: ["planned support", "custom rules"], claimScope: "proposed" as const } };
    expect(assess(proposed, [issue])).toMatchObject({ status: "supported", limitations: expect.arrayContaining([expect.stringContaining("issue is closed")]) });
    expect(assess({ ...proposed, target: { ...proposed.target, claimScope: "implemented" } }, [issue]).status).not.toBe("supported");
    expect(assess({ ...proposed, target: { kind: "quotation", path: "issues/17", signals: ["planned support", "custom rules"] } }, [issue]).status).not.toBe("supported");
    const repositoryFile = { ...issue, kind: "repository_file" as const, path: "issues/17.md" };
    expect(assess(proposed, [repositoryFile]).status).not.toBe("supported");
  });
});

describe("quotation signals near the cited anchor", () => {
  const assess = claimAssessorRegistry.exact_source_quotation!;
  const excerptStart = 20;
  const excerptEnd = 95;

  function anchoredObservation(path: string, anchorLine: number, sourceLines: Record<number, string>): SourceObservation {
    const lines = Array.from({ length: excerptEnd - excerptStart + 1 }, (_, index) => sourceLines[excerptStart + index] ?? "");
    const source = observation(`line-${anchorLine}`, lines.join("\n"), path);
    return {
      ...source, startLine: excerptStart, endLine: excerptEnd,
      anchor: { ...source.anchor!, startLine: anchorLine, endLine: anchorLine, matchText: sourceLines[anchorLine]! },
    };
  }

  function quotation(path: string, signals: string[]): ClaimSpec {
    return { ...claim, assertion: signals.join(" and "), target: { kind: "quotation", path, signals } };
  }

  const processLines = {
    27: "switch (process.platform) {",
    28: "  case 'win32':",
    29: "    exec('taskkill /pid ' + pid + ' /T /F', callback);",
    30: "    break;",
    31: "  default:",
    82: "    process.kill(pid, signal);",
    83: "}",
  };

  it("rejects a taskkill signal cited at the distant POSIX call", () => {
    const source = anchoredObservation("index.js", 82, processLines);
    expect(assess(quotation("index.js", ["taskkill /pid"]), [source]).status).toBe("unsupported");
  });

  it("supports the same taskkill signal cited at the command", () => {
    const source = anchoredObservation("index.js", 29, processLines);
    expect(assess(quotation("index.js", ["taskkill /pid"]), [source]).status).toBe("supported");
  });

  it("rejects anchors that extend past the actual excerpt", () => {
    const source = anchoredObservation("index.js", 82, processLines);
    const overlong = { ...source, excerpt: source.excerpt!.split("\n").slice(0, 63).join("\n"),
      anchor: { ...source.anchor!, endLine: 83 } };
    expect(assess(quotation("index.js", ["process.kill"]), [overlong]).status).toBe("unsupported");
  });

  it("rejects a required signal 40 lines from the citation even when the signals also co-occur there", () => {
    const source = anchoredObservation("index.js", 30, {
      30: "function run() {",
      42: "  checkStatus();",
      66: "  checkStatus();",
      70: "  retryRequest();",
      71: "}",
    });
    expect(assess(quotation("index.js", ["checkStatus", "retryRequest"]), [source]).status).toBe("unsupported");
  });

  it("supports two signals near a one-line citation, including the last line in the window", () => {
    const source = anchoredObservation("index.js", 30, {
      30: "function run() {",
      36: "  checkStatus();",
      42: "  retryRequest();",
      43: "}",
    });
    expect(assess(quotation("index.js", ["checkStatus", "retryRequest"]), [source]).status).toBe("supported");
  });

  it("keeps a cited import as a partial lead when the only substantive use is distant", () => {
    const source = anchoredObservation("index.js", 40, {
      27: "import {",
      28: "  retryRequest,",
      29: "} from './requests.js';",
      40: "function run() {",
      80: "  retryRequest();",
      81: "}",
    });
    expect(assess(quotation("index.js", ["retryRequest"]), [source]).status).toBe("partial");
  });
});

describe("import-only mentions are leads, not implementation proof", () => {
  const assess = claimAssessorRegistry.exact_source_quotation!;
  const implemented: ClaimSpec = { ...claim, assertion: "implemented: PostToolUseOutcome", target: { kind: "quotation", signals: ["PostToolUseOutcome"], claimScope: "implemented" } };
  const rs = (id: string, text: string) => observation(id, text, "codex-rs/core/src/hook_runtime.rs");

  it("demotes a signal that appears only on import/use lines to partial", () => {
    for (const text of ["use codex_hooks::PostToolUseOutcome;", "import { PostToolUseOutcome } from './hooks';", "from hooks import PostToolUseOutcome", "const { PostToolUseOutcome } = require('./hooks');", "export { PostToolUseOutcome } from './hooks';"]) {
      const result = assess(implemented, [rs("imp", text)]);
      expect(result.status, text).toBe("partial");
      expect(result.rationale).toMatch(/only on import/i);
    }
  });

  it("supports a signal used outside import lines", () => {
    const text = "use codex_hooks::PostToolUseOutcome;\nlet outcome: PostToolUseOutcome = run_hooks(&input);";
    const multi = { ...rs("body", text), endLine: 2, anchor: { ...rs("body", text).anchor!, endLine: 2 } };
    const result = assess(implemented, [multi]);
    expect(result.status).toBe("supported");
  });

  it("leaves documentation/advertised quotations unaffected", () => {
    const advertised: ClaimSpec = { ...claim, assertion: "advertised", target: { kind: "quotation", path: "README.md", signals: ["import"], claimScope: "advertised" } };
    expect(assess(advertised, [observation("doc", "import is documented here", "README.md")]).status).toBe("supported");
  });
});

describe("import blocks and signal proximity", () => {
  const assess = claimAssessorRegistry.exact_source_quotation!;
  const bounded = (id: string, text: string, path = "src/hooks/index.ts") => {
    const lines = text.split("\n").length;
    const o = observation(id, text, path);
    return { ...o, endLine: lines, anchor: { ...o.anchor!, endLine: lines } };
  };
  const implemented = (signals: string[]): ClaimSpec => ({ ...claim, assertion: `implemented: ${signals.join(", ")}`, target: { kind: "quotation", signals, claimScope: "implemented" } });

  it("treats names inside a multi-line import block as import-only", () => {
    const text = "import {\n  type PostToolUseOutcome,\n  runHooks,\n} from './engine';\nexport const x = 1;";
    expect(assess(implemented(["PostToolUseOutcome"]), [bounded("blk", text)]).status).toBe("partial");
  });

  it.each(["import type", "export"])("treats a commented multiline %s as import-only", (opener) => {
    const text = `${opener} {\n  /* c */\n  runHooks,\n} from './hooks';`;
    expect(assess(implemented(["runHooks"]), [bounded("commented", text)]).status).toBe("partial");
  });

  it("ignores import syntax inside a template literal", () => {
    const text = "const code = `\nimport {\n  runHooks,\n} from './hooks';\n`;";
    expect(assess(implemented(["runHooks"]), [bounded("template", text)]).status).toBe("supported");
  });

  it("grades an import containing 32,000 comment markers within 200 ms", () => {
    const text = `import {\n  /* ${"//x".repeat(32_000)}\r comment ends here */\n  runHooks,\n} from './hooks';`;
    const observed = bounded("long-comment", text);
    const claim = implemented(["runHooks"]);
    const started = performance.now();
    const result = assess(claim, [observed]);
    expect(performance.now() - started).toBeLessThan(200);
    expect(result.status).toBe("partial");
  });

  it.each([
    ["split import", 'import\n{\n  runHooks,\n  config\n}\nfrom "./engine"'],
    ["type import", "import type {\n  runHooks,\n  config\n}\nfrom './engine'"],
    ["split re-export", "export {\n  runHooks,\n  config\n}\nfrom './engine'"],
  ])("treats a %s as a reference and recognizes the following implementation", (_label, text) => {
    expect(assess(implemented(["runHooks"]), [bounded("import", text)]).status).toBe("partial");
    expect(assess(implemented(["runHooks"]), [bounded("body", `${text}\nrunHooks();`)]).status).toBe("supported");
  });

  it("does not mistake destructuring exports for an import block", () => {
    const text = "import { convexAuth } from '@convex-dev/auth/server';\nexport const { auth, signIn } = convexAuth({\n  providers: [],\n});";
    expect(assess(implemented(["convexAuth"]), [bounded("destructure", text, "convex/auth.ts")]).status).toBe("supported");
  });

  it("treats Rust use blocks as imports", () => {
    const text = "use crate::events::{\n    PostToolUseOutcome,\n    PreToolUseOutcome,\n};\nfn main() {}";
    expect(assess(implemented(["PostToolUseOutcome"]), [bounded("rs", text, "src/lib.rs")]).status).toBe("partial");
  });

  it("requires several signals to co-occur within a small window", () => {
    const far = ["Each string is capped at 10,000 characters.", ...Array.from({ length: 19 }, () => "filler"), "`updatedToolOutput` hooks"].join("\n");
    const near = "updatedToolOutput replaces the output; it is capped at 10,000 characters.";
    const advertised: ClaimSpec = { ...claim, assertion: "advertised", target: { kind: "quotation", path: "docs/HOOKS.md", signals: ["updatedToolOutput", "10,000"], claimScope: "advertised" } };
    expect(assess(advertised, [bounded("far", far, "docs/HOOKS.md")]).status).toBe("unsupported");
    expect(assess(advertised, [bounded("near", near, "docs/HOOKS.md")]).status).toBe("supported");
  });
});
