// Équivalence de scène : analyse en flux (worker) vs construction classique
// (DxfParser.parseSync d'un bloc + DxfScene.Build). Compare les tampons rendus,
// les lots, les calques, l'origine et les bornes — puis mesure temps et mémoire.
// usage : node tests/scene-equivalence.mjs <fichier.dxf> [<fichier.dxf>…]
import { createHash } from "node:crypto";
import fs from "node:fs";

import DxfParser from "dxf-viewer/src/parser/DxfParser.js";
import { DxfScene } from "dxf-viewer/src/DxfScene.js";

import { installHatchBoundaryFix } from "../src/hatchBoundary";
import { DxfStreamMachine } from "../src/dxfStream";
import { buildSceneStreamed } from "../src/dxfSceneStream";

installHatchBoundaryFix();

const OPTIONS = {
	blackWhiteInversion: true,
	colorCorrection: true,
	retainParsedDxf: false,
	sceneOptions: {
		arcTessellationAngle: (10 * Math.PI) / 180,
		minArcTessellationAngle: (10 * Math.PI) / 180,
		tessellationTolerance: 1e-3,
	},
	streamOrigin: null,
};

function mem() {
	const st = fs.readFileSync("/proc/self/status", "utf8");
	return +(Number(/VmHWM:\s*(\d+) kB/.exec(st)[1]) / 1024).toFixed(0);
}

function hashScene(scene) {
	const h = createHash("sha256");
	h.update(Buffer.from(scene.vertices));
	h.update(Buffer.from(scene.indices));
	h.update(Buffer.from(scene.transforms));
	h.update(JSON.stringify(scene.batches));
	h.update(JSON.stringify(scene.layers));
	h.update(JSON.stringify(scene.bounds));
	h.update(JSON.stringify(scene.origin));
	return h.digest("hex").slice(0, 32);
}

async function classic(prepared) {
	const dxf = new DxfParser().parseSync(prepared);
	const scene = new DxfScene(OPTIONS);
	await scene.Build(dxf, []);
	return scene.scene;
}

async function streamed(prepared, blockUse, chunkChars) {
	const machine = new DxfStreamMachine();
	const parts = [];
	for (let pos = 0; pos < prepared.length; pos += chunkChars) {
		const out = machine.push(prepared.slice(pos, pos + chunkChars));
		if (out !== "") parts.push(out);
	}
	const tail = machine.flush();
	if (tail !== "") parts.push(tail);
	const use = blockUse ?? Object.fromEntries(machine.blockUse);
	async function* text() {
		for (const p of parts) yield p;
	}
	return buildSceneStreamed({
		text: text(),
		options: { ...OPTIONS, streamBlockUse: use },
		fontUrls: null,
		totalBytes: prepared.length,
		progress: () => undefined,
	});
}

const files = process.argv.slice(2);
if (files.length === 0) {
	console.error("usage : node tests/scene-equivalence.mjs <fichier.dxf> …");
	process.exit(2);
}

let failed = 0;
for (const file of files) {
	const raw = fs.readFileSync(file, "utf8");
	// La préparation est celle du plugin (artefact préparé) : les deux voies
	// reçoivent le MÊME texte, la comparaison porte sur l'analyse seule.
	const machine = new DxfStreamMachine();
	let prepared = "";
	for (let pos = 0; pos < raw.length; pos += 4 << 20) prepared += machine.push(raw.slice(pos, pos + (4 << 20)));
	prepared += machine.flush();
	const blockUse = Object.fromEntries(machine.blockUse);

	let t = performance.now();
	const a = await classic(prepared);
	const classicMs = Math.round(performance.now() - t);
	t = performance.now();
	const b = await streamed(prepared, blockUse, 4 << 20);
	const streamMs = Math.round(performance.now() - t);

	const hashA = hashScene(a);
	const hashB = hashScene(b);
	const same = hashA === hashB;
	if (!same) failed++;
	console.log(
		JSON.stringify({
			file: file.split("/").pop(),
			mo: +(fs.statSync(file).size / 1e6).toFixed(1),
			same,
			classicMs,
			streamMs,
			batches: [a.batches.length, b.batches.length],
			vertices: [a.vertices.byteLength, b.vertices.byteLength],
			indices: [a.indices.byteLength, b.indices.byteLength],
			layers: [a.layers.length, b.layers.length],
			blocksFlattened: b.layers ? undefined : undefined,
			hash: [hashA, hashB],
			peakMb: mem(),
		})
	);
}
process.exit(failed === 0 ? 0 : 1);
