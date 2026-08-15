import assert from "node:assert/strict";
import test from "node:test";
import { getPublicWorkspacePackages } from "./release-packages.mjs";

test("PiFlow release publication contains only the user-facing CLI package", () => {
	const packages = getPublicWorkspacePackages();
	assert.equal(packages.length, 1);
	assert.deepEqual(packages[0], {
		directory: "packages/coding-agent",
		name: "@hassan-mohiddin/piflow",
		version: packages[0].version,
	});
});
