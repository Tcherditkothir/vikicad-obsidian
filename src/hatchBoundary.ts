/**
 * Ré-enchaînement des frontières de HATCH (arêtes en vrac).
 *
 * Une frontière DXF de type « liste d'arêtes » est une SOUPE : ni l'ordre ni
 * l'orientation des arêtes ne sont garantis (AutoCAD ré-enchaîne à la
 * lecture — il écrit d'ailleurs le MÊME contour dans deux ordres différents
 * pour deux hachures jumelles, vu sur Pyramide.dwg, bloc w2b, poignées
 * 53AA/541D). dxf-viewer 1.0.48 concatène les arêtes telles quelles
 * (_GetHatchBoundaryLoops → AddPoints) : à la première arête inversée, le
 * polygone zigzague en travers de la région, s'auto-intersecte, et le
 * remplissage par parité inonde des « nœuds papillon » — les grands
 * triangles bleus qui masquaient le plan du 2e étage.
 *
 * Correctif : tesseller chaque arête SÉPARÉMENT (mêmes routines que
 * dxf-viewer, via la scène), puis enchaîner les séquences de points par
 * leurs extrémités en RENVERSANT celles qui se présentent à l'envers. Le
 * renversement au niveau des points est toujours juste — aucune sémantique
 * d'angle à réinterpréter (les arcs horaires stockent des angles en miroir
 * −θ…). Une boucle déjà bien enchaînée ressort STRICTEMENT inchangée :
 * chaque arête suit la précédente, l'algorithme ne fait que la suivre.
 *
 * Installé par monkey-patch sur DxfScene (chargée sans worker par le
 * plugin, donc le prototype patché est bien celui qui décompose). Si un
 * workerFactory est un jour activé, le patch devra aussi être installé
 * DANS le worker.
 */

import { Vector2 } from "three";
// Import interne assumé : dépendance épinglée (dxf-viewer 1.0.48), même
// instance de module que celle du DxfViewer bundlé.
import { DxfScene } from "dxf-viewer/src/DxfScene.js";

export interface Pt {
	x: number;
	y: number;
}

/**
 * Purge des références d'associativité (97/330) des frontières de HATCH,
 * au niveau du TEXTE (même famille de remède que prepareDxfText, appliqué
 * APRÈS lui — le recollage garantit l'alternance code/valeur).
 *
 * Le parseur de dxf-viewer a un second défaut : ParseEdge avale le code 97
 * (« nombre de références sources ») qui clôt chaque boucle, si bien que
 * ParseBoundaryLoop tombe ensuite sur un 330 orphelin, rend null, et TOUTES
 * les boucles suivantes de la hachure sont perdues. Sur Pyramide.dwg, la
 * boucle intérieure (« outermost ») des hachures w2b disparaissait : la
 * parité n'avait plus que la boucle externe et remplissait bien trop. Ces
 * références ne servent qu'à l'associativité AutoCAD — aucune valeur pour
 * un rendu ; les retirer rend les boucles au parseur sans rien changer
 * d'autre. (Le 97 des arêtes splines — nombre de points d'ajustement — est
 * ignoré par ParseEdge de toute façon ; les points 11/21 qui suivent ne
 * sont pas des 330 et restent en place.)
 */
