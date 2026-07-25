/**
 * Recentrage de la précision de la scène (le volet « précision » du REGEN).
 *
 * dxf-viewer range tous les sommets dans des `Float32Array`, en les rendant
 * locaux à une origine — mais cette origine est simplement LE PREMIER SOMMET
 * rencontré dans le fichier. Sur un plan dont les coordonnées montent à 200 000,
 * la géométrie située à l'autre bout se retrouve à ~200 000 de l'origine, où le
 * pas du float32 vaut déjà 0,012 unité.
 *
 * Mesuré sur `Ligne de temps.dwg` : le texte du cartouche est haut de 0,015 unité
 * et posé à X ≈ 14 450, où le pas vaut 0,00086 — soit 5,7 % de la hauteur d'une
 * lettre. Il ne reste qu'une quinzaine de niveaux pour dessiner le glyphe, d'où
 * l'aspect « gros pixels » signalé par Lex. Démontré avec un fichier de test
 * contenant DEUX FOIS le même texte, à (0,0) et à (14448, 145) : le premier est
 * parfaitement net, le second illisible.
 *
 * Remède : comme l'origine est le premier sommet lu, il suffit d'insérer une
 * entité technique à l'endroit regardé, en TÊTE de la section ENTITIES. La scène
 * se recentre alors là et la précision redevient excellente.
 *
 * L'entité choisie est une LINE DÉGÉNÉRÉE (deux extrémités confondues) : elle
 * fournit le sommet qui fixe l'origine mais ne produit aucun fragment à l'écran,
 * donc rien à masquer. Un POINT aurait laissé un point visible au centre de la
 * vue, et le masquer via ShowLayer aurait exigé d'injecter aussi un enregistrement
 * dans la table LAYER (dxf-viewer ne liste que les calques de cette table) —
 * tandis qu'un calque « frozen » ferait purement sauter l'entité, donc perdrait
 * l'origine. Vérifié à l'écran : origine déplacée, texte net, zéro pixel parasite.
 */

/** Calque porté par l'entité technique (repère de débogage, pas de rôle visuel). */
export const ORIGIN_HINT_LAYER = "__VIKICAD_ORIGIN__";

/**
 * Au-delà de ce rapport distance-à-l'origine / largeur-de-vue, le pas du float32
 * dépasse une fraction de pixel et la géométrie se met à « craqueler ».
 * Seuil théorique ≈ 0,3 × 2²⁴ / largeurCanvas ≈ 3400 ; on garde une marge.
 */
const MAX_DISTANCE_OVER_VIEW_WIDTH = 1500;

/** Vrai si la scène doit être recentrée pour rester nette à ce zoom. */
export function needsReorigin(distanceFromOrigin: number, viewWidth: number): boolean {
	if (!(viewWidth > 0)) return false;
	return distanceFromOrigin / viewWidth > MAX_DISTANCE_OVER_VIEW_WIDTH;
}

/** Repère l'en-tête de la section ENTITIES (paires code/valeur, séparateurs \n). */
const ENTITIES_HEADER = /^[ \t]*2[ \t]*\r?\nENTITIES[ \t]*\r?\n/m;

/**
 * Insère une LINE dégénérée à (x, y) juste après l'en-tête ENTITIES, pour que
 * dxf-viewer y place l'origine de la scène. Retourne le texte inchangé si la
 * section est introuvable (on préfère un rendu imprécis à un DXF corrompu).
 */
export function withOriginHint(dxfText: string, x: number, y: number): string {
	const m = ENTITIES_HEADER.exec(dxfText);
	if (!m) return dxfText;
	const insertAt = m.index + m[0].length;
	const sx = String(x);
	const sy = String(y);
	const entity = [
		"  0", "LINE",
		"  8", ORIGIN_HINT_LAYER,
		" 10", sx, " 20", sy, " 30", "0.0",
		" 11", sx, " 21", sy, " 31", "0.0",
		"",
	].join("\n");
	return dxfText.slice(0, insertAt) + entity + dxfText.slice(insertAt);
}

/** Vrai si le texte porte déjà notre entité d'origine (pour éviter de l'empiler). */
export function hasOriginHint(dxfText: string): boolean {
	return dxfText.includes(ORIGIN_HINT_LAYER);
}
