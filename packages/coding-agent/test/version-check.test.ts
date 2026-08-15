import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	checkForNewPiFlowVersion,
	comparePackageVersions,
	formatVersionCheckError,
	getLatestPiFlowRelease,
	getLatestPiFlowVersion,
	isNewerPackageVersion,
} from "../src/utils/version-check.ts";
import { allowNetwork } from "./test-network-env.ts";

const PACKAGE_NAME = "@hassan-mohiddin/piflow";
const REGISTRY_URL = `https://registry.npmjs.org/${encodeURIComponent(PACKAGE_NAME)}`;
const originalSkipVersionCheck = process.env.PI_SKIP_VERSION_CHECK;

function npmMetadata(version: string, packageName = PACKAGE_NAME): Response {
	return Response.json({ name: packageName, "dist-tags": { latest: version } });
}

beforeEach(() => {
	allowNetwork();
});

afterEach(() => {
	vi.unstubAllGlobals();
	if (originalSkipVersionCheck === undefined) {
		delete process.env.PI_SKIP_VERSION_CHECK;
	} else {
		process.env.PI_SKIP_VERSION_CHECK = originalSkipVersionCheck;
	}
});

describe("version checks", () => {
	it("compares package versions", () => {
		expect(comparePackageVersions("0.70.6", "0.70.5")).toBeGreaterThan(0);
		expect(comparePackageVersions("0.70.5", "0.70.5")).toBe(0);
		expect(comparePackageVersions("0.70.4", "0.70.5")).toBeLessThan(0);
		expect(comparePackageVersions("5.0.0-beta.20", "5.0.0-beta.9")).toBeGreaterThan(0);
		expect(isNewerPackageVersion("0.70.5", "0.70.5")).toBe(false);
		expect(isNewerPackageVersion("0.70.6", "0.70.5")).toBe(true);
	});

	it("returns only newer versions from npm metadata", async () => {
		const fetchMock = vi.fn(async () => npmMetadata("1.2.3"));
		vi.stubGlobal("fetch", fetchMock);

		await expect(checkForNewPiFlowVersion("1.2.3")).resolves.toBeUndefined();
		await expect(checkForNewPiFlowVersion("1.2.2")).resolves.toEqual({
			packageName: PACKAGE_NAME,
			version: "1.2.3",
		});
	});

	it("uses the npm registry with a PiFlow user agent", async () => {
		const fetchMock = vi.fn(async () => npmMetadata("1.2.4"));
		vi.stubGlobal("fetch", fetchMock);

		await expect(getLatestPiFlowVersion("1.2.3")).resolves.toBe("1.2.4");
		expect(fetchMock).toHaveBeenCalledWith(
			REGISTRY_URL,
			expect.objectContaining({
				headers: expect.objectContaining({
					"User-Agent": expect.stringMatching(/^piflow\/1\.2\.3 /),
					accept: "application/json",
				}),
			}),
		);
	});

	it("retries a transient version request when explicitly requested", async () => {
		const fetchMock = vi
			.fn()
			.mockRejectedValueOnce(new Error("fetch failed"))
			.mockRejectedValueOnce(new Error("fetch failed"))
			.mockResolvedValueOnce(npmMetadata("1.2.4"));
		vi.stubGlobal("fetch", fetchMock);

		await expect(getLatestPiFlowRelease("1.2.3", { retry: true })).resolves.toEqual({
			packageName: PACKAGE_NAME,
			version: "1.2.4",
		});
		expect(fetchMock).toHaveBeenCalledTimes(3);
	});

	it("keeps automatic version checks to one request", async () => {
		const fetchMock = vi.fn().mockRejectedValue(new Error("fetch failed"));
		vi.stubGlobal("fetch", fetchMock);

		await expect(checkForNewPiFlowVersion("1.2.3")).resolves.toBeUndefined();
		expect(fetchMock).toHaveBeenCalledOnce();
	});

	it("formats nested network error details", () => {
		const error = new Error("fetch failed", {
			cause: new AggregateError([
				Object.assign(new Error("connect timeout"), { code: "ETIMEDOUT" }),
				Object.assign(new Error("network unreachable"), { code: "ENETUNREACH" }),
			]),
		});

		expect(formatVersionCheckError(error)).toBe("fetch failed (ETIMEDOUT, ENETUNREACH)");
	});

	it("uses the registry package name when metadata provides one", async () => {
		const fetchMock = vi.fn(async () => npmMetadata("1.2.4", "@hassan-mohiddin/piflow"));
		vi.stubGlobal("fetch", fetchMock);

		await expect(getLatestPiFlowRelease("1.2.3")).resolves.toEqual({
			packageName: PACKAGE_NAME,
			version: "1.2.4",
		});
	});

	it("skips automatic registry calls when version checks are disabled", async () => {
		process.env.PI_SKIP_VERSION_CHECK = "1";
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);

		await expect(checkForNewPiFlowVersion("1.2.3")).resolves.toBeUndefined();
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("allows direct registry calls when automatic version checks are disabled", async () => {
		process.env.PI_SKIP_VERSION_CHECK = "1";
		const fetchMock = vi.fn(async () => npmMetadata("1.2.4"));
		vi.stubGlobal("fetch", fetchMock);

		await expect(getLatestPiFlowVersion("1.2.3")).resolves.toBe("1.2.4");
		expect(fetchMock).toHaveBeenCalledOnce();
	});
});
