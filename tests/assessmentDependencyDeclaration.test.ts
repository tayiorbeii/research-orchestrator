import { describe, expect, it } from "vitest";
import type { SourceObservation } from "../src/schemas/researchContracts.js";
import { dependencyDeclarationAssessor } from "../src/core/assessment/dependencyDeclaration.js";
import {
  defaultManifestsForEcosystem,
  detectManifestFormat,
  inferEcosystemsFromHints,
  inferEcosystemsFromPaths,
  isDependencyManifestPath,
  parseDependencyManifest,
  selectManifestPathsFromTree,
} from "../src/core/assessment/dependencyManifests.js";
import { renderTargetAssertion, type ClaimSpec } from "../src/core/assessment/types.js";

const claim: ClaimSpec = {
  claimId: "c1", questionId: "q1", subject: { repo: "owner/repo", revision: "abc123" },
  assertion: "package zod is declared at constraint ^3.25.0 in file package.json",
};

function observation(overrides: Partial<SourceObservation> = {}): SourceObservation {
  return {
    id: "o1", kind: "repository_file", repo: "owner/repo", path: "package.json", resolvedRevision: "abc123",
    revisionStatus: "immutable", excerpt: JSON.stringify({ dependencies: { zod: "^3.25.0" } }),
    retrievedAt: "2026-01-01T00:00:00Z", retrievalMethod: "test", readStatus: "complete", origin: "engine", ...overrides,
  };
}

describe("dependency declaration assessor", () => {
  it("supports a parsed package declaration while limiting it to declaration", () => {
    const result = dependencyDeclarationAssessor(claim, [observation()]);
    expect(result.status).toBe("supported");
    expect(result.limitations.join(" ")).toMatch(/does not prove invocation/i);
  });

  it("returns the same result for structured and legacy declaration claims", () => {
    const target = { kind: "dependency" as const, packageName: "zod", constraint: "^3.25.0", file: "package.json" };
    const structured = { ...claim, assertion: renderTargetAssertion(target), target };
    expect(dependencyDeclarationAssessor(structured, [observation()])).toEqual(dependencyDeclarationAssessor(claim, [observation()]));
  });

  it("supports any declared constraint and reports the observed constraint", () => {
    const target = { kind: "dependency" as const, packageName: "zod", file: "package.json" };
    const structured = { ...claim, assertion: renderTargetAssertion(target), target };
    const result = dependencyDeclarationAssessor(structured, [observation()]);
    expect(result.status).toBe("supported");
    expect(result.limitations.join(" ")).toContain("observed constraint ^3.25.0");
    expect(result.limitations.join(" ")).toMatch(/does not prove invocation/i);
  });

  it("supports engine-generated synthetic declaration evidence with an explicit label", () => {
    const result = dependencyDeclarationAssessor(claim, [observation({ origin: "synthetic" })]);
    expect(result).toMatchObject({ status: "supported", evidenceOrigin: "synthetic" });
    expect(result.limitations).toContain("Synthetic fixture observation; not a live repository finding.");
  });

  it("rejects an invocation assertion paired with a declaration target", () => {
    const target = { kind: "dependency" as const, packageName: "resend", file: "package.json" };
    const result = dependencyDeclarationAssessor({ ...claim, assertion: "Package evil is invoked at runtime", target }, [observation()]);
    expect(result.status).toBe("unsupported");
    expect(result.rationale).toBe("assertion does not match structured target");
  });

  it("does not infer invocation from a dependency declaration", () => {
    const invocationClaim = { ...claim, assertion: "package zod is invoked at constraint ^3.25.0 in file package.json" };
    expect(dependencyDeclarationAssessor(invocationClaim, [observation()]).status).toBe("unsupported");
  });

  it("does not combine observations across repositories", () => {
    const target = observation({ excerpt: JSON.stringify({ dependencies: {} }) });
    const unrelated = observation({ id: "o2", repo: "other/repo", excerpt: JSON.stringify({ dependencies: { zod: "^3.25.0" } }) });
    expect(dependencyDeclarationAssessor(claim, [target, unrelated]).status).toBe("unsupported");
  });

  it("does not use a mismatched resolved revision", () => {
    expect(dependencyDeclarationAssessor(claim, [observation({ resolvedRevision: "def456" })]).status).toBe("not_assessed");
  });

  it("does not infer an absent declaration from a partial requirements excerpt", () => {
    const absenceClaim = { ...claim, assertion: "package missing-lib is declared at constraint >=1 in file requirements.txt" };
    const partial = observation({ path: "requirements.txt", excerpt: "other-lib>=2", readStatus: "partial" });
    expect(dependencyDeclarationAssessor(absenceClaim, [partial]).status).not.toBe("supported");
  });

  it("marks ignored requirements syntax as partial", () => {
    const reqClaim = { ...claim, assertion: "package zod is declared at constraint >=3.0 in file requirements.txt" };
    const reqs = observation({ path: "requirements.txt", excerpt: "zod>=3.0\n-r base.txt\nhttps://example.test/pkg.whl" });
    const result = dependencyDeclarationAssessor(reqClaim, [reqs]);
    expect(result.status).toBe("partial");
    expect(result.limitations.join(" ")).toMatch(/ignored include/i);
  });

  it("supports a bare requirements entry with no version specifier", () => {
    const bareClaim = { ...claim, assertion: "package zod is declared at constraint  in file requirements.txt" };
    const reqs = observation({ path: "requirements.txt", excerpt: "zod[extra] # documented dependency" });
    expect(dependencyDeclarationAssessor(bareClaim, [reqs]).status).toBe("supported");
  });

  it("does not treat an ignored requirements include as proof of absence", () => {
    const absent = { ...claim, assertion: "package possibly-included is declared at constraint >=1 in file requirements.txt" };
    const reqs = observation({ path: "requirements.txt", excerpt: "-r base.txt\nother-package>=2" });
    expect(dependencyDeclarationAssessor(absent, [reqs]).status).toBe("partial");
  });

  it("keeps injected external observations from producing engine-supported status", () => {
    const result = dependencyDeclarationAssessor(claim, [observation({ origin: "external" })]);
    expect(result.assessorOrigin).toBe("engine");
    expect(result.status).toBe("not_assessed");
    expect(result.rationale).toMatch(/non-engine observations/i);
  });
});

