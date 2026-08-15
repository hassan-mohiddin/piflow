import { Agent, type StreamFn, type ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { type AgentModelStateGuard, installAgentModelStateControl } from "../src/core/agent-model-state-control.ts";

const unusedStreamFunction: StreamFn = () => {
	throw new Error("Unexpected stream call");
};

function createModel(id: string): Model<Api> {
	return {
		id,
		name: id,
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://api.openai.com/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 16_000,
	};
}

describe("installAgentModelStateControl", () => {
	it("guards direct writes and publishes complete model-state pairs", () => {
		const agent = new Agent({
			streamFn: unusedStreamFunction,
			initialState: { model: createModel("initial"), thinkingLevel: "off" },
		});
		const initialModel = agent.state.model;
		const nextModel = createModel("next");
		const requested: Array<{ model: Model<Api>; thinkingLevel: ThinkingLevel }> = [];
		let blocked = true;
		const guard: AgentModelStateGuard = {
			assertCanWriteModelState: (model, thinkingLevel) => {
				requested.push({ model, thinkingLevel });
				if (blocked) throw new Error("blocked");
			},
		};

		const writeModelState = installAgentModelStateControl(agent, guard);

		expect(() => {
			agent.state.model = nextModel;
		}).toThrow("blocked");
		expect(() => {
			agent.state.thinkingLevel = "high";
		}).toThrow("blocked");
		expect(requested).toEqual([
			{ model: nextModel, thinkingLevel: "off" },
			{ model: initialModel, thinkingLevel: "high" },
		]);
		expect(agent.state.model).toBe(initialModel);
		expect(agent.state.thinkingLevel).toBe("off");

		writeModelState(nextModel, "high");
		expect(agent.state.model).toBe(nextModel);
		expect(agent.state.thinkingLevel).toBe("high");
		expect(Object.getOwnPropertyDescriptor(agent.state, "model")?.configurable).toBe(false);
		expect(Object.getOwnPropertyDescriptor(agent.state, "thinkingLevel")?.configurable).toBe(false);
		expect(() => Object.defineProperty(agent.state, "model", { value: createModel("bypass") })).toThrow();

		blocked = false;
		agent.state.model = createModel("direct");
		expect(agent.state.model.id).toBe("direct");
	});

	it("rejects duplicate installation and unsupported state descriptors", () => {
		const agent = new Agent({ streamFn: unusedStreamFunction });
		const guard: AgentModelStateGuard = { assertCanWriteModelState: () => {} };

		installAgentModelStateControl(agent, guard);
		expect(() => installAgentModelStateControl(agent, guard)).toThrow("already installed");

		const unsupportedState = {
			model: createModel("initial"),
			thinkingLevel: "off" as ThinkingLevel,
		};
		Object.defineProperty(unsupportedState, "model", { configurable: false });
		expect(() => installAgentModelStateControl({ state: unsupportedState }, guard)).toThrow("configurable");
	});
});
