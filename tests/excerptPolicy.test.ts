import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { collectEvidence, type ProofTargets } from "../src/core/collectEvidence.js";
import { claimAssessorRegistry } from "../src/core/assessment/types.js";
import { draftBriefFromGoal } from "../src/core/brief/draftBriefFromGoal.js";
import { proofTargetsFromBrief } from "../src/core/brief/proofTargets.js";
import type { EvidenceProvider } from "../src/adapters/EvidenceProvider.js";
import { MockEvidenceProvider } from "../src/adapters/MockEvidenceProvider.js";
import type { CandidateRepo } from "../src/schemas/index.js";

const candidate: CandidateRepo = { repo: "acme/flows", owner: "acme", name: "flows", defaultBranch: "main", discoveredBy: ["p1"], matchedPaths: ["workflows/support.json"], candidateSignals: [] };
const targets: ProofTargets = { goal: "gmail drafts", goalKind: "research", requirements: [{ key: "q4_0_0", description: "gmail and draft", required: true, signals: ["n8n-nodes-base.gmail", "draft"] }], likelyFiles: [], ecosystem: [], requiredConcepts: [] };

/** A >8 KB export: a decoy first mention at line 5, the real co-occurrence near line 300. */
function largeExport(): string {
  const lines = Array.from({ length: 400 }, (_, index) => `    "padding_${index}": "${"x".repeat(40)}",`);
  lines[4] = '    "type": "n8n-nodes-base.gmail",';
  lines[299] = '    "type": "n8n-nodes-base.gmail",';
  lines[305] = '    "resource": "draft",';
  return lines.join("\n");
}

function provider(content: string): EvidenceProvider {
  return {
    name: "github",
    searchCapabilities: () => ({ capabilityVersion: "test", revisionPinning: false, supportedQualifiers: { codeSearch: [], repoSearch: [] }, codeSearch: true, repoSearch: true, issues: false, batch: { codeSearch: true, repoSearch: false } }),
    searchCode: async () => [], searchRepos: async () => [],
    getRepoMetadata: async ({ repo }) => ({ repo, owner: "acme", name: "flows" }),
    getFile: async ({ repo, path }) => ({ provider: "github", repo, path, readStatus: "complete", content }),
  };
}

describe("excerpt policy for large files", () => {
  it("keeps the hit cluster that states the most signals, not the window around the first mention", async () => {
    const content = largeExport();
    expect(content.length).toBeGreaterThan(8_192);
    const collected = await collectEvidence(provider(content), targets, candidate, () => new Date(0));
    const observation = collected.observations[0]!;
    expect(observation.excerpt).toContain("n8n-nodes-base.gmail");
    expect(observation.excerpt).toContain('"resource": "draft"');
    expect(observation.startLine).toBeLessThanOrEqual(300);
    expect(observation.endLine).toBeGreaterThanOrEqual(306);
    expect(observation.startLine).toBeGreaterThan(5);
    const assess = claimAssessorRegistry.exact_source_quotation!;
    const verdict = assess({ claimId: "c", questionId: "q4", subject: { repo: "acme/flows" }, assertion: "gmail draft", target: { kind: "quotation", signals: ["n8n-nodes-base.gmail", "draft"], claimScope: "implemented" } }, collected.observations);
    expect(verdict.status).toBe("supported");
    // The densest cluster leads; every retained anchor lies inside some kept window.
    expect(collected.anchors.every((anchor) => collected.observations.some((item) => anchor.startLine! >= item.startLine! && anchor.startLine! <= item.endLine!))).toBe(true);
  });

  it("keeps one anchor per signal and the whole file when it is small", async () => {
    const content = ['{ "type": "n8n-nodes-base.gmail", "resource": "draft" }', '{ "type": "n8n-nodes-base.gmail" }'].join("\n");
    const collected = await collectEvidence(provider(content), targets, candidate, () => new Date(0));
    expect(collected.observations[0]?.excerpt).toBe(content);
    expect(collected.anchors.map((anchor) => [anchor.matchedSignal, anchor.startLine])).toEqual([["n8n-nodes-base.gmail", 1], ["draft", 1]]);
  });
});

