import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  classifyUpstreamReport,
  parsePromotionInputs,
  routeUpstreamInputs,
  WorkflowInputError,
} from "./piflow-workflow.mjs";

const CANDIDATE_COMMIT = "914cf1472e715297caa30db4b9535d534a9eb718";
const WORKFLOW_ROOT = new URL("../.github/workflows/", import.meta.url);

function readWorkflow(name) {
  return readFileSync(new URL(name, WORKFLOW_ROOT), "utf8");
}

function candidateReport(status = "update-available", eligibleForSync = true) {
  return {
    candidate: {
      canonicalStableRef: "v0.84.2",
      commit: CANDIDATE_COMMIT,
      eligibleForSync,
      ref: "v0.84.2",
      version: "0.84.2",
    },
    status,
  };
}

test("routes stable, exact, and main upstream inputs through one command contract", () => {
  assert.deepEqual(routeUpstreamInputs(), {
    args: ["upstream", "check", "--json"],
    channel: "stable",
    ref: null,
  });
  assert.deepEqual(routeUpstreamInputs({ ref: "v0.84.2" }), {
    args: ["upstream", "check", "--ref", "v0.84.2", "--json"],
    channel: "exact",
    ref: "v0.84.2",
  });
  assert.deepEqual(routeUpstreamInputs({ channel: "main" }), {
    args: ["upstream", "check", "--channel", "main", "--json"],
    channel: "main",
    ref: null,
  });
  assert.throws(
    () => routeUpstreamInputs({ ref: "v0.84.2", channel: "main" }),
    WorkflowInputError,
  );
  assert.throws(
    () => routeUpstreamInputs({ channel: "preview" }),
    WorkflowInputError,
  );
});

test("classifies only eligible stable candidates for synchronization", () => {
  assert.deepEqual(classifyUpstreamReport(candidateReport()), {
    candidateCommit: CANDIDATE_COMMIT,
    candidateRef: "v0.84.2",
    shouldPrepare: true,
    terminalFailure: false,
  });
  assert.equal(
    classifyUpstreamReport(candidateReport("candidate-valid", false))
      .shouldPrepare,
    false,
  );
  assert.equal(
    classifyUpstreamReport({ status: "development-candidate" }).terminalFailure,
    false,
  );
  assert.equal(
    classifyUpstreamReport({ status: "upstream-unavailable" }).terminalFailure,
    true,
  );
});

test("validates manual promotion modes and release boundaries", () => {
  assert.deepEqual(
    parsePromotionInputs({
      expectedPrHeadSha: CANDIDATE_COMMIT,
      mode: "merge-only",
      prNumber: "42",
    }),
    {
      expectedMainSha: null,
      expectedPrHeadSha: CANDIDATE_COMMIT,
      mode: "merge-only",
      prNumber: 42,
      releaseBump: null,
    },
  );
  assert.equal(
    parsePromotionInputs({
      expectedPrHeadSha: CANDIDATE_COMMIT,
      mode: "merge-and-release",
      prNumber: "42",
      releaseBump: "patch",
    }).releaseBump,
    "patch",
  );
  assert.equal(
    parsePromotionInputs({
      expectedMainSha: CANDIDATE_COMMIT,
      mode: "release-current-main",
      releaseBump: "minor",
    }).expectedMainSha,
    CANDIDATE_COMMIT,
  );
  assert.throws(
    () =>
      parsePromotionInputs({
        expectedPrHeadSha: CANDIDATE_COMMIT,
        mode: "merge-only",
        prNumber: "42",
        releaseBump: "patch",
      }),
    WorkflowInputError,
  );
  assert.throws(
    () =>
      parsePromotionInputs({
        expectedMainSha: CANDIDATE_COMMIT,
        mode: "release-current-main",
      }),
    WorkflowInputError,
  );
});

