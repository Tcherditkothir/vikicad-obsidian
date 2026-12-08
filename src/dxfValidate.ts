/**
 * Contrôle de lisibilité d'un texte DXF AVANT de le donner à dxf-viewer.
 *
 * Pourquoi : LibreDWG (dwg2dxf) peut sortir **code 0** en ayant écrit un DXF
 * inutilisable. Mesuré le 2026-12-07 sur `TEMPLATE COMPLET YVES REV.6.dwg` :
 * rc=0, 30 526 172 o, 770 hachures dont **22 arêtes de type de courbe 0**
 * (groupe 72 hors 1..4 — LibreDWG les signale lui-même par
 * `ERROR: Invalid HATCH.curve_type 0` sur stderr). dxf-viewer 1.0.48 part
 * alors à 100 % de CPU dans le fil du renderer : CDP ne répond plus,
 * Obsidian est gelé (mesuré, cache empoisonné `c57d13f64d541aee.dxf`). Le
 * fichier est donc refusé ici, avec la raison nommée, plutôt que confié au
 * parseur.
 *
 * Le module est PUR (aucune dépendance Node) : testable sous Node et
 * utilisable tel quel dans le worker d'analyse.
 *
 * Ce qui est vérifié (une seule passe, ~190 ms sur 30 Mo) :
 * 1. le dernier enregistrement est `0/ENDSEC` ou `0/EOF` (LibreDWG n'écrit
 *    jamais `EOF`, AutoCAD oui : les deux formes sont acceptées) — une
 *    écriture interrompue en plein milieu se voit là ;
 * 2. autant de `ENDSEC` que de `SECTION` (aucune section laissée ouverte) ;
 * 3. aucun chemin de hachure « liste d'arêtes » avec un type de courbe hors
 *    1..4 — c'est la corruption qui fait tourner dxf-viewer en boucle. Les
 *    chemins POLYLIGNE sont exemptés : leur groupe 72 est un drapeau de
 *    congé (0/1 légitime), pas un type d'arête.
 *
 * Le nombre de lignes-code non numériques (`malformed`) est compté mais NE
 * refuse PAS : dwg2dxf coupe les valeurs longues à 254 octets en insérant un
 * saut de ligne brut (voir `prepareDxfText`, qui les recolle), donc un DXF
 * issu de LibreDWG en contient toujours — le refuser rejetterait des dessins
 * sains.
 */

export interface DxfVerdict {
	ok: boolean;
	/** Ce qui empêche la lecture, en clair (null quand ok). */
	reason: string | null;
	/** Nombre de paires code/valeur lues. */
	records: number;
	/** Lignes-code non numériques (valeur coupée par dwg2dxf : informatif). */
	malformed: number;
	sections: number;
	endsecs: number;
	/** Sections ENTITIES rencontrées (0 = dxf-viewer n'a aucune entité à rendre). */
	entitiesSections: number;
	/** Arêtes de hachure à type de courbe invalide (hors 1..4). */
	hatchInvalid: number;
	/** Dernier enregistrement, sous la forme « code/valeur ». */
	endRecord: string;
}

const EDGE_CURVE_TYPES: { [k: string]: true } = { "1": true, "2": true, "3": true, "4": true };

/** Parcourt le texte par lignes sans matérialiser un tableau de millions d'entrées. */
export function validateDxfText(text: string): DxfVerdict {
	let records = 0;
	let malformed = 0;
	let sections = 0;
	let endsecs = 0;
	let entitiesSections = 0;
	let hatchInvalid = 0;
	let endRecord = "";
	let expectCode = true;
	let code = "";
	/** Enregistrement courant (valeur d'un code 0), en majuscules. */
	let record = "";
	/** Le groupe précédent était 0/SECTION : le prochain 2/… est un nom de section. */
	let afterSection = false;
	/** Nature du chemin de hachure en cours : "" | "edge" | "polyline". */
	let pathKind = "";

	let pos = 0;
	const n = text.length;
	while (pos <= n) {
		let nl = text.indexOf("\n", pos);
		if (nl === -1) nl = n;
		let line = text.slice(pos, nl);
		if (line.endsWith("\r")) line = line.slice(0, -1);
		pos = nl + 1;
		const v = line.trim();

		if (expectCode) {
			if (v === "") {
				// ligne vide : ignorée (fin de fichier, ou blanc entre paires)
			} else if (/^-?\d+$/.test(v)) {
				code = v;
				expectCode = false;
			} else {
				malformed++; // valeur coupée : reste en attente d'un code
			}
			if (pos > n) break;
			continue;
		}

		records++;
		if (code === "0") {
			record = v.toUpperCase();
			endRecord = "0/" + v;
			afterSection = record === "SECTION";
			if (record === "SECTION") sections++;
			else if (record === "ENDSEC") endsecs++;
			pathKind = "";
		} else {
			endRecord = code + "/" + v;
			if (afterSection && code === "2") {
				if (v.toUpperCase() === "ENTITIES") entitiesSections++;
				afterSection = false;
			}
			if (record === "HATCH") {
				if (code === "92") pathKind = (Number(v) & 2) !== 0 ? "polyline" : "edge";
				else if (code === "72" && pathKind === "edge" && EDGE_CURVE_TYPES[v] !== true) hatchInvalid++;
			}
		}
		expectCode = true;
		if (pos > n) break;
	}

	const endOk = endRecord === "0/ENDSEC" || endRecord === "0/EOF";
	const balanced = sections > 0 && sections === endsecs;

	let reason: string | null = null;
	if (records === 0) reason = "fichier DXF vide";
	else if (hatchInvalid > 0)
		reason =
			`${hatchInvalid} arête(s) de hachure à type de courbe invalide (groupe 72 hors 1..4) : ` +
			"LibreDWG a écrit une hachure inutilisable et dxf-viewer boucle dessus";
	else if (entitiesSections === 0)
		reason =
			"aucune section ENTITIES : LibreDWG range ses entités dans BLOCKS, " +
			"dxf-viewer n'a donc rien à afficher";
	else if (!endOk) reason = `le fichier ne se termine pas sur « 0/ENDSEC » (dernier : ${endRecord || "rien"})`;
	else if (!balanced) reason = `sections déséquilibrées : ${sections} ouverte(s), ${endsecs} fermée(s)`;

	return {
		ok: reason === null,
		reason,
		records,
		malformed,
		sections,
		endsecs,
		entitiesSections,
		hatchInvalid,
		endRecord,
	};
}
