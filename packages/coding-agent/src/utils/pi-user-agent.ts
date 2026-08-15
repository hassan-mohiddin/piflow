export function getPiFlowUserAgent(version: string): string {
	const runtime = process.versions.bun ? `bun/${process.versions.bun}` : `node/${process.version}`;
	return `piflow/${version} (${process.platform}; ${runtime}; ${process.arch})`;
}
