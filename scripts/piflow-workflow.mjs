#!/usr/bin/env node

const FULL_SHA_PATTERN = /^[0-9a-f]{40}$/i;
const VALID_UPSTREAM_CHANNELS = new Set(["stable", "main"]);
const VALID_PROMOTION_MODES = new Set([
  "merge-only",
  "merge-and-release",
  "release-current-main",
]);
const VALID_RELEASE_BUMPS = new Set(["patch", "minor"]);

export class WorkflowInputError extends Error {
  constructor(message) {
    super(message);
    this.name = "WorkflowInputError";
  }
}

function trimInput(value) {
  return typeof value === "string" ? value.trim() : "";
}

function requireFullSha(value, label) {
  const normalized = trimInput(value);
  if (!FULL_SHA_PATTERN.test(normalized)) {
    throw new WorkflowInputError(
      `${label} must be a full 40-character commit SHA.`,
    );
  }
  return normalized.toLowerCase();
}

function requireCandidateRef(candidate) {
  const ref = trimInput(candidate.canonicalStableRef || candidate.ref);
  if (!ref) {
    throw new WorkflowInputError(
      "candidate.ref is required for synchronization.",
    );
  }
  return ref;
}

export function routeUpstreamInputs({ ref = "", channel = "" } = {}) {
  const normalizedRef = trimInput(ref);
  const normalizedChannel = trimInput(channel).toLowerCase();
  if (normalizedRef && normalizedChannel) {
    throw new WorkflowInputError("ref and channel are mutually exclusive.");
  }
  if (normalizedChannel && !VALID_UPSTREAM_CHANNELS.has(normalizedChannel)) {
    throw new WorkflowInputError(
      `Unsupported upstream channel: ${normalizedChannel}.`,
    );
  }
  if (normalizedChannel === "main") {
    return Object.freeze({
      args: ["upstream", "check", "--channel", "main", "--json"],
      channel: "main",
      ref: null,
    });
  }
  return Object.freeze({
    args: [
      "upstream",
      "check",
      ...(normalizedRef ? ["--ref", normalizedRef] : []),
      "--json",
    ],
    channel: normalizedRef ? "exact" : "stable",
    ref: normalizedRef || null,
  });
}

export function classifyUpstreamReport(report) {
  if (!report || typeof report !== "object" || Array.isArray(report)) {
    throw new WorkflowInputError("Upstream report must be an object.");
  }
  const status = trimInput(report.status);
  const candidate =
    report.candidate && typeof report.candidate === "object"
      ? report.candidate
      : null;
  const eligible = candidate?.eligibleForSync === true;
  if (status === "update-available" && eligible) {
    return Object.freeze({
      candidateCommit: requireFullSha(candidate.commit, "candidate.commit"),
      candidateRef: requireCandidateRef(candidate),
      shouldPrepare: true,
      terminalFailure: false,
    });
  }
  if (status === "candidate-valid" && eligible) {
    return Object.freeze({
      candidateCommit: requireFullSha(candidate.commit, "candidate.commit"),
      candidateRef: requireCandidateRef(candidate),
      shouldPrepare: true,
      terminalFailure: false,
    });
  }
  if (
    status === "up-to-date" ||
    status === "development-candidate" ||
    status === "candidate-valid"
  ) {
    return Object.freeze({
      candidateCommit: null,
      candidateRef: null,
      shouldPrepare: false,
      terminalFailure: false,
    });
  }
  return Object.freeze({
    candidateCommit: null,
    candidateRef: null,
    shouldPrepare: false,
    terminalFailure: true,
  });
}

export function parsePromotionInputs({
  mode = "",
  prNumber = "",
  expectedPrHeadSha = "",
  expectedMainSha = "",
  releaseBump = "",
} = {}) {
  const normalizedMode = trimInput(mode);
  if (!VALID_PROMOTION_MODES.has(normalizedMode)) {
    throw new WorkflowInputError(
      `Unsupported promotion mode: ${normalizedMode || "(empty)"}.`,
    );
  }
  const normalizedPrNumber = trimInput(prNumber);
  const normalizedReleaseBump = trimInput(releaseBump).toLowerCase();
  if (normalizedMode !== "release-current-main") {
    if (!/^[1-9][0-9]*$/.test(normalizedPrNumber)) {
      throw new WorkflowInputError(
        "pr-number must be a positive integer for PR promotion.",
      );
    }
    if (!FULL_SHA_PATTERN.test(trimInput(expectedPrHeadSha))) {
      throw new WorkflowInputError(
        "expected-pr-head-sha must be a full 40-character commit SHA.",
      );
    }
  } else if (!FULL_SHA_PATTERN.test(trimInput(expectedMainSha))) {
    throw new WorkflowInputError(
      "expected-main-sha must be a full 40-character commit SHA.",
    );
  }
  if (normalizedMode === "merge-only" && normalizedReleaseBump) {
    throw new WorkflowInputError(
      "release-bump must be empty for merge-only promotion.",
    );
  }
  if (
    normalizedMode !== "merge-only" &&
    !VALID_RELEASE_BUMPS.has(normalizedReleaseBump)
  ) {
    throw new WorkflowInputError(
      "release-bump must be patch or minor for release promotion.",
    );
  }
  return Object.freeze({
    expectedMainSha:
      normalizedMode === "release-current-main"
        ? trimInput(expectedMainSha).toLowerCase()
        : null,
    expectedPrHeadSha:
      normalizedMode === "release-current-main"
        ? null
        : trimInput(expectedPrHeadSha).toLowerCase(),
    mode: normalizedMode,
    prNumber:
      normalizedMode === "release-current-main"
        ? null
        : Number(normalizedPrNumber),
    releaseBump: normalizedMode === "merge-only" ? null : normalizedReleaseBump,
  });
}

function parseFlagArguments(args) {
  const values = {};
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if (!flag.startsWith("--")) {
      throw new WorkflowInputError(`Unexpected argument: ${flag}`);
    }
    const value = args[index + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new WorkflowInputError(`${flag} requires a value.`);
    }
    const key = flag
      .slice(2)
      .replace(/-([a-z])/g, (_, character) => character.toUpperCase());
    values[key] = value;
    index += 1;
  }
  return values;
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  try {
    if (command === "route-upstream") {
      console.log(
        JSON.stringify(routeUpstreamInputs(parseFlagArguments(args))),
      );
      return;
    }
    if (command === "promotion") {
      console.log(
        JSON.stringify(parsePromotionInputs(parseFlagArguments(args))),
      );
      return;
    }
    throw new WorkflowInputError(
      "Usage: piflow-workflow.mjs route-upstream|promotion [options]",
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 10;
  }
}

if (
  process.argv[1] &&
  new URL(`file://${process.argv[1]}`).pathname ===
    new URL(import.meta.url).pathname
) {
  await main();
}
