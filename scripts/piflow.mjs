#!/usr/bin/env node

import { createHash, randomUUID } from "node:crypto";
import {
  access,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
  win32,
} from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

import { runUpstreamCommand } from "./piflow-upstream.mjs";

const REPOSITORY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_RELEASED_AGENT_DIR = ".piflow/agent";
const DEFAULT_DEVELOPMENT_AGENT_DIR = ".piflow-dev/agent";
const OFFICIAL_AGENT_DIR = ".pi/agent";
export const PIFLOW_IMPORT_RECEIPT = "piflow-import-receipt.json";

const IMPORTABLE_STATE_ENTRIES = [
  "settings.json",
  "models.json",
  "models-store.json",
  "keybindings.json",
  "extensions",
  "skills",
  "prompts",
  "themes",
  "tools",
  "SYSTEM.md",
  "APPEND_SYSTEM.md",
];
const CREDENTIAL_ENTRIES = ["auth.json", "oauth.json"];
const PRESERVED_HISTORY_ENTRIES = ["sessions", "run-history.jsonl"];
const RELEASED_ENVIRONMENT_KEYS = [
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
  "PIFLOW_DEV_MODE",
  "PIFLOW_DEV_ROOT",
  "PIFLOW_DEV_AGENT_DIR",
  "PIFLOW_DEV_SESSION_DIR",
  "PIFLOW_FREEFLOW_ROOT",
  "PIFLOW_PI_ROOT",
  "PIFLOW_RELEASED_AGENT_DIR",
  "PIFLOW_RELEASED_SESSION_DIR",
  "FREEFLOW_RUNTIME",
];

const defaultFsOps = {
  access,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
};

function getHome(env) {
  return env.HOME ? resolve(env.HOME) : homedir();
}

