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

/** Compteurs du contrôle de lisibilité : ce que `validateDxfText` mesure. */
export interface DxfCounters {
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

/**
 * Verdict rendu à partir des seuls compteurs. Une seule source de vérité pour
 * les phrases de refus : `validateDxfText` (fichiers courts, tests du corpus) et
 * la machine en flux `DxfStreamMachine` (fichiers de plusieurs centaines de Mo)
 * doivent refuser exactement les mêmes fichiers avec exactement les mêmes mots.
 */
export function verdictFromCounters(c: DxfCounters): DxfVerdict {
	const endOk = c.endRecord === "0/ENDSEC" || c.endRecord === "0/EOF";
	const balanced = c.sections > 0 && c.sections === c.endsecs;

	let reason: string | null = null;
	if (c.records === 0) reason = "fichier DXF vide";
	else if (c.hatchInvalid > 0)
		reason =
			`${c.hatchInvalid} arête(s) de hachure à type de courbe invalide (groupe 72 hors 1..4) : ` +
			"LibreDWG a écrit une hachure inutilisable et dxf-viewer boucle dessus";
	else if (c.entitiesSections === 0)
		reason =
			"aucune section ENTITIES : LibreDWG range ses entités dans BLOCKS, " +
			"dxf-viewer n'a donc rien à afficher";
	else if (!endOk) reason = `le fichier ne se termine pas sur « 0/ENDSEC » (dernier : ${c.endRecord || "rien"})`;
	else if (!balanced) reason = `sections déséquilibrées : ${c.sections} ouverte(s), ${c.endsecs} fermée(s)`;

	return {
		ok: reason === null,
		reason,
		records: c.records,
		malformed: c.malformed,
		sections: c.sections,
		endsecs: c.endsecs,
		entitiesSections: c.entitiesSections,
		hatchInvalid: c.hatchInvalid,
		endRecord: c.endRecord,
	};
}

/**
 * Machine à compteurs du contrôle, alimentée ligne par ligne. Utilisée par la
 * lecture en flux (elle voit défiler les mêmes lignes brutes que
 * `validateDxfText` verrait d'un bloc).
 */
export class DxfCounterMachine {
	records = 0;
	malformed = 0;
	sections = 0;
	endsecs = 0;
	entitiesSections = 0;
	hatchInvalid = 0;
	endRecord = "";
	private expectCode = true;
	private code = "";
	/** Enregistrement courant (valeur d'un code 0), en majuscules. */
	private record = "";
	/** Le groupe précédent était 0/SECTION : le prochain 2/… est un nom de section. */
	private afterSection = false;
	/** Nature du chemin de hachure en cours : "" | "edge" | "polyline". */
	private pathKind = "";

	/**
	 * Alimente avec toutes les lignes complètes de `text[from, to)`.
	 * `to` doit tomber sur un début de ligne (fin de flux comprise).
	 */
	feedRange(text: string, from: number, to: number): void {
		let pos = from;
		while (pos < to) {
			const nl = text.indexOf("\n", pos);
			if (nl === -1 || nl >= to) {
				this.feed(text.slice(pos, to));
				return;
			}
			this.feed(text.slice(pos, nl));
			pos = nl + 1;
		}
	}

	/** Alimente avec une ligne BRUTE (sans son saut de ligne ; « \r » final toléré). */
	feed(rawLine: string): void {
		let line = rawLine;
		if (line.endsWith("\r")) line = line.slice(0, -1);
		const v = line.trim();

		if (this.expectCode) {
			if (v === "") return;
			if (/^-?\d+$/.test(v)) {
				this.code = v;
				this.expectCode = false;
			} else {
				this.malformed++; // valeur coupée : reste en attente d'un code
			}
			return;
		}

		this.records++;
		if (this.code === "0") {
			this.record = v.toUpperCase();
			this.endRecord = "0/" + v;
			this.afterSection = this.record === "SECTION";
			if (this.record === "SECTION") this.sections++;
			else if (this.record === "ENDSEC") this.endsecs++;
			this.pathKind = "";
		} else {
			this.endRecord = this.code + "/" + v;
			if (this.afterSection && this.code === "2") {
				if (v.toUpperCase() === "ENTITIES") this.entitiesSections++;
				this.afterSection = false;
			}
			if (this.record === "HATCH") {
				if (this.code === "92") this.pathKind = (Number(v) & 2) !== 0 ? "polyline" : "edge";
				else if (this.code === "72" && this.pathKind === "edge" && EDGE_CURVE_TYPES[v] !== true)
					this.hatchInvalid++;
			}
		}
		this.expectCode = true;
	}

	/**
	 * Fin de flux. `endedWithNewline` reproduit le dernier tour de boucle de
	 * `validateDxfText` : un fichier qui finit sur un saut de ligne juste après
	 * une valeur compte une paire de plus (valeur vide) — c'est ce qui fait
	 * apparaître `records` = 25 844 626 sur le DXF du plan de 75 Mo.
	 */
	end(endedWithNewline: boolean): DxfCounters {
		if (endedWithNewline && !this.expectCode) {
			this.records++;
			this.endRecord = `${this.code}/`;
			this.expectCode = true;
		}
		return {
			records: this.records,
			malformed: this.malformed,
			sections: this.sections,
			endsecs: this.endsecs,
			entitiesSections: this.entitiesSections,
			hatchInvalid: this.hatchInvalid,
			endRecord: this.endRecord,
		};
	}
}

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

	return verdictFromCounters({
		records,
		malformed,
		sections,
		endsecs,
		entitiesSections,
		hatchInvalid,
		endRecord,
	});
}
