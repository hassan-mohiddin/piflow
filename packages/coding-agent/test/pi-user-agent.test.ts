import { describe, expect, it } from "vitest";
import { getPiFlowUserAgent } from "../src/utils/pi-user-agent.ts";

describe("getPiFlowUserAgent", () => {
	it("formats the user agent expected by PiFlow services", () => {
		const runtime = process.versions.bun ? `bun/${process.versions.bun}` : `node/${process.version}`;
		const userAgent = getPiFlowUserAgent("1.2.3");

		expect(userAgent).toBe(`piflow/1.2.3 (${process.platform}; ${runtime}; ${process.arch})`);
		expect(userAgent).toMatch(/^piflow\/[^\s()]+ \([^;()]+;\s*[^;()]+;\s*[^()]+\)$/);
	});
});
