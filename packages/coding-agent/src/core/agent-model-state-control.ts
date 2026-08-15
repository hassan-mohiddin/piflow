import type { AgentState, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";

/** Host-owned policy consulted before direct agent model-state writes. */
export interface AgentModelStateGuard {
	assertCanWriteModelState(model: Model<Api>, thinkingLevel: ThinkingLevel): void;
}

/** Private writer for publishing a complete model/thinking pair. */
export type AgentModelStateWriter = (model: Model<Api>, thinkingLevel: ThinkingLevel) => void;

const installedStates = new WeakSet<object>();

/**
 * Installs PiFlow's model-state boundary on an upstream Agent instance.
 *
 * The upstream Agent exposes model and thinking level as mutable state fields.
 * Keeping the boundary here lets PiFlow use released upstream agent packages
 * without requiring a PiFlow-specific change to that package.
 */
export function installAgentModelStateControl(
	agent: { readonly state: Pick<AgentState, "model" | "thinkingLevel"> },
	guard: AgentModelStateGuard,
): AgentModelStateWriter {
	const state = agent.state;
	if (installedStates.has(state)) {
		throw new Error("Agent model-state control is already installed");
	}

	const modelDescriptor = Object.getOwnPropertyDescriptor(state, "model");
	const thinkingLevelDescriptor = Object.getOwnPropertyDescriptor(state, "thinkingLevel");
	if (
		!modelDescriptor ||
		!thinkingLevelDescriptor ||
		!modelDescriptor.configurable ||
		!thinkingLevelDescriptor.configurable
	) {
		throw new Error("Agent model-state properties must be own configurable properties");
	}
	if (!Object.isExtensible(state)) {
		throw new Error("Agent model-state properties cannot be installed on a non-extensible state");
	}

	let model = state.model;
	let thinkingLevel = state.thinkingLevel;

	Object.defineProperties(state, {
		model: {
			configurable: false,
			enumerable: modelDescriptor.enumerable,
			get: () => model,
			set: (nextModel: Model<Api>) => {
				guard.assertCanWriteModelState(nextModel, thinkingLevel);
				model = nextModel;
			},
		},
		thinkingLevel: {
			configurable: false,
			enumerable: thinkingLevelDescriptor.enumerable,
			get: () => thinkingLevel,
			set: (nextThinkingLevel: ThinkingLevel) => {
				guard.assertCanWriteModelState(model, nextThinkingLevel);
				thinkingLevel = nextThinkingLevel;
			},
		},
	});
	installedStates.add(state);

	return (nextModel, nextThinkingLevel) => {
		model = nextModel;
		thinkingLevel = nextThinkingLevel;
	};
}