test("keeps candidate execution outside privileged upstream publication", () => {
  const workflow = readWorkflow("upstream-sync.yml");
  const ciWorkflow = readWorkflow("ci.yml");
  const prepareSection = workflow.match(
    /\n  prepare:\n(?<section>[\s\S]*?)\n  publish:/,
  )?.groups?.section;

  assert.ok(prepareSection, "upstream prepare job must remain explicit");
  assert.match(
    ciWorkflow,
    /\n  workflow_call:\n[\s\S]*?expected_candidate_head_sha/,
  );
  assert.match(
    workflow,
    /\n  candidate-ci:\n[\s\S]*?uses: \.\/\.github\/workflows\/ci\.yml/,
  );
  assert.doesNotMatch(
    prepareSection,
    /contents: write|pull-requests: write|GH_TOKEN:/,
  );
  assert.match(
    workflow,
    /--force-with-lease="refs\/heads\/\$BRANCH:\$remote_branch_sha"/,
  );
  assert.doesNotMatch(
    workflow,
    /gh workflow run ci\.yml|gh run list .*--workflow ci\.yml/,
  );
  assert.match(workflow, /ARTIFACT_DIR: \$\{\{ runner\.temp/);
  assert.match(
    workflow,
    /git -C "\$WORKTREE" bundle create "\$ARTIFACT_DIR\/candidate\.bundle"/,
  );
  assert.match(workflow, /rev-parse "origin\/\$BRANCH"/);
  assert.doesNotMatch(
    workflow,
    /git -C "\$WORKTREE" bundle create upstream-artifacts\//,
  );
  assert.match(
    ciWorkflow,
    /ref: \$\{\{ inputs\.checkout_ref \|\| github\.sha \}\}/,
  );
  assert.doesNotMatch(
    ciWorkflow,
    /ref: \$\{\{ inputs\.checkout_ref \|\| github\.ref \}\}/,
  );
});

test("requires exact-base promotion and reusable publication", () => {
  const workflow = readWorkflow("release-promotion.yml");

  assert.doesNotMatch(workflow, /gh pr checks .*--required/);
  assert.doesNotMatch(workflow, /gh workflow run /);
  assert.match(workflow, /git push --atomic/);
  assert.match(
    workflow,
    /--force-with-lease="refs\/heads\/main:\$EXPECTED_BASE_SHA"/,
  );
  assert.match(
    workflow,
    /--force-with-lease="refs\/heads\/\$HEAD_REF:\$EXPECTED_HEAD_SHA"/,
  );
  assert.match(workflow, /merge_parents/);
  assert.match(workflow, /refs\/heads\/main/);
  assert.match(workflow, /git merge --no-ff --no-edit/);
  assert.match(workflow, /uses: \.\/\.github\/workflows\/build-binaries\.yml/);
  assert.match(
    workflow,
    /tag_commit: \$\{\{ needs\.push_release\.outputs\.tag_commit \}\}/,
  );
  const mergeSection = workflow.match(
    /\n  merge_pr:\n(?<section>[\s\S]*?)\n  verify_merged_main:/,
  )?.groups?.section;
  const pushSection = workflow.match(
    /\n  push_release:\n(?<section>[\s\S]*?)\n  publish_release:/,
  )?.groups?.section;
  assert.ok(mergeSection, "exact merge job must remain explicit");
  assert.ok(pushSection, "release push job must remain explicit");
  assert.doesNotMatch(mergeSection, /node scripts\/piflow|npm run/);
  assert.doesNotMatch(pushSection, /node scripts\/|npm (ci|run)/);
});

test("binds manual publication to the exact release tag commit", () => {
  const workflow = readWorkflow("build-binaries.yml");

  assert.doesNotMatch(workflow, /source_ref|SOURCE_REF/);
  assert.match(workflow, /git show-ref --verify --quiet .*refs\/tags/);
  assert.match(workflow, /git rev-parse .*RELEASE_TAG.*\^\{commit\}/);
  assert.match(workflow, /git rev-parse HEAD/);
  assert.match(workflow, /package\.json/);
  assert.match(workflow, /RELEASE_TAG/);
  assert.match(
    workflow,
    /ref: \$\{\{ inputs\.tag_commit \|\| env\.RELEASE_TAG \}\}/,
  );
  assert.match(workflow, /ref: \$\{\{ env\.RELEASE_TAG_COMMIT \}\}/);
  assert.match(workflow, /tag_commit:/);
  assert.match(workflow, /RELEASE_TAG_COMMIT/);
  assert.match(workflow, /test "\$tag_commit" = "\$RELEASE_TAG_COMMIT"/);
  assert.match(workflow, /tag_commit=\$tag_commit/);
});
