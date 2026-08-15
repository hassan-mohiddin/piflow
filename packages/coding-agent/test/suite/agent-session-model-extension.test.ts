import type { AgentTool, ThinkingLevel } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type Model, type Usage } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelStateControlLease } from "../../src/core/extensions/types.ts";
import type { BuildSystemPromptOptions, ExtensionAPI } from "../../src/index.ts";
import { createHarness, getAssistantTexts, type Harness } from "./harness.ts";

function overrideModelConfig(model: Model<any>, baseUrl: string) {
	return {
		baseUrl,
		models: [
			{
				id: model.id,
				name: model.name,
				api: model.api,
				baseUrl,
				reasoning: model.reasoning,
				input: model.input,
				cost: model.cost,
				contextWindow: model.contextWindow,
				maxTokens: model.maxTokens,
			},
		],
	};
}

describe("AgentSession model and extension characterization", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	it("setModel saves the model and emits model_select", async () => {
		const modelEvents: string[] = [];
		const stateEvents: unknown[] = [];
		const harness = await createHarness({
			models: [
				{ id: "faux-1", name: "One", reasoning: true },
				{ id: "faux-2", name: "Two", reasoning: true },
			],
			extensionFactories: [
				(pi) => {
					pi.on("model_select", async (event) => {
						modelEvents.push(`${event.previousModel?.id ?? "none"}->${event.model.id}:${event.source}`);
					});
					pi.on("model_state_change", (event) => {
						stateEvents.push(event);
					});
				},
			],
		});
		harnesses.push(harness);
		const nextModel = harness.getModel("faux-2")!;

		await harness.session.setModel(nextModel);

		expect(harness.session.model?.id).toBe("faux-2");
		expect(modelEvents).toEqual(["faux-1->faux-2:set"]);
		expect(stateEvents).toEqual([
			expect.objectContaining({
				type: "model_state_change",
				origin: { kind: "sdk", action: "session-api" },
				previous: expect.objectContaining({ model: expect.objectContaining({ id: "faux-1" }) }),
				current: expect.objectContaining({ model: expect.objectContaining({ id: "faux-2" }) }),
			}),
		]);
		expect(
			harness.sessionManager
				.getEntries()
				.filter((entry) => entry.type === "model_change")
				.map((entry) => `${entry.provider}/${entry.modelId}`),
		).toEqual([`${nextModel.provider}/${nextModel.id}`]);
	});

	it("keeps direct SDK model and thinking changes session-only", async () => {
		const harness = await createHarness({
			models: [
				{ id: "faux-1", name: "One", reasoning: true },
				{ id: "faux-2", name: "Two", reasoning: true },
			],
			settings: {
				defaultProvider: "faux",
				defaultModel: "faux-1",
				defaultThinkingLevel: "medium",
			},
		});
		harnesses.push(harness);
		const defaultsBefore = harness.settingsManager.getGlobalSettings();

		await harness.session.setModel(harness.getModel("faux-2")!);
		harness.session.setThinkingLevel("high");

		expect(harness.settingsManager.getGlobalSettings()).toEqual(defaultsBefore);
		expect(harness.session.model?.id).toBe("faux-2");
		expect(harness.session.thinkingLevel).toBe("high");

		await harness.session.setModelFromInteractive(harness.getModel("faux-1")!);
		harness.session.setThinkingLevelFromInteractive("medium");
		expect(harness.settingsManager.getGlobalSettings()).toMatchObject({
			defaultProvider: "faux",
			defaultModel: "faux-1",
			defaultThinkingLevel: "medium",
		});
	});

	it("exposes durable extension entries without publishing after persistence failure", async () => {
		let extensionApi: ExtensionAPI | undefined;
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					extensionApi = pi;
				},
			],
		});
		harnesses.push(harness);

		const before = harness.sessionManager.getEntries();
		const persist = harness.sessionManager._persist;
		harness.sessionManager._persist = () => {
			throw new Error("persist failed");
		};
		expect(() => extensionApi!.appendEntryDurable("prepared_intent", { correlationId: "route-1" })).toThrow(
			"persist failed",
		);
		expect(harness.sessionManager.getEntries()).toEqual(before);
		harness.sessionManager._persist = persist;

		extensionApi!.appendEntryDurable("prepared_intent", { correlationId: "route-1" });
		expect(harness.sessionManager.getEntries().at(-1)).toMatchObject({
			type: "custom",
			customType: "prepared_intent",
			data: { correlationId: "route-1" },
		});
	});

	it("exposes host-owned thinking-level clamping without mutating session state", async () => {
		const harness = await createHarness({ models: [{ id: "faux-1", name: "One", reasoning: true }] });
		harnesses.push(harness);
		const model = harness.modelRuntime.getModel("faux", "faux-1")!;
		model.thinkingLevelMap = { high: null, xhigh: null, max: null };
		const context = harness.session.extensionRunner.createContext();
		const beforeModel = harness.session.model;
		const beforeThinking = harness.session.thinkingLevel;

		expect(context.modelRegistry.clampThinkingLevel(model, "max")).toBe("medium");
		expect(harness.session.model).toBe(beforeModel);
		expect(harness.session.thinkingLevel).toBe(beforeThinking);
	});

	it("assigns authentication origin to successful and blocked default-model selection", async () => {
		let extensionApi: ExtensionAPI | undefined;
		const harness = await createHarness({
			models: [
				{ id: "faux-1", name: "One", reasoning: true },
				{ id: "faux-2", name: "Two", reasoning: true },
			],
			extensionFactories: [
				(pi) => {
					extensionApi = pi;
				},
			],
		});
		harnesses.push(harness);
		const firstModel = harness.getModel("faux-1")!;
		const secondModel = harness.getModel("faux-2")!;

		await harness.session.setModelFromInteractiveAuthentication(secondModel);
		expect(harness.eventsOfType("model_state_change").at(-1)?.origin).toEqual({
			kind: "interactive",
			action: "authenticate",
		});
		await new Promise<void>((resolve) => setTimeout(resolve, 0));

		const acquired = await extensionApi!.acquireModelStateControl({ label: "routing" });
		expect(acquired.status).toBe("acquired");
		if (acquired.status !== "acquired") return;
		const blocked = await harness.session
			.setModelFromInteractiveAuthentication(firstModel)
			.catch((error: unknown) => error);
		expect(blocked).toMatchObject({
			name: "ModelStateControlError",
			owner: "routing",
			origin: { kind: "interactive", action: "authenticate" },
			requested: { model: firstModel, thinkingLevel: harness.session.thinkingLevel },
			current: { model: secondModel, thinkingLevel: harness.session.thinkingLevel },
		});
		await acquired.lease.release();
	});

	it("rejects model-state lease use from another extension activation", async () => {
		let parentApi: ExtensionAPI | undefined;
		let parentLease: ModelStateControlLease | undefined;
		let childStarted = false;
		let childError: unknown;
		let childSetterError: unknown;
		const parent = await createHarness({
			extensionFactories: [
				(pi) => {
					parentApi = pi;
				},
			],
		});
		const child = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("session_start", async () => {
						childStarted = true;
						if (!parentLease) return;
						try {
							await parentLease.setState({ provider: "faux", modelId: "faux-1", thinkingLevel: "high" });
						} catch (error) {
							childError = error;
						}
						try {
							await parentApi!.setModel(parent.getModel("faux-1")!);
						} catch (error) {
							childSetterError = error;
						}
					});
				},
			],
		});
		harnesses.push(parent, child);

		try {
			await parent.session.bindExtensions({});
			const acquired = await parentApi!.acquireModelStateControl({ label: "parent routing" });
			expect(acquired.status).toBe("acquired");
			if (acquired.status !== "acquired") return;
			parentLease = acquired.lease;

			await child.session.bindExtensions({});

			expect(childStarted).toBe(true);
			expect(childError).toMatchObject({
				message: "Extension capability belongs to a different active session or extension activation",
			});
			expect(childSetterError).toMatchObject({
				message: "Extension capability belongs to a different active session or extension activation",
			});
			expect(parent.session.model?.id).toBe("faux-1");
			await parentLease.release();
		} finally {
			parentLease = undefined;
		}
	});

	it("rejects cross-activation capability use during extension factory execution", async () => {
		let parentApi: ExtensionAPI | undefined;
		let childError: unknown;
		const parent = await createHarness({
			models: [
				{ id: "faux-1", name: "One", reasoning: true },
				{ id: "faux-2", name: "Two", reasoning: true },
			],
			extensionFactories: [
				(pi) => {
					parentApi = pi;
				},
			],
		});
		harnesses.push(parent);
		await parent.session.bindExtensions({});

		const child = await createHarness({
			extensionFactories: [
				async () => {
					try {
						await parentApi!.setModel(parent.getModel("faux-2")!);
					} catch (error) {
						childError = error;
					}
				},
			],
		});
		harnesses.push(child);

		expect(childError).toMatchObject({
			message: "Extension capability belongs to a different active session or extension activation",
		});
		expect(parent.session.model?.id).toBe("faux-1");
	});

	it("keeps extension model changes session-scoped and records their origin", async () => {
		let extensionApi: ExtensionAPI | undefined;
		const harness = await createHarness({
			models: [
				{ id: "faux-1", name: "One", reasoning: true },
				{ id: "faux-2", name: "Two", reasoning: true },
			],
			extensionFactories: [
				(pi) => {
					extensionApi = pi;
				},
			],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		const defaultsBefore = harness.settingsManager.getGlobalSettings();

		await extensionApi!.setModel(harness.getModel("faux-2")!);
		extensionApi!.setThinkingLevel("high");

		expect(harness.settingsManager.getGlobalSettings()).toEqual(defaultsBefore);
		expect(harness.sessionManager.getEntries().at(-1)).toMatchObject({
			type: "model_state_change",
			provider: "faux",
			modelId: "faux-2",
			origin: { kind: "extension", extensionPath: expect.any(String) },
		});
	});

	it("reconciles an unleased registry replacement through a model-state transition", async () => {
		const harness = await createHarness({ models: [{ id: "faux-1", name: "Standard", reasoning: true }] });
		harnesses.push(harness);
		const defaultsBefore = harness.settingsManager.getGlobalSettings();
		harness.modelRuntime.registerProvider(
			"faux",
			overrideModelConfig(harness.modelRuntime.getModel("faux", "faux-1")!, "http://localhost:8080/refreshed"),
		);
		await harness.modelRuntime.refresh({ providers: ["faux"], allowNetwork: false });
		await vi.waitFor(() => expect(harness.session.model?.baseUrl).toBe("http://localhost:8080/refreshed"));
		expect(harness.settingsManager.getGlobalSettings()).toEqual(defaultsBefore);
		expect(harness.sessionManager.getEntries().at(-1)).toMatchObject({
			type: "model_state_change",
			provider: "faux",
			modelId: "faux-1",
		});
		expect(harness.eventsOfType("model_state_change").at(-1)?.origin).toEqual({
			kind: "session",
			action: "registry-refresh",
		});
	});

	it("keeps lease acquisition busy while a legacy model setter is authenticating", async () => {
		let extensionApi: ExtensionAPI | undefined;
		const harness = await createHarness({
			models: [
				{ id: "faux-1", name: "One", reasoning: true },
				{ id: "faux-2", name: "Two", reasoning: true },
			],
			extensionFactories: [
				(pi) => {
					extensionApi = pi;
				},
			],
		});
		harnesses.push(harness);
		const target = harness.getModel("faux-2")!;
		let releaseAuth!: () => void;
		let releaseAuthPromise: Promise<void> | undefined;
		const authStarted = new Promise<void>((resolve) => {
			const originalCheckAuth = harness.modelRuntime.checkAuth.bind(harness.modelRuntime);
			vi.spyOn(harness.modelRuntime, "checkAuth").mockImplementation(async (providerId, options) => {
				resolve();
				releaseAuthPromise ??= new Promise<void>((release) => {
					releaseAuth = release;
				});
				await releaseAuthPromise;
				return originalCheckAuth(providerId, options);
			});
		});
		const pending = harness.session.setModel(target);
		await authStarted;
		expect(await extensionApi!.acquireModelStateControl({ label: "routing" })).toEqual({ status: "busy" });
		releaseAuth();
		await pending;
	});

	it("switches complete cross-provider model states without changing global defaults", async () => {
		let extensionApi: ExtensionAPI | undefined;
		const modelEvents: string[] = [];
		const harness = await createHarness({
			models: [{ id: "faux-1", name: "Standard", reasoning: true }],
			extensionFactories: [
				(pi) => {
					extensionApi = pi;
					pi.on("model_select", async (event) => {
						modelEvents.push(`${event.previousModel?.id ?? "none"}->${event.model.id}:${event.source}`);
					});
				},
			],
		});
		harnesses.push(harness);
		const otherProvider = fauxProvider({
			api: "other-faux-api",
			provider: "other-faux",
			models: [{ id: "other-1", name: "Reasoning", reasoning: true }],
		});
		try {
			harness.modelRuntime.registerNativeProvider(otherProvider.provider);
			await harness.modelRuntime.refresh({ providers: [otherProvider.provider.id], allowNetwork: false });
			const targetModel = otherProvider.getModel("other-1")!;
			targetModel.thinkingLevelMap = { high: "high" };
			const defaultsBefore = harness.settingsManager.getGlobalSettings();

			expect(extensionApi).toBeDefined();
			const acquired = await extensionApi!.acquireModelStateControl({ label: "test routing" });
			expect(acquired.status).toBe("acquired");
			if (acquired.status !== "acquired") return;
			await acquired.lease.setState({
				provider: targetModel.provider,
				modelId: targetModel.id,
				thinkingLevel: "high",
			});
			await acquired.lease.setState({
				provider: "faux",
				modelId: "faux-1",
				thinkingLevel: "medium",
			});

			expect(harness.session.model?.provider).toBe("faux");
			expect(harness.session.model?.id).toBe("faux-1");
			expect(harness.session.thinkingLevel).toBe("medium");
			expect(modelEvents).toEqual(["faux-1->other-1:set", "other-1->faux-1:set"]);
			expect(harness.eventsOfType("thinking_level_changed").map((event) => event.level)).toEqual(["high", "medium"]);
			expect(harness.eventsOfType("model_state_change").map((event) => event.origin)).toEqual([
				{ kind: "extension", extensionPath: expect.any(String) },
				{ kind: "extension", extensionPath: expect.any(String) },
			]);
			expect(harness.settingsManager.getGlobalSettings()).toEqual(defaultsBefore);
			expect(harness.sessionManager.getEntries().slice(-2)).toEqual([
				expect.objectContaining({
					type: "model_state_change",
					provider: "other-faux",
					modelId: "other-1",
					thinkingLevel: "high",
				}),
				expect.objectContaining({
					type: "model_state_change",
					provider: "faux",
					modelId: "faux-1",
					thinkingLevel: "medium",
				}),
			]);
			await acquired.lease.release();
		} finally {
			harness.modelRuntime.unregisterProvider("other-faux");
		}
	});

	it("defers same-identity catalog replacement until the lease owner transitions", async () => {
		let extensionApi: ExtensionAPI | undefined;
		const harness = await createHarness({
			models: [{ id: "faux-1", name: "Standard", reasoning: true }],
			extensionFactories: [
				(pi) => {
					extensionApi = pi;
				},
			],
		});
		harnesses.push(harness);

		const modelBefore = harness.session.model;
		const acquired = await extensionApi!.acquireModelStateControl({ label: "Catalog owner" });
		expect(acquired.status).toBe("acquired");
		if (acquired.status !== "acquired") return;

		extensionApi!.registerProvider(
			"faux",
			overrideModelConfig(harness.modelRuntime.getModel("faux", "faux-1")!, "http://localhost:8080/refreshed"),
		);

		expect(harness.modelRuntime.getModel("faux", "faux-1")?.baseUrl).toBe("http://localhost:8080/refreshed");
		await harness.modelRuntime.refresh({ providers: ["faux"], allowNetwork: false });
		expect(harness.session.model).toBe(modelBefore);
		expect(harness.session.model?.baseUrl).not.toBe("http://localhost:8080/refreshed");

		const transition = await acquired.lease.setState({
			provider: "faux",
			modelId: "faux-1",
			thinkingLevel: harness.session.thinkingLevel,
		});
		expect(transition.status).toBe("applied");
		expect(harness.session.model).toMatchObject({
			provider: "faux",
			id: "faux-1",
			baseUrl: "http://localhost:8080/refreshed",
		});
		expect(harness.session.model?.baseUrl).toBe("http://localhost:8080/refreshed");

		await acquired.lease.release();
	});

	it("allows unrelated provider registration and catalog refresh while leased", async () => {
		let extensionApi: ExtensionAPI | undefined;
		const harness = await createHarness({
			models: [{ id: "faux-1", name: "Standard", reasoning: true }],
			extensionFactories: [
				(pi) => {
					extensionApi = pi;
				},
			],
		});
		harnesses.push(harness);
		const modelBefore = harness.session.model;
		const unrelated = fauxProvider({
			api: "unrelated-api",
			provider: "unrelated-provider",
			models: [{ id: "unrelated-1", name: "Unrelated", reasoning: true }],
		});
		const acquired = await extensionApi!.acquireModelStateControl({ label: "Catalog owner" });
		expect(acquired.status).toBe("acquired");
		if (acquired.status !== "acquired") return;

		try {
			extensionApi!.registerProvider(unrelated.provider);
			await harness.modelRuntime.refresh({ providers: [unrelated.provider.id], allowNetwork: false });
			expect(harness.session.model).toBe(modelBefore);
			expect(harness.session.model?.provider).toBe("faux");
			expect((await acquired.lease.release()).status).toBe("unchanged");
		} finally {
			extensionApi!.unregisterProvider(unrelated.provider.id);
		}
	});

	it("retains an active descriptor when its catalog identity disappears", async () => {
		let extensionApi: ExtensionAPI | undefined;
		const harness = await createHarness({
			models: [{ id: "faux-1", name: "Standard", reasoning: true }],
			extensionFactories: [
				(pi) => {
					extensionApi = pi;
				},
			],
		});
		harnesses.push(harness);

		const temporary = fauxProvider({
			api: "temporary-api",
			provider: "temporary-provider",
			models: [{ id: "temporary-1", name: "Temporary", reasoning: true }],
		});
		await harness.authStorage.modify(temporary.provider.id, async () => ({ type: "api_key", key: "temporary-key" }));
		harness.modelRuntime.registerNativeProvider(temporary.provider);
		await harness.modelRuntime.refresh({ providers: [temporary.provider.id], allowNetwork: false });
		await harness.session.setModel(temporary.getModel("temporary-1")!);

		const modelBefore = harness.session.model;
		const acquired = await extensionApi!.acquireModelStateControl({ label: "Catalog owner" });
		expect(acquired.status).toBe("acquired");
		if (acquired.status !== "acquired") return;

		extensionApi!.unregisterProvider(temporary.provider.id);
		expect(harness.modelRuntime.getModel(temporary.provider.id, "temporary-1")).toBeUndefined();
		expect(harness.session.model).toBe(modelBefore);

		const released = await acquired.lease.release();
		expect(released.status).toBe("unavailable");
		expect(harness.session.model).toBe(modelBefore);
		expect(harness.session.model?.provider).toBe(temporary.provider.id);
	});

	it("releases ownership after a rejected catalog reconciliation", async () => {
		let extensionApi: ExtensionAPI | undefined;
		const harness = await createHarness({
			models: [{ id: "faux-1", name: "Standard", reasoning: true }],
			extensionFactories: [
				(pi) => {
					extensionApi = pi;
				},
			],
		});
		harnesses.push(harness);
		const modelBefore = harness.session.model;
		const acquired = await extensionApi!.acquireModelStateControl({ label: "Catalog owner" });
		expect(acquired.status).toBe("acquired");
		if (acquired.status !== "acquired") return;

		extensionApi!.registerProvider(
			"faux",
			overrideModelConfig(harness.modelRuntime.getModel("faux", "faux-1")!, "http://localhost:8080/refreshed"),
		);
		const persist = harness.sessionManager._persist;
		harness.sessionManager._persist = () => {
			throw new Error("catalog persist failed");
		};

		const released = await acquired.lease.release();
		expect(released.status).toBe("rejected");
		expect(harness.session.model).toBe(modelBefore);
		harness.sessionManager._persist = persist;
		expect((await extensionApi!.acquireModelStateControl({ label: "Replacement owner" })).status).toBe("acquired");
	});

	it("retries release reconciliation against the latest catalog revision", async () => {
		let extensionApi: ExtensionAPI | undefined;
		const harness = await createHarness({
			models: [{ id: "faux-1", name: "Standard", reasoning: true }],
			extensionFactories: [
				(pi) => {
					extensionApi = pi;
				},
			],
		});
		harnesses.push(harness);
		const acquired = await extensionApi!.acquireModelStateControl({ label: "Catalog owner" });
		expect(acquired.status).toBe("acquired");
		if (acquired.status !== "acquired") return;

		extensionApi!.registerProvider(
			"faux",
			overrideModelConfig(harness.modelRuntime.getModel("faux", "faux-1")!, "http://localhost:8080/first"),
		);
		let raced = false;
		const checkAuth = harness.modelRuntime.checkAuth.bind(harness.modelRuntime);
		harness.modelRuntime.checkAuth = async (providerId, options) => {
			const result = await checkAuth(providerId, options);
			if (!raced) {
				raced = true;
				extensionApi!.registerProvider(
					"faux",
					overrideModelConfig(harness.modelRuntime.getModel("faux", "faux-1")!, "http://localhost:8080/latest"),
				);
			}
			return result;
		};

		const released = await acquired.lease.release();
		expect(released.status).toBe("applied");
		expect(harness.session.model).toMatchObject({
			provider: "faux",
			id: "faux-1",
			baseUrl: "http://localhost:8080/latest",
		});
	});

	it("records correlated applied and unchanged session transitions", async () => {
		let modelSelectCount = 0;
		const harness = await createHarness({
			models: [
				{ id: "faux-1", name: "One", reasoning: true },
				{ id: "faux-2", name: "Two", reasoning: true },
			],
			extensionFactories: [
				(pi) => {
					pi.on("model_select", async () => {
						modelSelectCount += 1;
					});
				},
			],
		});
		harnesses.push(harness);
		const targetModel = harness.getModel("faux-2")!;

		await harness.session.setModelForSession(targetModel, "high", "routing-intent-applied");
		await harness.session.setModelForSession(targetModel, "high", "routing-intent-unchanged");

		expect(
			harness.sessionManager
				.getEntries()
				.filter((entry) => entry.type === "model_state_change")
				.map((entry) => ({
					provider: entry.provider,
					modelId: entry.modelId,
					thinkingLevel: entry.thinkingLevel,
					correlationId: entry.correlationId,
				})),
		).toEqual([
			{
				provider: targetModel.provider,
				modelId: targetModel.id,
				thinkingLevel: "high",
				correlationId: "routing-intent-applied",
			},
			{
				provider: targetModel.provider,
				modelId: targetModel.id,
				thinkingLevel: "high",
				correlationId: "routing-intent-unchanged",
			},
		]);
		expect(modelSelectCount).toBe(1);
		expect(harness.eventsOfType("thinking_level_changed")).toHaveLength(1);
	});

	it("acquires an exclusive owner lease for session model-state transitions", async () => {
		let firstApi: ExtensionAPI | undefined;
		let secondApi: ExtensionAPI | undefined;
		const harness = await createHarness({
			models: [
				{ id: "faux-1", name: "One", reasoning: true },
				{ id: "faux-2", name: "Two", reasoning: true },
			],
			extensionFactories: [
				(pi) => {
					firstApi = pi;
				},
				(pi) => {
					secondApi = pi;
				},
			],
		});
		harnesses.push(harness);

		const acquired = await firstApi!.acquireModelStateControl({ label: "First owner" });
		expect(acquired.status).toBe("acquired");
		if (acquired.status !== "acquired") return;

		const conflict = await secondApi!.acquireModelStateControl({ label: "Second owner" });
		expect(conflict).toMatchObject({ status: "conflict", owner: "First owner" });

		const targetModel = harness.getModel("faux-2")!;
		const applied = await acquired.lease.setState({
			provider: targetModel.provider,
			modelId: targetModel.id,
			thinkingLevel: "high",
			correlationId: "lease-intent-1",
		});
		expect(applied.status).toBe("applied");
		expect(harness.session.model?.id).toBe("faux-2");
		expect(harness.session.thinkingLevel).toBe("high");

		const releaseOne = acquired.lease.release();
		const releaseTwo = acquired.lease.release();
		const [released, concurrentRelease] = await Promise.all([releaseOne, releaseTwo]);
		expect(released.status).toBe("unchanged");
		expect(concurrentRelease.status).toBe("unchanged");
		const repeatedRelease = await acquired.lease.release();
		expect(repeatedRelease.status).toBe("unchanged");

		const reacquired = await secondApi!.acquireModelStateControl({ label: "Second owner" });
		expect(reacquired.status).toBe("acquired");
	});

	it("blocks direct model-state replacement while a lease is held", async () => {
		let extensionApi: ExtensionAPI | undefined;
		const harness = await createHarness({
			models: [
				{ id: "faux-1", name: "One", reasoning: true },
				{ id: "faux-2", name: "Two", reasoning: true },
			],
			extensionFactories: [
				(pi) => {
					extensionApi = pi;
				},
			],
		});
		harnesses.push(harness);
		const acquired = await extensionApi!.acquireModelStateControl({ label: "Guarded owner" });
		expect(acquired.status).toBe("acquired");
		if (acquired.status !== "acquired") return;

		const state = harness.session.agent.state;
		const modelBefore = harness.session.model;
		const thinkingBefore = harness.session.thinkingLevel;
		const entriesBefore = harness.sessionManager.getEntries();
		const defaultsBefore = harness.settingsManager.getGlobalSettings();
		const targetModel = harness.getModel("faux-2")!;
		const blockedError = await harness.session.setModel(targetModel).catch((error: unknown) => error);
		expect(blockedError).toMatchObject({
			name: "ModelStateControlError",
			owner: "Guarded owner",
			origin: { kind: "sdk", action: "session-api" },
			requested: { model: targetModel, thinkingLevel: thinkingBefore },
			current: { model: modelBefore, thinkingLevel: thinkingBefore },
		});
		expect(blockedError).toHaveProperty("message", "model-state control is held by Guarded owner");
		await expect(harness.session.setModelForSession(targetModel, "high")).rejects.toThrow("model-state control");
		expect(() => harness.session.setThinkingLevel("high")).toThrow("model-state control");
		expect(() => harness.session.cycleThinkingLevel()).toThrow("model-state control");
		await expect(harness.session.cycleModel()).rejects.toThrow("model-state control");
		await expect(extensionApi!.setModel(targetModel)).rejects.toThrow("model-state control");
		expect(() => extensionApi!.setThinkingLevel("high")).toThrow("model-state control");
		let directModelError: unknown;
		try {
			state.model = targetModel;
		} catch (error) {
			directModelError = error;
		}
		expect(directModelError).toMatchObject({
			name: "ModelStateControlError",
			owner: "Guarded owner",
			origin: { kind: "sdk", action: "direct-state" },
			requested: { model: targetModel, thinkingLevel: thinkingBefore },
			current: { model: modelBefore, thinkingLevel: thinkingBefore },
		});
		let directThinkingError: unknown;
		try {
			state.thinkingLevel = "high";
		} catch (error) {
			directThinkingError = error;
		}
		expect(directThinkingError).toMatchObject({
			name: "ModelStateControlError",
			owner: "Guarded owner",
			origin: { kind: "sdk", action: "direct-state" },
			requested: { model: modelBefore, thinkingLevel: "high" },
			current: { model: modelBefore, thinkingLevel: thinkingBefore },
		});
		expect(state.model).toBe(modelBefore);
		expect(state.thinkingLevel).toBe(thinkingBefore);
		expect(harness.sessionManager.getEntries()).toEqual(entriesBefore);
		expect(harness.settingsManager.getGlobalSettings()).toEqual(defaultsBefore);

		await acquired.lease.release();
		state.model = targetModel;
		state.thinkingLevel = "high";
		expect(state.model).toBe(targetModel);
		expect(state.thinkingLevel).toBe("high");
	});

	it("checks lease ownership before authentication and no-alternative sentinels", async () => {
		let extensionApi: ExtensionAPI | undefined;
		const harness = await createHarness({
			models: [{ id: "faux-1", name: "Only", reasoning: false }],
			extensionFactories: [
				(pi) => {
					extensionApi = pi;
				},
			],
		});
		harnesses.push(harness);
		const acquired = await extensionApi!.acquireModelStateControl({ label: "Guarded owner" });
		expect(acquired.status).toBe("acquired");
		if (acquired.status !== "acquired") return;

		let authChecks = 0;
		const checkAuth = harness.modelRuntime.checkAuth.bind(harness.modelRuntime);
		harness.modelRuntime.checkAuth = async (providerId, options) => {
			authChecks += 1;
			return checkAuth(providerId, options);
		};
		const entriesBefore = harness.sessionManager.getEntries();
		const model = harness.getModel("faux-1")!;

		await expect(harness.session.setModel(model)).rejects.toThrow("model-state control");
		await expect(harness.session.setModelForSession(model, "high")).rejects.toThrow("model-state control");
		expect(() => harness.session.setThinkingLevel("high")).toThrow("model-state control");
		await expect(harness.session.cycleModel()).rejects.toThrow("model-state control");
		expect(() => harness.session.cycleThinkingLevel()).toThrow("model-state control");
		expect(authChecks).toBe(0);
		expect(harness.sessionManager.getEntries()).toEqual(entriesBefore);

		await acquired.lease.release();
	});

	it("reports busy while a model-state transition is in flight", async () => {
		let extensionApi: ExtensionAPI | undefined;
		const harness = await createHarness({
			models: [
				{ id: "faux-1", name: "One", reasoning: true },
				{ id: "faux-2", name: "Two", reasoning: true },
			],
			extensionFactories: [
				(pi) => {
					extensionApi = pi;
				},
			],
		});
		harnesses.push(harness);
		let releaseAuth!: () => void;
		const authReady = new Promise<void>((resolve) => {
			releaseAuth = resolve;
		});
		const checkAuth = harness.modelRuntime.checkAuth.bind(harness.modelRuntime);
		harness.modelRuntime.checkAuth = async (providerId, options) => {
			await authReady;
			return checkAuth(providerId, options);
		};

		const transition = harness.session.setModelForSession(harness.getModel("faux-2")!, "high");
		await Promise.resolve();
		const acquired = await extensionApi!.acquireModelStateControl({ label: "Busy owner" });
		expect(acquired.status).toBe("busy");
		releaseAuth();
		await transition;
	});

	it("invalidates a lease when the session runtime reloads", async () => {
		let extensionApi: ExtensionAPI | undefined;
		const harness = await createHarness({
			models: [
				{ id: "faux-1", name: "One", reasoning: true },
				{ id: "faux-2", name: "Two", reasoning: true },
			],
			extensionFactories: [
				(pi) => {
					extensionApi = pi;
				},
			],
		});
		harnesses.push(harness);
		const acquired = await extensionApi!.acquireModelStateControl({ label: "Reloaded owner" });
		expect(acquired.status).toBe("acquired");
		if (acquired.status !== "acquired") return;

		await harness.session.reload();

		await expect(
			acquired.lease.setState({
				provider: "faux",
				modelId: "faux-2",
				thinkingLevel: "high",
			}),
		).rejects.toThrow("stale");
		await expect(acquired.lease.release()).rejects.toThrow("stale");
	});

	it("rejects an in-flight owner transition after lease invalidation", async () => {
		let extensionApi: ExtensionAPI | undefined;
		const harness = await createHarness({
			models: [
				{ id: "faux-1", name: "One", reasoning: true },
				{ id: "faux-2", name: "Two", reasoning: true },
			],
			extensionFactories: [
				(pi) => {
					extensionApi = pi;
				},
			],
		});
		harnesses.push(harness);
		const acquired = await extensionApi!.acquireModelStateControl({ label: "In-flight owner" });
		expect(acquired.status).toBe("acquired");
		if (acquired.status !== "acquired") return;

		let releaseAuth!: () => void;
		const authReady = new Promise<void>((resolve) => {
			releaseAuth = resolve;
		});
		const checkAuth = harness.modelRuntime.checkAuth.bind(harness.modelRuntime);
		harness.modelRuntime.checkAuth = async (providerId, options) => {
			await authReady;
			return checkAuth(providerId, options);
		};
		const modelBefore = harness.session.model;
		const thinkingBefore = harness.session.thinkingLevel;
		const entriesBefore = harness.sessionManager.getEntries();

		const transition = acquired.lease.setState({
			provider: "faux",
			modelId: "faux-2",
			thinkingLevel: "high",
		});
		await Promise.resolve();
		await harness.session.reload();
		releaseAuth();

		await expect(transition).rejects.toThrow("stale");
		expect(harness.session.model).toBe(modelBefore);
		expect(harness.session.thinkingLevel).toBe(thinkingBefore);
		expect(harness.sessionManager.getEntries()).toEqual(entriesBefore);
	});

	it("preserves state and defaults when atomic session persistence fails", async () => {
		const harness = await createHarness({
			models: [
				{ id: "faux-1", name: "One", reasoning: true },
				{ id: "faux-2", name: "Two", reasoning: true },
			],
		});
		harnesses.push(harness);
		const modelBefore = harness.session.model;
		const thinkingBefore = harness.session.thinkingLevel;
		const defaultsBefore = harness.settingsManager.getGlobalSettings();
		const entriesBefore = harness.sessionManager.getEntries();
		const persist = harness.sessionManager._persist;
		harness.sessionManager._persist = () => {
			throw new Error("persist failed");
		};

		await expect(harness.session.setModelForSession(harness.getModel("faux-2")!, "max")).rejects.toThrow(
			"persist failed",
		);

		expect(harness.session.model).toBe(modelBefore);
		expect(harness.session.thinkingLevel).toBe(thinkingBefore);
		expect(harness.settingsManager.getGlobalSettings()).toEqual(defaultsBefore);
		expect(harness.sessionManager.getEntries()).toEqual(entriesBefore);
		harness.sessionManager._persist = persist;
	});

	it("preserves state and session entries when target authentication is unavailable", async () => {
		const harness = await createHarness({
			models: [
				{ id: "faux-1", name: "One", reasoning: true },
				{ id: "faux-2", name: "Two", reasoning: true },
			],
			withConfiguredAuth: false,
		});
		harnesses.push(harness);
		const modelBefore = harness.session.model;
		const thinkingBefore = harness.session.thinkingLevel;
		const defaultsBefore = harness.settingsManager.getGlobalSettings();
		const entriesBefore = harness.sessionManager.getEntries();

		await expect(harness.session.setModelForSession(harness.getModel("faux-2")!, "max")).rejects.toThrow(
			`No API key for ${modelBefore?.provider}/faux-2`,
		);

		expect(harness.session.model).toBe(modelBefore);
		expect(harness.session.thinkingLevel).toBe(thinkingBefore);
		expect(harness.settingsManager.getGlobalSettings()).toEqual(defaultsBefore);
		expect(harness.sessionManager.getEntries()).toEqual(entriesBefore);
	});

	it("cycles through scoped models and preserves the scoped thinking preference", async () => {
		const harness = await createHarness({
			models: [
				{ id: "faux-1", name: "One", reasoning: true },
				{ id: "faux-2", name: "Two", reasoning: false },
			],
		});
		harnesses.push(harness);
		const modelOne = harness.getModel("faux-1")!;
		const modelTwo = harness.getModel("faux-2")!;
		harness.session.setScopedModels([{ model: modelOne, thinkingLevel: "high" }, { model: modelTwo }] as Array<{
			model: Model<string>;
			thinkingLevel?: ThinkingLevel;
		}>);
		harness.session.setThinkingLevel("high");

		await harness.session.cycleModel();
		expect(harness.session.model?.id).toBe("faux-2");
		expect(harness.session.thinkingLevel).toBe("off");

		await harness.session.cycleModel();
		expect(harness.session.model?.id).toBe("faux-1");
		expect(harness.session.thinkingLevel).toBe("high");
	});

	it("clamps thinking levels to model capabilities and cycles available levels", async () => {
		const harness = await createHarness({ models: [{ id: "faux-1", reasoning: false }] });
		harnesses.push(harness);

		harness.session.setThinkingLevel("high");
		expect(harness.session.thinkingLevel).toBe("off");
		expect(harness.session.cycleThinkingLevel()).toBeUndefined();
	});

	it("cycles xhigh before max when both are supported", async () => {
		const harness = await createHarness({ models: [{ id: "faux-1", reasoning: true }] });
		harnesses.push(harness);
		harness.getModel().thinkingLevelMap = { xhigh: "xhigh", max: "max" };

		expect(harness.session.getAvailableThinkingLevels()).toEqual([
			"off",
			"minimal",
			"low",
			"medium",
			"high",
			"xhigh",
			"max",
		]);
		harness.session.setThinkingLevel("high");
		expect(harness.session.cycleThinkingLevel()).toBe("xhigh");
		expect(harness.session.cycleThinkingLevel()).toBe("max");
		expect(harness.session.cycleThinkingLevel()).toBe("off");
	});

	it("throws when setModel is called without configured auth", async () => {
		const harness = await createHarness({
			models: [
				{ id: "faux-1", name: "One", reasoning: true },
				{ id: "faux-2", name: "Two", reasoning: true },
			],
			withConfiguredAuth: false,
		});
		harnesses.push(harness);

		await expect(harness.session.setModel(harness.getModel("faux-2")!)).rejects.toThrow(
			`No API key for ${harness.getModel().provider}/faux-2`,
		);
	});

	it("allows extension tool_call handlers to block tool execution", async () => {
		const echoTool: AgentTool = {
			name: "echo",
			label: "Echo",
			description: "Echo text back",
			parameters: Type.Object({ text: Type.String() }),
			execute: async () => {
				throw new Error("tool should have been blocked");
			},
		};
		const harness = await createHarness({
			tools: [echoTool],
			extensionFactories: [
				(pi) => {
					pi.on("tool_call", async () => ({ block: true, reason: "Blocked by test" }));
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("echo", { text: "hello" })], { stopReason: "toolUse" }),
			(context) => {
				const toolResult = context.messages.find((message) => message.role === "toolResult");
				const errorText =
					toolResult?.role === "toolResult"
						? toolResult.content
								.filter((part): part is { type: "text"; text: string } => part.type === "text")
								.map((part) => part.text)
								.join("\n")
						: "";
				return fauxAssistantMessage(errorText);
			},
		]);

		await harness.session.prompt("hi");

		expect(getAssistantTexts(harness)).toContain("Blocked by test");
		expect(
			harness.session.messages.find((message) => message.role === "toolResult" && message.isError),
		).toBeDefined();
	});

	it("allows extension tool_result handlers to modify tool results", async () => {
		const toolUsage: Usage = {
			input: 1,
			output: 2,
			cacheRead: 3,
			cacheWrite: 4,
			totalTokens: 10,
			cost: { input: 0.1, output: 0.2, cacheRead: 0.3, cacheWrite: 0.4, total: 1 },
		};
		const patchedToolUsage: Usage = {
			input: 5,
			output: 6,
			cacheRead: 7,
			cacheWrite: 8,
			totalTokens: 26,
			cost: { input: 0.5, output: 0.6, cacheRead: 0.7, cacheWrite: 0.8, total: 2.6 },
		};
		let observedToolUsage: Usage | undefined;
		const echoTool: AgentTool = {
			name: "echo",
			label: "Echo",
			description: "Echo text back",
			parameters: Type.Object({ text: Type.String() }),
			execute: async (_toolCallId, params) => {
				const text = typeof params === "object" && params !== null && "text" in params ? String(params.text) : "";
				return { content: [{ type: "text", text }], details: { text }, usage: toolUsage };
			},
		};
		const harness = await createHarness({
			tools: [echoTool],
			extensionFactories: [
				(pi) => {
					pi.on("tool_result", async (event) => {
						observedToolUsage = event.usage;
						return {
							content: [{ type: "text", text: "patched result" }],
							details: { patched: true },
							usage: patchedToolUsage,
						};
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("echo", { text: "hello" })], { stopReason: "toolUse" }),
			(context) => {
				const toolResult = context.messages.find((message) => message.role === "toolResult");
				const text =
					toolResult?.role === "toolResult"
						? toolResult.content
								.filter((part): part is { type: "text"; text: string } => part.type === "text")
								.map((part) => part.text)
								.join("\n")
						: "";
				return fauxAssistantMessage(text);
			},
		]);

		await harness.session.prompt("hi");

		expect(getAssistantTexts(harness)).toContain("patched result");
		const toolResult = harness.session.messages.find(
			(message) => message.role === "toolResult" && message.details?.patched === true,
		);
		expect(observedToolUsage).toEqual(toolUsage);
		expect(toolResult).toBeDefined();
		expect(toolResult?.role === "toolResult" ? toolResult.usage : undefined).toEqual(patchedToolUsage);
	});

	it("allows extension context handlers to modify messages before the LLM call", async () => {
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("context", async (event) => ({
						messages: event.messages.map((message) =>
							message.role === "user"
								? { ...message, content: [{ type: "text", text: "rewritten" }], timestamp: message.timestamp }
								: message,
						),
					}));
				},
			],
		});
		harnesses.push(harness);
		let providerUserText = "";
		harness.setResponses([
			(context) => {
				const user = context.messages.find((message) => message.role === "user");
				providerUserText =
					user && typeof user.content !== "string"
						? user.content
								.filter((part): part is { type: "text"; text: string } => part.type === "text")
								.map((part) => part.text)
								.join("\n")
						: "";
				return fauxAssistantMessage("done");
			},
		]);

		await harness.session.prompt("original");

		expect(providerUserText).toBe("rewritten");
		const storedUserMessage = harness.session.messages.find((message) => message.role === "user");
		expect(storedUserMessage?.role).toBe("user");
		if (storedUserMessage?.role === "user") {
			expect(storedUserMessage.content).toEqual([{ type: "text", text: "original" }]);
		}
	});

	it("allows extension input handlers to transform or handle input", async () => {
		let extensionApi: ExtensionAPI | undefined;
		const transformedHarness = await createHarness({
			extensionFactories: [
				(pi) => {
					extensionApi = pi;
					pi.on("input", async (event) => {
						if (event.text === "ping") {
							return { action: "handled" };
						}
						return { action: "transform", text: `transformed:${event.text}` };
					});
				},
			],
		});
		harnesses.push(transformedHarness);
		let providerUserText = "";
		transformedHarness.setResponses([
			(context) => {
				const user = context.messages.find((message) => message.role === "user");
				providerUserText =
					user && typeof user.content !== "string"
						? user.content
								.filter((part): part is { type: "text"; text: string } => part.type === "text")
								.map((part) => part.text)
								.join("\n")
						: "";
				return fauxAssistantMessage("done");
			},
		]);

		await transformedHarness.session.prompt("hello");
		await transformedHarness.session.prompt("ping");

		expect(providerUserText).toBe("transformed:hello");
		expect(transformedHarness.session.messages.filter((message) => message.role === "user")).toHaveLength(1);
		expect(extensionApi).toBeDefined();
	});

	it("allows extension commands to inspect live system prompt options", async () => {
		const seenOptions: BuildSystemPromptOptions[] = [];
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.registerCommand("inspect-options", {
						description: "Inspect system prompt options",
						handler: async (_args, ctx) => {
							const options = ctx.getSystemPromptOptions();
							seenOptions.push(options);
							options.selectedTools?.push("mutated_tool");
						},
					});
				},
			],
		});
		harnesses.push(harness);

		await harness.session.prompt("/inspect-options");
		await harness.session.prompt("/inspect-options");

		expect(seenOptions).toHaveLength(2);
		expect(seenOptions[0]).toBe(seenOptions[1]);
		expect(seenOptions[0]?.cwd).toBe(harness.tempDir);
		expect(seenOptions[0]?.selectedTools).toContain("read");
		expect(seenOptions[1]?.selectedTools).toContain("mutated_tool");
	});

	it("allows before_agent_start handlers to inject custom messages and modify the system prompt", async () => {
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("before_agent_start", async (event) => ({
						message: {
							customType: "before-start",
							content: "injected",
							display: true,
							details: { injected: true },
						},
						systemPrompt: `${event.systemPrompt}\n\nextra instructions`,
					}));
				},
			],
		});
		harnesses.push(harness);
		let providerSystemPrompt = "";
		let sawInjectedUserMessage = false;
		harness.setResponses([
			(context) => {
				providerSystemPrompt = context.systemPrompt ?? "";
				sawInjectedUserMessage = context.messages.some(
					(message) =>
						message.role === "user" &&
						typeof message.content !== "string" &&
						message.content.some((part) => part.type === "text" && part.text === "injected"),
				);
				return fauxAssistantMessage("done");
			},
		]);

		await harness.session.prompt("hello");

		expect(providerSystemPrompt).toContain("extra instructions");
		expect(sawInjectedUserMessage).toBe(true);
		expect(
			harness.session.messages.some((message) => message.role === "custom" && message.customType === "before-start"),
		).toBe(true);
	});

	it("bindExtensions emits session_start and reload emits session_shutdown then session_start", async () => {
		const lifecycleEvents: string[] = [];
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("session_start", async (event) => {
						lifecycleEvents.push(`start:${event.reason}`);
					});
					pi.on("session_shutdown", async (event) => {
						lifecycleEvents.push(`shutdown:${event.reason}`);
					});
				},
			],
		});
		harnesses.push(harness);

		await harness.session.bindExtensions({ shutdownHandler: () => {} });
		await harness.session.reload();

		expect(lifecycleEvents).toEqual(["start:startup", "shutdown:reload", "start:reload"]);
	});
});
