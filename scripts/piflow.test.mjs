import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename as renameFs,
  rm,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";

import {
  createReleasedLaunch,
  getReleasedPaths,
  importState,
  PIFLOW_IMPORT_RECEIPT,
} from "./piflow.mjs";

async function makeFixture() {
  const root = await mkdtemp(join(tmpdir(), "piflow-import-test-"));
  const source = join(root, "pi-agent");
  const target = join(root, "piflow-agent");
  const external = join(root, "normal-local-package");
  await mkdir(source, { recursive: true });
  await mkdir(target, { recursive: true });
  await mkdir(external, { recursive: true });
  return { external, root, source, target };
}

test("released launch uses a distinct default state root and clears development selectors", () => {
  const paths = getReleasedPaths({
    HOME: "/tmp/piflow-home",
    PIFLOW_ROOT: "/work/piflow",
  });
  const launch = createReleasedLaunch(["--version"], {
    HOME: "/tmp/piflow-home",
    PIFLOW_ROOT: "/work/piflow",
    PIFLOW_DEV_MODE: "1",
    PIFLOW_DEV_AGENT_DIR: "/tmp/dev-agent",
    PI_CODING_AGENT_DIR: "/tmp/other-agent",
    PI_MODEL: "stale-model",
    PI_PROVIDER: "stale-provider",
    FREEFLOW_RUNTIME: "piflow",
  });

  assert.equal(paths.agentDir, "/tmp/piflow-home/.piflow/agent");
  assert.equal(paths.cliPath, "/work/piflow/packages/coding-agent/dist/cli.js");
  assert.equal(launch.command, process.execPath);
  assert.deepEqual(launch.args, [
    "/work/piflow/packages/coding-agent/dist/cli.js",
    "--version",
  ]);
  assert.equal(launch.env.PI_CODING_AGENT_DIR, paths.agentDir);
  assert.equal(launch.env.PI_CODING_AGENT_SESSION_DIR, paths.sessionDir);
  assert.equal(launch.env.PIFLOW_RELEASED_MODE, "1");
  assert.equal(launch.env.PIFLOW_DEV_MODE, undefined);
  assert.equal(launch.env.PIFLOW_DEV_AGENT_DIR, undefined);
  assert.equal(launch.env.PI_MODEL, undefined);
  assert.equal(launch.env.PI_PROVIDER, undefined);
  assert.equal(launch.env.FREEFLOW_RUNTIME, undefined);
});

test("released launch rejects development state overlap", () => {
  assert.throws(
    () =>
      getReleasedPaths({
        HOME: "/tmp/piflow-home",
        PIFLOW_RELEASED_AGENT_DIR: "/tmp/piflow-home/.piflow-dev/agent",
      }),
    / separate from local PiFlow development/,
  );
});

