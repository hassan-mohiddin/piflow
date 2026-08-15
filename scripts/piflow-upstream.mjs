#!/usr/bin/env node

import { execFile as execFileCallback } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFile = promisify(execFileCallback);
const REPOSITORY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_MANIFEST_PATH = "piflow-upstream.json";
const FULL_SHA_PATTERN = /^[0-9a-f]{40}$/i;
const STABLE_TAG_PATTERN = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const CHANGELOG_PATH_PATTERN =
  /^(?:CHANGELOG\.md|packages\/.+\/CHANGELOG\.md)$/;
const CHANGELOG_BULLET_PATTERN = /^\s*-\s+/;
const STATUS_EXIT_CODES = Object.freeze({
  "invalid-input": 10,
  "invalid-baseline": 10,
  "dirty-base": 10,
  "ambiguous-base": 10,
  "upstream-unavailable": 11,
  "candidate-invalid": 12,
  "candidate-ineligible": 12,
  "tag-moved": 12,
  conflict: 13,
  "compatibility-failed": 14,
  "verification-failed": 14,
});
const ERROR_CODES = Object.freeze({
  "invalid-input": "INVALID_INPUT",
  "invalid-baseline": "INVALID_BASELINE",
  "dirty-base": "DIRTY_BASE",
  "ambiguous-base": "AMBIGUOUS_BASE",
  "upstream-unavailable": "UPSTREAM_UNAVAILABLE",
  "candidate-invalid": "CANDIDATE_INVALID",
  "candidate-ineligible": "CANDIDATE_INELIGIBLE",
  "tag-moved": "TAG_MOVED",
  conflict: "MERGE_CONFLICT",
  "compatibility-failed": "COMPATIBILITY_FAILED",
  "verification-failed": "VERIFICATION_FAILED",
});

class GitCommandError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "GitCommandError";
    this.stderr = details.stderr ?? "";
    this.stdout = details.stdout ?? "";
    this.exitCode = details.exitCode ?? null;
    this.args = details.args ?? [];
  }
}

class UpstreamError extends Error {
  constructor(status, message, details = {}) {
    super(message);
    this.name = "UpstreamError";
    this.status = status;
    this.code = details.code ?? ERROR_CODES[status] ?? "UPSTREAM_ERROR";
    this.retryable = details.retryable ?? false;
    this.sync = details.sync ?? null;
  }
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseStableVersion(value) {
  if (typeof value !== "string") return null;
  const match = value
    .trim()
    .match(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/);
  if (!match) return null;
  return {
    text: `${match[1]}.${match[2]}.${match[3]}`,
    parts: match.slice(1).map(Number),
  };
}

function compareStableVersions(left, right) {
  const leftVersion = parseStableVersion(left);
  const rightVersion = parseStableVersion(right);
  if (!leftVersion || !rightVersion) return undefined;
  for (let index = 0; index < leftVersion.parts.length; index += 1) {
    if (leftVersion.parts[index] !== rightVersion.parts[index]) {
      return leftVersion.parts[index] > rightVersion.parts[index] ? 1 : -1;
    }
  }
  return 0;
}

function versionFromStableTag(tag, pattern) {
  if (typeof tag !== "string" || !new RegExp(pattern).test(tag)) return null;
  const match = tag.match(STABLE_TAG_PATTERN);
  if (!match) {
    throw new UpstreamError(
      "candidate-invalid",
      `Stable tag has no supported SemVer identity: ${tag}`,
    );
  }
  return `${match[1]}.${match[2]}.${match[3]}`;
}

function redactRepository(value) {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    if (url.username || url.password) {
      url.username = "redacted";
      url.password = "redacted";
    }
    return url.toString().replace(/\/$/, "");
  } catch {
    return value.replace(/(https?:\/\/)([^/@\s]+)@/i, "$1redacted@");
  }
}

function redactText(value) {
  return String(value)
    .replace(/(https?:\/\/)([^/@\s]+)@/gi, "$1redacted@")
    .trim()
    .slice(0, 1000);
}

async function runGitRaw(args, cwd) {
  try {
    const result = await execFile("git", args, {
      cwd,
      encoding: "utf8",
      maxBuffer: 20 * 1024 * 1024,
    });
    return result.stdout;
  } catch (error) {
    throw new GitCommandError(`git ${args.join(" ")} failed`, {
      args,
      stdout: error?.stdout ?? "",
      exitCode:
        typeof error?.code === "number"
          ? error.code
          : /^\d+$/.test(String(error?.code ?? ""))
            ? Number(error.code)
            : null,
      stderr: error?.stderr
        ? redactText(error.stderr)
        : error instanceof Error
          ? redactText(error.message)
          : "",
    });
  }
}

async function runGit(args, cwd) {
  return (await runGitRaw(args, cwd)).trim();
}

function manifestAbsolutePath(repoRoot, manifestPath = DEFAULT_MANIFEST_PATH) {
  const root = resolve(repoRoot);
  const absolute = resolve(root, manifestPath);
  const relativePath = relative(root, absolute);
  if (relativePath === ".." || relativePath.startsWith(`..${sep}`)) {
    throw new UpstreamError(
      "invalid-input",
      `Manifest path must remain inside the PiFlow repository: ${manifestPath}`,
    );
  }
  return { absolute, relativePath };
}

