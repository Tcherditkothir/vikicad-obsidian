// Construit les modules TS purs en ESM pour les tests Node.
// usage : node tests/build.mjs
import esbuild from "esbuild";

await esbuild.build({
	entryPoints: [
		"src/dxfStream.ts",
		"src/dxfText.ts",
		"src/dxfValidate.ts",
		"src/dwgRoute.ts",
		"src/hatchBoundary.ts",
		"src/dxfSceneStream.ts",
		"tests/scene-equivalence.mjs",
		"tests/prep-check.mjs",
		"tests/stream-measure.mjs",
	],
	loader: { ".mjs": "js" },
	bundle: true,
	format: "esm",
	platform: "node",
	target: "node20",
	outdir: "tests/.build",
	outExtension: { ".js": ".mjs" },
	entryNames: "[name]",
	logLevel: "warning",
});
console.log("tests/.build : modules construits");
