import { VERSION } from "../../config.ts";
import type { ExtensionHostInfo } from "./types.ts";

const distribution = Object.freeze({
	id: "piflow",
	version: VERSION,
});

const capabilities = Object.freeze({
	sessionModelStateControl: 1,
});

/** Host-issued metadata exposed to extension factories by the PiFlow runtime. */
export const PIFLOW_EXTENSION_HOST_INFO: ExtensionHostInfo = Object.freeze({
	distribution,
	capabilities,
});