async function readManifest(repoRoot, manifestPath) {
  const paths = manifestAbsolutePath(repoRoot, manifestPath);
  let value;
  try {
    value = JSON.parse(await readFile(paths.absolute, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw new UpstreamError(
        "invalid-baseline",
        `Accepted upstream manifest is missing: ${paths.relativePath}`,
      );
    }
    if (error instanceof UpstreamError) throw error;
    throw new UpstreamError(
      "invalid-baseline",
      `Accepted upstream manifest is invalid: ${paths.relativePath}`,
    );
  }
  validateManifestShape(value);
  return { manifest: value, ...paths };
}

function validateManifestShape(manifest) {
  if (!isObject(manifest) || manifest.schemaVersion !== 1) {
    throw new UpstreamError(
      "invalid-baseline",
      "Accepted upstream manifest must use schemaVersion 1.",
    );
  }
  if (
    !isObject(manifest.source) ||
    typeof manifest.source.repository !== "string" ||
    !manifest.source.repository.trim()
  ) {
    throw new UpstreamError(
      "invalid-baseline",
      "Accepted upstream manifest requires source.repository.",
    );
  }
  if (
    typeof manifest.source.stableTagPattern !== "string" ||
    !manifest.source.stableTagPattern
  ) {
    throw new UpstreamError(
      "invalid-baseline",
      "Accepted upstream manifest requires source.stableTagPattern.",
    );
  }
  try {
    new RegExp(manifest.source.stableTagPattern);
  } catch {
    throw new UpstreamError(
      "invalid-baseline",
      "Accepted upstream stableTagPattern is not a valid regular expression.",
    );
  }
  if (
    typeof manifest.source.developmentRef !== "string" ||
    !manifest.source.developmentRef
  ) {
    throw new UpstreamError(
      "invalid-baseline",
      "Accepted upstream manifest requires source.developmentRef.",
    );
  }
  if (
    typeof manifest.source.packageManifest !== "string" ||
    !manifest.source.packageManifest
  ) {
    throw new UpstreamError(
      "invalid-baseline",
      "Accepted upstream manifest requires source.packageManifest.",
    );
  }
  if (!isObject(manifest.accepted)) {
    throw new UpstreamError(
      "invalid-baseline",
      "Accepted upstream manifest requires accepted baseline metadata.",
    );
  }
  if (typeof manifest.accepted.ref !== "string" || !manifest.accepted.ref) {
    throw new UpstreamError(
      "invalid-baseline",
      "Accepted upstream manifest requires accepted.ref.",
    );
  }
  if (!parseStableVersion(manifest.accepted.version)) {
    throw new UpstreamError(
      "invalid-baseline",
      "Accepted upstream manifest requires a stable accepted.version.",
    );
  }
  if (!FULL_SHA_PATTERN.test(manifest.accepted.commit ?? "")) {
    throw new UpstreamError(
      "invalid-baseline",
      "Accepted upstream manifest requires a full accepted.commit.",
    );
  }
  const acceptedVersion = versionFromStableTag(
    manifest.accepted.ref,
    manifest.source.stableTagPattern,
  );
  if (acceptedVersion !== manifest.accepted.version) {
    throw new UpstreamError(
      "invalid-baseline",
      "Accepted ref and version do not describe the same stable release.",
    );
  }
}

function sourceForReport(manifest) {
  return { repository: redactRepository(manifest?.source?.repository) };
}

function passedCheck(id) {
  return { id, status: "passed", message: "" };
}

function baseReport({
  command,
  channel,
  source,
  current = null,
  candidate = null,
  comparison = null,
  checks = [],
  sync = null,
}) {
  return {
    schemaVersion: 1,
    command,
    ok: true,
    status: "unknown",
    channel,
    source,
    base: null,
    current,
    candidate,
    comparison,
    checks,
    sync,
    error: null,
  };
}

function failureReport({
  command,
  channel,
  source = { repository: null },
  base = null,
  current = null,
  candidate = null,
  comparison = null,
  checks = [],
  sync = null,
  error,
}) {
  return {
    schemaVersion: 1,
    command,
    ok: false,
    status: error.status,
    channel,
    source,
    base,
    current,
    candidate,
    comparison,
    checks,
    sync,
    error: {
      code: error.code,
      message: redactText(error.message),
      retryable: error.retryable,
    },
  };
}

function asUpstreamError(error, fallbackStatus = "upstream-unavailable") {
  if (error instanceof UpstreamError) return error;
  if (error instanceof GitCommandError) {
    return new UpstreamError(fallbackStatus, error.stderr || error.message, {
      retryable: fallbackStatus === "upstream-unavailable",
    });
  }
  return new UpstreamError(
    fallbackStatus,
    error instanceof Error ? error.message : String(error),
  );
}

async function createProbe(repository) {
  const probe = await mkdtemp(join(tmpdir(), "piflow-upstream-probe-"));
  try {
    await runGit(["init", "--quiet", probe]);
    await runGit(["remote", "add", "upstream", repository], probe);
    return probe;
  } catch (error) {
    await rm(probe, { recursive: true, force: true });
    throw error;
  }
}

async function fetchRef(probe, ref) {
  try {
    await runGit(
      ["fetch", "--quiet", "--no-tags", "--depth=1", "upstream", ref],
      probe,
    );
    return await runGit(["rev-parse", "FETCH_HEAD^{commit}"], probe);
  } catch (error) {
    throw asUpstreamError(error);
  }
}

async function readPackageAtCommit(probe, commit, packageManifest) {
  try {
    const raw = await runGit(["show", `${commit}:${packageManifest}`], probe);
    const packageJson = JSON.parse(raw);
    if (
      !isObject(packageJson) ||
      typeof packageJson.version !== "string" ||
      !packageJson.version.trim()
    ) {
      throw new UpstreamError(
        "candidate-invalid",
        `Package metadata at ${commit} has no version.`,
      );
    }
    return {
      name: typeof packageJson.name === "string" ? packageJson.name : null,
      version: packageJson.version,
    };
  } catch (error) {
    if (error instanceof UpstreamError) throw error;
    throw new UpstreamError(
      "candidate-invalid",
      `Package metadata is unavailable at ${commit}.`,
    );
  }
}

async function listStableTags(probe, manifest) {
  let raw;
  try {
    raw = await runGit(["ls-remote", "--tags", "--refs", "upstream"], probe);
  } catch (error) {
    throw asUpstreamError(error);
  }
  const tags = [];
  for (const line of raw.split("\n").filter(Boolean)) {
    const [, remoteRef] = line.split(/\s+/);
    if (!remoteRef?.startsWith("refs/tags/")) continue;
    const tag = remoteRef.slice("refs/tags/".length);
    const version = versionFromStableTag(tag, manifest.source.stableTagPattern);
    if (version) tags.push({ tag, version });
  }
  return tags;
}

async function inspectStableTag(probe, manifest, tag, version) {
  let commit;
  try {
    commit = await fetchRef(probe, tag);
  } catch (error) {
    throw new UpstreamError(
      "candidate-invalid",
      `Stable tag cannot be resolved: ${tag}`,
    );
  }
  const packageInfo = await readPackageAtCommit(
    probe,
    commit,
    manifest.source.packageManifest,
  );
  if (packageInfo.version !== version) {
    throw new UpstreamError(
      "candidate-invalid",
      `Stable tag ${tag} and package version disagree.`,
    );
  }
  return { canonicalStableRef: tag, commit, packageInfo, ref: tag, version };
}

async function validateAccepted(probe, manifest) {
  const accepted = manifest.accepted;
  let commit;
  try {
    commit = await fetchRef(probe, accepted.ref);
  } catch {
    throw new UpstreamError(
      "invalid-baseline",
      `Accepted ref cannot be resolved: ${accepted.ref}`,
    );
  }
  if (commit !== accepted.commit) {
    throw new UpstreamError(
      "tag-moved",
      `Accepted ref no longer resolves to ${accepted.commit}.`,
    );
  }
  let packageInfo;
  try {
    packageInfo = await readPackageAtCommit(
      probe,
      commit,
      manifest.source.packageManifest,
    );
  } catch {
    throw new UpstreamError(
      "invalid-baseline",
      `Accepted package metadata cannot be read at ${commit}.`,
    );
  }
  if (packageInfo.version !== accepted.version) {
    throw new UpstreamError(
      "invalid-baseline",
      "Accepted package version does not match the manifest.",
    );
  }
  return {
    ref: accepted.ref,
    version: accepted.version,
    commit: accepted.commit,
  };
}

function compareCandidate(candidate, current) {
  if (!parseStableVersion(candidate.version)) return "not-orderable";
  const comparison = compareStableVersions(candidate.version, current.version);
  if (comparison === undefined) return "not-orderable";
  return comparison > 0 ? "higher" : comparison < 0 ? "lower" : "equal";
}

async function inspectExactCandidate(probe, manifest, ref, current) {
  let commit;
  try {
    commit = await fetchRef(probe, ref);
  } catch (error) {
    throw new UpstreamError(
      "candidate-invalid",
      `Candidate ref cannot be resolved: ${ref}`,
    );
  }
  const packageInfo = await readPackageAtCommit(
    probe,
    commit,
    manifest.source.packageManifest,
  );
  const tagVersion = versionFromStableTag(
    ref,
    manifest.source.stableTagPattern,
  );
  let canonicalStableRef = null;
  let version = packageInfo.version;
  let eligibleForSync = false;

  if (tagVersion) {
    if (packageInfo.version !== tagVersion) {
      throw new UpstreamError(
        "candidate-invalid",
        `Stable tag ${ref} and package version disagree.`,
      );
    }
    canonicalStableRef = ref;
    version = tagVersion;
    eligibleForSync = compareStableVersions(version, current.version) === 1;
  } else {
    const stableTags = await listStableTags(probe, manifest);
    const matchingTags = [];
    for (const stableTag of stableTags) {
      let tagCommit;
      try {
        tagCommit = await fetchRef(probe, stableTag.tag);
      } catch {
        continue;
      }
      if (tagCommit === commit) matchingTags.push(stableTag);
    }
    const matchingVersions = new Set(
      matchingTags.map((entry) => entry.version),
    );
    if (matchingVersions.size === 1 && matchingTags.length === 1) {
      if (packageInfo.version !== matchingTags[0].version) {
        throw new UpstreamError(
          "candidate-invalid",
          `Stable tag ${matchingTags[0].tag} and package version disagree.`,
        );
      }
      canonicalStableRef = matchingTags[0].tag;
      version = matchingTags[0].version;
      eligibleForSync = compareStableVersions(version, current.version) === 1;
    }
  }

  return {
    ref,
    canonicalStableRef,
    version,
    commit,
    eligibleForSync,
  };
}

function selectHighestTag(tags, currentVersion) {
  return tags
    .filter((tag) => compareStableVersions(tag.version, currentVersion) === 1)
    .sort(
      (left, right) =>
        compareStableVersions(right.version, left.version) ||
        left.tag.localeCompare(right.tag),
    )[0];
}

async function checkUpstream(options = {}) {
  const command = "upstream check";
  const channel = options.channel ?? (options.ref ? "exact" : "stable");
  let manifestData;
  try {
    manifestData = await readManifest(
      options.repoRoot ?? REPOSITORY_ROOT,
      options.manifestPath,
    );
  } catch (error) {
    const upstreamError = asUpstreamError(error, "invalid-baseline");
    return {
      exitCode: STATUS_EXIT_CODES[upstreamError.status],
      report: failureReport({ command, channel, error: upstreamError }),
    };
  }

  const { manifest } = manifestData;
  const source = sourceForReport(manifest);
  if (options.ref && options.channel) {
    const error = new UpstreamError(
      "invalid-input",
      "--ref and --channel are mutually exclusive.",
    );
    return {
      exitCode: STATUS_EXIT_CODES[error.status],
      report: failureReport({ command, channel, source, error }),
    };
  }
  if (
    options.channel &&
    options.channel !== "main" &&
    options.channel !== "stable"
  ) {
    const error = new UpstreamError(
      "invalid-input",
      `Unsupported upstream channel: ${options.channel}`,
    );
    return {
      exitCode: STATUS_EXIT_CODES[error.status],
      report: failureReport({ command, channel, source, error }),
    };
  }

  let probe;
  let current = null;
  let candidate = null;
  let comparison = null;
  try {
    probe = await createProbe(manifest.source.repository);
    current = await validateAccepted(probe, manifest);
    if (options.channel === "main") {
      const commit = await fetchRef(probe, manifest.source.developmentRef);
      const packageInfo = await readPackageAtCommit(
        probe,
        commit,
        manifest.source.packageManifest,
      );
      const report = baseReport({
        command,
        channel: "main",
        source,
        current,
        checks: [passedCheck("package-metadata")],
      });
      report.status = "development-candidate";
      candidate = {
        ref: manifest.source.developmentRef,
        canonicalStableRef: null,
        version: packageInfo.version,
        commit,
        eligibleForSync: false,
      };
      report.candidate = candidate;
      comparison = "not-orderable";
      report.comparison = comparison;
      return { exitCode: 0, report };
    }

    if (options.ref) {
      candidate = await inspectExactCandidate(
        probe,
        manifest,
        options.ref,
        current,
      );
      const report = baseReport({
        command,
        channel: "exact",
        source,
        current,
        candidate,
        checks: [passedCheck("package-metadata")],
      });
      report.status = "candidate-valid";
      comparison = compareCandidate(candidate, current);
      report.comparison = comparison;
      return { exitCode: 0, report };
    }

    const stableTags = await listStableTags(probe, manifest);
    const selected = selectHighestTag(stableTags, current.version);
    if (!selected) {
      const report = baseReport({
        command,
        channel: "stable",
        source,
        current,
        checks: [passedCheck("accepted-package-metadata")],
      });
      report.status = "up-to-date";
      return { exitCode: 0, report };
    }

    const sameVersionTags = stableTags.filter(
      (tag) => tag.version === selected.version,
    );
    const inspected = [];
    for (const tag of sameVersionTags) {
      inspected.push(
        await inspectStableTag(probe, manifest, tag.tag, tag.version),
      );
    }
    const commits = new Set(inspected.map((entry) => entry.commit));
    if (commits.size > 1) {
      throw new UpstreamError(
        "candidate-invalid",
        `Stable version ${selected.version} resolves to multiple commits.`,
      );
    }
    const selectedCandidate = inspected.sort((left, right) =>
      left.ref.localeCompare(right.ref),
    )[0];
    candidate = {
      ref: selectedCandidate.ref,
      canonicalStableRef: selectedCandidate.canonicalStableRef,
      version: selectedCandidate.version,
      commit: selectedCandidate.commit,
      eligibleForSync: true,
    };
    const report = baseReport({
      command,
      channel: "stable",
      source,
      current,
      candidate,
      checks: [passedCheck("package-metadata")],
    });
    report.status = "update-available";
    comparison = "higher";
    report.comparison = comparison;
    return { exitCode: 0, report };
  } catch (error) {
    const upstreamError = asUpstreamError(error);
    return {
      exitCode: STATUS_EXIT_CODES[upstreamError.status] ?? 11,
      report: failureReport({
        command,
        channel,
        source,
        current,
        candidate,
        comparison,
        error: upstreamError,
      }),
    };
  } finally {
    if (probe) await rm(probe, { recursive: true, force: true });
  }
}

async function runCommand(command, args, cwd, options = {}) {
  try {
    await execFile(command, args, {
      cwd,
      encoding: "utf8",
      env: options.env ? { ...process.env, ...options.env } : process.env,
      maxBuffer: 50 * 1024 * 1024,
    });
  } catch (error) {
    throw new UpstreamError(
      "verification-failed",
      `${command} ${args.join(" ")} failed: ${redactText(error?.stderr || error?.message || error)}`,
    );
  }
}

async function runDefaultVerification({ worktree }) {
  const worktreeNodeModules = join(worktree, "node_modules");
  const modelDataCache = await mkdtemp(
    join(tmpdir(), "piflow-upstream-npm-cache-"),
  );
  const npmEnvironment = { npm_config_cache: modelDataCache };
  try {
    const checks = [
      {
        id: "dependency-install",
        command: "npm",
        args: ["ci", "--ignore-scripts", "--no-audit", "--no-fund"],
        env: npmEnvironment,
      },
      {
        id: "format-and-static-check",
        command: join(worktreeNodeModules, ".bin", "biome"),
        args: ["check", "--error-on-warnings", "."],
      },
      {
        id: "relative-import-check",
        command: "npm",
        args: ["run", "check:ts-imports"],
        env: npmEnvironment,
      },
      {
        id: "shrinkwrap-check",
        command: "npm",
        args: ["run", "check:shrinkwrap"],
        env: npmEnvironment,
      },
      {
        id: "install-lock-check",
        command: "npm",
        args: ["run", "check:install-lock:coding-agent"],
        env: npmEnvironment,
      },
      {
        id: "model-data-hydration",
        command: "npm",
        args: ["run", "hydrate:model-data"],
        env: npmEnvironment,
      },
      {
        id: "workspace-build",
        command: "npm",
        args: ["run", "build:offline"],
        env: npmEnvironment,
      },
      {
        id: "type-check",
        command: join(worktreeNodeModules, ".bin", "tsgo"),
        args: ["--noEmit"],
      },
      {
        id: "script-tests",
        command: "npm",
        args: ["run", "test:scripts"],
        env: npmEnvironment,
      },
      {
        id: "host-contract-tests",
        command: join(worktreeNodeModules, ".bin", "vitest"),
        args: [
          "--run",
          "packages/coding-agent/test/extension-host-contract.test.ts",
        ],
      },
    ];
    for (const check of checks) {
      await runCommand(check.command, check.args, worktree, {
        env: check.env,
      });
    }
    return checks.map(({ id }) => ({ id, status: "passed", message: "" }));
  } finally {
    await rm(modelDataCache, { recursive: true, force: true });
  }
}

function parseChangelogText(value) {
  const text = String(value);
  const lineEndings = [];
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === "\r") {
      if (text[index + 1] === "\n") {
        lineEndings.push("\r\n");
        index += 1;
      } else {
        lineEndings.push("\r");
      }
    } else if (text[index] === "\n") {
      lineEndings.push("\n");
    }
  }
  const lineEnding = lineEndings[0] ?? null;
  if (lineEndings.some((ending) => ending !== lineEnding)) return null;
  const finalNewline = lineEnding !== null && text.endsWith(lineEnding);
  const body = finalNewline ? text.slice(0, -lineEnding.length) : text;
  const lines = lineEnding === null ? [body] : body.split(lineEnding);
  return { lines, lineEnding, finalNewline };
}

