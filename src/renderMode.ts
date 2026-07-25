/**
 * Détection du mode de rendu WebGL réellement en vigueur.
 *
 * Obsidian se lance parfois avec `--disable-gpu` (c'est le cas sur Vivi depuis le
 * contournement NVIDIA) : WebGL bascule alors sur SwiftShader, un rastériseur
 * LOGICIEL.
 *
 * Mesuré sur `Ligne de temps.dwg` (19 340 entités), 60 images en rendu logiciel :
 *   antialias ON,  pleine résolution : 520 ms/image
 *   antialias OFF, pleine résolution : 142 ms/image   ← retenu
 *   antialias OFF, résolution 1×     :  95 ms/image
 * Couper l'antialiasing rapporte donc l'essentiel du gain ; rogner la résolution
 * ne gagnait que 47 ms de plus et rendait le texte illisible sur écran HiDPI
 * (rapporté par Lex le 2026-07-24). La résolution reste donc toujours native.
 */

export type RenderMode = "hardware" | "software";

export interface RenderProfile {
	mode: RenderMode;
	rendererName: string;
	/** Multi-échantillonnage : ruineux en logiciel, quasi gratuit sur GPU. */
	antialias: boolean;
	/** Toujours la résolution native (plafonnée) : y toucher rend le texte illisible. */
	pixelRatio: number;
	/** Segments par courbe de glyphe (2 = texte facetté au zoom, 8 = lisse). */
	curveSubdivision: number;
}

const SOFTWARE_MARKERS = ["swiftshader", "llvmpipe", "softpipe", "software"];

/** Interroge un contexte WebGL jetable pour connaître le rastériseur réel. */
export function detectRenderProfile(): RenderProfile {
	let rendererName = "inconnu";
	try {
		const canvas = document.createElement("canvas");
		const gl = (canvas.getContext("webgl2") ?? canvas.getContext("webgl")) as WebGLRenderingContext | null;
		if (gl) {
			const dbg = gl.getExtension("WEBGL_debug_renderer_info");
			rendererName = String(dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
			gl.getExtension("WEBGL_lose_context")?.loseContext();
		}
	} catch {
		// contexte indisponible : on reste sur le profil prudent ci-dessous
	}

	const lower = rendererName.toLowerCase();
	const isSoftware = rendererName === "inconnu" || SOFTWARE_MARKERS.some((m) => lower.includes(m));

	const pixelRatio = Math.min(window.devicePixelRatio || 1, 2);

	return isSoftware
		? { mode: "software", rendererName, antialias: false, pixelRatio, curveSubdivision: 2 }
		: { mode: "hardware", rendererName, antialias: true, pixelRatio, curveSubdivision: 8 };
}

/** Message d'explication affiché quand le rendu est logiciel (avec le remède). */
export const SOFTWARE_HINT =
	"Rendu logiciel : Obsidian est lancé avec --disable-gpu, donc le dessin est " +
	"rastérisé par le processeur. Le plugin allège la charge sans toucher à la " +
	"netteté (antialiasing désactivé, résolution native conservée). Pour retrouver " +
	"la pleine fluidité, retirer --disable-gpu de la ligne Exec= dans " +
	"/usr/share/applications/obsidian.desktop, puis relancer Obsidian.";