describe("dependency declaration without an asserted file", () => {
  const target = { kind: "dependency" as const, packageName: "zod" };
  const unfiled = { ...claim, assertion: renderTargetAssertion(target), target };
  const docs = observation({ id: "o-docs", path: "docs/setup.md", excerpt: "Install zod to validate input." });

  it("is not masked by a docs mention that precedes the manifest", () => {
    const result = dependencyDeclarationAssessor(unfiled, [docs, observation({ id: "o-pkg" })]);
    expect(result.status).toBe("supported");
    expect(result.requiredObservationIds).toEqual(["o-pkg"]);
  });

  it("keeps looking across manifests until one declares the package", () => {
    const root = observation({ id: "o-root", path: "package.json", excerpt: JSON.stringify({ dependencies: { react: "^19.0.0" } }) });
    const app = observation({ id: "o-app", path: "apps/web/package.json", excerpt: JSON.stringify({ dependencies: { zod: "^3.25.0" } }) });
    expect(dependencyDeclarationAssessor(unfiled, [root, app]).status).toBe("supported");
  });

  it("reports unsupported, not partial, when every parsed manifest lacks the package", () => {
    const root = observation({ id: "o-root", path: "package.json", excerpt: JSON.stringify({ dependencies: { react: "^19.0.0" } }) });
    const result = dependencyDeclarationAssessor(unfiled, [docs, root]);
    expect(result.status).toBe("unsupported");
    expect(result.requiredObservationIds).toEqual(["o-root"]);
  });

  it("stays partial when only non-manifest sources were read", () => {
    expect(dependencyDeclarationAssessor(unfiled, [docs]).status).toBe("partial");
  });
});

describe("dependency manifest detection and ecosystem helpers", () => {
  it("detects supported manifest formats and rejects unrelated files", () => {
    expect(detectManifestFormat("package.json")).toBe("package_json");
    expect(detectManifestFormat("apps/web/package.json")).toBe("package_json");
    expect(detectManifestFormat("requirements.txt")).toBe("requirements_txt");
    expect(detectManifestFormat("requirements-base.txt")).toBe("requirements_txt");
    expect(detectManifestFormat("requirements-pro.txt")).toBe("requirements_txt");
    expect(detectManifestFormat("colab_requirements.txt")).toBe("requirements_txt");
    expect(detectManifestFormat("requirements/base.txt")).toBe("requirements_txt");
    expect(detectManifestFormat("pyproject.toml")).toBe("pyproject_toml");
    expect(detectManifestFormat("setup.cfg")).toBe("setup_cfg");
    expect(detectManifestFormat("setup.py")).toBe("setup_py");
    expect(detectManifestFormat("Pipfile")).toBe("pipfile");
    expect(detectManifestFormat("DESCRIPTION")).toBe("r_description");
    expect(detectManifestFormat("pkg/DESCRIPTION")).toBe("r_description");

    expect(detectManifestFormat("description")).toBeUndefined();
    expect(detectManifestFormat("notes.txt")).toBeUndefined();
    expect(detectManifestFormat("docs/requirements.md")).toBeUndefined();
    expect(isDependencyManifestPath("requirements/prod.txt")).toBe(true);
    expect(isDependencyManifestPath("README.md")).toBe(false);
  });

  it("infers ecosystems from hints without false-positiving R on Rust, Ruby, or React", () => {
    expect(inferEcosystemsFromHints(["Rust", "Ruby", "React", "TypeScript"])).toEqual(["node"]);
    expect(inferEcosystemsFromHints(["Python", "uv", "poetry"])).toEqual(["python"]);
    expect(inferEcosystemsFromHints(["R", "tidyverse"])).toEqual(["r"]);
    expect(inferEcosystemsFromHints(["Node.js", "Python", "CRAN"])).toEqual(["node", "python", "r"]);
    expect(inferEcosystemsFromPaths(["src/app.tsx", "tools/check.py", "R/stats.R", "analysis.Rmd"])).toEqual(["node", "python", "r"]);
    expect(defaultManifestsForEcosystem("node")).toEqual(["package.json"]);
    expect(defaultManifestsForEcosystem("python")).toEqual(["pyproject.toml", "requirements.txt", "setup.cfg", "setup.py", "Pipfile"]);
    expect(defaultManifestsForEcosystem("r")).toEqual(["DESCRIPTION"]);
  });

  it("selects and ranks manifests from repository trees with ecosystem filtering and depth/canonical priority", () => {
    const mixedTree = [
      "frontend/package.json",
      "package.json",
      "requirements-dev.txt",
      "requirements.txt",
      "setup.py",
      "pyproject.toml",
      "sub/pyproject.toml",
      "DESCRIPTION",
    ];
    expect(selectManifestPathsFromTree(mixedTree, ["python"], 3)).toEqual([
      "pyproject.toml",
      "requirements.txt",
      "requirements-dev.txt",
    ]);
    expect(selectManifestPathsFromTree(["requirements-dev.txt", "package.json"], ["python"], 3)).toEqual([
      "requirements-dev.txt",
      "package.json",
    ]);
    expect(selectManifestPathsFromTree(["sub/package.json", "README.md"], ["python"], 3)).toEqual([
      "sub/package.json",
    ]);
    expect(selectManifestPathsFromTree(["README.md", "src/main.py"], ["python"], 3)).toEqual([]);
  });
});

