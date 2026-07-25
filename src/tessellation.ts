/**
 * Finesse de tessellation des courbes (le « REGEN » d'AutoCAD).
 *
 * dxf-viewer transforme arcs, cercles, bulges et ellipses en segments UNE SEULE
 * FOIS au chargement, avec un angle fixe de 10° (36 segments par cercle). En
 * zoomant, ces segments deviennent visibles : les courbes redeviennent des
 * polygones. Recalculer la scène avec un angle plus fin restaure des courbes
 * lisses — c'est exactement ce que fait REGEN dans AutoCAD.
 *
 * Module pur (aucune dépendance Obsidian ni DOM) pour être vérifiable seul.
 */

/** Angle de tessellation au chargement : le défaut de dxf-viewer. */
export const BASE_ARC_ANGLE_DEG = 10;
/**
 * Plancher : 1° = 360 segments par cercle.
 *
 * Descendre plus bas est non seulement inutile (segments sous le pixel) mais
 * NUISIBLE : vérifié à l'écran, à très fort zoom les sommets se mettent à
 * s'aligner sur le quantum du float32 (les coordonnées sont stockées en
 * Float32Array), et une tessellation ultra-fine transforme cette quantification
 * en marches d'escalier bien visibles. À 1° les segments restent plus longs que
 * le quantum, donc la courbe reste propre.
 */
export const MIN_ARC_ANGLE_DEG = 1;
/** Écart de finesse à partir duquel un REGEN automatique se justifie. */
export const AUTO_REGEN_RATIO = 4;
/**
 * Au-delà de ce coût, le mode « seulement si rapide » cesse de relancer le REGEN
 * tout seul : le recalcul bloque le fil principal, donc mieux vaut laisser la main
 * au bouton que de figer l'interface à chaque zoom.
 */
export const AUTO_REGEN_COST_BUDGET_MS = 450;

/**
 * Finesse voulue pour le zoom courant.
 *
 * La flèche d'un arc (écart entre la corde et l'arc) vaut environ r·θ²/8 : elle
 * varie comme le CARRÉ de l'angle. Pour garder la même erreur en pixels quand on
 * zoome d'un facteur Z, il faut donc diviser l'angle par √Z — d'où la racine.
 * Zoomer 100× demande un angle 10× plus fin.
 */
export function idealArcAngleDeg(viewWidth: number, fitWidth: number): number {
	if (!(viewWidth > 0) || !(fitWidth > 0)) return BASE_ARC_ANGLE_DEG;
	const wanted = BASE_ARC_ANGLE_DEG * Math.sqrt(viewWidth / fitWidth);
	return Math.min(BASE_ARC_ANGLE_DEG, Math.max(MIN_ARC_ANGLE_DEG, wanted));
}

/** Vrai si l'écart entre finesse en place et finesse voulue mérite un REGEN. */
export function needsRegen(tessellatedAngleDeg: number, wantedAngleDeg: number): boolean {
	if (!(wantedAngleDeg > 0)) return false;
	const ratio = tessellatedAngleDeg / wantedAngleDeg;
	return ratio >= AUTO_REGEN_RATIO || ratio <= 1 / AUTO_REGEN_RATIO;
}

/** Options de scène dxf-viewer pour une finesse donnée. */
export function sceneOptionsFor(arcAngleDeg: number, curveSubdivision: number) {
	return {
		arcTessellationAngle: (arcAngleDeg * Math.PI) / 180,
		minArcTessellationSubdivisions: 8,
		// Object.assign écrase textOptions en entier : fallbackChar doit être redonné,
		// sinon les glyphes manquants n'ont plus de caractère de remplacement.
		textOptions: { curveSubdivision, fallbackChar: "�?" },
	};
}
