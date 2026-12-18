import { decodeSync, isRuntimeSchema, literalOptions, safeDecode, safeDecodeStrict, toStrictJsonSchema } from "../src/schemas/schemaHelpers.js";
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { findImplementationsInputSchema } from "../src/core/contracts/findImplementations.js";
import * as exportedSchemas from "../src/schemas/index.js";
import {
  CandidateRepoSchema,
  ClaimAssessmentSchema,
  ClaimEvidenceOriginSchema,
  EvidenceAnchorSchema,
  EvidencePolicyVersionSchema,
  FeatureSpecSchema,
  RepoPatternExplanationSchema,
  ResearchRunV2Schema,
  SearchProbeSchema,
  ResearchBriefSchema,
} from "../src/schemas/index.js";

describe("schemas match the kit's JSON schema contracts", () => {
  it("covers every exported Effect schema's required keys and enums in JSON Schema contracts", async () => {
    const names = (await (await import("node:fs/promises")).readdir(new URL("../schemas/", import.meta.url))).filter((name) => name.endsWith(".schema.json"));
    const files = await Promise.all(names.map(async (name) => JSON.parse(await readFile(new URL(`../schemas/${name}`, import.meta.url), "utf8")) as JsonSchemaNode));
    const nodes: JsonSchemaNode[] = [];
    for (const file of files) collectJsonSchemaNodes(file, nodes);
    const contracts = Object.entries(exportedSchemas).filter(([name, value]) => name.endsWith("Schema") && isRuntimeSchema(value));
    expect(contracts.length).toBeGreaterThan(40);
    expect(names).toHaveLength(19);

    for (const [name, schema] of contracts) {
      if (!isRuntimeSchema(schema)) throw new Error(`Expected a schema for ${name}`);
      const generated: JsonSchemaNode[] = [];
      collectJsonSchemaNodes(toStrictJsonSchema(schema), generated);
      const requiredGroups = generated.flatMap((node) => node.type === "object" ? [node.required ?? []] : []);
      const enumGroups = generated.map(jsonEnumValues).filter((values) => values.length > 0);
      for (const required of requiredGroups) {
        expect(nodes.some((node) => sameSet(node.required ?? [], required)), `${name} required keys: ${required.join(", ")}`).toBe(true);
      }
      for (const values of enumGroups) {
        expect(nodes.some((node) => sameSet(jsonEnumValues(node), values)), `${name} enum: ${JSON.stringify(values)}`).toBe(true);
      }
    }
  });

  it("keeps evidence policy version enums aligned across generated JSON schemas", async () => {
    const expected = literalOptions(EvidencePolicyVersionSchema);
    const [claimSchema, anchorSchema, runSchema] = await Promise.all([
      readFile(new URL("../schemas/claim_assessment.schema.json", import.meta.url), "utf8").then((raw) => JSON.parse(raw)),
      readFile(new URL("../schemas/evidence_anchor.schema.json", import.meta.url), "utf8").then((raw) => JSON.parse(raw)),
      readFile(new URL("../schemas/research_run.schema.json", import.meta.url), "utf8").then((raw) => JSON.parse(raw)),
    ]) as [{ properties: { evidencePolicyVersion: { enum: string[] }; evidenceOrigin: { enum: string[] } } }, { properties: { evidencePolicyVersion: { enum: string[] } } }, { properties: { evidencePolicyVersion: { enum: string[] }; explanations: { items: { properties: { evidencePolicyVersion: { enum: string[] } } } } } }];
    expect(claimSchema.properties.evidencePolicyVersion.enum).toEqual(expected);
    expect(claimSchema.properties.evidenceOrigin.enum).toEqual(literalOptions(ClaimEvidenceOriginSchema));
    expect(anchorSchema.properties.evidencePolicyVersion.enum).toEqual(expected);
    expect(runSchema.properties.evidencePolicyVersion.enum).toEqual(expected);
    expect(runSchema.properties.explanations.items.properties.evidencePolicyVersion.enum).toEqual(expected);

    const assessment = {
      claimId: "c1", questionId: "q1", subject: { repo: "org/repo" }, assertion: "claim", requiredObservationIds: [],
      status: "supported", method: "exact_source_quotation", assessorOrigin: "engine", evidencePolicyVersion: expected[0],
      rationale: "checked", remainingObligations: [], limitations: [],
    };
    expect(safeDecode(ClaimAssessmentSchema, assessment)._tag).toBe("Success");
    expect(validateSchemaShape(claimSchema, assessment)).toBe(true);
    expect(safeDecode(ClaimAssessmentSchema, { ...assessment, evidencePolicyVersion: "unknown" })._tag).toBe("Failure");
    expect(validateSchemaShape(claimSchema, { ...assessment, evidencePolicyVersion: "unknown" })).toBe(false);
  });

  it("accepts the example feature spec fixture", async () => {
    const raw = JSON.parse(
      await readFile(new URL("../examples/next_convex_magic_link.feature.json", import.meta.url), "utf8"),
    );
    expect(() => decodeSync(FeatureSpecSchema, raw)).not.toThrow();
  });

  it("rejects unknown caller brief keys in both Effect and JSON Schema", async () => {
    const brief = {
      id: "strict-brief", revision: 1, goal: "Find an example",
      questions: [{ id: "q1", statement: "Where?", intentHints: ["implementation_behavior"], required: true, answerScope: "one", obligations: [{ facts: [{ kind: "quotation", signals: ["example"] }], combine: "all", scope: "same_repository" }] }],
      mechanisms: [], vocabulary: [], seeds: [], allowedSourceKinds: ["repository_file"],
      budgets: { maxQuestions: 6, queryUnits: 1, reconnaissanceReads: 1, fileReads: 1, fileReadsPerRepo: 1, refinementRounds: 0, refinementProbes: 0, deadlineMs: 1000 },
      readiness: { status: "ready" }, lookupOutcomes: [], unexpected: true,
    };
    const jsonSchema = JSON.parse(await readFile(new URL("../schemas/research_brief.schema.json", import.meta.url), "utf8")) as Record<string, unknown>;
    expect(safeDecodeStrict(ResearchBriefSchema, brief)._tag).toBe("Failure");
    expect(validateSchemaShape(jsonSchema, brief)).toBe(false);
    expect(jsonSchema.additionalProperties).toBe(false);
  });

  it("accepts the example probes fixture", async () => {
    const raw = JSON.parse(
      await readFile(new URL("../examples/next_convex_magic_link.probes.json", import.meta.url), "utf8"),
    ) as Array<{ synthetic: boolean; provenance: string }>;
    expect(raw.length).toBeGreaterThan(0);
    expect(raw.every((probe) => probe.synthetic && probe.provenance.includes("Illustrative"))).toBe(true);
    for (const probe of raw) expect(() => decodeSync(SearchProbeSchema, probe)).not.toThrow();
  });

  it("accepts the sample research run candidates", async () => {
    const raw = JSON.parse(
      await readFile(new URL("../examples/sample_research_run.json", import.meta.url), "utf8"),
    ) as { candidates: unknown[]; schemaVersion: number; synthetic: boolean; provenance: string };
    expect(raw.schemaVersion).toBe(2);
    expect(raw.synthetic).toBe(true);
    expect(raw.provenance).toContain("not a conversion or upgrade");
    expect(safeDecode(ResearchRunV2Schema, raw)._tag).toBe("Success");
    for (const candidate of raw.candidates) {
      expect(() => decodeSync(CandidateRepoSchema, candidate)).not.toThrow();
    }
  });

  it("rejects invalid feature specs", () => {
    expect(() => decodeSync(FeatureSpecSchema, { goal: "x" })).toThrow();
    expect(() =>
      decodeSync(FeatureSpecSchema, {
        featureKey: "",
        goal: "x",
        feature: "y",
        stack: [],
        requiredConcepts: [],
        proofRequirements: [],
      }),
    ).toThrow();
  });

  it("rejects invalid evidence anchors", () => {
    expect(() =>
      decodeSync(EvidenceAnchorSchema, {
        id: "e1",
        provider: "not-a-provider",
        path: "a.ts",
        role: "x",
        proofLevel: "proved",
      }),
    ).toThrow();
    expect(() =>
      decodeSync(EvidenceAnchorSchema, {
        id: "e1",
        provider: "mock",
        path: "a.ts",
        role: "x",
        proofLevel: "proved",
        startLine: 0,
      }),
    ).toThrow();
  });

  it("validates a repository explanation against both Effect and the JSON Schema contract", async () => {
    const researchSchema = JSON.parse(
      await readFile(new URL("../schemas/research_run.schema.json", import.meta.url), "utf8"),
    ) as { properties: { explanations: { items: Record<string, unknown> } } };
    const explanationSchema = researchSchema.properties.explanations.items;
    const explanation = {
      repo: "acme/example",
      evidencePolicyVersion: "phase1_exact_quotation_v1",
      evidenceOrigin: "repository_observation",
      source: "hybrid",
      answers: [{ question: "Where?", answer: "Unassessed.", evidence: [], confidence: 0.5, verified: false }],
      implementationMap: {
        dependencies: [], files: [], serverFlow: [], clientFlow: [], environmentVariables: [], pitfalls: [],
      },
      warnings: [],
    };

    expect(decodeSync(RepoPatternExplanationSchema, explanation)).toEqual(explanation);
    expect(validateSchemaShape(explanationSchema, explanation)).toBe(true);

    const withoutConfidence = {
      ...explanation,
      answers: [{ question: "Where?", answer: "Unassessed.", evidence: [], verified: false }],
    };
    expect(decodeSync(RepoPatternExplanationSchema, withoutConfidence)).toEqual(withoutConfidence);
    expect(validateSchemaShape(explanationSchema, withoutConfidence)).toBe(true);

    const missingSource = { ...explanation } as Record<string, unknown>;
    delete missingSource.source;
    expect(safeDecode(RepoPatternExplanationSchema, missingSource)._tag).toBe("Failure");
    expect(validateSchemaShape(explanationSchema, missingSource)).toBe(false);
  });

  it("rejects the removed deepwiki option on findImplementationsInputSchema", () => {
    expect(
      safeDecodeStrict(findImplementationsInputSchema, {
        goal: "Example research goal",
        deepwiki: { enabled: true },
      })._tag,
    ).toBe("Failure");
  });
});

