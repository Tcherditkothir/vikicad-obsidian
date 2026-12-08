/**
 * Le budget de lecture d'un DXF dans la fenêtre, partagé par la conversion
 * (qui refuse de préparer un DXF hors budget) et la vue (qui refuse de
 * l'analyser). Deux copies de ce seuil divergeraient : la conversion
 * préparerait des gigaoctets que la vue jetterait aussitôt.
 *
 * Mesuré le 2026-12-07 : le DXF du plan de 75 Mo pèse 421 Mo et s'affiche ;
 * ceux des plans de 496/545 Mo pèsent 2,4/2,7 Go, et la préparation du texte
 * coûterait plus que ce qu'une fenêtre peut encaisser — le refus est nommé,
 * jamais un gel.
 */
export const MAX_STREAM_BYTES = 2 * 1024 ** 3;

/** Le message de refus, une seule fois (conversion et vue le citent). */
export function overBudgetMessage(bytes: number): string {
	const mo = Math.round(bytes / 1e6);
	const limit = Math.round(MAX_STREAM_BYTES / 1e9);
	return `DXF de ${mo} Mo, au-delà du budget de flux de ${limit} Go : il ne sera ni préparé ni analysé`;
}
