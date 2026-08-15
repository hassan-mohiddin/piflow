import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { join } from "node:path";
import test from "node:test";

import {
  checkUpstream,
  runUpstreamCommand,
  syncUpstream,
} from "./piflow-upstream.mjs";

const execFile = promisify(execFileCallback);

async function git(cwd, args) {
  const { stdout } = await execFile("git", args, {
    cwd,
    maxBuffer: 10 * 1024 * 1024,
  });
  return stdout.trim();
}

async function commit(cwd, message) {
  await git(cwd, ["add", "."]);
  await git(cwd, ["commit", "--quiet", "-m", message]);
  return git(cwd, ["rev-parse", "HEAD"]);
}

async function writePackage(root, version) {
  await mkdir(join(root, "packages", "coding-agent"), { recursive: true });
  await writeFile(
    join(root, "packages", "coding-agent", "package.json"),
    `${JSON.stringify({ name: "@example/pi-coding-agent", version }, null, 2)}\n`,
  );
}

async function makeUpstreamFixture() {
  const root = await mkdtemp(join(tmpdir(), "piflow-upstream-source-"));
  await git(root, ["init", "--quiet", "--initial-branch=main"]);
  await git(root, ["config", "user.email", "test@example.invalid"]);
  await git(root, ["config", "user.name", "PiFlow Test"]);
  await writePackage(root, "0.1.0");
  await writeFile(
    join(root, "CHANGELOG.md"),
    "# Changelog\n\n## [Unreleased]\n\n### Changed\n\n- Base upstream entry.\n\n### Fixed\n\n- Base fixed entry.\n\n## [0.1.0]\n",
  );
  await writeFile(
    join(root, "packages", "coding-agent", "CHANGELOG.md"),
    "# Package Changelog\n\n### Changed\n\n- Base package entry.\n",
  );
  const baselineCommit = await commit(root, "baseline");
  await git(root, ["tag", "v0.1.0", baselineCommit]);
  await writePackage(root, "0.2.0");
  await writeFile(
    join(root, "CHANGELOG.md"),
    "# Changelog\n\n## [0.2.0]\n\n### Changed\n\n- Shared changelog entry.\n- Upstream candidate entry.\n- Base upstream entry.\n\n### Fixed\n\n- Shared changelog entry.\n- Upstream fixed entry.\n- Base fixed entry.\n\n## [0.1.0]\n",
  );
  await writeFile(
    join(root, "packages", "coding-agent", "CHANGELOG.md"),
    "# Package Changelog\n\n### Changed\n\n- Shared package entry.\n- Upstream package entry.\n- Base package entry.\n",
  );
  const candidateCommit = await commit(root, "candidate");
  await git(root, ["tag", "v0.2.0", candidateCommit]);
  await writePackage(root, "0.3.0-dev");
  const mainCommit = await commit(root, "development");
  return { baselineCommit, candidateCommit, mainCommit, root };
}