test("import preserves package specifications, copies referenced local packages, and retains target history", async () => {
  const fixture = await makeFixture();
  try {
    await mkdir(join(fixture.source, "sessions"), { recursive: true });
    await mkdir(join(fixture.target, "sessions"), { recursive: true });
    await mkdir(join(fixture.target, "local-packages", "existing"), {
      recursive: true,
    });
    await writeFile(join(fixture.external, "plugin.md"), "plugin-content");
    await writeFile(
      join(fixture.source, "settings.json"),
      JSON.stringify({
        packages: [
          { source: fixture.external, extensions: ["plugin"], trust: true },
          "npm:@example/managed-plugin",
          "git:github.com/example/freeflow",
        ],
      }),
    );
    await writeFile(join(fixture.source, "models.json"), '{"models":[]}');
    await writeFile(join(fixture.source, "auth.json"), "source-credentials");
    await writeFile(
      join(fixture.source, "sessions", "normal.jsonl"),
      "normal-session",
    );
    await writeFile(
      join(fixture.target, "settings.json"),
      '{"packages":["old"]}',
    );
    await writeFile(join(fixture.target, "auth.json"), "target-credentials");
    await writeFile(
      join(fixture.target, "sessions", "current.jsonl"),
      "current-session",
    );
    await writeFile(
      join(fixture.target, "run-history.jsonl"),
      "current-run-history",
    );
    await writeFile(
      join(fixture.target, "local-packages", "existing", "keep.txt"),
      "keep",
    );

    const result = await importState({
      sourceAgentDir: fixture.source,
      targetAgentDir: fixture.target,
    });
    const canonicalTarget = await realpath(fixture.target);
    const settings = JSON.parse(
      await readFile(join(fixture.target, "settings.json"), "utf8"),
    );
    const importedSource = settings.packages[0].source;
    const receipt = JSON.parse(
      await readFile(join(fixture.target, PIFLOW_IMPORT_RECEIPT), "utf8"),
    );

    assert.equal(settings.packages[0].extensions[0], "plugin");
    assert.equal(settings.packages[0].trust, true);
    assert.equal(settings.packages[1], "npm:@example/managed-plugin");
    assert.equal(settings.packages[2], "git:github.com/example/freeflow");
    assert.equal(
      importedSource,
      join(canonicalTarget, "local-packages", basename(importedSource)),
    );
    assert.equal(
      await readFile(join(importedSource, "plugin.md"), "utf8"),
      "plugin-content",
    );
    assert.equal(
      await readFile(join(fixture.target, "models.json"), "utf8"),
      '{"models":[]}',
    );
    assert.equal(
      await readFile(join(fixture.target, "auth.json"), "utf8"),
      "target-credentials",
    );
    assert.equal(
      await readFile(join(fixture.target, "sessions", "current.jsonl"), "utf8"),
      "current-session",
    );
    assert.equal(
      await readFile(join(fixture.target, "run-history.jsonl"), "utf8"),
      "current-run-history",
    );
    assert.equal(
      await readFile(
        join(fixture.target, "local-packages", "existing", "keep.txt"),
        "utf8",
      ),
      "keep",
    );
    assert.equal(receipt.version, 1);
    assert.equal(receipt.credentialsIncluded, false);
    assert.equal(receipt.sourceAgentDir, await realpath(fixture.source));
    assert.equal(result.receipt, join(canonicalTarget, PIFLOW_IMPORT_RECEIPT));
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("import can explicitly include credentials", async () => {
  const fixture = await makeFixture();
  try {
    await writeFile(join(fixture.source, "settings.json"), '{"packages":[]}');
    await writeFile(join(fixture.source, "auth.json"), "source-credentials");
    await importState({
      sourceAgentDir: fixture.source,
      targetAgentDir: fixture.target,
      includeCredentials: true,
    });
    assert.equal(
      await readFile(join(fixture.target, "auth.json"), "utf8"),
      "source-credentials",
    );
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test("import rejects equal roots and restores the target after replacement failure", async () => {
  const fixture = await makeFixture();
  try {
    await writeFile(join(fixture.source, "settings.json"), '{"packages":[]}');
    await writeFile(
      join(fixture.target, "settings.json"),
      '{"packages":["old"]}',
    );
    await assert.rejects(
      importState({
        sourceAgentDir: fixture.source,
        targetAgentDir: fixture.source,
      }),
      /source and target agent directories must be different/,
    );

    const canonicalTarget = await realpath(fixture.target);
    await assert.rejects(
      importState({
        sourceAgentDir: fixture.source,
        targetAgentDir: fixture.target,
        fsOps: {
          rename: async (from, to) => {
            if (resolve(to) === canonicalTarget && from.includes(".import-")) {
              throw new Error("injected install failure");
            }
            return renameFs(from, to);
          },
        },
      }),
      /injected install failure/,
    );
    assert.equal(
      await readFile(join(fixture.target, "settings.json"), "utf8"),
      '{"packages":["old"]}',
    );
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});
