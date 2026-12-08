import esbuild from "esbuild";
import process from "process";
import builtins from "builtin-modules";

const banner = `/*
VikiCAD Viewer pour Obsidian — généré, ne pas éditer directement (voir src/).
*/`;

const prod = process.argv[2] === "production";

const ctx = await esbuild.context({
	banner: { js: banner },
	entryPoints: ["src/main.ts"],
	bundle: true,
	external: ["obsidian", "electron", ...builtins],
	format: "cjs",
	target: "es2020",
	logLevel: "info",
	sourcemap: prod ? false : "inline",
	treeShaking: true,
	outfile: "main.js",
	minify: prod,
});

/**
 * Worker d'analyse DXF : un fichier AUTONOME (format iife, aucune dépendance
 * externe) chargé par le plugin en blob. Il exécute le parse + la tessellation
 * de dxf-viewer hors du fil du renderer, ce qui garantit qu'aucun DXF
 * pathologique ne peut figer Obsidian (voir `loadWithWatchdog` dans
 * src/dwgView.ts). Il est reconstruit à chaque build et livré à côté de
 * main.js — le plugin refuse d'analyser un gros DXF s'il est absent.
 */
const workerOptions = {
	banner: { js: banner },
	entryPoints: ["src/dxfWorkerEntry.ts"],
	bundle: true,
	format: "iife",
	platform: "browser",
	target: "es2020",
	logLevel: "info",
	treeShaking: true,
	outfile: "dxf-worker.js",
	minify: prod,
};

if (prod) {
	await ctx.rebuild();
	await esbuild.build(workerOptions);
	process.exit(0);
} else {
	await esbuild.build(workerOptions);
	await ctx.watch();
}
