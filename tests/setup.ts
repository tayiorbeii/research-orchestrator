import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";

const cacheDir = mkdtempSync(join(tmpdir(), "research-orchestrator-tests-"));
process.env.RESEARCH_ORCHESTRATOR_CACHE_DIR = cacheDir;
delete process.env.XDG_CACHE_HOME;
delete process.env.LOCALAPPDATA;

afterAll(() => rmSync(cacheDir, { recursive: true, force: true }));