describe("questions that share one large file", () => {
  const sharedTargets: ProofTargets = {
    goal: "worksheet reads", goalKind: "research", likelyFiles: [], ecosystem: [], requiredConcepts: [],
    requirements: [
      { key: "q1_0_0", description: "expected_headers", required: true, signals: ["expected_headers"] },
      { key: "q2_0_0", description: "batch_get", required: true, signals: ["batch_get"] },
    ],
  };

  function sharedFile(): string {
    const lines = Array.from({ length: 1500 }, (_, index) => `    # padding ${index} ${"x".repeat(40)}`);
    lines[100] = "    def get_all_records(self, expected_headers=None):";
    lines[101] = "        return expected_headers";
    lines[1200] = "    def batch_get(self, ranges):";
    lines[1201] = "        return ranges";
    return lines.join("\n");
  }

  function supports(signals: string[], observations: Parameters<typeof claimAssessorRegistry.exact_source_quotation>[1]) {
    return claimAssessorRegistry.exact_source_quotation!({
      claimId: "c", questionId: "q", subject: { repo: "acme/flows" }, assertion: signals.join(" "),
      target: { kind: "quotation", signals, claimScope: "implemented" },
    }, observations).status;
  }

  it("keeps a window for every question's facts, not only the densest cluster", async () => {
    const collected = await collectEvidence(provider(sharedFile()), sharedTargets, candidate, () => new Date(0));
    expect(supports(["expected_headers"], collected.observations)).toBe("supported");
    expect(supports(["batch_get"], collected.observations)).toBe("supported");
    // Windows stay separate: unrelated regions are never joined into invented code.
    expect(supports(["expected_headers", "batch_get"], collected.observations)).not.toBe("supported");
    expect(new Set(collected.observations.map((item) => item.id)).size).toBe(collected.observations.length);
  });

  it("keeps each window an exact slice of the file, with its own hash and a retained anchor", async () => {
    const content = sharedFile();
    const lines = content.split("\n");
    const collected = await collectEvidence(provider(content), sharedTargets, candidate, () => new Date(0));
    expect(collected.observations.length).toBeGreaterThan(1);
    for (const item of collected.observations) {
      expect(item.excerpt).toBe(lines.slice(item.startLine! - 1, item.endLine).join("\n"));
      expect(item.contentHash).toBe(createHash("sha256").update(item.excerpt!).digest("hex"));
    }
    for (const anchor of collected.anchors) {
      expect(collected.observations.some((item) => anchor.startLine! >= item.startLine! && anchor.startLine! <= item.endLine!)).toBe(true);
    }
  });

  it("bounds how many windows one file may keep", async () => {
    const lines = Array.from({ length: 4000 }, (_, index) => `# padding ${index} ${"x".repeat(40)}`);
    for (let index = 0; index < 40; index += 1) lines[index * 100 + 10] = "expected_headers = 1";
    const collected = await collectEvidence(provider(lines.join("\n")), sharedTargets, candidate, () => new Date(0));
    expect(collected.observations.length).toBeLessThanOrEqual(8);
    expect(collected.observations.length).toBeGreaterThan(1);
  });
});

