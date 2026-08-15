import { afterEach, describe, expect, it } from "vitest";
import { areExperimentalFeaturesEnabled } from "../src/core/experimental.ts";

describe("areExperimentalFeaturesEnabled", () => {
	const originalPiFlowExperimental = process.env.PIFLOW_EXPERIMENTAL;

	afterEach(() => {
		if (originalPiFlowExperimental === undefined) {
			delete process.env.PIFLOW_EXPERIMENTAL;
		} else {
			process.env.PIFLOW_EXPERIMENTAL = originalPiFlowExperimental;
		}
	});

	it("returns false when PIFLOW_EXPERIMENTAL is unset", () => {
		delete process.env.PIFLOW_EXPERIMENTAL;

		expect(areExperimentalFeaturesEnabled()).toBe(false);
	});

	it("returns false when PIFLOW_EXPERIMENTAL is empty", () => {
		process.env.PIFLOW_EXPERIMENTAL = "";

		expect(areExperimentalFeaturesEnabled()).toBe(false);
	});

	it("returns true when PIFLOW_EXPERIMENTAL is set to 1", () => {
		process.env.PIFLOW_EXPERIMENTAL = "1";

		expect(areExperimentalFeaturesEnabled()).toBe(true);
	});

	it("returns false when PIFLOW_EXPERIMENTAL is set to 0", () => {
		process.env.PIFLOW_EXPERIMENTAL = "0";

		expect(areExperimentalFeaturesEnabled()).toBe(false);
	});

	it("returns false when PIFLOW_EXPERIMENTAL is set to a non-1 value", () => {
		process.env.PIFLOW_EXPERIMENTAL = "true";

		expect(areExperimentalFeaturesEnabled()).toBe(false);
	});
});
