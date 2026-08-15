import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createEventBus } from "../src/core/event-bus.ts";
import { PIFLOW_EXTENSION_HOST_INFO } from "../src/core/extensions/host.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../src/core/extensions/loader.ts";
import type { ExtensionHostInfo } from "../src/core/extensions/types.ts";
import { DefaultResourceLoader } from "../src/core/resource-loader.ts";

const tempDirectories: string[] = [];

function createTempDirectory(): string {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-extension-host-contract-"));
	tempDirectories.push(directory);
	return directory;
}

afterEach(() => {
	for (const directory of tempDirectories.splice(0)) {
		fs.rmSync(directory, { recursive: true, force: true });
	}
});

describe("extension host contract", () => {
	it("exposes immutable PiFlow identity and capability metadata during factory execution", async () => {
		const cwd = createTempDirectory();
		let observedHost: ExtensionHostInfo | undefined;

		await loadExtensionFromFactory(
			(pi) => {
				observedHost = pi.host;
			},
			cwd,
			createEventBus(),
			createExtensionRuntime(),
			"<inline:host-contract>",
			PIFLOW_EXTENSION_HOST_INFO,
		);

		expect(observedHost).toBe(PIFLOW_EXTENSION_HOST_INFO);
		expect(observedHost).toEqual({
			distribution: { id: "piflow", version: expect.any(String) },
			capabilities: { sessionModelStateControl: 1 },
		});
		expect(Object.isFrozen(observedHost)).toBe(true);
		expect(Object.isFrozen(observedHost?.distribution)).toBe(true);
		expect(Object.isFrozen(observedHost?.capabilities)).toBe(true);
	});

	it("does not invent a host identity when no host descriptor is supplied", async () => {
		const cwd = createTempDirectory();
		let observedHost: ExtensionHostInfo | undefined;

		await loadExtensionFromFactory(
			(pi) => {
				observedHost = pi.host;
			},
			cwd,
			createEventBus(),
			createExtensionRuntime(),
		);

		expect(observedHost).toBeUndefined();
	});

	it("passes host metadata through the runtime resource loader to inline factories", async () => {
		const cwd = createTempDirectory();
		let observedHost: ExtensionHostInfo | undefined;
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir: cwd,
			extensionFactories: [
				(pi) => {
					observedHost = pi.host;
				},
			],
			extensionHost: PIFLOW_EXTENSION_HOST_INFO,
		});

		await loader.reload();

		expect(observedHost).toBe(PIFLOW_EXTENSION_HOST_INFO);
	});
});
