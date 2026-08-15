#!/usr/bin/env node

import { access } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

const REPOSITORY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_DEVELOPMENT_AGENT_DIR = ".piflow-dev/agent";
const DEFAULT_RELEASED_AGENT_DIR = ".piflow/agent";
const OFFICIAL_AGENT_DIR = ".pi/agent";
const CLEARED_ENVIRONMENT_KEYS = [
  "PI_CODING_AGENT_DIR",
  "PI_CODING_AGENT_SESSION_DIR",
  "PI_PACKAGE_DIR",
  "PI_SESSION_DIR",
  "PI_SESSION_FILE",
  "PI_SESSION_ID",
  "PI_MODEL",
  "PI_PROVIDER",
  "PI_REASONING_LEVEL",
  "PIFLOW_AGENT_DIR",
  "PIFLOW_FREEFLOW_ROOT",
  "PIFLOW_PI_ROOT",
  "PIFLOW_RELEASED_AGENT_DIR",
];

function expandHome(value, home) {
  return value.replace(/^~(?=$|[\\/])/, home);
}

function resolveConfiguredPath(value, home, base = process.cwd()) {
  const expanded = expandHome(value, home);
  return resolve(base, expanded);
}

function isSameOrWithin(parent, child) {
  const comparison = relative(parent, child);
  return (
    comparison === "" ||
    (!comparison.startsWith(`..${sep}`) &&
      comparison !== ".." &&
      !isAbsolute(comparison))
  );
}

function assertDisjointStateRoots(
  developmentAgentDir,
  releasedAgentDir,
  officialAgentDir,
) {
  const protectedRoots = [
    ["released PiFlow", releasedAgentDir],
    ["official Pi", officialAgentDir],
  ];
  for (const [label, protectedRoot] of protectedRoots) {
    if (
      isSameOrWithin(protectedRoot, developmentAgentDir) ||
      isSameOrWithin(developmentAgentDir, protectedRoot)
    ) {
      throw new Error(
        `Local PiFlow development state must be separate from ${label}: ${developmentAgentDir}`,
      );
    }
  }
}

export function getDevelopmentPaths(
  env = process.env,
  home = env.HOME ? resolve(env.HOME) : homedir(),
) {
  const root = resolveConfiguredPath(
    env.PIFLOW_DEV_ROOT ?? REPOSITORY_ROOT,
    home,
  );
  const packageRoot = join(root, "packages", "coding-agent");
  const agentDir = resolveConfiguredPath(
    env.PIFLOW_DEV_AGENT_DIR ?? join(home, DEFAULT_DEVELOPMENT_AGENT_DIR),
    home,
  );
  const sessionDir = resolveConfiguredPath(
    env.PIFLOW_DEV_SESSION_DIR ?? join(agentDir, "sessions"),
    home,
  );
  const releasedAgentDir = resolveConfiguredPath(
    env.PIFLOW_RELEASED_AGENT_DIR ?? join(home, DEFAULT_RELEASED_AGENT_DIR),
    home,
  );
  const officialAgentDir = join(home, OFFICIAL_AGENT_DIR);

  assertDisjointStateRoots(agentDir, releasedAgentDir, officialAgentDir);
  if (!isSameOrWithin(agentDir, sessionDir)) {
    throw new Error(
      `Local PiFlow session state must remain inside its development agent directory: ${sessionDir}`,
    );
  }

  return Object.freeze({
    agentDir,
    cliPath: join(packageRoot, "dist", "cli.js"),
    officialAgentDir,
    packageRoot,
    releasedAgentDir,
    root,
    sessionDir,
  });
}

export function buildDevelopmentEnvironment(
  env = process.env,
  paths = getDevelopmentPaths(env),
) {
  const next = { ...env };
  for (const key of CLEARED_ENVIRONMENT_KEYS) {
    delete next[key];
  }
  return {
    ...next,
    PIFLOW_DEV_AGENT_DIR: paths.agentDir,
    PIFLOW_DEV_MODE: "1",
    PIFLOW_DEV_ROOT: paths.root,
    PIFLOW_DEV_SESSION_DIR: paths.sessionDir,
    PI_CODING_AGENT_DIR: paths.agentDir,
    PI_CODING_AGENT_SESSION_DIR: paths.sessionDir,
    PI_PACKAGE_DIR: paths.packageRoot,
    PI_SKIP_VERSION_CHECK: "1",
  };
}

export function createDevelopmentLaunch(args = [], env = process.env) {
  const paths = getDevelopmentPaths(env);
  return {
    args: [paths.cliPath, ...args],
    command: process.execPath,
    cwd: process.cwd(),
    env: buildDevelopmentEnvironment(env, paths),
    paths,
  };
}

async function assertDevelopmentBuild(paths) {
  try {
    await access(paths.cliPath);
    await access(join(paths.packageRoot, "package.json"));
  } catch {
    throw new Error(
      `PiFlow development build is missing at ${paths.cliPath}. Run: npm run build --workspace=@earendil-works/pi-coding-agent`,
    );
  }
}

export async function launchDevelopment(args = [], options = {}) {
  const env = options.env ?? process.env;
  const paths = getDevelopmentPaths(env);
  await assertDevelopmentBuild(paths);
  const launch = createDevelopmentLaunch(args, env);
  const spawnProcess = options.spawnProcess ?? spawn;
  const child = spawnProcess(launch.command, launch.args, {
    cwd: launch.cwd,
    env: launch.env,
    stdio: "inherit",
  });
  return await new Promise((resolveExit, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolveExit(code ?? (signal ? 1 : 0)));
  });
}

function usage() {
  return [
    "Usage: npm run piflow:dev -- [pi arguments]",
    "",
    "Runs the PiFlow coding-agent checkout with isolated local-development state.",
    "",
    "Environment overrides:",
    "  PIFLOW_DEV_ROOT          PiFlow checkout root",
    "  PIFLOW_DEV_AGENT_DIR     Development global state (default: ~/.piflow-dev/agent)",
    "  PIFLOW_DEV_SESSION_DIR   Development sessions (inside the development state root)",
    "",
    "The local invocation never self-updates the PiFlow host. Use the released PiFlow invocation for host updates.",
  ].join("\n");
}

const isMain =
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  if (args.includes("--piflow-dev-help")) {
    console.log(usage());
  } else {
    try {
      const exitCode = await launchDevelopment(args);
      if (exitCode !== 0) process.exitCode = exitCode;
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  }
}