describe("multi-ecosystem manifest parsing and dependency assessment", () => {
  const unfiledClaim = (packageName: string, constraint?: string): ClaimSpec => {
    const target = { kind: "dependency" as const, packageName, ...(constraint !== undefined ? { constraint } : {}) };
    return { claimId: `c-${packageName}`, questionId: "q1", subject: { repo: "owner/repo", revision: "abc123" }, assertion: renderTargetAssertion(target), target };
  };

  it("parses PEP 621, optional-dependencies, dependency-groups, and Poetry sections in pyproject.toml", () => {
    const pyproject = `
[project]
name = "style-tool"
dependencies = [
  "textstat>=0.7.3", # readability metrics
  'presidio_analyzer[spacy]>=2.2; python_version >= "3.9"',
]

[project.optional-dependencies]
dev = ["pytest>=8.0"]

[dependency-groups]
base = ["pytest>=8.0"]
lint = [{ include-group = "base" }, "ruff>=0.4.0"]

[tool.poetry.dependencies]
python = "^3.11"
httpx = { version = "^0.27.0", optional = true }
zope.interface = "^6.0"

[tool.poetry.dev-dependencies]
mypy = "^1.10"

[tool.poetry.group."dev-tools".dependencies]
black = ">=24.0"
`;
    const obs = observation({ path: "pyproject.toml", excerpt: pyproject });
    expect(dependencyDeclarationAssessor(unfiledClaim("textstat", ">=0.7.3"), [obs]).status).toBe("supported");
    expect(dependencyDeclarationAssessor(unfiledClaim("presidio-analyzer", ">=2.2"), [obs]).status).toBe("supported");
    expect(dependencyDeclarationAssessor(unfiledClaim("pytest"), [obs]).status).toBe("supported");
    expect(dependencyDeclarationAssessor(unfiledClaim("ruff", ">=0.4.0"), [obs]).status).toBe("supported");
    expect(dependencyDeclarationAssessor(unfiledClaim("httpx", "^0.27.0"), [obs]).status).toBe("supported");
    expect(dependencyDeclarationAssessor(unfiledClaim("zope-interface", "^6.0"), [obs]).status).toBe("supported");
    expect(dependencyDeclarationAssessor(unfiledClaim("mypy", "^1.10"), [obs]).status).toBe("supported");
    expect(dependencyDeclarationAssessor(unfiledClaim("black", ">=24.0"), [obs]).status).toBe("supported");
    expect(dependencyDeclarationAssessor(unfiledClaim("missing-pkg"), [obs]).status).toBe("unsupported");

    const malformed = observation({ path: "pyproject.toml", excerpt: '[project]\ndependencies = ["unterminated' });
    expect(dependencyDeclarationAssessor(unfiledClaim("textstat"), [malformed]).status).toBe("partial");
  });

  it("parses setup.cfg install_requires and extras_require while preserving PEP 508 environment markers", () => {
    const setupCfg = `
[metadata]
name = sample

[options]
install_requires =
    textstat>=0.7.3
    # keep indented comments harmless
    ; semicolon comment line
    presidio-analyzer>=2.2; python_version >= "3.9"

[options.extras_require]
dev :
    pytest>=8.0 # inline comment
`;
    const obs = observation({ path: "setup.cfg", excerpt: setupCfg });
    expect(dependencyDeclarationAssessor(unfiledClaim("textstat", ">=0.7.3"), [obs]).status).toBe("supported");
    expect(dependencyDeclarationAssessor(unfiledClaim("presidio-analyzer", ">=2.2"), [obs]).status).toBe("supported");
    expect(dependencyDeclarationAssessor(unfiledClaim("pytest", ">=8.0"), [obs]).status).toBe("supported");
    expect(dependencyDeclarationAssessor(unfiledClaim("missing"), [obs]).status).toBe("unsupported");

    const withFileRef = observation({ path: "setup.cfg", excerpt: "[options]\ninstall_requires = file: requirements.txt" });
    expect(dependencyDeclarationAssessor(unfiledClaim("textstat"), [withFileRef]).status).toBe("partial");
  });

  it("statically parses setup.py without executing code and flags dynamic expressions as partial", () => {
    const staticSetupPy = `
from setuptools import setup

# setup(install_requires=["commented-out"])
REQUIRES = [
    r"textstat>=0.7.3",
    u"presidio-analyzer" ">=2.2",
]

setup(
    name="safe-pkg",
    install_requires=REQUIRES,
)
`;
    const obsStatic = observation({ path: "setup.py", excerpt: staticSetupPy });
    expect(dependencyDeclarationAssessor(unfiledClaim("textstat", ">=0.7.3"), [obsStatic]).status).toBe("supported");
    expect(dependencyDeclarationAssessor(unfiledClaim("presidio-analyzer", ">=2.2"), [obsStatic]).status).toBe("supported");
    expect(dependencyDeclarationAssessor(unfiledClaim("absent-pkg"), [obsStatic]).status).toBe("unsupported");

    const tupleSetupPy = `
from setuptools import setup
setup(name="t", install_requires=("click>=8.0",))
`;
    expect(dependencyDeclarationAssessor(unfiledClaim("click", ">=8.0"), [observation({ path: "setup.py", excerpt: tupleSetupPy })]).status).toBe("supported");

    // Must never execute arbitrary Python payloads while inspecting setup.py.
    const maliciousDynamic = `
raise RuntimeError("must-never-run-sentinel")
from setuptools import setup
setup(
    name="unsafe",
    install_requires=open("requirements.txt").read().splitlines(),
)
`;
    const parsedDynamic = parseDependencyManifest("setup_py", maliciousDynamic);
    expect(parsedDynamic.parseable).toBe(true);
    expect(parsedDynamic.incompleteCoverage).toBe(true);
    expect(parsedDynamic.limitations.join(" ")).toMatch(/dynamic/i);
    expect(dependencyDeclarationAssessor(unfiledClaim("textstat"), [observation({ path: "setup.py", excerpt: maliciousDynamic })]).status).toBe("partial");

    const listComp = `
from setuptools import setup
setup(install_requires=[x.strip() for x in ["textstat>=0.7.3"]])
`;
    expect(dependencyDeclarationAssessor(unfiledClaim("textstat"), [observation({ path: "setup.py", excerpt: listComp })]).status).toBe("partial");
  });

  it("parses Pipfile packages and dev-packages", () => {
    const pipfile = `
[[source]]
url = "https://pypi.org/simple"
verify_ssl = true
name = "pypi"

[packages]
textstat = "*"
"presidio-analyzer" = { version = ">=2.2.0", extras = ["spacy"] }

[dev-packages]
pytest = ">=8.0"
`;
    const obs = observation({ path: "Pipfile", excerpt: pipfile });
    expect(dependencyDeclarationAssessor(unfiledClaim("textstat", "*"), [obs]).status).toBe("supported");
    expect(dependencyDeclarationAssessor(unfiledClaim("presidio-analyzer", ">=2.2.0"), [obs]).status).toBe("supported");
    expect(dependencyDeclarationAssessor(unfiledClaim("pytest", ">=8.0"), [obs]).status).toBe("supported");
    expect(dependencyDeclarationAssessor(unfiledClaim("missing"), [obs]).status).toBe("unsupported");
  });

  it("parses R DESCRIPTION DCF fields preserving dots in package names and matching constraints with or without parens", () => {
    const description = `Package: styloTool
Title: Text Style Analysis
Version: 0.1.0
Depends: R (>= 4.1.0),
    quanteda (>= 3.0.0)
Imports:
    quanteda.textstats (>= 0.96),
    stringi
Suggests: testthat (>= 3.0.0)
Enhances: data.table
LinkingTo: Rcpp
`;
    const obs = observation({ path: "DESCRIPTION", excerpt: description });
    expect(dependencyDeclarationAssessor(unfiledClaim("quanteda.textstats", ">= 0.96"), [obs]).status).toBe("supported");
    expect(dependencyDeclarationAssessor(unfiledClaim("QUANTEDA.TEXTSTATS", "(>= 0.96)"), [obs]).status).toBe("supported");
    // R package names must NOT collapse dots into hyphens.
    expect(dependencyDeclarationAssessor(unfiledClaim("quanteda-textstats"), [obs]).status).toBe("unsupported");
    expect(dependencyDeclarationAssessor(unfiledClaim("stringi"), [obs]).status).toBe("supported");
    expect(dependencyDeclarationAssessor(unfiledClaim("Rcpp"), [obs]).status).toBe("supported");
  });

  it("parses requirements variants and environment markers", () => {
    const reqs = observation({
      path: "requirements/base.txt",
      excerpt: "textstat>=0.7.3; python_version >= '3.8'\npresidio_analyzer[spacy]==2.2.35",
    });
    expect(dependencyDeclarationAssessor(unfiledClaim("textstat", ">=0.7.3"), [reqs]).status).toBe("supported");
    expect(dependencyDeclarationAssessor(unfiledClaim("presidio-analyzer", "==2.2.35"), [reqs]).status).toBe("supported");
  });

  it("ignores non-packaging setup.py calls, rejects mutated/out-of-scope vars, and handles packaging aliases", () => {
    const nonPackagingAndReal = `
from setuptools import setup
extra = dict(install_requires=["ghost>=1.0"])
setup(name="real", install_requires=["realpkg>=2.0"])
`;
    expect(dependencyDeclarationAssessor(unfiledClaim("ghost"), [observation({ path: "setup.py", excerpt: nonPackagingAndReal })]).status).toBe("unsupported");
    expect(dependencyDeclarationAssessor(unfiledClaim("realpkg", ">=2.0"), [observation({ path: "setup.py", excerpt: nonPackagingAndReal })]).status).toBe("supported");

    const overwrittenList = `
from setuptools import setup
REQS = ["ghost>=1.0"]
REQS[0] = "real>=2.0"
setup(name="x", install_requires=REQS)
`;
    expect(dependencyDeclarationAssessor(unfiledClaim("ghost"), [observation({ path: "setup.py", excerpt: overwrittenList })]).status).toBe("partial");
    expect(dependencyDeclarationAssessor(unfiledClaim("real"), [observation({ path: "setup.py", excerpt: overwrittenList })]).status).toBe("partial");

    const inDef = `
from setuptools import setup
def build():
    setup(name="x", install_requires=["ghost>=1.0"])
`;
    expect(dependencyDeclarationAssessor(unfiledClaim("ghost"), [observation({ path: "setup.py", excerpt: inDef })]).status).toBe("partial");

    const aliasedSetup = `
import setuptools as st
st.setup(name="x", install_requires=["click>=8.1"])
`;
    expect(dependencyDeclarationAssessor(unfiledClaim("click", ">=8.1"), [observation({ path: "setup.py", excerpt: aliasedSetup })]).status).toBe("supported");
  });

  it("withholds complete support on partial/cropped syntax-sensitive fragments and aggregates multi-manifest observations safely", () => {
    const croppedDocstringSetup = observation({
      path: "setup.py",
      readStatus: "partial",
      startLine: 200,
      excerpt: 'setup(name="doc", install_requires=["ghost>=1.0"])',
    });
    expect(dependencyDeclarationAssessor(unfiledClaim("ghost", ">=1.0"), [croppedDocstringSetup]).status).toBe("partial");

    const dynamicSetupMiss = observation({
      id: "obs-dyn-setup",
      path: "setup.py",
      excerpt: 'from setuptools import setup\nsetup(name="x", install_requires=get_reqs())',
    });
    const dynamicSetupMatch = observation({
      id: "obs-dyn-match",
      path: "setup.py",
      excerpt: 'from setuptools import setup\nsetup(name="x", install_requires=BUILD_REQS)\nBUILD_REQS = ["textstat>=0.7.3"]',
    });
    const completePyprojectMatch = observation({
      id: "obs-pyproj-match",
      path: "pyproject.toml",
      excerpt: '[project]\ndependencies = ["textstat>=0.7.3"]',
    });
    const completePackageMiss = observation({
      id: "obs-pkg-miss",
      path: "package.json",
      excerpt: '{"dependencies": {"react": "19.0.0"}}',
    });

    // Incomplete match followed by complete match reaches supported.
    expect(dependencyDeclarationAssessor(unfiledClaim("textstat", ">=0.7.3"), [dynamicSetupMatch, completePyprojectMatch]).status).toBe("supported");

    // Dynamic miss + complete miss preserves dynamic partial limitation in either order.
    const missResult = dependencyDeclarationAssessor(unfiledClaim("missing"), [completePackageMiss, dynamicSetupMiss]);
    expect(missResult.status).toBe("partial");
    expect(missResult.limitations.join(" ")).toMatch(/dynamic/i);
  });

  it("flags dynamic pyproject dependencies and invalid/cyclic PEP 735 include-groups as partial", () => {
    const dynamicPyproject = `
[project]
name = "dyn"
dynamic = ["dependencies"]
dependencies = ["textstat>=0.7.3"]
`;
    expect(dependencyDeclarationAssessor(unfiledClaim("textstat", ">=0.7.3"), [observation({ path: "pyproject.toml", excerpt: dynamicPyproject })]).status).toBe("partial");

    const unresolvedInclude = `
[project.optional-dependencies]
dev = ["pytest>=8.0"]

[dependency-groups]
lint = [{ include-group = "dev" }, "ruff>=0.4.0"]
`;
    expect(dependencyDeclarationAssessor(unfiledClaim("ruff", ">=0.4.0"), [observation({ path: "pyproject.toml", excerpt: unresolvedInclude })]).status).toBe("partial");

    const cyclicInclude = `
[dependency-groups]
a = [{ include-group = "b" }, "ruff>=0.4.0"]
b = [{ include-group = "a" }]
`;
    expect(dependencyDeclarationAssessor(unfiledClaim("ruff", ">=0.4.0"), [observation({ path: "pyproject.toml", excerpt: cyclicInclude })]).status).toBe("partial");
  });

  it("parses Pipfile custom categories, indented setup.cfg keys, and handles pathological extras and deep TOML linearly", () => {
    const pipfileCustom = `
[[source]]
url = "https://pypi.org/simple"
name = "pypi"

[pipenv]
allow_prereleases = true

[docs]
sphinx = ">=7.0"
`;
    expect(dependencyDeclarationAssessor(unfiledClaim("sphinx", ">=7.0"), [observation({ path: "Pipfile", excerpt: pipfileCustom })]).status).toBe("supported");
    expect(dependencyDeclarationAssessor(unfiledClaim("allow_prereleases"), [observation({ path: "Pipfile", excerpt: pipfileCustom })]).status).toBe("unsupported");

    const indentedSetupCfg = `
[options]
  install_requires =
      textstat>=0.7.3
      click>=8.0
  python_requires = >=3.10
`;
    expect(dependencyDeclarationAssessor(unfiledClaim("textstat", ">=0.7.3"), [observation({ path: "setup.cfg", excerpt: indentedSetupCfg })]).status).toBe("supported");
    expect(dependencyDeclarationAssessor(unfiledClaim("click", ">=8.0"), [observation({ path: "setup.cfg", excerpt: indentedSetupCfg })]).status).toBe("supported");

    const started = Date.now();
    const evilExtras = parseDependencyManifest("requirements_txt", `pkg[${" ".repeat(50_000)}`);
    expect(Date.now() - started).toBeLessThan(100);
    expect(evilExtras.incompleteCoverage).toBe(true);

    const deepTable = `
[tool.poetry.dependencies.a.b.c.d.e.f.g.h]
nested = "^1.0"
`;
    const parsedDeep = parseDependencyManifest("pyproject_toml", deepTable);
    expect(parsedDeep.parseable).toBe(true);
    expect(parsedDeep.incompleteCoverage).toBe(true);
  });

  it("enforces statement-order setup.py binding verification, syntax scopes, and executable f-string safety", () => {
    const bareUnimportedSetup = `
setup(name="x", install_requires=["ghost>=1.0"])
`;
    expect(dependencyDeclarationAssessor(unfiledClaim("ghost", ">=1.0"), [observation({ path: "setup.py", excerpt: bareUnimportedSetup })]).status).toBe("partial");

    const reboundModuleAttr = `
import setuptools
setuptools.setup = dict
setuptools.setup(name="x", install_requires=["ghost>=1.0"])
`;
    expect(dependencyDeclarationAssessor(unfiledClaim("ghost", ">=1.0"), [observation({ path: "setup.py", excerpt: reboundModuleAttr })]).status).toBe("partial");

    const reboundAlias = `
from setuptools import setup as s
s = dict
s(name="x", install_requires=["ghost>=1.0"])
`;
    expect(dependencyDeclarationAssessor(unfiledClaim("ghost", ">=1.0"), [observation({ path: "setup.py", excerpt: reboundAlias })]).status).toBe("partial");

    const callBeforeAliasImport = `
s(name="x", install_requires=["ghost>=1.0"])
from setuptools import setup as s
`;
    expect(dependencyDeclarationAssessor(unfiledClaim("ghost", ">=1.0"), [observation({ path: "setup.py", excerpt: callBeforeAliasImport })]).status).toBe("partial");

    const validCanonicalModuleCalls = `
import setuptools
setuptools.setup(name="x", install_requires=["click>=8.1"])
`;
    expect(dependencyDeclarationAssessor(unfiledClaim("click", ">=8.1"), [observation({ path: "setup.py", excerpt: validCanonicalModuleCalls })]).status).toBe("supported");

    const validDistutilsCore = `
import distutils.core
distutils.core.setup(name="x", install_requires=["click>=8.1"])
`;
    expect(dependencyDeclarationAssessor(unfiledClaim("click", ">=8.1"), [observation({ path: "setup.py", excerpt: validDistutilsCore })]).status).toBe("supported");

    const asyncDefSetup = `
from setuptools import setup
async def build():
    setup(name="x", install_requires=["ghost>=1.0"])
`;
    expect(dependencyDeclarationAssessor(unfiledClaim("ghost", ">=1.0"), [observation({ path: "setup.py", excerpt: asyncDefSetup })]).status).toBe("partial");

    const oneLineDefSetup = `
from setuptools import setup
def build(): setup(name="x", install_requires=["ghost>=1.0"])
`;
    expect(dependencyDeclarationAssessor(unfiledClaim("ghost", ">=1.0"), [observation({ path: "setup.py", excerpt: oneLineDefSetup })]).status).toBe("partial");

    const semicolonOneLineDefSetup = `
from setuptools import setup
def build(): x = 1; setup(name="x", install_requires=["ghost>=1.0"])
`;
    expect(dependencyDeclarationAssessor(unfiledClaim("ghost", ">=1.0"), [observation({ path: "setup.py", excerpt: semicolonOneLineDefSetup })]).status).toBe("partial");

    const fstringMutatedVars = `
from setuptools import setup
REQS = ["ghost>=1.0"]
_ = f"{REQS.clear()}"
setup(name="x", install_requires=REQS)
`;
    expect(dependencyDeclarationAssessor(unfiledClaim("ghost", ">=1.0"), [observation({ path: "setup.py", excerpt: fstringMutatedVars })]).status).toBe("partial");

    const reimportedAfterAttrTaint = `
import setuptools
setuptools.setup = dict
from setuptools import setup as s
s(name="x", install_requires=["ghost>=1.0"])
`;
    expect(dependencyDeclarationAssessor(unfiledClaim("ghost", ">=1.0"), [observation({ path: "setup.py", excerpt: reimportedAfterAttrTaint })]).status).toBe("partial");

    const matchCaseSetup = `
from setuptools import setup
match 0:
    case 1:
        setup(name="x", install_requires=["ghost>=1.0"])
`;
    expect(dependencyDeclarationAssessor(unfiledClaim("ghost", ">=1.0"), [observation({ path: "setup.py", excerpt: matchCaseSetup })]).status).toBe("partial");

    const tstringMutatedVars = `
from setuptools import setup
REQS = ["ghost>=1.0"]
_ = t"{REQS.clear()}"
setup(name="x", install_requires=REQS)
`;
    expect(dependencyDeclarationAssessor(unfiledClaim("ghost", ">=1.0"), [observation({ path: "setup.py", excerpt: tstringMutatedVars })]).status).toBe("partial");

    const reimportedExistingAliasAfterTaint = `
from setuptools import setup as s
import setuptools
setuptools.setup = dict
from setuptools import setup as s
s(name="x", install_requires=["ghost>=1.0"])
`;
    expect(dependencyDeclarationAssessor(unfiledClaim("ghost", ">=1.0"), [observation({ path: "setup.py", excerpt: reimportedExistingAliasAfterTaint })]).status).toBe("partial");

    const tripleQuotedTstringSpoiler = [
      "from setuptools import setup",
      '_ = t"""{"""',
      'setup(name="x", install_requires=["ghost>=1.0"])',
      '"""}"""',
    ].join("\n");
    const parsedTstringSpoiler = parseDependencyManifest("setup_py", tripleQuotedTstringSpoiler);
    expect(parsedTstringSpoiler.entries).toEqual([]);
    expect(parsedTstringSpoiler.incompleteCoverage).toBe(true);
    expect(dependencyDeclarationAssessor(unfiledClaim("ghost", ">=1.0"), [observation({ path: "setup.py", excerpt: tripleQuotedTstringSpoiler })]).status).toBe("partial");

    const tripleQuotedFstringSpoiler = [
      "from setuptools import setup",
      '_ = f"""{"""',
      'setup(name="x", install_requires=["ghost>=1.0"])',
      '"""}"""',
    ].join("\n");
    expect(dependencyDeclarationAssessor(unfiledClaim("ghost", ">=1.0"), [observation({ path: "setup.py", excerpt: tripleQuotedFstringSpoiler })]).status).toBe("partial");

    // Soft-keyword `match` / `case`: ordinary variable names and aliased packaging calls remain supported.
    const ordinaryCaseVar = `
from setuptools import setup
case = ["textstat>=0.7.3"]
setup(name="x", install_requires=case)
`;
    expect(dependencyDeclarationAssessor(unfiledClaim("textstat", ">=0.7.3"), [observation({ path: "setup.py", excerpt: ordinaryCaseVar })]).status).toBe("supported");

    const ordinaryMatchVar = `
from setuptools import setup
match = ["textstat>=0.7.3"]
setup(name="x", install_requires=match)
`;
    expect(dependencyDeclarationAssessor(unfiledClaim("textstat", ">=0.7.3"), [observation({ path: "setup.py", excerpt: ordinaryMatchVar })]).status).toBe("supported");

    const aliasedMatchCall = `
from setuptools import setup as match
match(name="x", install_requires=["textstat>=0.7.3"])
`;
    expect(dependencyDeclarationAssessor(unfiledClaim("textstat", ">=0.7.3"), [observation({ path: "setup.py", excerpt: aliasedMatchCall })]).status).toBe("supported");

    const aliasedCaseCall = `
from setuptools import setup as case
case(name="x", install_requires=["textstat>=0.7.3"])
`;
    expect(dependencyDeclarationAssessor(unfiledClaim("textstat", ">=0.7.3"), [observation({ path: "setup.py", excerpt: aliasedCaseCall })]).status).toBe("supported");

    const aliasedMatchCallWithLambda = `
from setuptools import setup as match
match(name="x", install_requires=["textstat>=0.7.3"]); f = lambda x: x
`;
    expect(dependencyDeclarationAssessor(unfiledClaim("textstat", ">=0.7.3"), [observation({ path: "setup.py", excerpt: aliasedMatchCallWithLambda })]).status).toBe("supported");

    // PEP 634 case capture patterns rebind module-level names and must withhold support on shadowed setup().
    for (const capturedSetup of [
      `
from setuptools import setup
match dict:
    case setup:
        pass
setup(name="x", install_requires=["ghost>=1.0"])
`,
      `
from setuptools import setup
match dict:
    case _ as setup:
        pass
setup(name="x", install_requires=["ghost>=1.0"])
`,
      `
from setuptools import setup
match [dict]:
    case [*setup]:
        pass
setup(name="x", install_requires=["ghost>=1.0"])
`,
      `
from setuptools import setup
match {"a": dict}:
    case {"a": setup}:
        pass
setup(name="x", install_requires=["ghost>=1.0"])
`,
      `
from setuptools import setup
match object():
    case object(a=setup):
        pass
setup(name="x", install_requires=["ghost>=1.0"])
`,
      `
from setuptools import setup
match chosen := dict:
    case setup:
        pass
setup(name="x", install_requires=["review-probe==1.0"])
`,
      `
from setuptools import setup
match lambda x=1: x:
    case setup:
        pass
setup(name="x", install_requires=["review-probe==1.0"])
`,
      `
from setuptools import setup
match a, b := dict:
    case setup:
        pass
setup(name="x", install_requires=["review-probe==1.0"])
`,
      `
from setuptools import setup
match dict:
    case setup if y := 1:
        pass
setup(name="x", install_requires=["review-probe==1.0"])
`,
      `
from setuptools import setup
match dict:
    case setup if lambda a=1: a:
        pass
setup(name="x", install_requires=["review-probe==1.0"])
`,
    ]) {
      const parsedCapture = parseDependencyManifest("setup_py", capturedSetup);
      expect(parsedCapture.entries).toEqual([]);
      expect(parsedCapture.incompleteCoverage).toBe(true);
      expect(dependencyDeclarationAssessor(unfiledClaim("ghost", ">=1.0"), [observation({ path: "setup.py", excerpt: capturedSetup })]).status).toBe("partial");
      expect(dependencyDeclarationAssessor(unfiledClaim("review-probe", "==1.0"), [observation({ path: "setup.py", excerpt: capturedSetup })]).status).toBe("partial");
    }

    const conditionalSetupAlias = `
match 1:
    case 1: from setuptools import setup as configure
configure(name="x", install_requires=["review-probe==1.0"])
`;
    const parsedConditionalAlias = parseDependencyManifest("setup_py", conditionalSetupAlias);
    expect(parsedConditionalAlias.entries).toEqual([]);
    expect(parsedConditionalAlias.incompleteCoverage).toBe(true);
    expect(dependencyDeclarationAssessor(unfiledClaim("review-probe", "==1.0"), [observation({ path: "setup.py", excerpt: conditionalSetupAlias })]).status).toBe("partial");

    const capturedVarRebound = `
from setuptools import setup
REQS = ["ghost>=1.0"]
match [[]]:
    case [REQS]:
        pass
setup(name="x", install_requires=REQS)
`;
    expect(dependencyDeclarationAssessor(unfiledClaim("ghost", ">=1.0"), [observation({ path: "setup.py", excerpt: capturedVarRebound })]).status).toBe("partial");

    const functionScopedMatchCapture = `
from setuptools import setup
def helper():
    match dict:
        case setup:
            return setup
setup(name="x", install_requires=["textstat>=0.7.3"])
`;
    expect(dependencyDeclarationAssessor(unfiledClaim("textstat", ">=0.7.3"), [observation({ path: "setup.py", excerpt: functionScopedMatchCapture })]).status).toBe("supported");

    const forLoopReboundSetup = `
from setuptools import setup
for setup in [dict]:
    pass
setup(name="x", install_requires=["ghost>=1.0"])
`;
    expect(dependencyDeclarationAssessor(unfiledClaim("ghost", ">=1.0"), [observation({ path: "setup.py", excerpt: forLoopReboundSetup })]).status).toBe("partial");

    // Round 3 P1 regressions: semicolon conditional imports, Unicode NFKC shadowing, and unreachable/short-circuit call forms.
    const round3PartialFixtures = [
      `
from builtins import print as build
if False: pass; from setuptools import setup as build
build(name="x", install_requires=["demo==1.0"])
`,
      `
from setuptools import setup
match print:
    case \u017fetup:
        pass
setup(name="x", install_requires=["demo==1.0"])
`,
      `
from setuptools import setup
for \u017fetup in [print]:
    pass
setup(name="x", install_requires=["demo==1.0"])
`,
      `
from setuptools import setup
try:
    raise ValueError()
except ValueError as \u017fetup:
    pass
setup(name="x", install_requires=["demo==1.0"])
`,
      `
from setuptools import setup
\u{1D42C}\u{1D41E}\u{1D42D}\u{1D42E}\u{1D429} = print
setup(name="x", install_requires=["demo==1.0"])
`,
      `
from setuptools import setup
if __name__ == "__main__":
    False and setup(name="x", install_requires=["demo==1.0"])
`,
      `
from setuptools import setup as build
if __name__ == "__main__":
    (build := print) and build(name="x", install_requires=["demo==1.0"])
`,
      `
from setuptools import setup
setup(name="x", install_requires=["demo==1.0"]) if False else None
`,
      `
from setuptools import setup
[setup(name="x", install_requires=["demo==1.0"]) for _ in []]
`,
    ];
    for (const fixtureExcerpt of round3PartialFixtures) {
      const parsed = parseDependencyManifest("setup_py", fixtureExcerpt);
      expect(parsed.entries).toEqual([]);
      expect(parsed.incompleteCoverage).toBe(true);
      expect(dependencyDeclarationAssessor(unfiledClaim("demo", "==1.0"), [observation({ path: "setup.py", excerpt: fixtureExcerpt })]).status).toBe("partial");
    }

    const validMainGuardSetup = `
from setuptools import setup
if __name__ == "__main__":
    setup(name="x", install_requires=["textstat>=0.7.3"])
`;
    expect(dependencyDeclarationAssessor(unfiledClaim("textstat", ">=0.7.3"), [observation({ path: "setup.py", excerpt: validMainGuardSetup })]).status).toBe("supported");
  });

  it("retains limitations from other incomplete manifests alongside partial matches and bounds TOML traversal and validity", () => {
    const partialReqsMatch = observation({
      id: "obs-reqs-partial",
      path: "requirements.txt",
      excerpt: "-r base.txt\ntextstat>=0.7.3",
    });
    const dynamicPyprojectMiss = observation({
      id: "obs-pyproj-dynamic",
      path: "pyproject.toml",
      excerpt: '[project]\nname = "dyn"\ndynamic = ["dependencies"]',
    });
    const aggregated = dependencyDeclarationAssessor(unfiledClaim("textstat", ">=0.7.3"), [partialReqsMatch, dynamicPyprojectMiss]);
    expect(aggregated.status).toBe("partial");
    expect(aggregated.requiredObservationIds).toEqual(expect.arrayContaining(["obs-reqs-partial", "obs-pyproj-dynamic"]));
    expect(aggregated.limitations.join(" ")).toMatch(/ignored include/i);
    expect(aggregated.limitations.join(" ")).toMatch(/dynamic/i);

    const longGroups: string[] = ["[dependency-groups]"];
    for (let index = 0; index < 15_000; index += 1) {
      longGroups.push(index < 14_999 ? `g${index} = [{ include-group = "g${index + 1}" }]` : `g${index} = ["textstat>=0.7.3"]`);
    }
    const longChainParsed = parseDependencyManifest("pyproject_toml", longGroups.join("\n"));
    expect(longChainParsed.parseable).toBe(true);
    expect(longChainParsed.incompleteCoverage).toBe(false);
    expect(longChainParsed.entries.some((entry) => entry.name === "textstat")).toBe(true);

    const hugePipfile = `[packages]\nfoo = [${Array.from({ length: 2_500 }, () => '"^1.0"').join(", ")}]`;
    const hugePipfileParsed = parseDependencyManifest("pipfile", hugePipfile);
    expect(hugePipfileParsed.parseable).toBe(true);
    expect(hugePipfileParsed.incompleteCoverage).toBe(true);
    expect(hugePipfileParsed.entries.length).toBeLessThanOrEqual(2_000);
    expect(hugePipfileParsed.limitations.join(" ")).toMatch(/limits/i);

    const duplicateTomlKeys = `
[project]
dependencies = ["other>=1.0"]
dependencies = ["textstat>=0.7.3"]
`;
    expect(parseDependencyManifest("pyproject_toml", duplicateTomlKeys).parseable).toBe(false);
    expect(dependencyDeclarationAssessor(unfiledClaim("textstat", ">=0.7.3"), [observation({ path: "pyproject.toml", excerpt: duplicateTomlKeys })]).status).toBe("partial");

    const duplicateTomlTables = `
[project]
name = "a"

[project]
dependencies = ["textstat>=0.7.3"]
`;
    expect(parseDependencyManifest("pyproject_toml", duplicateTomlTables).parseable).toBe(false);
    expect(dependencyDeclarationAssessor(unfiledClaim("textstat", ">=0.7.3"), [observation({ path: "pyproject.toml", excerpt: duplicateTomlTables })]).status).toBe("partial");

    const tomlDateDep = `
[project]
dependencies = [2026-01-01]
`;
    const dateParsed = parseDependencyManifest("pyproject_toml", tomlDateDep);
    expect(dateParsed.parseable).toBe(true);
    expect(dateParsed.incompleteCoverage).toBe(true);
    expect(dateParsed.entries).toEqual([]);
    expect(dateParsed.limitations.join(" ")).toMatch(/non-string/i);
    expect(dependencyDeclarationAssessor(unfiledClaim("2026-01-01"), [observation({ path: "pyproject.toml", excerpt: tomlDateDep })]).status).toBe("partial");

    const explicitTableDottedExtension = `
[project.optional-dependencies]

[project]
optional-dependencies.dev = ["textstat>=0.7.3"]
`;
    expect(parseDependencyManifest("pyproject_toml", explicitTableDottedExtension).parseable).toBe(false);
    expect(dependencyDeclarationAssessor(unfiledClaim("textstat", ">=0.7.3"), [observation({ path: "pyproject.toml", excerpt: explicitTableDottedExtension })]).status).toBe("partial");
  });
});