type JsonSchemaNode = {
  required?: string[];
  enum?: unknown[];
  const?: unknown;
  properties?: Record<string, JsonSchemaNode>;
  items?: JsonSchemaNode;
  $defs?: Record<string, JsonSchemaNode>;
  definitions?: Record<string, JsonSchemaNode>;
  oneOf?: JsonSchemaNode[];
  anyOf?: JsonSchemaNode[];
  allOf?: JsonSchemaNode[];
  additionalProperties?: JsonSchemaNode | boolean;
  if?: JsonSchemaNode;
  then?: JsonSchemaNode;
  else?: JsonSchemaNode;
  [key: string]: unknown;
};

function collectJsonSchemaNodes(node: JsonSchemaNode, output: JsonSchemaNode[]): void {
  output.push(node);
  for (const child of Object.values(node.properties ?? {})) collectJsonSchemaNodes(child, output);
  for (const child of [node.items, node.if, node.then, node.else, ...(node.oneOf ?? []), ...(node.anyOf ?? []), ...(node.allOf ?? []), ...Object.values(node.$defs ?? {}), ...Object.values(node.definitions ?? {})]) {
    if (child && typeof child === "object") collectJsonSchemaNodes(child, output);
  }
  if (node.additionalProperties && typeof node.additionalProperties === "object") collectJsonSchemaNodes(node.additionalProperties, output);
}