function sectionHeadingBefore(lines, end) {
  let sectionHeading = null;
  for (let index = 0; index < end; index += 1) {
    const heading = lines[index].match(/^(#{1,6})\s+/);
    if (!heading) continue;
    sectionHeading =
      heading[1].length <= 2
        ? null
        : heading[1].length === 3
          ? lines[index]
          : sectionHeading;
  }
  return sectionHeading;
}

function parseDiff3ConflictBlocks(lines) {
  const blocks = [];
  for (let index = 0; index < lines.length;) {
    if (!lines[index].startsWith("<<<<<<<")) {
      if (
        lines[index].startsWith("|||||||") ||
        lines[index] === "=======" ||
        lines[index].startsWith(">>>>>>>")
      ) {
        return null;
      }
      index += 1;
      continue;
    }

    const baseMarker = lines.findIndex(
      (line, markerIndex) => markerIndex > index && line.startsWith("|||||||"),
    );
    const separator = lines.findIndex(
      (line, markerIndex) => markerIndex > baseMarker && line === "=======",
    );
    const end = lines.findIndex(
      (line, markerIndex) =>
        markerIndex > separator && line.startsWith(">>>>>>>"),
    );
    if (baseMarker < 0 || separator < 0 || end < 0) return null;

    blocks.push({
      start: index,
      end: end + 1,
      ours: lines.slice(index + 1, baseMarker),
      base: lines.slice(baseMarker + 1, separator),
      theirs: lines.slice(separator + 1, end),
    });
    index = end + 1;
  }
  return blocks.length ? blocks : null;
}

function serializeChangelogText(info, lines) {
  const body = lines.join(info.lineEnding ?? "\n");
  return info.finalNewline ? `${body}${info.lineEnding}` : body;
}

async function runGitMergeFile(worktree, baseText, oursText, theirsText) {
  const tempRoot = await mkdtemp(join(tmpdir(), "piflow-changelog-"));
  const oursPath = join(tempRoot, "ours.md");
  const basePath = join(tempRoot, "base.md");
  const theirsPath = join(tempRoot, "theirs.md");
  try {
    await Promise.all([
      writeFile(oursPath, oursText),
      writeFile(basePath, baseText),
      writeFile(theirsPath, theirsText),
    ]);
    try {
      return await runGitRaw(
        [
          "merge-file",
          "--diff3",
          "--stdout",
          "-L",
          "ours",
          "-L",
          "base",
          "-L",
          "theirs",
          oursPath,
          basePath,
          theirsPath,
        ],
        worktree,
      );
    } catch (error) {
      if (
        error instanceof GitCommandError &&
        error.exitCode > 0 &&
        error.stdout.includes("<<<<<<<") &&
        error.stdout.includes("=======") &&
        error.stdout.includes(">>>>>>>")
      ) {
        return error.stdout;
      }
      throw error;
    }
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
}

async function mergeAdditiveChangelogConflict(
  worktree,
  baseText,
  oursText,
  theirsText,
) {
  const infos = [baseText, oursText, theirsText].map(parseChangelogText);
  if (infos.some((info) => info === null)) return null;
  const [base, ours, theirs] = infos;
  if (
    [ours, theirs].some(
      (info) =>
        info.lineEnding !== base.lineEnding ||
        info.finalNewline !== base.finalNewline,
    )
  ) {
    return null;
  }

  const diff3Text = await runGitMergeFile(
    worktree,
    baseText,
    oursText,
    theirsText,
  );
  const diff3 = parseChangelogText(diff3Text);
  if (
    !diff3 ||
    diff3.lineEnding !== base.lineEnding ||
    diff3.finalNewline !== base.finalNewline
  ) {
    return null;
  }
  const blocks = parseDiff3ConflictBlocks(diff3.lines);
  if (!blocks) return null;

  const mergedLines = [...diff3.lines];
  let offset = 0;
  for (const block of blocks) {
    const sectionHeading = sectionHeadingBefore(diff3.lines, block.start);
    if (
      !sectionHeading ||
      !base.lines.includes(sectionHeading) ||
      block.base.length > 0 ||
      block.ours.length === 0 ||
      block.theirs.length === 0 ||
      [...block.ours, ...block.theirs].some(
        (line) => line.trim() === "" || !CHANGELOG_BULLET_PATTERN.test(line),
      )
    ) {
      return null;
    }

    const additions = [];
    const seenBullets = new Set();
    for (const side of [block.ours, block.theirs]) {
      for (const line of side) {
        if (seenBullets.has(line)) continue;
        seenBullets.add(line);
        additions.push(line);
      }
    }
    const start = block.start + offset;
    mergedLines.splice(start, block.end - block.start, ...additions);
    offset += additions.length - (block.end - block.start);
  }
  return serializeChangelogText(diff3, mergedLines);
}

async function readGitStage(worktree, stage, path) {
  try {
    return await runGitRaw(["show", `:${stage}:${path}`], worktree);
  } catch {
    return null;
  }
}

async function resolvePredictableChangelogConflicts(worktree) {
  const output = await runGitRaw(
    ["diff", "--name-only", "--diff-filter=U", "-z"],
    worktree,
  );
  const paths = output.split("\0").filter(Boolean);
  if (!paths.length) return { status: "not-needed", paths: [] };
  if (paths.some((path) => !CHANGELOG_PATH_PATTERN.test(path))) {
    return { status: "unsupported", paths };
  }

  const resolutions = [];
  for (const path of paths) {
    const base = await readGitStage(worktree, 1, path);
    const ours = await readGitStage(worktree, 2, path);
    const theirs = await readGitStage(worktree, 3, path);
    const merged =
      base === null || ours === null || theirs === null
        ? null
        : await mergeAdditiveChangelogConflict(worktree, base, ours, theirs);
    if (merged === null) return { status: "unsupported", paths };
    const target = resolve(worktree, path);
    const relativeTarget = relative(worktree, target);
    if (relativeTarget === ".." || relativeTarget.startsWith(`..${sep}`)) {
      return { status: "unsupported", paths };
    }
    resolutions.push({ target, merged });
  }

  for (const resolution of resolutions) {
    await writeFile(resolution.target, resolution.merged);
  }
  return { status: "resolved", strategy: "additive-bullets", paths };
}

function branchNameFor(candidate) {
  const ref = (candidate.canonicalStableRef ?? candidate.ref).replace(
    /[^A-Za-z0-9._/-]+/g,
    "-",
  );
  return `piflow/upstream/${ref}-${candidate.commit.slice(0, 12)}`;
}

async function syncUpstream(options = {}) {
  const command = "upstream sync";
  const channel = "exact";
  if (!options.ref || !FULL_SHA_PATTERN.test(options.expectedCommit ?? "")) {
    const error = new UpstreamError(
      "invalid-input",
      "sync requires --ref and a full --expected-commit.",
    );
    return {
      exitCode: STATUS_EXIT_CODES[error.status],
      report: failureReport({ command, channel, error }),
    };
  }

  const checked = await checkUpstream({
    repoRoot: options.repoRoot ?? REPOSITORY_ROOT,
    manifestPath: options.manifestPath,
    ref: options.ref,
  });
  const checkedReport = checked.report;
  if (!checkedReport.ok) {
    return {
      exitCode: checked.exitCode,
      report: { ...checkedReport, command, channel },
    };
  }
  if (
    checkedReport.status !== "candidate-valid" ||
    !checkedReport.candidate?.eligibleForSync
  ) {
    const error = new UpstreamError(
      "candidate-ineligible",
      "Candidate is not eligible for schema version 1 synchronization.",
    );
    return {
      exitCode: STATUS_EXIT_CODES[error.status],
      report: failureReport({
        command,
        channel,
        source: checkedReport.source,
        current: checkedReport.current,
        candidate: checkedReport.candidate,
        comparison: checkedReport.comparison,
        error,
      }),
    };
  }
  if (checkedReport.candidate.commit !== options.expectedCommit.toLowerCase()) {
    const error = new UpstreamError(
      "tag-moved",
      "Candidate ref no longer resolves to the expected full commit.",
    );
    return {
      exitCode: STATUS_EXIT_CODES[error.status],
      report: failureReport({
        command,
        channel,
        source: checkedReport.source,
        current: checkedReport.current,
        candidate: checkedReport.candidate,
        comparison: checkedReport.comparison,
        error,
      }),
    };
  }

  const repoRoot = resolve(options.repoRoot ?? REPOSITORY_ROOT);
  const manifestData = await readManifest(repoRoot, options.manifestPath);
  let status;
  try {
    status = await runGitStatus(repoRoot);
  } catch (error) {
    const upstreamError = asUpstreamError(error, "dirty-base");
    return {
      exitCode: STATUS_EXIT_CODES[upstreamError.status],
      report: failureReport({
        command,
        channel,
        source: checkedReport.source,
        current: checkedReport.current,
        candidate: checkedReport.candidate,
        comparison: checkedReport.comparison,
        error: upstreamError,
      }),
    };
  }
  if (status) {
    const error = new UpstreamError(
      "dirty-base",
      "PiFlow synchronization requires a clean source worktree.",
    );
    return {
      exitCode: STATUS_EXIT_CODES[error.status],
      report: failureReport({
        command,
        channel,
        source: checkedReport.source,
        current: checkedReport.current,
        candidate: checkedReport.candidate,
        comparison: checkedReport.comparison,
        error,
      }),
    };
  }

  let baseCommit;
  try {
    baseCommit = await runGit(
      ["rev-parse", `${options.base ?? "HEAD"}^{commit}`],
      repoRoot,
    );
  } catch {
    const error = new UpstreamError(
      "ambiguous-base",
      "PiFlow synchronization base does not resolve to one commit.",
    );
    return {
      exitCode: STATUS_EXIT_CODES[error.status],
      report: failureReport({
        command,
        channel,
        source: checkedReport.source,
        current: checkedReport.current,
        candidate: checkedReport.candidate,
        comparison: checkedReport.comparison,
        error,
      }),
    };
  }

  const syncParent = await mkdtemp(join(tmpdir(), "piflow-upstream-sync-"));
  const worktree = join(syncParent, "worktree");
  const branch = branchNameFor(checkedReport.candidate);
  let mergeCommit = null;
  let changelogResolution = null;
  let checks = [];
  try {
    await runGit(["clone", "--quiet", "--no-hardlinks", repoRoot, worktree]);
    await runGit(
      ["config", "user.email", "piflow-automation@example.invalid"],
      worktree,
    );
    await runGit(["config", "user.name", "PiFlow Automation"], worktree);
    await runGit(["checkout", "--quiet", "--detach", baseCommit], worktree);
    await runGit(["switch", "--quiet", "--create", branch], worktree);
    await runGit(
      [
        "remote",
        "add",
        "piflow-upstream",
        manifestData.manifest.source.repository,
      ],
      worktree,
    );
    try {
      await runGit(
        [
          "fetch",
          "--quiet",
          "--no-tags",
          "piflow-upstream",
          options.expectedCommit,
        ],
        worktree,
      );
    } catch {
      throw new UpstreamError(
        "tag-moved",
        "Candidate commit could not be fetched for isolated synchronization.",
      );
    }
    try {
      await runGit(["merge", "--no-ff", "--no-edit", "FETCH_HEAD"], worktree);
    } catch {
      const resolution = await resolvePredictableChangelogConflicts(worktree);
      if (resolution.status !== "resolved") {
        const conflict = new UpstreamError(
          "conflict",
          "Upstream merge requires human conflict resolution.",
          {
            sync: {
              isolation: "temporary-worktree",
              branch,
              worktree,
              mergeCommit: null,
              headCommit: null,
              prReady: false,
              changelogResolution: resolution,
            },
          },
        );
        return {
          exitCode: STATUS_EXIT_CODES[conflict.status],
          report: failureReport({
            command,
            channel,
            source: checkedReport.source,
            current: checkedReport.current,
            candidate: checkedReport.candidate,
            comparison: checkedReport.comparison,
            base: { ref: options.base ?? "HEAD", commit: baseCommit },
            sync: conflict.sync,
            error: conflict,
          }),
        };
      }
      await runGit(["add", "--", ...resolution.paths], worktree);
      await runGit(["commit", "--quiet", "--no-edit"], worktree);
      changelogResolution = {
        strategy: resolution.strategy,
        paths: resolution.paths,
      };
    }
    mergeCommit = await runGit(["rev-parse", "HEAD"], worktree);
    const verify = options.verify ?? runDefaultVerification;
    try {
      checks = await verify({
        worktree,
        candidate: checkedReport.candidate,
        base: { ref: options.base ?? "HEAD", commit: baseCommit },
        mergeCommit,
      });
    } catch (error) {
      const verification = asUpstreamError(error, "verification-failed");
      verification.status = "verification-failed";
      verification.code = ERROR_CODES[verification.status];
      verification.sync = {
        isolation: "temporary-worktree",
        branch,
        worktree,
        mergeCommit,
        headCommit: null,
        prReady: false,
      };
      return {
        exitCode: STATUS_EXIT_CODES[verification.status],
        report: failureReport({
          command,
          channel,
          source: checkedReport.source,
          current: checkedReport.current,
          candidate: checkedReport.candidate,
          comparison: checkedReport.comparison,
          base: { ref: options.base ?? "HEAD", commit: baseCommit },
          checks,
          sync: verification.sync,
          error: verification,
        }),
      };
    }
    if (
      !Array.isArray(checks) ||
      checks.some((check) => check?.status !== "passed")
    ) {
      const verification = new UpstreamError(
        "verification-failed",
        "Verification did not return all checks as passed.",
        {
          sync: {
            isolation: "temporary-worktree",
            branch,
            worktree,
            mergeCommit,
            headCommit: null,
            prReady: false,
          },
        },
      );
      return {
        exitCode: STATUS_EXIT_CODES[verification.status],
        report: failureReport({
          command,
          channel,
          source: checkedReport.source,
          current: checkedReport.current,
          candidate: checkedReport.candidate,
          comparison: checkedReport.comparison,
          base: { ref: options.base ?? "HEAD", commit: baseCommit },
          checks,
          sync: verification.sync,
          error: verification,
        }),
      };
    }

    const proposedManifest = {
      ...manifestData.manifest,
      accepted: {
        ref: checkedReport.candidate.canonicalStableRef,
        version: checkedReport.candidate.version,
        commit: checkedReport.candidate.commit,
      },
    };
    validateManifestShape(proposedManifest);
    await writeFile(
      join(worktree, manifestData.relativePath),
      `${JSON.stringify(proposedManifest, null, 2)}\n`,
    );
    await runGit(["add", "--", manifestData.relativePath], worktree);
    await runGit(
      [
        "commit",
        "--quiet",
        "-m",
        `chore: accept upstream Pi ${checkedReport.candidate.version}`,
      ],
      worktree,
    );
    const headCommit = await runGit(["rev-parse", "HEAD"], worktree);
    const remainingChanges = await runGit(
      ["status", "--porcelain", "--untracked-files=all"],
      worktree,
    );
    if (remainingChanges) {
      throw new UpstreamError(
        "verification-failed",
        "Synchronization verification left uncommitted changes in the candidate branch.",
      );
    }
    const report = baseReport({
      command,
      channel,
      source: checkedReport.source,
      current: checkedReport.current,
      candidate: checkedReport.candidate,
      comparison: checkedReport.comparison,
      checks,
    });
    report.status = "sync-prepared";
    report.base = { ref: options.base ?? "HEAD", commit: baseCommit };
    report.sync = {
      isolation: "temporary-worktree",
      branch,
      worktree,
      mergeCommit,
      headCommit,
      prReady: true,
      ...(changelogResolution ? { changelogResolution } : {}),
    };
    return { exitCode: 0, report };
  } catch (error) {
    const upstreamError = asUpstreamError(
      error,
      error instanceof UpstreamError ? error.status : "verification-failed",
    );
    const sync = upstreamError.sync ?? {
      isolation: "temporary-worktree",
      branch,
      worktree,
      mergeCommit,
      headCommit: null,
      prReady: false,
      ...(changelogResolution ? { changelogResolution } : {}),
    };
    return {
      exitCode: STATUS_EXIT_CODES[upstreamError.status] ?? 14,
      report: failureReport({
        command,
        channel,
        source: checkedReport.source,
        current: checkedReport.current,
        candidate: checkedReport.candidate,
        comparison: checkedReport.comparison,
        base: { ref: options.base ?? "HEAD", commit: baseCommit },
        checks,
        sync,
        error: upstreamError,
      }),
    };
  }
}

async function runGitStatus(repoRoot) {
  return runGit(["status", "--porcelain", "--untracked-files=all"], repoRoot);
}

function parseArguments(args) {
  const [command, ...flags] = args;
  if (command === "--help" || command === "-h") return { help: true };
  if (command !== "check" && command !== "sync") {
    throw new UpstreamError(
      "invalid-input",
      "Usage: piflow upstream check|sync [options]",
    );
  }
  const options = { command, json: false };
  for (let index = 0; index < flags.length; index += 1) {
    const flag = flags[index];
    if (flag === "--json") {
      options.json = true;
      continue;
    }
    const match = flag.match(
      /^--(ref|channel|base|expected-commit|manifest)=(.+)$/,
    );
    if (match) {
      options[
        match[1] === "expected-commit"
          ? "expectedCommit"
          : match[1] === "manifest"
            ? "manifestPath"
            : match[1]
      ] = match[2];
      continue;
    }
    if (
      [
        "--ref",
        "--channel",
        "--base",
        "--expected-commit",
        "--manifest",
      ].includes(flag)
    ) {
      const value = flags[++index];
      if (!value || value.startsWith("--"))
        throw new UpstreamError("invalid-input", `${flag} requires a value.`);
      options[
        flag === "--expected-commit"
          ? "expectedCommit"
          : flag === "--manifest"
            ? "manifestPath"
            : flag.slice(2)
      ] = value;
      continue;
    }
    throw new UpstreamError(
      "invalid-input",
      `Unknown upstream option: ${flag}`,
    );
  }
  if (command === "check" && (options.base || options.expectedCommit)) {
    throw new UpstreamError(
      "invalid-input",
      "--base and --expected-commit are valid only for sync.",
    );
  }
  if (command === "sync" && options.channel) {
    throw new UpstreamError(
      "invalid-input",
      "sync accepts an exact ref, not a channel.",
    );
  }
  return options;
}

export function upstreamUsage() {
  return [
    "Usage: piflow upstream check [--ref <tag-or-sha> | --channel main] [--json]",
    "       piflow upstream sync --ref <tag-or-sha> --expected-commit <full-sha> [--base <ref-or-sha>] [--json]",
    "",
    "Checks and prepares PiFlow upstream synchronization without changing the accepted baseline automatically.",
  ].join("\n");
}

function renderHumanReport(report) {
  const lines = [`status: ${report.status}`, `channel: ${report.channel}`];
  if (report.current)
    lines.push(
      `current: ${report.current.ref} ${report.current.version} ${report.current.commit}`,
    );
  if (report.candidate) {
    lines.push(
      `candidate: ${report.candidate.ref} ${report.candidate.version ?? "unknown"} ${report.candidate.commit}`,
    );
    lines.push(`eligibleForSync: ${report.candidate.eligibleForSync}`);
  }
  if (report.sync?.worktree) lines.push(`worktree: ${report.sync.worktree}`);
  if (report.error)
    lines.push(`error: ${report.error.code}: ${report.error.message}`);
  return lines.join("\n");
}

export async function runUpstreamCommand(args, options = {}) {
  const write = options.write ?? ((value) => console.log(value));
  const writeError = options.writeError ?? ((value) => console.error(value));
  let parsed;
  try {
    parsed = parseArguments(args);
  } catch (error) {
    const upstreamError = asUpstreamError(error, "invalid-input");
    const report = failureReport({
      command: "upstream",
      channel: null,
      error: upstreamError,
    });
    if (args.includes("--json")) write(JSON.stringify(report));
    else writeError(upstreamError.message);
    return STATUS_EXIT_CODES[upstreamError.status];
  }
  if (parsed.help) {
    write(upstreamUsage());
    return 0;
  }
  const operationOptions = { ...options, ...parsed };
  const result =
    parsed.command === "check"
      ? await checkUpstream(operationOptions)
      : await syncUpstream(operationOptions);
  if (parsed.json) write(JSON.stringify(result.report));
  else if (result.report.ok) write(renderHumanReport(result.report));
  else writeError(renderHumanReport(result.report));
  return result.exitCode;
}

export { checkUpstream, STATUS_EXIT_CODES, syncUpstream };