function resolveConfiguredPath(value, home, base = process.cwd()) {
  return resolve(base, value.replace(/^~(?=$|[\\/])/, home));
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

function assertStateRootDisjoint(agentDir, otherDir, label) {
  if (
    isSameOrWithin(agentDir, otherDir) ||
    isSameOrWithin(otherDir, agentDir)
  ) {
    throw new Error(
      `PiFlow released state must be separate from ${label}: ${agentDir}`,
    );
  }
}

export function getReleasedPaths(env = process.env, home = getHome(env)) {
  const root = resolveConfiguredPath(env.PIFLOW_ROOT ?? REPOSITORY_ROOT, home);
  const packageRoot = join(root, "packages", "coding-agent");
  const agentDir = resolveConfiguredPath(
    env.PIFLOW_RELEASED_AGENT_DIR ?? join(home, DEFAULT_RELEASED_AGENT_DIR),
    home,
  );
  const sessionDir = resolveConfiguredPath(
    env.PIFLOW_RELEASED_SESSION_DIR ?? join(agentDir, "sessions"),
    home,
  );
  const developmentAgentDir = resolveConfiguredPath(
    env.PIFLOW_DEV_AGENT_DIR ?? join(home, DEFAULT_DEVELOPMENT_AGENT_DIR),
    home,
  );
  const officialAgentDir = join(home, OFFICIAL_AGENT_DIR);

  assertStateRootDisjoint(
    agentDir,
    developmentAgentDir,
    "local PiFlow development",
  );
  assertStateRootDisjoint(agentDir, officialAgentDir, "official Pi");
  if (!isSameOrWithin(agentDir, sessionDir)) {
    throw new Error(
      `PiFlow released session state must remain inside its released agent directory: ${sessionDir}`,
    );
  }

  return Object.freeze({
    agentDir,
    cliPath: env.PIFLOW_CLI_PATH
      ? resolveConfiguredPath(env.PIFLOW_CLI_PATH, home)
      : join(packageRoot, "dist", "cli.js"),
    developmentAgentDir,
    officialAgentDir,
    packageRoot,
    root,
    sessionDir,
  });
}

export function buildReleasedEnvironment(
  env = process.env,
  paths = getReleasedPaths(env),
) {
  const next = { ...env };
  for (const key of RELEASED_ENVIRONMENT_KEYS) delete next[key];
  return {
    ...next,
    PIFLOW_RELEASED_AGENT_DIR: paths.agentDir,
    PIFLOW_RELEASED_MODE: "1",
    PI_CODING_AGENT_DIR: paths.agentDir,
    PI_CODING_AGENT_SESSION_DIR: paths.sessionDir,
    PI_PACKAGE_DIR: paths.packageRoot,
  };
}

export function createReleasedLaunch(args = [], env = process.env) {
  const paths = getReleasedPaths(env);
  return {
    args: [paths.cliPath, ...args],
    command: process.execPath,
    cwd: process.cwd(),
    env: buildReleasedEnvironment(env, paths),
    paths,
  };
}

async function assertReleasedBuild(paths, fsOps) {
  try {
    await fsOps.access(paths.cliPath);
    await fsOps.access(join(paths.packageRoot, "package.json"));
  } catch {
    throw new Error(
      `PiFlow released build is missing at ${paths.cliPath}. Build the coding-agent workspace before launching it.`,
    );
  }
}

export async function launchReleased(args = [], options = {}) {
  const env = options.env ?? process.env;
  const paths = getReleasedPaths(env);
  const fsOps = { ...defaultFsOps, ...(options.fsOps ?? {}) };
  await assertReleasedBuild(paths, fsOps);
  const launch = createReleasedLaunch(args, env);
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

export function getImportPaths(options = {}, env = process.env) {
  const home = getHome(env);
  const sourceAgentDir = resolveConfiguredPath(
    options.sourceAgentDir ?? options.from ?? join(home, ".pi", "agent"),
    home,
  );
  const targetAgentDir = resolveConfiguredPath(
    options.targetAgentDir ??
      options.to ??
      join(home, DEFAULT_RELEASED_AGENT_DIR),
    home,
  );
  return Object.freeze({ sourceAgentDir, targetAgentDir });
}

function sourceFromPackageEntry(packageEntry) {
  return typeof packageEntry === "string" ? packageEntry : packageEntry?.source;
}

function replacePackageSource(packageEntry, source) {
  if (typeof packageEntry === "string") return source;
  if (!packageEntry || typeof packageEntry !== "object") return packageEntry;
  return { ...packageEntry, source };
}

function isAbsoluteLocalSource(source) {
  return (
    typeof source === "string" &&
    (isAbsolute(source) || win32.isAbsolute(source))
  );
}

function safePackageName(source) {
  return basename(source).replace(/[^A-Za-z0-9._-]+/g, "-") || "package";
}

function parseJson(text, path) {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(
      `Invalid JSON at ${path}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function pathExists(fsOps, path) {
  try {
    await fsOps.lstat(path);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

async function copyPath(fsOps, source, target) {
  await fsOps.cp(source, target, {
    recursive: true,
    force: true,
    errorOnExist: false,
  });
}

async function hashPath(fsOps, path) {
  const hash = createHash("sha256");
  async function visit(current, relativePath) {
    const stats = await fsOps.lstat(current);
    if (stats.isDirectory()) {
      hash.update(`directory:${relativePath}\n`);
      const entries = await fsOps.readdir(current, { withFileTypes: true });
      for (const entry of entries.sort((left, right) =>
        left.name.localeCompare(right.name),
      )) {
        await visit(join(current, entry.name), join(relativePath, entry.name));
      }
      return;
    }
    hash.update(`file:${relativePath}:${stats.size}\n`);
    hash.update(await fsOps.readFile(current));
  }
  await visit(path, ".");
  return hash.digest("hex");
}

async function prepareLocalPackages({
  fsOps,
  packages,
  stageDir,
  targetAgentDir,
}) {
  const identities = new Map();
  const mappings = [];
  const rewrittenPackages = [];
  for (const packageEntry of packages) {
    const source = sourceFromPackageEntry(packageEntry);
    if (!isAbsoluteLocalSource(source)) {
      rewrittenPackages.push(packageEntry);
      continue;
    }

    const canonicalSource = await fsOps.realpath(source).catch((error) => {
      throw new Error(
        `Local package source is unavailable: ${source}: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
    const canonicalTarget = resolve(targetAgentDir);
    if (isSameOrWithin(canonicalTarget, canonicalSource)) {
      throw new Error(
        `Local package source must not be inside the PiFlow target state: ${source}`,
      );
    }
    const identity = `${safePackageName(canonicalSource)}-${createHash("sha256").update(canonicalSource).digest("hex").slice(0, 16)}`;
    const previous = identities.get(identity);
    if (previous && previous !== canonicalSource) {
      throw new Error(
        `Local package identity collision: ${previous} and ${canonicalSource}`,
      );
    }
    identities.set(identity, canonicalSource);
    const destination = join(targetAgentDir, "local-packages", identity);
    const stagedDestination = join(stageDir, "local-packages", identity);
    await fsOps.rm(stagedDestination, { recursive: true, force: true });
    await fsOps.mkdir(dirname(stagedDestination), { recursive: true });
    await copyPath(fsOps, canonicalSource, stagedDestination);
    mappings.push({
      contentSha256: await hashPath(fsOps, stagedDestination),
      destination,
      identity,
      source: canonicalSource,
    });
    rewrittenPackages.push(replacePackageSource(packageEntry, destination));
  }
  return { mappings, rewrittenPackages };
}

async function copyTargetState({
  fsOps,
  targetAgentDir,
  stageDir,
  replacementNames,
}) {
  if (!(await pathExists(fsOps, targetAgentDir))) return;
  const entries = await fsOps.readdir(targetAgentDir, { withFileTypes: true });
  for (const entry of entries) {
    if (
      replacementNames.has(entry.name) ||
      entry.name === PIFLOW_IMPORT_RECEIPT
    )
      continue;
    await copyPath(
      fsOps,
      join(targetAgentDir, entry.name),
      join(stageDir, entry.name),
    );
  }
}

async function copySourceEntries({ fsOps, sourceAgentDir, stageDir, entries }) {
  for (const entry of entries) {
    const source = join(sourceAgentDir, entry);
    if (!(await pathExists(fsOps, source))) continue;
    await fsOps.rm(join(stageDir, entry), { recursive: true, force: true });
    await fsOps.mkdir(dirname(join(stageDir, entry)), { recursive: true });
    await copyPath(fsOps, source, join(stageDir, entry));
  }
}

async function validateStagedImport({
  fsOps,
  stageDir,
  receipt,
  localPackages,
}) {
  const settings = parseJson(
    await fsOps.readFile(join(stageDir, "settings.json"), "utf8"),
    join(stageDir, "settings.json"),
  );
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
    throw new Error("Imported settings.json must contain an object");
  }
  for (const packageInfo of localPackages) {
    if (
      !(await pathExists(
        fsOps,
        join(stageDir, "local-packages", packageInfo.identity),
      ))
    ) {
      throw new Error(
        `Imported local package is missing from staging: ${packageInfo.identity}`,
      );
    }
  }
  const receiptPath = join(stageDir, PIFLOW_IMPORT_RECEIPT);
  await fsOps.writeFile(
    receiptPath,
    `${JSON.stringify(receipt, null, 2)}\n`,
    "utf8",
  );
  parseJson(await fsOps.readFile(receiptPath, "utf8"), receiptPath);
}

export async function importState(options = {}) {
  const fsOps = { ...defaultFsOps, ...(options.fsOps ?? {}) };
  const env = options.env ?? process.env;
  const paths = getImportPaths(options, env);
  const sourceAgentDir = resolve(await fsOps.realpath(paths.sourceAgentDir));
  const requestedTargetAgentDir = resolve(paths.targetAgentDir);
  const targetExists = await pathExists(fsOps, requestedTargetAgentDir);
  const targetAgentDir = targetExists
    ? resolve(await fsOps.realpath(requestedTargetAgentDir))
    : requestedTargetAgentDir;
  if (sourceAgentDir === targetAgentDir) {
    throw new Error(
      "PiFlow source and target agent directories must be different.",
    );
  }
  if (
    isSameOrWithin(sourceAgentDir, targetAgentDir) ||
    isSameOrWithin(targetAgentDir, sourceAgentDir)
  ) {
    throw new Error(
      "PiFlow source and target agent directories must not overlap.",
    );
  }
  const sourceSettingsPath = join(sourceAgentDir, "settings.json");
  const sourceSettings = parseJson(
    await fsOps.readFile(sourceSettingsPath, "utf8"),
    sourceSettingsPath,
  );
  if (
    !sourceSettings ||
    typeof sourceSettings !== "object" ||
    Array.isArray(sourceSettings)
  ) {
    throw new Error("Normal Pi settings.json must contain an object");
  }

  if (targetExists && !(await fsOps.lstat(targetAgentDir)).isDirectory()) {
    throw new Error(
      `PiFlow target agent path is not a directory: ${targetAgentDir}`,
    );
  }
  await fsOps.mkdir(dirname(targetAgentDir), { recursive: true });
  const stageDir = await fsOps.mkdtemp(
    join(dirname(targetAgentDir), `.${basename(targetAgentDir)}.import-`),
  );
  const replacementNames = new Set(["settings.json"]);
  const sourceEntries = [];
  for (const entry of IMPORTABLE_STATE_ENTRIES) {
    if (await pathExists(fsOps, join(sourceAgentDir, entry))) {
      sourceEntries.push(entry);
      replacementNames.add(entry);
    }
  }
  if (options.includeCredentials) {
    for (const entry of CREDENTIAL_ENTRIES) {
      if (await pathExists(fsOps, join(sourceAgentDir, entry))) {
        sourceEntries.push(entry);
        replacementNames.add(entry);
      }
    }
  }
  try {
    await copyTargetState({
      fsOps,
      targetAgentDir,
      stageDir,
      replacementNames,
    });
    await copySourceEntries({
      fsOps,
      sourceAgentDir,
      stageDir,
      entries: sourceEntries,
    });
    const packages = Array.isArray(sourceSettings.packages)
      ? sourceSettings.packages
      : [];
    const { mappings, rewrittenPackages } = await prepareLocalPackages({
      fsOps,
      packages,
      stageDir,
      targetAgentDir,
    });
    const stagedSettings = { ...sourceSettings, packages: rewrittenPackages };
    await fsOps.writeFile(
      join(stageDir, "settings.json"),
      `${JSON.stringify(stagedSettings, null, 2)}\n`,
      "utf8",
    );
    const backup = targetExists
      ? `${targetAgentDir}.backup.${new Date().toISOString().replace(/[-:.TZ]/g, "")}.${randomUUID()}`
      : undefined;
    const receipt = {
      version: 1,
      operation: "piflow-import",
      sourceAgentDir,
      targetAgentDir,
      importedCategories: sourceEntries,
      credentialsIncluded: options.includeCredentials === true,
      excludedCategories: [
        ...PRESERVED_HISTORY_ENTRIES,
        ...(options.includeCredentials ? [] : CREDENTIAL_ENTRIES),
      ],
      localPackages: mappings,
      backup: backup ?? null,
      completedAt: (options.now ?? (() => new Date()))().toISOString(),
    };
    await validateStagedImport({
      fsOps,
      stageDir,
      receipt,
      localPackages: mappings,
    });

    let backupMoved = false;
    let installed = false;
    try {
      if (backup) {
        await fsOps.rename(targetAgentDir, backup);
        backupMoved = true;
      }
      await fsOps.rename(stageDir, targetAgentDir);
      installed = true;
      return {
        backup,
        credentialsIncluded: receipt.credentialsIncluded,
        importedCategories: sourceEntries,
        localPackages: mappings,
        receipt: join(targetAgentDir, PIFLOW_IMPORT_RECEIPT),
        targetAgentDir,
      };
    } catch (error) {
      if (backupMoved && !installed) {
        await fsOps.rm(targetAgentDir, { recursive: true, force: true });
        await fsOps.rename(backup, targetAgentDir);
      }
      throw error;
    }
  } finally {
    if (await pathExists(fsOps, stageDir))
      await fsOps.rm(stageDir, { recursive: true, force: true });
  }
}

function parseImportArgs(args) {
  const options = {};
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--help" || arg === "-h") return { help: true };
    if (arg === "--include-credentials") {
      options.includeCredentials = true;
      continue;
    }
    if (arg === "--from" || arg === "--to") {
      const value = args[++index];
      if (!value || value.startsWith("--"))
        throw new Error(`${arg} requires a path`);
      options[arg === "--from" ? "sourceAgentDir" : "targetAgentDir"] = value;
      continue;
    }
    throw new Error(`Unknown import option: ${arg}`);
  }
  return options;
}

function importUsage() {
  return [
    "Usage: piflow import [--from <normal-Pi-agent>] [--to <piflow-agent>] [--include-credentials]",
    "",
    "Imports declared normal-Pi user state into PiFlow transactionally.",
    "Sessions and run history remain in the target. Credentials are excluded unless explicitly included.",
  ].join("\n");
}

async function runImport(args) {
  const options = parseImportArgs(args);
  if (options.help) {
    console.log(importUsage());
    return 0;
  }
  const result = await importState(options);
  console.log(`PiFlow imported declared state into ${result.targetAgentDir}.`);
  if (result.backup)
    console.log(`Previous PiFlow state preserved at ${result.backup}.`);
  console.log(`Import receipt: ${result.receipt}`);
  return 0;
}

const isMain =
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const [action, ...args] = process.argv.slice(2);
  try {
    if (action === "import") {
      process.exitCode = await runImport(args);
    } else if (action === "upstream") {
      process.exitCode = await runUpstreamCommand(args);
    } else {
      process.exitCode = await launchReleased(
        action === undefined ? [] : [action, ...args],
      );
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
