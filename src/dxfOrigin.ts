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
 * l'aspect « gros pixels » signalé par Lex.
 *
 * Jusqu'au 2026-12-07, le remède consistait à INSÉRER une LINE dégénérée en tête
 * de la section ENTITIES (`withOriginHint`), donc à réécrire le texte du DXF.
 * L'analyse en flux pose désormais l'origine directement (`streamOrigin`, voir
 * DwfView.loadStreamed et dxfSceneStream) : même effet, sans réécrire 369 Mo de
 * texte ni en garder une copie. Ce module ne garde donc que le SEUIL qui décide
 * quand recentrer.
 */

/**
 * Au-delà de ce rapport distance-à-l'origine / largeur-de-vue, le pas du float32
 * dépasse une fraction de pixel et la géométrie se met à « craquelurer ».
 * Seuil théorique ≈ 0,3 × 2²⁴ / largeurCanvas ≈ 3400 ; on garde une marge.
 */
const MAX_DISTANCE_OVER_VIEW_WIDTH = 1500;

/** Vrai si la scène doit être recentrée pour rester nette à ce zoom. */
export function needsReorigin(distanceFromOrigin: number, viewWidth: number): boolean {
	if (!(viewWidth > 0)) return false;
	return distanceFromOrigin / viewWidth > MAX_DISTANCE_OVER_VIEW_WIDTH;
}