export function stripHatchBoundaryRefs(dxfText: string, chunkChars = 1 << 20): string {
	const parts: string[] = [];
	let buf = "";
	let firstLine = true;
	const emit = (line: string) => {
		if (!firstLine) buf += "\n";
		firstLine = false;
		buf += line;
		if (buf.length >= chunkChars) {
			parts.push(buf);
			buf = "";
		}
	};

	let inHatch = false;
	let dropping330 = false;
	/** Code lu dont la valeur n'est pas encore arrivée (une tranche peut couper là). */
	let pendingCode: string | null = null;

	const handleRaw = (rawLine: string) => {
		const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
		if (pendingCode === null) {
			pendingCode = line;
			return;
		}
		const rawCode = pendingCode;
		const code = rawCode.trim();
		const value = line;
		pendingCode = null;
		if (code === "0") {
			inHatch = value.trim() === "HATCH";
			dropping330 = false;
		}
		if (inHatch) {
			if (code === "97") {
				dropping330 = true;
				return;
			}
			if (code === "330" && dropping330) return;
			dropping330 = false;
		}
		emit(rawCode);
		emit(value);
	};

	let pos = 0;
	const n = dxfText.length;
	while (pos < n) {
		let end = Math.min(pos + chunkChars, n);
		if (end < n) {
			// La tranche doit finir sur une ligne ENTIÈRE, sinon la fin de ligne
			// serait traitée comme une ligne à elle seule (décalage de parité) :
			// on avance jusqu'au prochain saut, jamais en arrière.
			const nl = dxfText.indexOf("\n", end);
			end = nl === -1 ? n : nl + 1;
		}
		const chunk = dxfText.slice(pos, end);
		pos = end;
		let start = 0;
		while (start < chunk.length) {
			const nl = chunk.indexOf("\n", start);
			if (nl === -1) {
				handleRaw(chunk.slice(start));
				start = chunk.length;
			} else {
				handleRaw(chunk.slice(start, nl));
				start = nl + 1;
			}
		}
	}
	// Ligne orpheline finale (nombre impair de lignes) : rendue telle quelle.
	if (pendingCode !== null) emit(pendingCode);
	parts.push(buf);
	return parts.join("");
}


/** Tolérance d'appariement des extrémités, relative à l'étendue du contour. */
export function chainTolerance(seqs: Pt[][]): number {
	let minX = Infinity,
		minY = Infinity,
		maxX = -Infinity,
		maxY = -Infinity;
	for (const s of seqs) {
		for (const p of s) {
			if (p.x < minX) minX = p.x;
			if (p.y < minY) minY = p.y;
			if (p.x > maxX) maxX = p.x;
			if (p.y > maxY) maxY = p.y;
		}
	}
	if (!isFinite(minX)) return 1e-9;
	const diag = Math.hypot(maxX - minX, maxY - minY);
	return Math.max(diag * 1e-6, 1e-9);
}

function near(a: Pt, b: Pt, tol: number): boolean {
	return Math.abs(a.x - b.x) <= tol && Math.abs(a.y - b.y) <= tol;
}

/**
 * Enchaîne des séquences de points en un seul contour, par CIRCUIT EULÉRIEN
 * (Hierholzer) sur le graphe des extrémités. Un glouton « prochaine arête
 * qui touche » ne suffit pas : ces frontières contiennent des PONTS (le
 * contour sort vers un îlot par un passage et en revient), donc des
 * jonctions à plus de deux arêtes où le glouton prend la mauvaise branche
 * et se retrouve coincé. Le parcours eulérien consomme chaque arête une
 * fois, renversée au besoin, et traverse les ponts dans les deux sens —
 * exactement ce que le traceur d'AutoCAD reconstruit.
 *
 * Une boucle déjà bien enchaînée ressort identique (chaque nœud y est de
 * degré 2 : le circuit n'a qu'un chemin possible). Les arêtes de
 * composantes non atteintes (données réellement brisées) sont ajoutées
 * telles quelles à la fin — le comportement d'avant le correctif.
 */
