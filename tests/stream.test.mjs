// Équivalence de la préparation en flux avec les fonctions livrées, sur des
// fichiers réels et sur des cas limites construits. Aucun affaiblissement : la
// référence est le code qui tourne aujourd'hui (prepareDxfText, strip,
// completeDxfEnding, validateDxfText).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { DxfStreamMachine } from "./.build/dxfStream.mjs";
import { completeDxfEnding, prepareDxfText } from "./.build/dxfText.mjs";
import { validateDxfText } from "./.build/dxfValidate.mjs";
import { stripHatchBoundaryRefs } from "./.build/hatchBoundary.mjs";

const CORPUS = "/mnt/ssd120/ConceptsVariables/Concepts Variables/11-TPlants/DATA/exemples/Autocad_donnees/base de donnee/Fond de plan MTL";

/** Référence : ce que fait le plugin aujourd'hui, d'un bloc. */
function reference(raw) {
	return stripHatchBoundaryRefs(prepareDxfText(completeDxfEnding(raw)));
}

/** Rognage des blancs finaux : c'est l'écrivain de l'artefact qui le fait. */
function trimEnd(text) {
	return text.replace(/\s+$/, "");
}

/** Fait passer un texte dans la machine par tranches de `size` caractères. */
function stream(raw, size) {
	const machine = new DxfStreamMachine();
	let out = "";
	for (let pos = 0; pos < raw.length; pos += size) {
		out += machine.push(raw.slice(pos, pos + size));
	}
	out += machine.flush();
	return { text: trimEnd(out), counters: machine.countersSnapshot(), blockUse: machine.blockUse };
}

function check(raw, label, sizes = [7, 64, 4096, 1 << 20]) {
	const expected = reference(raw);
	const verdict = validateDxfText(raw);
	for (const size of sizes) {
		const got = stream(raw, size);
		assert.equal(got.text, expected, `${label} : texte préparé différent (tranche ${size})`);
		const c = got.counters;
		assert.equal(c.records, verdict.records, `${label} : records (tranche ${size})`);
		assert.equal(c.malformed, verdict.malformed, `${label} : malformed`);
		assert.equal(c.sections, verdict.sections, `${label} : sections`);
		assert.equal(c.endsecs, verdict.endsecs, `${label} : endsecs`);
		assert.equal(c.entitiesSections, verdict.entitiesSections, `${label} : entitiesSections`);
		assert.equal(c.hatchInvalid, verdict.hatchInvalid, `${label} : hatchInvalid`);
		assert.equal(c.endRecord, verdict.endRecord, `${label} : endRecord`);
	}
	return expected;
}

/* ------------------------------------------------------------------ */
/* Cas limites construits                                              */
/* ------------------------------------------------------------------ */

const L = (...lines) => lines.join("\n") + "\n";

test("cas limite : fichier minimal terminé par ENDSEC, sans EOF", () => {
	const raw = L(
		"  0",
		"SECTION",
		"  2",
		"ENTITIES",
		"  0",
		"LINE",
		"  8",
		"0",
		" 10",
		"0.0",
		" 20",
		"0.0",
		" 11",
		"1.0",
		" 21",
		"1.0",
		"  0",
		"ENDSEC"
	);
	const out = check(raw, "minimal");
	assert.ok(out.endsWith("0\nEOF"), "le groupe 0/EOF doit être complété");
});

test("cas limite : CRLF", () => {
	const raw = L(
		"  0",
		"SECTION",
		"  2",
		"ENTITIES",
		"  0",
		"LINE",
		"  8",
		"0",
		"  0",
		"ENDSEC",
		"  0",
		"EOF"
	).replace(/\n/g, "\r\n");
	const out = check(raw, "CRLF");
	assert.ok(!out.includes("\r"), "aucun « \\r » ne doit survivre");
});

test("cas limite : valeur coupée par dwg2dxf (ligne non numérique)", () => {
	const raw = L(
		"  0",
		"SECTION",
		"  2",
		"ENTITIES",
		"  0",
		"TEXT",
		"  8",
		"0",
		"  1",
		"un texte tres long coupe",
		"par le writer",
		"  0",
		"ENDSEC",
		"  0",
		"EOF"
	);
	const out = check(raw, "valeur coupée");
	assert.ok(out.includes("un texte tres long coupe par le writer"), out);
});

test("cas limite : tabulations d'un TEXT et d'un MTEXT", () => {
	const raw = L(
		"  0",
		"SECTION",
		"  2",
		"ENTITIES",
		"  0",
		"TEXT",
		"  8",
		"0",
		"  1",
		"a\tb\tc",
		"  0",
		"MTEXT",
		"  8",
		"0",
		"  3",
		"x\tP",
		"  1",
		"\ty",
		"  0",
		"ENDSEC",
		"  0",
		"EOF"
	);
	const out = check(raw, "tabulations");
	assert.ok(!out.includes("\t"), "aucune tabulation ne doit survivre");
});

