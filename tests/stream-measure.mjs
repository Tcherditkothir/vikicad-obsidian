// Mesure de la chaîne en flux sur un DXF réel, hors Obsidian :
//   mode prep   : préparation vers l'artefact (mémoire bornée)
//   mode build  : analyse incrémentale de l'artefact (scène dxf-viewer)
//   mode both   : les deux (chaîne complète)
// Imprime temps, débit, RSS de crête et résumé de scène.
// usage : node --max-old-space-size=4096 tests/.build/stream-measure.mjs <dxf> <prep|build|both>
import { createReadStream, readFileSync, statSync } from "node:fs";

import { DxfStreamMachine } from "../src/dxfStream";
import { buildSceneStreamed } from "../src/dxfSceneStream";
import { prepareDxfArtifact } from "../src/dxfPrepFile";

const dxf = process.argv[2];
const mode = process.argv[3] ?? "both";
const cacheDir = process.argv[4] ?? "/var/tmp/mtl/cache";

function mem() {
	const st = readFileSync("/proc/self/status", "utf8");
	return +(Number(/VmHWM:\s*(\d+) kB/.exec(st)[1]) / 1024).toFixed(0);
}

async function main() {
	const t0 = performance.now();
	const size = statSync(dxf).size;
	let artifact = null;
	let prepMs = 0;
	if (mode === "prep" || mode === "both") {
		const t = performance.now();
		artifact = await prepareDxfArtifact(dxf, cacheDir, "measure", { force: true });
		prepMs = performance.now() - t;
		console.log(
			JSON.stringify({
				step: "prep",
				ms: Math.round(prepMs),
				moPerS: +((size / 1e6) / (prepMs / 1000)).toFixed(1),
				chars: artifact.meta.chars,
				preparedBytes: artifact.preparedPath ? statSync(artifact.preparedPath).size : 0,
				records: artifact.meta.counters.records,
				verdict: artifact.meta.verdict.ok,
				peakMb: mem(),
			})
		);
	}

	if (mode === "build" || mode === "both") {
		const prepared = artifact ? artifact.preparedPath : `${cacheDir}/measure.prep`;
		const bytes = statSync(prepared).size;
		const blockUse = artifact ? artifact.meta.blockUse : {};
		const t = performance.now();
		async function* text() {
			const stream = createReadStream(prepared, { highWaterMark: 4 << 20 });
			const decoder = new TextDecoder("utf-8");
			for await (const chunk of stream) {
				const piece = decoder.decode(chunk, { stream: true });
				if (piece !== "") yield piece;
			}
			const tail = decoder.decode(new ArrayBuffer(0), { stream: false });
			if (tail !== "") yield tail;
		}
		const scene = await buildSceneStreamed({
			text: text(),
			options: {
				blackWhiteInversion: true,
				colorCorrection: true,
				retainParsedDxf: false,
				sceneOptions: {
					arcTessellationAngle: (10 * Math.PI) / 180,
					minArcTessellationAngle: (10 * Math.PI) / 180,
					tessellationTolerance: 1e-3,
				},
				streamBlockUse: blockUse,
			},
			fontUrls: null,
			totalBytes: bytes,
			progress: () => undefined,
		});
		const buildMs = performance.now() - t;
		console.log(
			JSON.stringify({
				step: "build",
				ms: Math.round(buildMs),
				moPerS: +((bytes / 1e6) / (buildMs / 1000)).toFixed(1),
				batches: scene.batches.length,
				layers: scene.layers.length,
				verticesMo: +(scene.vertices.byteLength / 1e6).toFixed(1),
				indicesMo: +(scene.indices.byteLength / 1e6).toFixed(1),
				bounds: scene.bounds,
				origin: scene.origin,
				peakMb: mem(),
			})
		);
	}

	console.log(JSON.stringify({ step: "total", ms: Math.round(performance.now() - t0), peakMb: mem() }));
}

void DxfStreamMachine;
void main();