function jsonEnumValues(node: JsonSchemaNode): unknown[] {
  if (Array.isArray(node.enum)) return node.enum;
  if ("const" in node) return [node.const];
  return [];
}

function sameSet(left: unknown[], right: unknown[]): boolean {
  return left.length === right.length && [...left].every((item) => right.some((candidate) => JSON.stringify(candidate) === JSON.stringify(item)));
}

/** Small JSON Schema subset used to check the explanation contract without adding a dependency. */
function validateSchemaShape(schema: Record<string, unknown>, value: unknown): boolean {
  const type = schema.type;
  if (type === "object") {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const object = value as Record<string, unknown>;
    const required = (schema.required as string[] | undefined) ?? [];
    if (required.some((key) => !(key in object))) return false;
    const properties = (schema.properties as Record<string, Record<string, unknown>> | undefined) ?? {};
    if (schema.additionalProperties === false && Object.keys(object).some((key) => !(key in properties))) return false;
    return Object.entries(properties).every(([key, child]) =>
      !(key in object) || validateSchemaShape(child, object[key]),
    );
  }
  if (type === "array") {
    return Array.isArray(value) && value.every((item) => validateSchemaShape(schema.items as Record<string, unknown>, item));
  }
  if (type === "string") {
    const values = schema.enum as unknown[] | undefined;
    return typeof value === "string" && (!values || values.includes(value));
  }
  if (type === "number") {
    return typeof value === "number" && value >= Number(schema.minimum ?? -Infinity) && value <= Number(schema.maximum ?? Infinity);
  }
  if (type === "boolean") return typeof value === "boolean";
  return true;
}