export function chainSequences(seqs: Pt[][], tol: number): Pt[] {
	const cleaned = seqs.filter((s) => s.length >= 2);
	if (cleaned.length === 0) return seqs.flat();

	// Nœuds = extrémités regroupées à la tolérance près.
	const nodes: Pt[] = [];
	const nodeOf = (p: Pt): number => {
		for (let i = 0; i < nodes.length; i++) {
			if (near(nodes[i], p, tol)) return i;
		}
		nodes.push(p);
		return nodes.length - 1;
	};

	interface Half {
		seq: number;
		to: number;
		forward: boolean;
	}
	const adj: Half[][] = [];
	const seqUsed: boolean[] = new Array(cleaned.length).fill(false);
	const addHalf = (from: number, half: Half) => {
		(adj[from] ??= []).push(half);
	};
	cleaned.forEach((s, i) => {
		const a = nodeOf(s[0]);
		const b = nodeOf(s[s.length - 1]);
		addHalf(a, { seq: i, to: b, forward: true });
		addHalf(b, { seq: i, to: a, forward: false });
	});

	// Départ : un nœud de degré impair s'il y en a (chemin eulérien d'une
	// frontière non fermée), sinon le début de la première arête.
	let start = nodeOf(cleaned[0][0]);
	for (let i = 0; i < nodes.length; i++) {
		if (((adj[i] ?? []).length & 1) === 1) {
			start = i;
			break;
		}
	}

	// Hierholzer itératif ; le circuit sort en ordre inverse de dépilement.
	const stack: Array<{ node: number; viaSeq: number; viaForward: boolean }> = [
		{ node: start, viaSeq: -1, viaForward: true },
	];
	const circuit: Array<{ seq: number; forward: boolean }> = [];
	while (stack.length > 0) {
		const top = stack[stack.length - 1];
		const half = (adj[top.node] ?? []).find((h) => !seqUsed[h.seq]);
		if (half) {
			seqUsed[half.seq] = true;
			stack.push({ node: half.to, viaSeq: half.seq, viaForward: half.forward });
		} else {
			stack.pop();
			if (top.viaSeq >= 0) {
				circuit.push({ seq: top.viaSeq, forward: top.viaForward });
			}
		}
	}
	circuit.reverse();

	const chain: Pt[] = [];
	const append = (pts: Pt[]) => {
		let from = 0;
		if (chain.length > 0 && near(chain[chain.length - 1], pts[0], tol)) {
			from = 1; // point de jonction déjà posé
		}
		for (let i = from; i < pts.length; i++) chain.push(pts[i]);
	};
	for (const step of circuit) {
		const s = cleaned[step.seq];
		append(step.forward ? s : s.slice().reverse());
	}
	// Composantes jamais atteintes : à la suite, comme avant le correctif.
	cleaned.forEach((s, i) => {
		if (!seqUsed[i]) append(s);
	});
	return chain;
}

/**
 * Une arête de frontière → sa séquence de points. Cas recopiés de
 * _GetHatchBoundaryLoops (dxf-viewer 1.0.48) : la tessellation elle-même
 * reste celle de la bibliothèque (_GenerateArcVertices, _InterpolateSpline).
 */
const SPLINE_SUBDIVISION = 4; // même constante que DxfScene.js

/** Les deux routines internes de DxfScene que le correctif réutilise. */
interface SceneInternals {
	_GenerateArcVertices(args: {
		vertices: Pt[];
		center: Pt;
		radius: number;
		startAngle: number;
		endAngle: number;
		yRadius?: number;
		ccwAngleDir: number;
	}): void;
	_InterpolateSpline(
		t: number,
		degree: number | undefined,
		controlPoints: number[][],
		knots: number[] | undefined
	): [number, number];
}

interface EdgeIn {
	type: number;
	start: Pt;
	end: Pt;
	radius: number;
	startAngle: number;
	endAngle: number;
	isCcw: number;
	controlPoints?: Pt[];
	knotValues?: number[];
	degreeOfSplineCurve?: number;
}

