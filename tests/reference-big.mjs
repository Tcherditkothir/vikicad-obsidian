// Calcule l'empreinte de RÉFÉRENCE du texte préparé pour le DXF géant, avec
// les fonctions livrées (prepareDxfText d'un bloc) : ~6,5 Go de tas, d'où le
// processus dédié. Le résultat est épinglé dans tests/fixtures/.
// usage : node --max-old-space-size=16000 tests/reference-big.mjs <dxf> <sortie.json>
import { createHash } from "node:crypto";
import fs from "node:fs";

import { completeDxfEnding, prepareDxfText } from "./.build/dxfText.mjs";
import { stripHatchBoundaryRefs } from "./.build/hatchBoundary.mjs";

const [path, out] = process.argv.slice(2);
const t0 = performance.now();
const raw = fs.readFileSync(path, "utf8");
const text = stripHatchBoundaryRefs(prepareDxfText(completeDxfEnding(raw))).replace(/\s+$/, "");
const sha256 = createHash("sha256").update(text).digest("hex");
const result = {
	file: path,
	bytes: fs.statSync(path).size,
	rawChars: raw.length,
	chars: text.length,
	sha256,
	seconds: +((performance.now() - t0) / 1000).toFixed(2),
	peakMb: +(Number(/VmHWM:\s*(\d+) kB/.exec(fs.readFileSync("/proc/self/status", "utf8"))[1]) / 1024).toFixed(0),
};
fs.mkdirSync(new URL("./fixtures/", import.meta.url), { recursive: true });
fs.writeFileSync(out, JSON.stringify(result, null, 1) + "\n");
console.log(JSON.stringify(result));
