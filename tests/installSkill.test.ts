import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const kitHome = realpathSync(fileURLToPath(new URL("..", import.meta.url)));
const source = join(kitHome, "skill", "research-orchestrator");
const installer = join(kitHome, "scripts", "install-skill.sh");

describe("versioned skill installation", () => {
  let work: string;
  let home: string;
  let skillsDir: string;
  let installed: string;

  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), "research-skill-"));
    home = join(work, "isolated home");
    mkdirSync(home);
    skillsDir = join(work, "custom skills");
    installed = join(skillsDir, "research-orchestrator");
  });

  afterEach(() => rmSync(work, { recursive: true, force: true }));

  function runBash(args: string[], overrides: NodeJS.ProcessEnv = {}) {
    const result = spawnSync("bash", args, {
      cwd: work,
      encoding: "utf8",
      env: { ...process.env, HOME: home, CLAUDE_SKILLS_DIR: skillsDir, CLAUDE_SKILL_BACKUP_DIR: "", RESEARCH_ORCHESTRATOR_HOME: "", ...overrides },
    });
    if (result.error) throw result.error;
    return result;
  }

  it("copies the skill to a fresh destination and records the absolute kit root", () => {
    const install = runBash([installer]);
    expect(install.status, install.stderr).toBe(0);
    for (const name of ["SKILL.md", "REFERENCE.md", "scripts/run-research.sh"]) {
      expect(readFileSync(join(installed, name), "utf8")).toBe(readFileSync(join(source, name), "utf8"));
    }
    expect(readFileSync(join(installed, "kit-home"), "utf8")).toBe(`${kitHome}\n`);
    const help = runBash([join(installed, "scripts/run-research.sh"), "--help"]);
    expect(help.status, help.stderr).toBe(0);
    expect(help.stdout).toContain("github | gh | mock");
  });

  it("uses the isolated HOME when no custom skills directory is set", () => {
    const install = runBash([installer], { CLAUDE_SKILLS_DIR: "" });
    expect(install.status, install.stderr).toBe(0);
    expect(readFileSync(join(home, ".claude", "skills", "research-orchestrator", "kit-home"), "utf8")).toBe(`${kitHome}\n`);
  });

  it.each(["default", "custom"])("keeps both backups out of discovery with a %s backup directory", (location) => {
    const backupDir = location === "default" ? join(home, ".claude", "skill-backups") : join(work, "custom backups");
    const env = location === "default" ? {} : { CLAUDE_SKILL_BACKUP_DIR: backupDir };
    expect(runBash([installer], env).status).toBe(0);
    const localNotes = "local-notes.txt";
    writeFileSync(join(installed, localNotes), "previous install");
    for (let i = 0; i < 2; i++) {
      const install = runBash([installer], env);
      expect(install.status, install.stderr).toBe(0);
    }
    expect(readdirSync(skillsDir)).toEqual(["research-orchestrator"]);
    const backups = readdirSync(backupDir);
    expect(backups).toHaveLength(2);
    expect(backups.every((name) => /^research-orchestrator\.\d{8}T\d{6}Z(?:-\d+)?$/.test(name))).toBe(true);
    const containingNotes = backups.filter((name) => readdirSync(join(backupDir, name)).includes(localNotes));
    expect(containingNotes).toHaveLength(1);
    expect(readFileSync(join(backupDir, containingNotes[0]!, localNotes), "utf8")).toBe("previous install");
    expect(readdirSync(installed).sort()).toEqual(["REFERENCE.md", "SKILL.md", "kit-home", "scripts"]);
  });

  it("refuses a backup directory inside skill discovery before moving the installed skill", () => {
    expect(runBash([installer]).status).toBe(0);
    writeFileSync(join(installed, "local-notes.txt"), "previous install");
    const reinstall = runBash([installer], { CLAUDE_SKILL_BACKUP_DIR: join(skillsDir, "backups") });
    expect(reinstall.status, reinstall.stderr).toBe(1);
    expect(readFileSync(join(installed, "local-notes.txt"), "utf8")).toBe("previous install");
  });

  it("refuses a symlink unless forced and preserves its destination", () => {
    mkdirSync(skillsDir);
    const destination = join(work, "existing skill");
    mkdirSync(destination);
    writeFileSync(join(destination, "SKILL.md"), "original skill");
    symlinkSync(destination, installed, "dir");

    const refused = runBash([installer]);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("refusing to replace symlink");
    expect(lstatSync(installed).isSymbolicLink()).toBe(true);
    expect(readdirSync(skillsDir)).toEqual(["research-orchestrator"]);

    const forced = runBash([installer, "--force"]);
    expect(forced.status, forced.stderr).toBe(0);
    expect(lstatSync(installed).isDirectory()).toBe(true);
    expect(readdirSync(destination)).toEqual(["SKILL.md"]);
    expect(readFileSync(join(destination, "SKILL.md"), "utf8")).toBe("original skill");
  });

  it("honors the wrapper override and explains a missing kit location", () => {
    expect(runBash([installer]).status).toBe(0);
    const wrapper = join(installed, "scripts/run-research.sh");
    writeFileSync(join(installed, "kit-home"), `${join(work, "missing kit")}\n`);
    const help = runBash([wrapper, "--help"], { RESEARCH_ORCHESTRATOR_HOME: kitHome });
    expect(help.status, help.stderr).toBe(0);
    expect(help.stdout).toContain("--slug <slug>");

    rmSync(join(installed, "kit-home"));
    const missing = runBash([wrapper, "--help"]);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("Set RESEARCH_ORCHESTRATOR_HOME or install the skill");
  });

  it("passes the topic slug through the offline goal shortcut", () => {
    expect(runBash([installer]).status).toBe(0);
    const run = runBash([
      join(installed, "scripts/run-research.sh"),
      "--goal", "Build a Next.js + Convex app with email magic links via Resend.",
      "--slug", "email-links", "--no-cache",
    ]);
    expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
    expect(run.stdout).toContain("Research run run_mock_email-links ");
    expect(readdirSync(join(work, "docs", "research", "email-links")).sort()).toEqual([
      "evidence.json", "implementation-checklist.md", "plan.md", "research.md",
    ]);
  });
});

it("keeps retired providers and personal absolute paths out of the versioned skill", () => {
  const skillRoot = join(kitHome, "skill");
  const matches = readdirSync(skillRoot, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((file) => /octocode|\/Users\//i.test(readFileSync(file, "utf8")));
  expect(matches).toEqual([]);
});