function tessellateEdge(scene: SceneInternals, edge: EdgeIn): Pt[] {
	const vertices: Pt[] = [];
	switch (edge.type) {
		case 1: /* segment */
			vertices.push(
				{ x: edge.start.x, y: edge.start.y },
				{ x: edge.end.x, y: edge.end.y }
			);
			break;
		case 2: /* arc de cercle (start = centre) */
			scene._GenerateArcVertices({
				vertices,
				center: edge.start,
				radius: edge.radius,
				startAngle: edge.startAngle,
				endAngle: edge.endAngle,
				ccwAngleDir: edge.isCcw,
			});
			break;
		case 3: {
			/* arc d'ellipse (start = centre, end = bout du grand axe) */
			const center = edge.start;
			const majorAxisEndPoint = edge.end;
			const xR = Math.sqrt(
				majorAxisEndPoint.x * majorAxisEndPoint.x +
					majorAxisEndPoint.y * majorAxisEndPoint.y
			);
			const yR = xR * edge.radius; // radius = rapport des axes
			const rotation = Math.atan2(majorAxisEndPoint.y, majorAxisEndPoint.x);
			scene._GenerateArcVertices({
				vertices,
				center,
				radius: xR,
				startAngle: edge.startAngle,
				endAngle: edge.endAngle,
				yRadius: yR,
				ccwAngleDir: edge.isCcw,
			});
			if (rotation !== 0) {
				const cos = Math.cos(rotation);
				const sin = Math.sin(rotation);
				for (const v of vertices) {
					const tx = v.x - center.x;
					const ty = v.y - center.y;
					v.x = tx * cos - ty * sin + center.x;
					v.y = tx * sin + ty * cos + center.y;
				}
			}
			break;
		}
		case 4: {
			/* spline */
			const controlPoints = (edge.controlPoints ?? []).map((p) => [p.x, p.y]);
			const subdivisions = controlPoints.length * SPLINE_SUBDIVISION;
			const step = 1 / subdivisions;
			for (let i = 0; i <= subdivisions; i++) {
				const pt = scene._InterpolateSpline(
					i * step,
					edge.degreeOfSplineCurve,
					controlPoints,
					edge.knotValues
				);
				vertices.push({ x: pt[0], y: pt[1] });
			}
			break;
		}
		default:
			console.warn("Unhandled hatch boundary loop edge type: " + edge.type);
	}
	return vertices;
}

interface LoopIn {
	type: number;
	isExternal: boolean;
	isOutermost: boolean;
	edges?: EdgeIn[];
}

interface HatchEntityIn {
	boundaryLoops?: LoopIn[];
}

interface LoopOut {
	vertices: Vector2[];
	isExternal: boolean;
	isOutermost: boolean;
}

type GetLoopsFn = (this: unknown, entity: HatchEntityIn) => LoopOut[];

let installed = false;

/** Remplace _GetHatchBoundaryLoops par la version qui ré-enchaîne. */
export function installHatchBoundaryFix(): void {
	if (installed) return;
	installed = true;
	const proto = DxfScene.prototype as unknown as {
		_GetHatchBoundaryLoops: GetLoopsFn;
	};
	const orig = proto._GetHatchBoundaryLoops;
	proto._GetHatchBoundaryLoops = function (entity: HatchEntityIn): LoopOut[] {
		if (!entity?.boundaryLoops) return orig.call(this, entity);
		const result: LoopOut[] = [];
		for (const loop of entity.boundaryLoops) {
			if ((loop.type & 2) !== 0 || !loop.edges || loop.edges.length === 0) {
				// Boucle polyligne : déjà ordonnée, le code d'origine fait foi.
				result.push(...orig.call(this, { boundaryLoops: [loop] }));
				continue;
			}
			const seqs: Pt[][] = [];
			for (const edge of loop.edges) {
				const seq = tessellateEdge(this as unknown as SceneInternals, edge);
				if (seq.length > 0) seqs.push(seq);
			}
			// GARDE-BARRIÈRE : si chaque arête part bien de la fin de la
			// précédente, la boucle est saine — le code d'origine fait foi,
			// À L'IDENTIQUE (aucun risque de re-parcours différent aux
			// jonctions multiples). On ne reconstruit que ce qui est cassé.
			const tol = chainTolerance(seqs);
			let ordered = true;
			for (let i = 1; i < seqs.length && ordered; i++) {
				ordered = near(seqs[i - 1][seqs[i - 1].length - 1], seqs[i][0], tol);
			}
			if (ordered) {
				result.push(...orig.call(this, { boundaryLoops: [loop] }));
				continue;
			}
			const chained = chainSequences(seqs, tol);
			const vertices = chained.map((p) => new Vector2(p.x, p.y));
			// Même épilogue que l'original : point de fermeture dédoublé, puis
			// les boucles dégénérées (≤ 2 sommets) sont ignorées.
			if (vertices.length > 2) {
				const firstV = vertices[0];
				const lastV = vertices[vertices.length - 1];
				if (lastV.x === firstV.x && lastV.y === firstV.y) {
					vertices.length = vertices.length - 1;
				}
			}
			if (vertices.length > 2) {
				result.push({
					vertices,
					isExternal: loop.isExternal,
					isOutermost: loop.isOutermost,
				});
			}
		}
		return result;
	};
}
