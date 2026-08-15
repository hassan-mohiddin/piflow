#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repoRoot = resolve(import.meta.dirname, "..");
const packageDirectory = join(repoRoot, "packages", "coding-agent");
const packageJson = JSON.parse(readFileSync(join(packageDirectory, "package.json"), "utf8"));

if (packageJson.name !== "@hassangameryt/piflow") {
	throw new Error(`Expected @hassangameryt/piflow, found ${packageJson.name}`);
}

const testRoot = mkdtempSync(join(tmpdir(), "piflow-package-consumer-"));
const tarballDirectory = join(testRoot, "tarballs");
const projectDirectory = join(testRoot, "project");
const homeDirectory = join(testRoot, "home");
const cacheDirectory = join(testRoot, "cache");
const agentDirectory = join(testRoot, "state", "agent");
const npmCommand = process.platform === "win32" ? "npm.cmd" : "npm";
const piflowCommand = join(projectDirectory, "node_modules", ".bin", process.platform === "win32" ? "piflow.cmd" : "piflow");

mkdirSync(tarballDirectory, { recursive: true });
mkdirSync(projectDirectory, { recursive: true });
mkdirSync(homeDirectory, { recursive: true });
mkdirSync(cacheDirectory, { recursive: true });
mkdirSync(agentDirectory, { recursive: true });

const isolatedEnv = {
	PATH: process.env.PATH,
	HOME: homeDirectory,
	USERPROFILE: homeDirectory,
	TMPDIR: join(testRoot, "tmp"),
	TMP: join(testRoot, "tmp"),
	TEMP: join(testRoot, "tmp"),
	XDG_CONFIG_HOME: join(homeDirectory, ".config"),
	XDG_CACHE_HOME: cacheDirectory,
	NPM_CONFIG_CACHE: join(cacheDirectory, "npm"),
	NPM_CONFIG_USERCONFIG: join(testRoot, "npm-userconfig"),
	NPM_CONFIG_GLOBALCONFIG: join(testRoot, "npm-globalconfig"),
	PIFLOW_CODING_AGENT_DIR: agentDirectory,
	LANG: "C",
	LC_ALL: "C",
	TZ: "UTC",
	...(process.platform === "win32"
		? {
				SystemRoot: process.env.SystemRoot,
				WINDIR: process.env.WINDIR,
				COMSPEC: process.env.COMSPEC,
				PATHEXT: process.env.PATHEXT,
			}
		: {}),
};

function run(command, args, options = {}) {
	const result = spawnSync(command, args, {
		cwd: options.cwd,
		env: isolatedEnv,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	if (result.status !== 0) {
		throw new Error(
			`${command} ${args.join(" ")} failed (${result.status})\n${result.stdout ?? ""}${result.stderr ?? ""}`,
		);
	}
	return { stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

try {
	mkdirSync(isolatedEnv.TMPDIR, { recursive: true });
	writeFileSync(isolatedEnv.NPM_CONFIG_USERCONFIG, "");
	writeFileSync(isolatedEnv.NPM_CONFIG_GLOBALCONFIG, "");

	const packResult = run(
		npmCommand,
		["pack", "--ignore-scripts", "--json", "--pack-destination", tarballDirectory],
		{ cwd: packageDirectory },
	);
	const packed = JSON.parse(packResult.stdout);
	const packEntry = Array.isArray(packed) ? packed[0] : Object.values(packed)[0];
	if (packEntry.name !== "@hassangameryt/piflow") {
		throw new Error(`Packed unexpected package ${packEntry.name}`);
	}
	const tarballPath = join(tarballDirectory, packEntry.filename);

	writeFileSync(join(projectDirectory, "package.json"), `${JSON.stringify({ private: true }, null, "\t")}\n`);
	run(
		npmCommand,
		["install", "--ignore-scripts", "--no-audit", "--no-fund", "--package-lock=false", tarballPath],
		{ cwd: projectDirectory },
	);

	const version = run(piflowCommand, ["--version"], { cwd: projectDirectory }).stdout.trim();
	if (version !== packageJson.version) {
		throw new Error(`Expected piflow --version ${packageJson.version}, received ${version}`);
	}
	const help = run(piflowCommand, ["--help"], { cwd: projectDirectory }).stdout;
	if (!help.includes("Usage:") || !help.includes("piflow [options]")) {
		throw new Error("piflow --help did not expose the PiFlow CLI usage");
	}
	const models = run(piflowCommand, ["--list-models"], { cwd: projectDirectory }).stdout;
	if (!models.trim()) {
		throw new Error("piflow --list-models returned no models");
	}

	console.log(`Verified @hassangameryt/piflow@${version} from an isolated npm tarball install.`);
	console.log("Checked: piflow --version, --help, and --list-models without credentials.");
} finally {
	rmSync(testRoot, { recursive: true, force: true });
}
