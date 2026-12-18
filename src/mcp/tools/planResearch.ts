import { Schema } from "effect";
import { decodeStrictSync, mutableArray, optional, strictMutableStruct } from "../../schemas/schemaHelpers.js";
import { draftBriefFromGoal } from "../../core/brief/draftBriefFromGoal.js";
import { validateBrief } from "../../core/brief/validateBrief.js";
import { ResearchBriefSchema } from "../../schemas/researchBrief.js";
import type { ResearchBrief } from "../../schemas/researchBrief.js";
import type { BriefIssue } from "../../core/brief/validateBrief.js";
import { BriefSubmissionSchema, reviseBrief } from "../../core/brief/reviseBrief.js";
import { addLocalArtifactFingerprints } from "../../core/brief/localArtifacts.js";

export const planResearchAdvertisedInputSchema = strictMutableStruct({
  goal: optional(Schema.NonEmptyString),
  brief: optional(ResearchBriefSchema),
  request: optional(Schema.Record(Schema.String, Schema.Unknown)).annotate({ description: "Optional question, vocabulary, seed, and source-policy hints." }),
  submission: optional(BriefSubmissionSchema).annotate({ description: "Host lookup results to apply as a new brief revision." }),
});

export const planResearchBaseInputSchema = strictMutableStruct({
  goal: optional(Schema.NonEmptyString),
  brief: optional(ResearchBriefSchema),
  request: optional(Schema.Record(Schema.String, Schema.Unknown)).annotate({ description: "Optional question, vocabulary, seed, and source-policy hints." }),
  submission: optional(strictMutableStruct({
    terms: mutableArray(Schema.Unknown),
    lookupOutcomes: mutableArray(Schema.Unknown),
    questions: optional(mutableArray(strictMutableStruct({ id: Schema.String, statement: Schema.String }))),
  })).annotate({ description: "Host lookup results to apply as a new brief revision." }),
});

export const planResearchInputSchema = planResearchBaseInputSchema.check(
  Schema.makeFilter((input) => Boolean(input.brief) !== Boolean(input.goal) || "Provide exactly one of goal or brief."),
  Schema.makeFilter((input) => !input.submission || Boolean(input.brief) || "submission requires brief."),
);
export type PlanResearchInput = Schema.Schema.Type<typeof planResearchInputSchema>;

/** research.planResearch — return a draft or validated brief without executing provider research. */
export async function planResearch(input: unknown, deps: {
  draftBriefFromGoal?: typeof draftBriefFromGoal;
  validateBrief?: typeof validateBrief;
} = {}) {
  const parsed = decodeStrictSync(planResearchInputSchema, input);
  if (parsed.brief && parsed.submission) {
    const result = reviseBrief(parsed.brief, parsed.submission);
    return { brief: result.brief, readiness: result.brief.readiness, needs: result.brief.lookupNeeds ?? [], issues: result.issues, researchPerformed: false };
  }
  let request = parsed.request ?? {};
  if (parsed.goal) request = await addLocalArtifactFingerprints(request);
  const draft: ResearchBrief = parsed.brief ?? (deps.draftBriefFromGoal ?? draftBriefFromGoal)(parsed.goal!, request as Partial<ResearchBrief>);
  const validation: { brief: ResearchBrief; issues: BriefIssue[] } = (deps.validateBrief ?? validateBrief)(draft);
  return {
    brief: validation.brief,
    readiness: validation.brief.readiness,
    needs: validation.brief.readiness.status === "needs_input" ? validation.brief.readiness.reasons : [],
    issues: validation.issues,
    researchPerformed: false,
  };
}
