import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  buildDevelopmentEnvironment,
  createDevelopmentLaunch,
  getDevelopmentPaths,
} from "./piflow-dev.mjs";

test("development paths use a distinct state root and checkout CLI", () => {
  const home = "/tmp/piflow-home";
  const paths = getDevelopmentPaths(
    { HOME: home, PIFLOW_DEV_ROOT: "/work/piflow" },
    home,
  );

  assert.equal(paths.root, "/work/piflow");
  assert.equal(paths.cliPath, "/work/piflow/packages/coding-agent/dist/cli.js");
  assert.equal(paths.agentDir, join(home, ".piflow-dev", "agent"));
  assert.equal(
    paths.sessionDir,
    join(home, ".piflow-dev", "agent", "sessions"),
  );
  assert.notEqual(paths.agentDir, join(home, ".piflow", "agent"));
  assert.notEqual(paths.agentDir, join(home, ".pi", "agent"));
});

test("development paths reject released or official Pi state overlap", () => {
  const home = "/tmp/piflow-home";

  assert.throws(
    () =>
      getDevelopmentPaths(
        { HOME: home, PIFLOW_DEV_AGENT_DIR: join(home, ".piflow", "agent") },
        home,
      ),
    / separate from released PiFlow/,
  );
  assert.throws(
    () =>
      getDevelopmentPaths(
        { HOME: home, PIFLOW_DEV_AGENT_DIR: join(home, ".pi", "agent") },
        home,
      ),
    / separate from official Pi/,
  );
  assert.throws(
    () =>
      getDevelopmentPaths(
        {
          HOME: home,
          PIFLOW_DEV_AGENT_DIR: join(home, ".piflow-dev", "agent"),
          PIFLOW_DEV_SESSION_DIR: home,
        },
        home,
      ),
    /session state must remain inside/,
  );
});

test("development environment clears inherited release and session selectors", () => {
  const env = {
    HOME: "/tmp/piflow-home",
    PI_CODING_AGENT_DIR: "/released/agent",
    PI_MODEL: "released-model",
    PI_PROVIDER: "released-provider",
    PI_SESSION_ID: "released-session",
    PIFLOW_FREEFLOW_ROOT: "/old/freeflow",
  };
  const paths = getDevelopmentPaths(env, env.HOME);
  const next = buildDevelopmentEnvironment(env, paths);

  assert.equal(next.PIFLOW_DEV_MODE, "1");
  assert.equal(next.PI_CODING_AGENT_DIR, paths.agentDir);
  assert.equal(next.PI_CODING_AGENT_SESSION_DIR, paths.sessionDir);
  assert.equal(next.PI_PACKAGE_DIR, paths.packageRoot);
  assert.equal(next.PI_SKIP_VERSION_CHECK, "1");
  assert.equal(next.PI_MODEL, undefined);
  assert.equal(next.PI_PROVIDER, undefined);
  assert.equal(next.PI_SESSION_ID, undefined);
  assert.equal(next.PIFLOW_FREEFLOW_ROOT, undefined);
});

test("development launch targets the checkout and isolated environment", () => {
  const env = { HOME: homedir(), PIFLOW_DEV_ROOT: "/work/piflow" };
  const launch = createDevelopmentLaunch(["--version"], env);

  assert.equal(launch.command, process.execPath);
  assert.deepEqual(launch.args, [
    "/work/piflow/packages/coding-agent/dist/cli.js",
    "--version",
  ]);
  assert.equal(launch.env.PIFLOW_DEV_MODE, "1");
  assert.equal(
    launch.env.PI_CODING_AGENT_DIR,
    join(homedir(), ".piflow-dev", "agent"),
  );
  assert.equal(launch.env.PI_PACKAGE_DIR, "/work/piflow/packages/coding-agent");
});
