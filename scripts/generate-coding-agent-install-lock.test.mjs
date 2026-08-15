import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const scriptsDirectory = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(scriptsDirectory, "..");
const generator = join(scriptsDirectory, "generate-coding-agent-install-lock.mjs");

function readJson(relativePath) {
	return JSON.parse(readFileSync(join(repoRoot, relativePath), "utf8"));
}

test("accepts independent PiFlow and upstream library versions in the installer lock", () => {
	const result = spawnSync(process.execPath, [generator, "--check"], {
		cwd: repoRoot,
		encoding: "utf8",
	});
	assert.equal(result.status, 0, result.stderr || result.stdout);

	const product = readJson("packages/coding-agent/package.json");
	const upstreamAi = readJson("packages/ai/package.json");
	const installer = readJson("packages/coding-agent/install-lock/package.json");
	const installLock = readJson("packages/coding-agent/install-lock/package-lock.json");
	const upstreamEntry = installLock.packages["node_modules/@earendil-works/pi-ai"];

	assert.equal(installer.version, product.version);
	assert.equal(upstreamEntry.version, upstreamAi.version);
	assert.notEqual(upstreamEntry.version, installer.version);
});
