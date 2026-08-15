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
  const baselineCommit = await commit(root, "baseline");
  await git(root, ["tag", "v0.1.0", baselineCommit]);
  await writePackage(root, "0.2.0");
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
