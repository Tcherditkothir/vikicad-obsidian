/**
 * L'aiguillage DWG du plugin — une DÉCISION EMPRUNTÉE, pas une seconde copie.
 *
 * vikiCAD porte le seul routeur (`core/io/DwgRoute.cpp`, exposé par
 * `vikicad-cli dwg-route`) : il lit les six octets de signature et dit quel
 * lecteur prend le fichier — le lecteur natif de vikiCAD, la chaîne
 * convertisseurs (libdxfrw puis LibreDWG), ou un refus motivé. Le plugin
 * l'interroge au lieu de tenir sa propre table des versions : deux tables
 * divergent, et l'utilisateur reçoit deux réponses pour un même fichier
 * (docs/LESSONS.md côté vikiCAD).
 *
 * Module volontairement PUR pour la partie décision (analyse de la réponse
 * JSON, étiquette de cache) : testable sous Node sans Obsidian ni processus.
 */

export type DwgReaderKind = "native" | "converter" | "refused" | "unknown";

export interface DwgRouteDecision {
	kind: DwgReaderKind;
	/** « AC1027 (2013) », vide quand la signature est inconnue. */
	label: string;
	/** « AC1027 (2013) -> native reader » (la ligne du routeur). */
	line: string;
	reason: string;
	/** Ce qu'il faut faire quand le routeur refuse (vide sinon). */
	remedy: string;
	/** true quand la décision vient du routeur du produit (le CLI a répondu). */
	fromProduct: boolean;
}

/**
 * Réponse du CLI (`{"ok":true,"result":{reader,label,line,reason,remedy}}`) ->
 * décision. `null` quand la réponse n'est pas celle du routeur : l'appelant la
 * traite comme « routeur injoignable », jamais comme un accord.
 */
export function parseDwgRouteReply(raw: string): DwgRouteDecision | null {
	let doc: unknown;
	try {
		doc = JSON.parse(raw);
	} catch {
		return null;
	}
	if (typeof doc !== "object" || doc === null) return null;
	const root = doc as { ok?: unknown; result?: unknown };
	if (root.ok !== true) return null;
	const res = root.result;
	if (typeof res !== "object" || res === null) return null;
	const r = res as Record<string, unknown>;

	const reader = typeof r.reader === "string" ? r.reader : "";
	const kind: DwgReaderKind =
		reader === "native" || reader === "converter" || reader === "refused" ? reader : "unknown";
	if (kind === "unknown") return null;

	return {
		kind,
		label: typeof r.label === "string" ? r.label : typeof r.version === "string" ? r.version : "",
		line: typeof r.line === "string" ? r.line : "",
		reason: typeof r.reason === "string" ? r.reason : "",
		remedy: typeof r.remedy === "string" ? r.remedy : "",
		fromProduct: true,
	};
}

/**
 * Le routeur n'a pas répondu (CLI absent, chemin faux, réponse illisible). Ce
 * n'est pas une décision : c'est une dégradation, et elle est nommée pour que
 * le journal et le panneau d'erreur puissent la distinguer d'un refus du
 * produit.
 */
export function routeurInjoignable(why: string): DwgRouteDecision {
	return {
		kind: "unknown",
		label: "",
		line: "routeur vikiCAD injoignable",
		reason: why,
		remedy: "",
		fromProduct: false,
	};
}

/**
 * L'ordre des voies qu'une décision implique, et la première est celle qui
 * fabrique le plus fidèlement le DXF d'AFFICHAGE.
 *
 * Mesuré (docs/DWG_NATIF.md côté vikiCAD, DEVLOG du plugin 2026-12-07) : les
 * deux voies ne rendent pas le même dessin. dwg2dxf écrit un DXF complet —
 * blocs expansés (2,4 Go sur les plans de 496/545 Mo, 8,4 M entités de blocs),
 * tables de styles de cote intactes — là où le lecteur natif de vikiCAD
 * COMPTE les entités possédées par un bloc sans les instancier (politique de
 * palier P2) et où son export DXF écrase les styles de cote (constat de Lex :
 * cotes 35× trop grandes sur `Domaine_Bichonnerie_BelleMaison.dwg`). Pour
 * AFFICHER, dwg2dxf reste donc prioritaire *quand il est configuré* ; le
 * lecteur natif est la voie qui rend le plugin indépendant de LibreDWG.
 *
 * Le routeur du produit, lui, décide de ce qui est LISIBLE : un refus
 * (`refused`) arrête tout, et c'est ce que le plugin ne recalcule jamais.
 */
export function dwgAttemptOrder(
	decision: DwgRouteDecision,
	dwg2dxfConfigured: boolean
): Array<"vikicad" | "dwg2dxf"> {
	if (!dwg2dxfConfigured) return ["vikicad"];
	// Routeur injoignable : le produit d'abord (c'est lui qui porte le lecteur
	// natif), le convertisseur en secours — jamais l'inverse d'un aveugle.
	if (decision.kind === "unknown") return ["vikicad", "dwg2dxf"];
	return ["dwg2dxf", "vikicad"];
}

/**
 * Étiquette de cache d'une conversion DWG : le PRODUCTEUR de la première voie
 * tentée. Une entrée fabriquée par l'ancienne voie (clé = chemin seul, avant
 * ce chantier) n'est jamais relue, et un changement de réglage (dwg2dxf
 * configuré ou non) change la clé — donc l'artefact est refait au lieu d'être
 * servi avec les défauts de l'autre producteur.
 */
export function dwgCacheTag(
	decision: DwgRouteDecision,
	dwg2dxfConfigured: boolean
): string {
	if (decision.kind === "unknown" && !dwg2dxfConfigured) return "unrouted";
	return dwg2dxfConfigured ? "dwg2dxf" : "vikicad";
}

/** Identité logique d'une conversion DWG dans le cache. */
export function dwgCacheLogicalId(
	decision: DwgRouteDecision,
	sourcePath: string,
	dwg2dxfConfigured: boolean
): string {
	return `dwg:${dwgCacheTag(decision, dwg2dxfConfigured)}:${sourcePath}`;
}
