// L'aiguillage DWG du plugin : la décision est EMPRUNTÉE à vikiCAD
// (`vikicad-cli dwg-route`), jamais recalculée ici. Ces cas fixent le contrat
// entre la réponse JSON du produit et le comportement du plugin — cache,
// ordre des voies, refus — sans Obsidian ni processus.
import assert from "node:assert/strict";
import test from "node:test";

import {
	dwgAttemptOrder,
	dwgCacheLogicalId,
	dwgCacheTag,
	parseDwgRouteReply,
	routeurInjoignable,
} from "./.build/dwgRoute.mjs";

const reply = (result) => JSON.stringify({ ok: true, result });

test("a native route is read from the product's reply", () => {
	const d = parseDwgRouteReply(
		reply({
			version: "AC1027",
			generation: "2013",
			label: "AC1027 (2013)",
			reader: "native",
			native: true,
			reason: "decoded by the in-tree reader",
			line: "AC1027 (2013) -> native reader",
			path: "/x/y.dwg",
		})
	);
	assert.ok(d);
	assert.equal(d.kind, "native");
	assert.equal(d.label, "AC1027 (2013)");
	assert.equal(d.fromProduct, true);
	assert.equal(d.line, "AC1027 (2013) -> native reader");
	// Sans dwg2dxf configuré, le lecteur natif de vikiCAD est la seule voie — et
	// elle suffit : c'est la dépendance obligatoire à LibreDWG qui disparaît.
	assert.deepEqual(dwgAttemptOrder(d, false), ["vikicad"]);
	// Avec dwg2dxf configuré, il reste PRIORITAIRE pour l'affichage : il expanse
	// les blocs et garde les styles de cote (fidélité mesurée, cf. dwgRoute.ts).
	assert.deepEqual(dwgAttemptOrder(d, true), ["dwg2dxf", "vikicad"]);
});

test("a converter route puts dwg2dxf first", () => {
	const d = parseDwgRouteReply(
		reply({ version: "AC1018", label: "AC1018 (2004)", reader: "converter", line: "…" })
	);
	assert.ok(d);
	assert.equal(d.kind, "converter");
	assert.deepEqual(dwgAttemptOrder(d, true), ["dwg2dxf", "vikicad"]);
	assert.deepEqual(dwgAttemptOrder(d, false), ["vikicad"]);
});

test("a refusal carries its cause and remedy and forbids both paths", () => {
	const d = parseDwgRouteReply(
		reply({
			version: "AC1014",
			reader: "refused",
			reason: "this file does not start with a DWG signature",
			remedy: "if the drawing is really a DXF, open it as .dxf",
		})
	);
	assert.ok(d);
	assert.equal(d.kind, "refused");
	assert.match(d.reason, /DWG signature/);
	assert.match(d.remedy, /\.dxf/);
});

test("anything that is not the product's verdict is 'unreachable', not a yes", () => {
	for (const raw of [
		"",
		"not json",
		'{"ok":false,"error":{"code":"E_ARGS"}}',
		'{"ok":true,"result":{}}',
		'{"ok":true,"result":{"reader":"guessed"}}',
		'{"ok":true}',
	]) {
		assert.equal(parseDwgRouteReply(raw), null, `raw=${raw}`);
	}
	const unknown = routeurInjoignable("vikicad-cli introuvable");
	assert.equal(unknown.kind, "unknown");
	assert.equal(unknown.fromProduct, false);
	// Routeur injoignable : le produit reste la première tentative, le
	// convertisseur le secours — jamais l'inverse.
	assert.deepEqual(dwgAttemptOrder(unknown, true), ["vikicad", "dwg2dxf"]);
	assert.deepEqual(dwgAttemptOrder(unknown, false), ["vikicad"]);
});

test("the cache is namespaced by producer, so old entries are never reused", () => {
	const native = parseDwgRouteReply(reply({ reader: "native", label: "AC1027 (2013)" }));
	const unknown = routeurInjoignable("no cli");
	const path = "/vault/plan.dwg";

	// Le producteur de la première voie tentée : changer le réglage dwg2dxf
	// change la clé, donc refait l'artefact avec les bons défauts.
	assert.equal(dwgCacheTag(native, true), "dwg2dxf");
	assert.equal(dwgCacheTag(native, false), "vikicad");
	assert.equal(dwgCacheTag(unknown, false), "unrouted");

	const ids = new Set([
		dwgCacheLogicalId(native, path, true),
		dwgCacheLogicalId(native, path, false),
		dwgCacheLogicalId(unknown, path, false),
		// L'ANCIENNE voie : la clé était le chemin seul.
		path,
	]);
	assert.equal(ids.size, 4, "chaque producteur a sa propre identité de cache");
	assert.match(dwgCacheLogicalId(native, path, false), /^dwg:vikicad:/);
});