test("cas limite : casse des styles de cotation (DIMSTYLE puis DIMENSION)", () => {
	const raw = L(
		"  0",
		"SECTION",
		"  2",
		"TABLES",
		"  0",
		"TABLE",
		"  2",
		"DIMSTYLE",
		"  0",
		"DIMSTYLE",
		"  2",
		"Standard",
		"  0",
		"ENDTAB",
		"  0",
		"ENDSEC",
		"  0",
		"SECTION",
		"  2",
		"ENTITIES",
		"  0",
		"DIMENSION",
		"  8",
		"0",
		"  3",
		"STANDARD",
		"  0",
		"ENDSEC",
		"  0",
		"EOF"
	);
	const out = check(raw, "casse DIMSTYLE");
	assert.ok(out.includes("Standard"), out);
});

test("cas limite : HATCH — références 97/330 purgées, chemins conservés", () => {
	const raw = L(
		"  0",
		"SECTION",
		"  2",
		"ENTITIES",
		"  0",
		"HATCH",
		"  8",
		"0",
		" 91",
		"1",
		" 92",
		"0",
		" 93",
		"1",
		" 72",
		"1",
		" 10",
		"0.0",
		" 20",
		"0.0",
		" 11",
		"1.0",
		" 21",
		"0.0",
		" 97",
		"1",
		"330",
		"1F",
		" 92",
		"2",
		" 93",
		"2",
		" 72",
		"1",
		" 10",
		"0.0",
		" 20",
		"0.0",
		" 10",
		"1.0",
		" 20",
		"1.0",
		"  0",
		"ENDSEC",
		"  0",
		"EOF"
	);
	const out = check(raw, "HATCH 97/330");
	assert.ok(!/^\s*97$/m.test(out), "le code 97 doit être purgé");
	assert.ok(!/^\s*330$/m.test(out), "le code 330 qui suit doit être purgé");
	assert.ok(out.includes(" 91"), "le reste de la hachure doit survivre");
});

test("cas limite : lignes vides intercalées et fichiers vides", () => {
	const raw = "  0\n\nSECTION\n  2\n\nENTITIES\n\n  0\nENDSEC\n  0\nEOF\n";
	check(raw, "lignes vides");
	// Un fichier vide reçoit le groupe 0/EOF, comme le faisait completeDxfEnding ;
	// c'est le contrôle de lisibilité qui le refuse ensuite (0 enregistrement).
	check("", "fichier vide");
});

/* ------------------------------------------------------------------ */
/* Fichiers réels du corpus                                            */
/* ------------------------------------------------------------------ */

const realFiles = (() => {
	const out = [];
	try {
		const names = fs.readdirSync(CORPUS).filter((n) => n.toLowerCase().endsWith(".dxf"));
		// les trois plus petits + le plus gros pour couvrir les deux extrêmes
		const sized = names
			.map((n) => ({ n, p: path.join(CORPUS, n), s: fs.statSync(path.join(CORPUS, n)).size }))
			.sort((a, b) => a.s - b.s);
		if (sized.length > 0) out.push(sized[0], sized[1], sized[2]);
		if (sized.length > 3) out.push(sized[sized.length - 1]);
	} catch (e) {
		void e;
	}
	return out.filter(Boolean);
})();

test("corpus réel : préparation identique et verdict identique", { skip: realFiles.length === 0 && "corpus absent" }, () => {
	for (const f of realFiles) {
		const raw = fs.readFileSync(f.p, "utf8");
		check(raw, f.n, [4096, 1 << 20]);
	}
});

test("plan de 75 Mo : le flux rend exactement l'empreinte de référence", { skip: !fs.existsSync("/var/tmp/mtl/montreal.dxf") && "DXF de mesure absent" }, () => {
	// La référence (prepareDxfText d'un bloc) demande 6,5 Go : elle a été
	// calculée une fois dans un processus dédié (tests/reference-big.mjs) et son
	// empreinte est épinglée ici. Le test vérifie le flux, pas la référence.
	const raw = fs.readFileSync("/var/tmp/mtl/montreal.dxf", "utf8");
	const got = stream(raw, 4 << 20);
	assert.equal(got.counters.records, 25_844_626, "records mesurés le 2026-12-07");
	const verdict = validateDxfText(raw);
	assert.equal(got.counters.records, verdict.records);
	assert.equal(got.counters.endRecord, verdict.endRecord);
	assert.equal(got.counters.entitiesSections, 1);
	const pin = JSON.parse(fs.readFileSync("tests/fixtures/montreal-prep.json", "utf8"));
	const hash = createHash("sha256").update(got.text).digest("hex");
	assert.equal(got.text.length, pin.chars, "longueur du texte préparé");
	assert.equal(hash, pin.sha256, "empreinte du texte préparé");
	void os;
});
