type PackageManifest = {
	dependencies?: Record<string, string>;
};

const manifest = (await Bun.file(new URL('../package.json', import.meta.url)).json()) as PackageManifest;
const result = await Bun.build({
	entrypoints: ['worker/index.ts'],
	external: Object.keys(manifest.dependencies ?? {}),
	outdir: 'worker-dist',
	target: 'node'
});

if (!result.success) {
	for (const message of result.logs) console.error(message);
	process.exit(1);
}