// Ported from upstream 869038a/f6e5d82 (origin/main) onto ProofTargets.
describe("source evidence windows", () => {
  const path = "src/lifecycle.ts";
  const lifecycle: CandidateRepo = { repo: "org/lifecycle", owner: "org", name: "lifecycle", defaultBranch: "main", discoveredBy: [], matchedPaths: [path], candidateSignals: [] };

  async function collect(lines: string[], signals: string[], sourcePath = path) {
    const mock = new MockEvidenceProvider();
    mock.getFile = async (input) => ({ provider: "mock", repo: input.repo, path: input.path, content: lines.join("\n") });
    const lifecycleTargets: ProofTargets = {
      goal: "Research lifecycle behavior", goalKind: "research", likelyFiles: [sourcePath], ecosystem: [], requiredConcepts: [],
      requirements: signals.map((signal, index) => ({ key: `fact-${index}`, description: signal, required: true, signals: [signal] })),
    };
    return collectEvidence(mock, lifecycleTargets, { ...lifecycle, matchedPaths: [sourcePath] });
  }

  function assess(signals: string[], observations: Awaited<ReturnType<typeof collect>>["observations"], sourcePath = path) {
    return claimAssessorRegistry.exact_source_quotation!({
      claimId: "lifecycle", questionId: "lifecycle", subject: { repo: lifecycle.repo }, assertion: signals.join(" and "),
      target: { kind: "quotation", path: sourcePath, signals, claimScope: "implemented" },
    }, observations);
  }

  function supports(signals: string[], observations: Awaited<ReturnType<typeof collect>>["observations"]) {
    return assess(signals, observations).status;
  }

  const importCases = [
    { name: "import after a regex literal", text: "const regex = /[/*'\"]/;\nimport { startWidget } from 'pkg';", main: "partial" },
    { name: "import after JSX text", text: "const view = <span>/*</span>;\nimport { startWidget } from 'pkg';", path: "src/widget.tsx", main: "partial" },
    { name: "Unicode import binding", text: 'import {\n  启动部件,\n} from "pkg";', signal: "启动部件", main: "partial" },
    { name: "absolute Rust use block", text: "use ::pkg::{\n  startWidget,\n};", path: "src/lib.rs", main: "partial" },
    { name: "commented import", text: "import type {\n  /* comment */\n  startWidget,\n} from 'pkg';", main: "partial" },
    { name: "commented re-export", text: "export {\n  /* comment */\n  startWidget,\n} from 'pkg';", main: "partial" },
    { name: "namespace re-export", text: "export * as startWidget from 'pkg';", main: "supported", expected: "partial" },
    { name: "named re-export", text: "export { startWidget } from 'pkg';", main: "partial" },
    { name: "Python from import", text: "from pkg.widgets import startWidget", path: "src/widget.py", main: "partial" },
    { name: "CommonJS require", text: "const { startWidget } = require('pkg');", main: "partial" },
    { name: "C include", text: '#include "startWidget.h"', path: "src/widget.c", main: "not_assessed" },
    { name: "ordinary call", text: "startWidget();", main: "supported" },
    { name: "destructuring export", text: "export const { startWidget } = widgets;", main: "supported" },
    { name: "import followed by a call", text: "import { startWidget } from 'pkg';\nstartWidget();", main: "supported" },
    { name: "split import opener", text: "import\n{\n  startWidget,\n}\nfrom 'pkg';", main: "supported", expected: "partial" },
    { name: "import inside a template literal", text: "const code = `\nimport {\n  startWidget,\n} from 'pkg';\n`;", main: "partial", expected: "supported" },
  ];

  // The main column was measured with the assessor at 571cc2c. The explicit
  // overrides preserve support for template text and recognize split/reference syntax.
  it.each(importCases)("preserves import classification for $name", async ({ text, signal = "startWidget", path: sourcePath = path, main, expected }) => {
    const { observations } = await collect(text.split("\n"), [signal], sourcePath);
    expect(assess([signal], observations, sourcePath).status).toBe(expected ?? main);
  });

  it("keeps import context for a cropped Unicode binding", async () => {
    const lines = ["import {", ...Array<string>(30).fill("  // padding"), "  启动部件,", '} from "pkg";',
      ...Array<string>(400).fill(`// ${"x".repeat(35)}`)];
    const { observations } = await collect(lines, ["启动部件"]);
    expect(supports(["启动部件"], observations)).toBe("partial");
  });

  it("cites line 46 when 25 wrong-case hits precede the exact calls", async () => {
    const lines = [...Array<string>(25).fill("STARTWIDGET(); WRITEWIDGET();"), ...Array<string>(20).fill("// padding"), "startWidget(); writeWidget();"];
    const signals = ["startWidget", "writeWidget"];
    const brief = draftBriefFromGoal("Find how widgets are started and written");
    brief.questions[0]!.obligations[0]!.facts = [{ kind: "quotation", path, signals, claimScope: "implemented" }];
    const { observations } = await collectEvidence(provider(lines.join("\n")), proofTargetsFromBrief(brief), lifecycle);
    const result = assess(signals, observations);
    expect(result.status).toBe("supported");
    expect(observations.find(({ id }) => id === result.requiredObservationIds[0])?.anchor?.startLine).toBe(46);
  });

  it("cites both the Windows and POSIX calls in distinct windows of one small file", async () => {
    const lines = Array<string>(82).fill("// source");
    lines[28] = "exec('taskkill /pid ' + pid);";
    lines[81] = "process.kill(pid, signal);";
    const { anchors, observations } = await collect(lines, ["taskkill", "process.kill"]);
    expect(anchors.map((anchor) => anchor.startLine)).toEqual([29, 82]);
    for (const [signal, line] of [["taskkill", 29], ["process.kill", 82]] as const) {
      const result = claimAssessorRegistry.exact_source_quotation!({
        claimId: signal, questionId: "lifecycle", subject: { repo: lifecycle.repo }, assertion: signal,
        target: { kind: "quotation", path, signals: [signal], claimScope: "implemented" },
      }, observations);
      expect(result.status).toBe("supported");
      expect(observations.find((observation) => observation.id === result.requiredObservationIds[0])?.anchor?.startLine).toBe(line);
    }
  });

  it("keeps taskkill unsupported when only the POSIX call is present", async () => {
    const lines = Array<string>(82).fill("// source");
    lines[81] = "process.kill(pid, signal);";
    const { observations } = await collect(lines, ["taskkill", "process.kill"]);
    expect(supports(["process.kill"], observations)).toBe("supported");
    expect(supports(["taskkill"], observations)).toBe("unsupported");
  });

  it.each([19, 400])("supports calls 18 lines apart with overlapping citations in a %i-line file", async (length) => {
    const lines = Array<string>(length).fill(`// ${"x".repeat(35)}`);
    lines[0] = "scheduleAfter();";
    lines[18] = "spawnInvokedChild();";
    const { observations } = await collect(lines, ["scheduleAfter", "spawnInvokedChild"]);
    expect(supports(["scheduleAfter"], observations)).toBe("supported");
    expect(supports(["spawnInvokedChild"], observations)).toBe("supported");
  });

  it("prefers a substantive citation over an earlier import-only citation", async () => {
    const lines = Array<string>(45).fill("// source");
    lines[0] = "scheduleAfter();";
    lines[25] = "import { scheduleAfter } from './scheduler';";
    lines[44] = "spawnInvokedChild();";
    const { observations } = await collect(lines, ["scheduleAfter", "spawnInvokedChild"]);
    const result = claimAssessorRegistry.exact_source_quotation!({
      claimId: "schedule", questionId: "lifecycle", subject: { repo: lifecycle.repo }, assertion: "scheduleAfter",
      target: { kind: "quotation", path, signals: ["scheduleAfter"], claimScope: "implemented" },
    }, observations);
    expect(result.status).toBe("supported");
    expect(observations.find((item) => item.id === result.requiredObservationIds[0])?.anchor?.startLine).toBe(1);
  });

  it.each([23, 400])("cites the middle hit when it is the only window covering all three signals in a %i-line file", async (length) => {
    const lines = Array<string>(length).fill(`// ${"x".repeat(35)}`);
    lines[0] = "prepareRequest();";
    lines[11] = "sendRequest();";
    lines[22] = "finishRequest();";
    const signals = ["prepareRequest", "sendRequest", "finishRequest"];
    const brief = draftBriefFromGoal("Find how requests are handled");
    brief.questions[0]!.obligations[0]!.facts = [{ kind: "quotation", path, signals, claimScope: "implemented" }];
    const { observations } = await collectEvidence(provider(lines.join("\n")), proofTargetsFromBrief(brief), lifecycle);
    const result = claimAssessorRegistry.exact_source_quotation!({
      claimId: "request", questionId: "lifecycle", subject: { repo: lifecycle.repo }, assertion: signals.join(" and "),
      target: { kind: "quotation", path, signals, claimScope: "implemented" },
    }, observations);
    expect(result.status).toBe("supported");
    expect(observations.find((item) => item.id === result.requiredObservationIds[0])?.anchor?.startLine).toBe(12);
  });

  it("cites the exact middle hit despite lowercase decoys near the primary citation", async () => {
    const lines = Array<string>(100).fill("// source");
    const signals = ["prepareRequest", "sendRequest", "finishRequest"];
    for (const [index, signal] of signals.entries()) {
      lines[index * 11] = `${signal}();`;
      lines[74 + index * 3] = `${signal.toLowerCase()}();`;
    }
    const brief = draftBriefFromGoal("Find how requests are handled");
    brief.questions[0]!.obligations[0]!.facts = [{ kind: "quotation", path, signals, claimScope: "implemented" }];
    const { observations } = await collectEvidence(provider(lines.join("\n")), proofTargetsFromBrief(brief), lifecycle);
    const result = claimAssessorRegistry.exact_source_quotation!({
      claimId: "request", questionId: "lifecycle", subject: { repo: lifecycle.repo }, assertion: signals.join(" and "),
      target: { kind: "quotation", path, signals, claimScope: "implemented" },
    }, observations);
    expect(result.status).toBe("supported");
    expect(observations.find((item) => item.id === result.requiredObservationIds[0])?.anchor?.startLine).toBe(12);
  });

  it("treats a signal in a cropped multiline import as import-only", async () => {
    const lines = Array<string>(400).fill(`// ${"x".repeat(35)}`);
    lines[0] = "import {";
    for (let index = 1; index < 20; index += 1) lines[index] = `  helper${index},`;
    lines[20] = "  scheduleAfter } from './scheduler';";
    const { observations } = await collect(lines, ["scheduleAfter"]);
    expect(supports(["scheduleAfter"], observations)).toBe("partial");
    expect(observations[0]?.startLine).toBe(1);
  });

  it("retains the opener and terminator when cropping a split multiline import", async () => {
    const lines = Array<string>(400).fill(`// ${"x".repeat(35)}`);
    lines[0] = "import";
    lines[1] = "{";
    for (let index = 2; index < 40; index += 1) lines[index] = `  helper${index},`;
    lines[20] = "  scheduleAfter,";
    lines[40] = "}";
    lines[41] = 'from "./scheduler"';
    const { observations } = await collect(lines, ["scheduleAfter"]);
    expect(supports(["scheduleAfter"], observations)).toBe("partial");
    expect(observations[0]).toMatchObject({ startLine: 1, endLine: 42 });
  });

  it("keeps both boundaries of a 41-line commented import in a 400-line file", async () => {
    const lines = Array<string>(400).fill(`// ${"x".repeat(35)}`);
    lines[70] = "import type {";
    lines[71] = "  /* comment";
    lines[89] = "  */";
    lines[90] = "  scheduleAfter,";
    lines[110] = "} from './scheduler';";
    const { observations } = await collect(lines, ["scheduleAfter"]);
    expect(observations[0]).toMatchObject({ startLine: 71, endLine: 111 });
    expect(supports(["scheduleAfter"], observations)).toBe("partial");
  });

  it("preserves independent facts far apart in one file with exact ranges and hashes", async () => {
    const lines = Array.from({ length: 1800 }, (_, index) => `// filler ${index} ${"x".repeat(30)}`);
    lines[40] = "scheduleAfter();";
    lines[1200] = "spawnInvokedChild();";
    lines[1500] = "stopInvokedChild();";
    const result = await collect(lines, ["scheduleAfter", "spawnInvokedChild", "stopInvokedChild"]);
    for (const signal of ["scheduleAfter", "spawnInvokedChild", "stopInvokedChild"]) {
      expect(supports([signal], result.observations)).toBe("supported");
    }
    expect(new Set(result.observations.map((item) => item.id)).size).toBe(result.observations.length);
    for (const item of result.observations) {
      expect(item.excerpt).toBe(lines.slice(item.startLine! - 1, item.endLine).join("\n"));
      expect(item.contentHash).toBe(createHash("sha256").update(item.excerpt!).digest("hex"));
      expect(item.resolvedRevision).toMatch(/^[a-f0-9]{40}$/);
    }
    // Distinct windows must never be concatenated into invented nearby code.
    expect(supports(["scheduleAfter", "stopInvokedChild"], result.observations)).not.toBe("supported");
  });

  it("keeps a later usage cluster when the first occurrence is an isolated declaration", async () => {
    const lines = Array.from({ length: 1200 }, () => `// ${"x".repeat(35)}`);
    lines[5] = "declare function fromPromise(): void;";
    lines[900] = "fromPromise(({ signal }) => fetch(url, { signal }));";
    const result = await collect(lines, ["fromPromise", "signal"]);
    expect(supports(["fromPromise", "signal"], result.observations)).toBe("supported");
  });
});

it("keeps independent citations for documentation that the brief can assess", async () => {
  const path = "README.md";
  const docs = { ...candidate, matchedPaths: [path] };
  const signals = ["scheduled retries", "incremental backoff"];
  const lines = Array<string>(19).fill("");
  lines[0] = "Supports scheduled retries.";
  lines[18] = "Offers incremental backoff.";
  const brief = draftBriefFromGoal("Find advertised retry capabilities");
  brief.questions[0]!.obligations[0]!.facts = signals.map((signal) => ({
    kind: "quotation", path, signals: [signal], claimScope: "advertised",
  }));
  const { observations } = await collectEvidence(provider(lines.join("\n")), proofTargetsFromBrief(brief), docs);
  for (const signal of signals) {
    const verdict = claimAssessorRegistry.exact_source_quotation!({
      claimId: signal, questionId: "q", subject: { repo: docs.repo }, assertion: signal,
      target: { kind: "quotation", path, signals: [signal], claimScope: "advertised" },
    }, observations);
    expect(verdict.status).toBe("supported");
  }
});
