import { Layer } from "effect";
import { ResearchError } from "../../core/errors.js";
import type { RepoRef } from "../../core/ports/EvidenceProvider.js";
import {
  RepoExplainerPort,
  type CapabilityResult,
  type ExplainInput,
  type ExplainOutput,
  type RepoExplainer,
} from "../../core/ports/RepoExplainer.js";
import { DeepWikiMcpClient, type DeepWikiMcpClientOptions } from "./DeepWikiMcpClient.js";

type Visibility = "public" | "private" | "unknown";
export type DeepWikiRepoRef = RepoRef & { visibility?: Visibility; private?: boolean };

export interface DeepWikiOrientationOptions extends DeepWikiMcpClientOptions {
  allowPrivate?: boolean;
  getVisibility?: (repo: RepoRef) => Visibility | Promise<Visibility>;
  now?: () => Date;
}

export type DeepWikiOrientationOutput = ExplainOutput & {
  answers: Array<ExplainOutput["answers"][number] & { retrievedAt: string }>;
  freshness: CapabilityResult & { retrievedAt: string; indexedCommit: undefined };
};

const STOP_WORDS = new Set(
  "a an and are can does do for how i in is it of or the this to what when where which with you".split(" "),
);
const ORIENTATION_WARNING = "DeepWiki provides unverified orientation. Check excerpts against pinned source before using them as evidence.";

function terms(text: string): Set<string> {
  return new Set(text.toLowerCase().match(/[\p{L}\p{N}_]+/gu)?.filter((word) => !STOP_WORDS.has(word)));
}

function textBlocks(result: unknown): string[] {
  if (typeof result !== "object" || result === null || !("content" in result) || !Array.isArray(result.content)) {
    return [];
  }
  return result.content.flatMap((item: unknown) =>
    typeof item === "object" && item !== null && "type" in item && item.type === "text" &&
    "text" in item && typeof item.text === "string" && item.text.trim() ? [item.text] : []);
}

function wikiSections(blocks: string[]): Array<{ heading: string; text: string }> {
  return blocks.flatMap((block) => {
    const sections: Array<{ heading: string; text: string }> = [];
    let heading = "";
    let lines: string[] = [];
    let fence = "";
    function flush() {
      const text = lines.join("\n").trim();
      if (heading || text) sections.push({ heading, text });
      lines = [];
    }
    for (const line of block.split(/\r?\n/)) {
      const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (marker?.[1]) {
        if (!fence) fence = marker[1];
        else if (marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2]?.trim()) fence = "";
      }
      const title = !fence && /^ {0,3}#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
      const setext = !fence && lines.at(-1)?.trim() && /^ {0,3}(?:=+|-+)\s*$/.test(line);
      if (title || setext) {
        const nextHeading = title ? title[1]! : lines.pop()!.trim();
        flush();
        heading = nextHeading;
      } else lines.push(line);
    }
    flush();
    return sections;
  });
}

function excerptForQuestion(question: string, sections: ReturnType<typeof wikiSections>): string | undefined {
  const query = terms(question);
  let best: { score: number; text: string } | undefined;
  for (const { heading, text } of sections) {
    const headingTerms = terms(heading);
    for (const paragraph of text.split(/\n\s*\n/).filter(Boolean).concat(text ? [] : [""])) {
      const bodyTerms = terms(paragraph);
      let score = 0;
      for (const term of query) score += Number(bodyTerms.has(term)) + 2 * Number(headingTerms.has(term));
      if (score > (best?.score ?? 0)) {
        const excerpt = paragraph.length > 900 ? `${paragraph.slice(0, 899)}…` : paragraph;
        best = { score, text: [heading, excerpt].filter(Boolean).join("\n\n") };
      }
    }
  }
  return best?.text;
}

export class DeepWikiOrientationExplainer implements RepoExplainer {
  constructor(private readonly options: DeepWikiOrientationOptions = {}) {}

  private async checkAccess(repo: DeepWikiRepoRef): Promise<void> {
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo.repo) || repo.repo.split("/").some((part) => part === "." || part === "..")) {
      throw new ResearchError("access_denied", "DeepWiki requires a GitHub owner/name repository identifier.");
    }
    const reported = repo.private === true ? "private" : repo.visibility ?? (repo.private === false ? "public" : "unknown");
    const classified = reported === "private" ? reported : await this.options.getVisibility?.(repo);
    const visibility = classified && classified !== "unknown" ? classified : reported;
    if (visibility === "public" || (visibility === "private" && this.options.allowPrivate)) return;
    throw new ResearchError("access_denied", visibility === "private"
      ? "DeepWiki access to private repositories requires explicit opt-in."
      : "DeepWiki requires a confirmed public repository.");
  }

  async canExplain(repo: DeepWikiRepoRef): Promise<CapabilityResult> {
    try {
      await this.checkAccess(repo);
      const client = new DeepWikiMcpClient(this.options);
      try {
        const structure = textBlocks(await client.callTool("read_wiki_structure", { repoName: repo.repo }));
        return structure.length
          ? { provider: "deepwiki", available: true, indexed: true }
          : { provider: "deepwiki", available: false, indexed: false, reason: "DeepWiki returned no wiki structure." };
      } finally {
        await client.close();
      }
    } catch (error) {
      return { provider: "deepwiki", available: false, reason: error instanceof ResearchError
        ? error.message : "DeepWiki availability could not be determined." };
    }
  }

  async explain(input: ExplainInput & { repo: DeepWikiRepoRef }): Promise<DeepWikiOrientationOutput> {
    await this.checkAccess(input.repo);
    const client = new DeepWikiMcpClient(this.options);
    const args = { repoName: input.repo.repo };
    try {
      const structure = textBlocks(await client.callTool("read_wiki_structure", args));
      const contents = textBlocks(await client.callTool("read_wiki_contents", args));
      const sections = wikiSections([...contents, ...structure]);
      const retrievedAt = (this.options.now?.() ?? new Date()).toISOString();
      const stale = input.freshnessPolicy?.requireCommitCheck === true;
      const warnings = [ORIENTATION_WARNING];
      if (stale) warnings.push("DeepWiki supplied no indexed commit for the requested freshness check.");
      const answers = input.questions.map((question) => {
        const excerpt = excerptForQuestion(question, sections);
        return {
          question,
          answer: excerpt ?? "No matching DeepWiki excerpt was found.",
          confidence: excerpt ? 0.5 : 0,
          evidence: [],
          verified: false,
          retrievedAt,
        };
      });
      return {
        provider: "deepwiki",
        repo: input.repo.repo,
        answers,
        warnings,
        freshness: {
          provider: "deepwiki",
          available: sections.length > 0,
          indexed: sections.length > 0,
          ...(stale ? { stale } : {}),
          indexedCommit: undefined,
          retrievedAt,
        },
      };
    } finally {
      await client.close();
    }
  }
}

export function makeDeepWikiOrientationLayer(options: DeepWikiOrientationOptions = {}) {
  return Layer.succeed(RepoExplainerPort, new DeepWikiOrientationExplainer(options));
}
