import { AsyncLocalStorage } from "node:async_hooks";

const extensionActivationStorage = new AsyncLocalStorage<symbol>();

export function runWithExtensionActivation<T>(activationId: symbol, operation: () => T | Promise<T>): T | Promise<T> {
	return extensionActivationStorage.run(activationId, operation);
}

export function assertExtensionActivationOwner(activationId: symbol): void {
	const currentActivationId = extensionActivationStorage.getStore();
	if (currentActivationId !== undefined && currentActivationId !== activationId) {
		throw new Error("Extension capability belongs to a different active session or extension activation");
	}
}
