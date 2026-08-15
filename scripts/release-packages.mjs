import { readFileSync } from "node:fs";
import { join } from "node:path";
const RELEASE_PACKAGE_DIRECTORY = "packages/coding-agent";

/**
 * PiFlow publishes only its user-facing CLI package. The upstream library
 * packages remain dependencies from the @earendil-works namespace and are not
 * part of the PiFlow release publication.
 */
export function getPublicWorkspacePackages() {
	const directory = RELEASE_PACKAGE_DIRECTORY;
	const packageJson = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
	if (packageJson.private === true) {
		throw new Error(`${directory}/package.json must be publishable`);
	}
	return [{ directory, name: packageJson.name, version: packageJson.version }];
}