async function makePiFlowFixture(upstream) {
  const root = await mkdtemp(join(tmpdir(), "piflow-upstream-piflow-"));
  await git("/tmp", ["clone", "--quiet", upstream.root, root]);
  await git(root, ["config", "user.email", "test@example.invalid"]);
  await git(root, ["config", "user.name", "PiFlow Test"]);
  await git(root, [
    "checkout",
    "--quiet",
    "-B",
    "piflow-base",
    upstream.baselineCommit,
  ]);
  await writeFile(
    join(root, "piflow-upstream.json"),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        source: {
          repository: upstream.root,
          stableTagPattern: "^v[0-9]+\\.[0-9]+\\.[0-9]+$",
          developmentRef: "main",
          packageManifest: "packages/coding-agent/package.json",
        },
        accepted: {
          ref: "v0.1.0",
          version: "0.1.0",
          commit: upstream.baselineCommit,
        },
      },
      null,
      2,
    )}\n`,
  );
  await commit(root, "add accepted upstream baseline");
  return root;
}

async function makeFixtures() {
  const upstream = await makeUpstreamFixture();
  const piflow = await makePiFlowFixture(upstream);
  return {
    ...upstream,
    piflow,
    cleanup: async () => {
      await rm(upstream.root, { recursive: true, force: true });
      await rm(piflow, { recursive: true, force: true });
    },
  };
}

test("stable check discovers the highest valid tag with exact package identity", async () => {
  const fixture = await makeFixtures();
  try {
    const result = await checkUpstream({ repoRoot: fixture.piflow });
    assert.equal(result.exitCode, 0);
    assert.equal(result.report.status, "update-available");
    assert.equal(result.report.candidate.ref, "v0.2.0");
    assert.equal(result.report.candidate.version, "0.2.0");
    assert.equal(result.report.candidate.commit, fixture.candidateCommit);
    assert.equal(result.report.candidate.eligibleForSync, true);
    assert.equal(result.report.base, null);
  } finally {
    await fixture.cleanup();
  }
});

test("exact refs and main channel keep eligibility explicit", async () => {
  const fixture = await makeFixtures();
  try {
    const exact = await checkUpstream({
      repoRoot: fixture.piflow,
      ref: fixture.candidateCommit,
    });
    assert.equal(exact.report.status, "candidate-valid");
    assert.equal(exact.report.candidate.canonicalStableRef, "v0.2.0");
    assert.equal(exact.report.candidate.eligibleForSync, true);

    const main = await checkUpstream({
      repoRoot: fixture.piflow,
      channel: "main",
    });
    assert.equal(main.report.status, "development-candidate");
    assert.equal(main.report.candidate.commit, fixture.mainCommit);
    assert.equal(main.report.candidate.eligibleForSync, false);

    const explicitMain = await checkUpstream({
      repoRoot: fixture.piflow,
      ref: "main",
    });
    assert.equal(explicitMain.report.status, "candidate-valid");
    assert.equal(explicitMain.report.candidate.eligibleForSync, false);
  } finally {
    await fixture.cleanup();
  }
});

test("sync refuses a dirty source worktree before isolated preparation", async () => {
  const fixture = await makeFixtures();
  try {
    await writeFile(join(fixture.piflow, "uncommitted.txt"), "dirty");
    const result = await syncUpstream({
      repoRoot: fixture.piflow,
      ref: "v0.2.0",
      expectedCommit: fixture.candidateCommit,
      verify: async () => {
        throw new Error("verification must not run");
      },
    });
    assert.equal(result.exitCode, 10);
    assert.equal(result.report.status, "dirty-base");
    assert.equal(result.report.error.code, "DIRTY_BASE");
  } finally {
    await fixture.cleanup();
  }
});

test("sync resolves additive changelog conflicts without dropping either side", async () => {
  const fixture = await makeFixtures();
  try {
    await writeFile(
      join(fixture.piflow, "CHANGELOG.md"),
      "# Changelog\n\n## [Unreleased]\n\n### Changed\n\n- Shared changelog entry.\n- PiFlow local entry.\n- Base upstream entry.\n\n### Fixed\n\n- Base fixed entry.\n\n## [0.1.0]\n",
    );
    await commit(fixture.piflow, "local changelog entry");
    const baseCommit = await git(fixture.piflow, ["rev-parse", "HEAD"]);
    const result = await syncUpstream({
      repoRoot: fixture.piflow,
      ref: "v0.2.0",
      expectedCommit: fixture.candidateCommit,
      base: baseCommit,
      verify: async ({ worktree }) => {
        const changelog = await readFile(
          join(worktree, "CHANGELOG.md"),
          "utf8",
        );
        assert.match(changelog, /PiFlow local entry/);
        assert.match(changelog, /Upstream candidate entry/);
        assert.equal(
          (changelog.match(/Shared changelog entry/g) ?? []).length,
          2,
        );
        assert.ok(
          changelog.indexOf("PiFlow local entry") <
            changelog.indexOf("Upstream candidate entry"),
        );
        assert.ok(
          changelog.indexOf("Upstream candidate entry") <
            changelog.indexOf("Base upstream entry"),
        );
        assert.equal(changelog.includes("\\n"), false);
        assert.equal(changelog.endsWith("\n"), true);
        assert.doesNotMatch(changelog, /<<<<<<<|=======|>>>>>>>/);
        return [{ id: "fixture-verification", status: "passed", message: "" }];
      },
    });
    assert.equal(result.exitCode, 0, JSON.stringify(result.report));
    assert.equal(result.report.status, "sync-prepared");
    assert.deepEqual(result.report.sync.changelogResolution, {
      strategy: "additive-bullets",
      paths: ["CHANGELOG.md"],
    });
    await rm(result.report.sync.worktree, { recursive: true, force: true });
  } finally {
    await fixture.cleanup();
  }
});

test("sync resolves multiple approved changelog conflicts", async () => {
  const fixture = await makeFixtures();
  try {
    await writeFile(
      join(fixture.piflow, "CHANGELOG.md"),
      "# Changelog\n\n## [Unreleased]\n\n### Changed\n\n- Shared changelog entry.\n- PiFlow local entry.\n- Base upstream entry.\n\n### Fixed\n\n- Base fixed entry.\n\n## [0.1.0]\n",
    );
    await writeFile(
      join(fixture.piflow, "packages", "coding-agent", "CHANGELOG.md"),
      "# Package Changelog\n\n### Changed\n\n- Shared package entry.\n- PiFlow package entry.\n- Base package entry.\n",
    );
    await commit(fixture.piflow, "local changelog entries");
    const baseCommit = await git(fixture.piflow, ["rev-parse", "HEAD"]);
    const result = await syncUpstream({
      repoRoot: fixture.piflow,
      ref: "v0.2.0",
      expectedCommit: fixture.candidateCommit,
      base: baseCommit,
      verify: async ({ worktree }) => {
        const rootChangelog = await readFile(
          join(worktree, "CHANGELOG.md"),
          "utf8",
        );
        const packageChangelog = await readFile(
          join(worktree, "packages", "coding-agent", "CHANGELOG.md"),
          "utf8",
        );
        assert.equal(
          (rootChangelog.match(/Shared changelog entry/g) ?? []).length,
          2,
        );
        assert.match(rootChangelog, /PiFlow local entry/);
        assert.match(rootChangelog, /Upstream candidate entry/);
        assert.equal(
          (packageChangelog.match(/Shared package entry/g) ?? []).length,
          1,
        );
        assert.match(packageChangelog, /PiFlow package entry/);
        assert.match(packageChangelog, /Upstream package entry/);
        return [{ id: "fixture-verification", status: "passed", message: "" }];
      },
    });
    assert.equal(result.exitCode, 0, JSON.stringify(result.report));
    assert.deepEqual(result.report.sync.changelogResolution, {
      strategy: "additive-bullets",
      paths: ["CHANGELOG.md", "packages/coding-agent/CHANGELOG.md"],
    });
    await rm(result.report.sync.worktree, { recursive: true, force: true });
  } finally {
    await fixture.cleanup();
  }
});

test("sync deduplicates only within one changelog conflict hunk", async () => {
  const fixture = await makeFixtures();
  try {
    await writeFile(
      join(fixture.piflow, "CHANGELOG.md"),
      "# Changelog\n\n## [Unreleased]\n\n### Changed\n\n- Shared changelog entry.\n- PiFlow changed entry.\n- Base upstream entry.\n\n### Fixed\n\n- Shared changelog entry.\n- PiFlow fixed entry.\n- Base fixed entry.\n\n## [0.1.0]\n",
    );
    await commit(fixture.piflow, "duplicate entries in separate sections");
    const baseCommit = await git(fixture.piflow, ["rev-parse", "HEAD"]);
    const result = await syncUpstream({
      repoRoot: fixture.piflow,
      ref: "v0.2.0",
      expectedCommit: fixture.candidateCommit,
      base: baseCommit,
      verify: async ({ worktree }) => {
        const changelog = await readFile(
          join(worktree, "CHANGELOG.md"),
          "utf8",
        );
        assert.equal(
          (changelog.match(/Shared changelog entry/g) ?? []).length,
          2,
        );
        assert.match(changelog, /PiFlow changed entry/);
        assert.match(changelog, /PiFlow fixed entry/);
        return [{ id: "fixture-verification", status: "passed", message: "" }];
      },
    });
    assert.equal(result.exitCode, 0, JSON.stringify(result.report));
    assert.deepEqual(result.report.sync.changelogResolution, {
      strategy: "additive-bullets",
      paths: ["CHANGELOG.md"],
    });
    await rm(result.report.sync.worktree, { recursive: true, force: true });
  } finally {
    await fixture.cleanup();
  }
});

test("sync preserves whitespace-distinct changelog bullets", async () => {
  const fixture = await makeFixtures();
  try {
    await writeFile(
      join(fixture.piflow, "CHANGELOG.md"),
      "# Changelog\n\n## [Unreleased]\n\n### Changed\n\n  - Upstream candidate entry.\n- PiFlow local entry.\n- Base upstream entry.\n\n### Fixed\n\n- Base fixed entry.\n\n## [0.1.0]\n",
    );
    await commit(fixture.piflow, "indented local changelog entry");
    const baseCommit = await git(fixture.piflow, ["rev-parse", "HEAD"]);
    const result = await syncUpstream({
      repoRoot: fixture.piflow,
      ref: "v0.2.0",
      expectedCommit: fixture.candidateCommit,
      base: baseCommit,
      verify: async ({ worktree }) => {
        const changelog = await readFile(
          join(worktree, "CHANGELOG.md"),
          "utf8",
        );
        assert.equal(
          (changelog.match(/Upstream candidate entry/g) ?? []).length,
          2,
        );
        return [{ id: "fixture-verification", status: "passed", message: "" }];
      },
    });
    assert.equal(result.exitCode, 0, JSON.stringify(result.report));
    assert.equal(
      result.report.sync.changelogResolution.strategy,
      "additive-bullets",
    );
    await rm(result.report.sync.worktree, { recursive: true, force: true });
  } finally {
    await fixture.cleanup();
  }
});

test("sync rejects changelog newline-format changes", async () => {
  const fixture = await makeFixtures();
  try {
    await writeFile(
      join(fixture.piflow, "CHANGELOG.md"),
      "# Changelog\n\n## [Unreleased]\n\n### Changed\n\n- PiFlow local entry.\n- Base upstream entry.\n\n### Fixed\n\n- Base fixed entry.\n\n## [0.1.0]",
    );
    await commit(fixture.piflow, "newline-format changelog entry");
    const baseCommit = await git(fixture.piflow, ["rev-parse", "HEAD"]);
    const result = await syncUpstream({
      repoRoot: fixture.piflow,
      ref: "v0.2.0",
      expectedCommit: fixture.candidateCommit,
      base: baseCommit,
      verify: async () => {
        throw new Error("verification must not run after newline conflict");
      },
    });
    assert.equal(result.exitCode, 13);
    assert.deepEqual(result.report.sync.changelogResolution, {
      status: "unsupported",
      paths: ["CHANGELOG.md"],
    });
  } finally {
    await fixture.cleanup();
  }
});

test("sync rejects edits to existing changelog lines", async () => {
  const fixture = await makeFixtures();
  try {
    await writeFile(
      join(fixture.piflow, "CHANGELOG.md"),
      "# Changelog\n\n## [Unreleased]\n\n### Changed\n\n- PiFlow local entry.\n- Base upstream entry. \n\n### Fixed\n\n- Base fixed entry.\n\n## [0.1.0]\n",
    );
    await commit(fixture.piflow, "edited changelog line");
    const baseCommit = await git(fixture.piflow, ["rev-parse", "HEAD"]);
    const result = await syncUpstream({
      repoRoot: fixture.piflow,
      ref: "v0.2.0",
      expectedCommit: fixture.candidateCommit,
      base: baseCommit,
      verify: async () => {
        throw new Error("verification must not run after an edited conflict");
      },
    });
    assert.equal(result.exitCode, 13);
    assert.deepEqual(result.report.sync.changelogResolution, {
      status: "unsupported",
      paths: ["CHANGELOG.md"],
    });
  } finally {
    await fixture.cleanup();
  }
});

test("sync rejects changelog bullets outside existing h3 sections", async () => {
  const fixture = await makeFixtures();
  try {
    await writePackage(fixture.root, "0.3.0");
    await writeFile(
      join(fixture.root, "CHANGELOG.md"),
      "# Changelog\n\n## [Unreleased]\n\n### Changed\n\n- Base upstream entry.\n\n## [0.1.0]\n\n- Upstream misplaced entry.\n",
    );
    const structuralCommit = await commit(
      fixture.root,
      "misplaced changelog bullet",
    );
    await git(fixture.root, ["tag", "v0.3.0", structuralCommit]);

    await writeFile(
      join(fixture.piflow, "CHANGELOG.md"),
      "# Changelog\n\n## [Unreleased]\n\n### Changed\n\n- Base upstream entry.\n\n## [0.1.0]\n\n- PiFlow misplaced entry.\n",
    );
    await commit(fixture.piflow, "local misplaced changelog bullet");
    const baseCommit = await git(fixture.piflow, ["rev-parse", "HEAD"]);
    const result = await syncUpstream({
      repoRoot: fixture.piflow,
      ref: "v0.3.0",
      expectedCommit: structuralCommit,
      base: baseCommit,
      verify: async () => {
        throw new Error(
          "verification must not run after an unsupported conflict",
        );
      },
    });
    assert.equal(result.exitCode, 13);
    assert.deepEqual(result.report.sync.changelogResolution, {
      status: "unsupported",
      paths: ["CHANGELOG.md"],
    });
  } finally {
    await fixture.cleanup();
  }
});

test("sync leaves structural changelog conflicts for human resolution", async () => {
  const fixture = await makeFixtures();
  try {
    await writePackage(fixture.root, "0.3.0");
    await writeFile(
      join(fixture.root, "CHANGELOG.md"),
      "# Changelog\n\n## [Unreleased]\n\n### Changed\n\n### Upstream structural section\n\n- Upstream structural entry.\n- Base upstream entry.\n",
    );
    const structuralCommit = await commit(fixture.root, "structural changelog");
    await git(fixture.root, ["tag", "v0.3.0", structuralCommit]);

    await writeFile(
      join(fixture.piflow, "CHANGELOG.md"),
      "# Changelog\n\n## [Unreleased]\n\n### Changed\n\n- PiFlow local entry.\n- Base upstream entry.\n",
    );
    await commit(fixture.piflow, "local changelog entry");
    const baseCommit = await git(fixture.piflow, ["rev-parse", "HEAD"]);
    const result = await syncUpstream({
      repoRoot: fixture.piflow,
      ref: "v0.3.0",
      expectedCommit: structuralCommit,
      base: baseCommit,
      verify: async () => {
        throw new Error(
          "verification must not run after an unsupported conflict",
        );
      },
    });
    assert.equal(result.exitCode, 13);
    assert.equal(result.report.status, "conflict");
    assert.deepEqual(result.report.sync.changelogResolution, {
      status: "unsupported",
      paths: ["CHANGELOG.md"],
    });
  } finally {
    await fixture.cleanup();
  }
});

test("sync rejects an observed ref whose commit no longer matches", async () => {
  const fixture = await makeFixtures();
  try {
    const result = await syncUpstream({
      repoRoot: fixture.piflow,
      ref: "v0.2.0",
      expectedCommit: "f".repeat(40),
      verify: async () => [],
    });
    assert.equal(result.exitCode, 12);
    assert.equal(result.report.status, "tag-moved");
    assert.equal(result.report.error.code, "TAG_MOVED");
  } finally {
    await fixture.cleanup();
  }
});

test("sync prepares an isolated merge and proposed manifest update", async () => {
  const fixture = await makeFixtures();
  try {
    const baseCommit = await git(fixture.piflow, ["rev-parse", "HEAD"]);
    const result = await syncUpstream({
      repoRoot: fixture.piflow,
      ref: "v0.2.0",
      expectedCommit: fixture.candidateCommit,
      base: baseCommit,
      verify: async ({ worktree, base, mergeCommit }) => {
        assert.equal(base.commit, baseCommit);
        assert.equal(await git(worktree, ["rev-parse", "HEAD"]), mergeCommit);
        assert.notEqual(mergeCommit, baseCommit);
        return [{ id: "fixture-verification", status: "passed", message: "" }];
      },
    });
    assert.equal(result.exitCode, 0, JSON.stringify(result.report));
    assert.equal(result.report.status, "sync-prepared");
    assert.equal(result.report.base.commit, baseCommit);
    assert.equal(result.report.candidate.commit, fixture.candidateCommit);
    assert.equal(result.report.sync.prReady, true);
    const proposed = JSON.parse(
      await readFile(
        join(result.report.sync.worktree, "piflow-upstream.json"),
        "utf8",
      ),
    );
    assert.equal(proposed.accepted.ref, "v0.2.0");
    assert.equal(proposed.accepted.commit, fixture.candidateCommit);
    assert.notEqual(result.report.sync.headCommit, baseCommit);
    await rm(result.report.sync.worktree, { recursive: true, force: true });
  } finally {
    await fixture.cleanup();
  }
});

test("CLI emits one stable JSON document", async () => {
  const fixture = await makeFixtures();
  try {
    const output = [];
    const errors = [];
    const exitCode = await runUpstreamCommand(["check", "--json"], {
      repoRoot: fixture.piflow,
      write: (value) => output.push(value),
      writeError: (value) => errors.push(value),
    });
    assert.equal(exitCode, 0);
    assert.equal(output.length, 1);
    assert.equal(JSON.parse(output[0]).status, "update-available");
    assert.deepEqual(errors, []);
  } finally {
    await fixture.cleanup();
  }
});
