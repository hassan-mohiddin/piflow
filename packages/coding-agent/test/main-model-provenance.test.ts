import { afterEach, describe, expect, it } from "vitest";
import { parseArgs } from "../src/cli/args.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { buildInitialModelStateProvenance, buildSessionOptions, hasRestorableSessionState } from "../src/main.ts";
import { createHarness, type Harness } from "./suite/harness.ts";

describe("CLI model-state provenance", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	async function buildProvenance(args: string[], scopedModels = []) {
		const harness = await createHarness({ models: [{ id: "faux-1", name: "One", reasoning: true }] });
		harnesses.push(harness);
		const parsed = parseArgs(args);
		const built = buildSessionOptions(parsed, scopedModels, false, harness.modelRuntime, harness.settingsManager);
		return buildInitialModelStateProvenance({
			parsed,
			scopedModels,
			sessionOptions: built.options,
			cliThinkingFromModel: built.cliThinkingFromModel,
			sessionManager: harness.sessionManager,
			modelRuntime: harness.modelRuntime,
			settingsManager: harness.settingsManager,
		});
	}

	it("marks explicit CLI model suffix selection", async () => {
		expect(await buildProvenance(["--model", "faux/faux-1:high"])).toEqual({
			modelSource: "cli",
			thinkingSource: "model-suffix",
			explicitModel: true,
			explicitThinking: true,
		});
	});

	it("marks explicit CLI thinking selection and clamp without changing intent", async () => {
		const harness = await createHarness({ models: [{ id: "faux-1", name: "One", reasoning: false }] });
		harnesses.push(harness);
		const parsed = parseArgs(["--thinking", "high"]);
		const built = buildSessionOptions(parsed, [], false, harness.modelRuntime, harness.settingsManager);
		const provenance = buildInitialModelStateProvenance({
			parsed,
			scopedModels: [],
			sessionOptions: { ...built.options, model: harness.getModel() },
			cliThinkingFromModel: built.cliThinkingFromModel,
			sessionManager: harness.sessionManager,
			modelRuntime: harness.modelRuntime,
			settingsManager: harness.settingsManager,
		});

		expect(provenance).toEqual({
			modelSource: "fallback",
			thinkingSource: "clamped",
			explicitModel: false,
			explicitThinking: true,
		});
	});

	it("keeps scoped candidates descriptive rather than explicit", async () => {
		const harness = await createHarness({ models: [{ id: "faux-1", name: "One", reasoning: true }] });
		harnesses.push(harness);
		const scopedModels = [{ model: harness.getModel(), thinkingLevel: "high" as const }];
		const parsed = parseArgs(["--models", "faux-1:high"]);
		const built = buildSessionOptions(parsed, scopedModels, false, harness.modelRuntime, harness.settingsManager);
		const provenance = buildInitialModelStateProvenance({
			parsed,
			scopedModels,
			sessionOptions: built.options,
			cliThinkingFromModel: built.cliThinkingFromModel,
			sessionManager: harness.sessionManager,
			modelRuntime: harness.modelRuntime,
			settingsManager: harness.settingsManager,
		});

		expect(provenance).toEqual({
			modelSource: "scoped",
			thinkingSource: "scoped",
			explicitModel: false,
			explicitThinking: false,
		});
	});

	it("uses the selected scoped candidate rather than the first candidate", async () => {
		const harness = await createHarness({
			models: [
				{ id: "faux-1", name: "One", reasoning: true },
				{ id: "faux-2", name: "Two", reasoning: true },
			],
		});
		harnesses.push(harness);
		const settings = SettingsManager.inMemory({ defaultProvider: "faux", defaultModel: "faux-2" });
		const scopedModels = [
			{ model: harness.getModel("faux-1")!, thinkingLevel: "high" as const },
			{ model: harness.getModel("faux-2")! },
		];
		const parsed = parseArgs(["--models", "faux-1:high,faux-2"]);
		const built = buildSessionOptions(parsed, scopedModels, false, harness.modelRuntime, settings);
		const provenance = buildInitialModelStateProvenance({
			parsed,
			scopedModels,
			sessionOptions: built.options,
			cliThinkingFromModel: built.cliThinkingFromModel,
			sessionManager: SessionManager.inMemory(),
			modelRuntime: harness.modelRuntime,
			settingsManager: settings,
		});

		expect(built.options.model?.id).toBe("faux-2");
		expect(provenance.thinkingSource).toBe("settings");
	});

	it("restores model-state-only branches before applying scoped defaults", async () => {
		const harness = await createHarness({
			models: [
				{ id: "faux-1", name: "One", reasoning: true },
				{ id: "faux-2", name: "Two", reasoning: true },
			],
		});
		harnesses.push(harness);
		harness.sessionManager.appendModelStateChange("faux", "faux-1", "high");
		const scopedModels = [{ model: harness.getModel("faux-2")!, thinkingLevel: "medium" as const }];
		const parsed = parseArgs(["--models", "faux-2:medium"]);
		const hasExistingSession = hasRestorableSessionState(harness.sessionManager);

		expect(hasExistingSession).toBe(true);
		const built = buildSessionOptions(
			parsed,
			scopedModels,
			hasExistingSession,
			harness.modelRuntime,
			harness.settingsManager,
		);
		const provenance = buildInitialModelStateProvenance({
			parsed,
			scopedModels,
			sessionOptions: built.options,
			cliThinkingFromModel: built.cliThinkingFromModel,
			sessionManager: harness.sessionManager,
			modelRuntime: harness.modelRuntime,
			settingsManager: harness.settingsManager,
		});

		expect(built.options.model).toBeUndefined();
		expect(built.options.thinkingLevel).toBeUndefined();
		expect(provenance).toMatchObject({ modelSource: "session", thinkingSource: "session" });
	});

	it("keeps session thinking provenance when an explicit CLI model matches a scoped model", async () => {
		const harness = await createHarness({
			models: [
				{ id: "faux-1", name: "One", reasoning: true },
				{ id: "faux-2", name: "Two", reasoning: true },
			],
		});
		harnesses.push(harness);
		harness.sessionManager.appendModelStateChange("faux", "faux-1", "high");
		const scopedModels = [{ model: harness.getModel("faux-2")!, thinkingLevel: "medium" as const }];
		const parsed = parseArgs(["--model", "faux/faux-2", "--models", "faux-2:medium"]);
		const built = buildSessionOptions(
			parsed,
			scopedModels,
			hasRestorableSessionState(harness.sessionManager),
			harness.modelRuntime,
			harness.settingsManager,
		);
		const provenance = buildInitialModelStateProvenance({
			parsed,
			scopedModels,
			sessionOptions: built.options,
			cliThinkingFromModel: built.cliThinkingFromModel,
			sessionManager: harness.sessionManager,
			modelRuntime: harness.modelRuntime,
			settingsManager: harness.settingsManager,
		});

		expect(built.options.model?.id).toBe("faux-2");
		expect(built.options.thinkingLevel).toBeUndefined();
		expect(provenance).toEqual({
			modelSource: "cli",
			thinkingSource: "session",
			explicitModel: true,
			explicitThinking: false,
		});
	});

	it("uses settings and fallback sources for non-explicit selection", async () => {
		const harness = await createHarness({ models: [{ id: "faux-1", name: "One", reasoning: true }] });
		harnesses.push(harness);
		const settings = SettingsManager.inMemory({ defaultProvider: "faux", defaultModel: "faux-1" });
		const parsed = parseArgs([]);
		const built = buildSessionOptions(parsed, [], false, harness.modelRuntime, settings);
		const settingsProvenance = buildInitialModelStateProvenance({
			parsed,
			scopedModels: [],
			sessionOptions: built.options,
			cliThinkingFromModel: built.cliThinkingFromModel,
			sessionManager: SessionManager.inMemory(),
			modelRuntime: harness.modelRuntime,
			settingsManager: settings,
		});

		expect(settingsProvenance.modelSource).toBe("settings");
		expect(settingsProvenance.explicitModel).toBe(false);
	});
});
