// Vérifie l'équivalence préparation en flux vs référence sur un lot de fichiers.
// usage : node tests/.build/prep-check.mjs <fichier…>
import fs from "node:fs";

import { installHatchBoundaryFix } from "../src/hatchBoundary";
import { DxfStreamMachine } from "../src/dxfStream";
import { completeDxfEnding, prepareDxfText } from "../src/dxfText";
import { stripHatchBoundaryRefs } from "../src/hatchBoundary";
import { validateDxfText } from "../src/dxfValidate";

installHatchBoundaryFix();

const trim = (t) => t.replace(/\s+$/, "");

for (const file of process.argv.slice(2)) {
	const raw = fs.readFileSync(file, "utf8");
	const expected = trim(stripHatchBoundaryRefs(prepareDxfText(completeDxfEnding(raw))));
	const m = new DxfStreamMachine();
	let got = "";
	for (let pos = 0; pos < raw.length; pos += 4 << 20) got += m.push(raw.slice(pos, (pos + (4 << 20))));
	got = trim(got + m.flush());
	const verdict = validateDxfText(raw);
	const c = m.countersSnapshot();
	const ok = got === expected;
	let firstDiff = -1;
	if (!ok) {
		const n = Math.min(got.length, expected.length);
		for (let i = 0; i < n; i++) if (got[i] !== expected[i]) { firstDiff = i; break; }
	}
	console.log(JSON.stringify({
		file: file.split("/").pop(),
		ok,
		chars: [expected.length, got.length],
		firstDiff,
		context: firstDiff >= 0 ? { expected: expected.slice(Math.max(0, firstDiff - 60), firstDiff + 60), got: got.slice(Math.max(0, firstDiff - 60), firstDiff + 60) } : undefined,
		counters: [verdict.records, c.records, verdict.endRecord, c.endRecord, verdict.hatchInvalid, c.hatchInvalid],
	}));
}
