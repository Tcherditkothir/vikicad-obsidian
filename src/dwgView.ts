import { FileSystemAdapter, FileView, Notice, TFile, WorkspaceLeaf } from "obsidian";
import { readFileSync, statSync } from "fs";
import * as THREE from "three";
import { DxfViewer } from "dxf-viewer";
import type VikicadViewerPlugin from "./main";
import {
	ConversionError,
	convertDwgToDxf,
	convertEagleToDxf,
	convertVkdToDxf,
	dxfCacheLogicalId,
	markConversionUnusable,
} from "./cliBridge";
import { validateDxfText, DxfVerdict } from "./dxfValidate";
import { completeDxfEnding, prepareDxfText } from "./dxfText";
import { stripHatchBoundaryRefs } from "./hatchBoundary";
import { collectViewableNeighbors, renderNeighborList } from "./neighbors";
import { needsReorigin, withOriginHint } from "./dxfOrigin";
import { detectRenderProfile, SOFTWARE_HINT } from "./renderMode";
import {
	AUTO_REGEN_COST_BUDGET_MS,
	BASE_ARC_ANGLE_DEG,
	idealArcAngleDeg,
	needsRegen,
	sceneOptionsFor,
} from "./tessellation";

export const VIEW_TYPE_DWG = "vikicad-dwg-view";

/**
 * Budget d'analyse d'un DXF dans son worker.
 *
 * Un fichier pathologique (hachures incohérentes, flux désynchronisé) fait
 * tourner dxf-viewer en boucle : mesuré le 2026-12-07, renderer à 100 % de
 * CPU, CDP muet, Obsidian inutilisable. L'analyse se fait donc HORS du fil du
 * renderer, et un chien de garde la coupe : sans aucun événement de progrès
 * pendant `ANALYSIS_IDLE_MS`, ou au-delà de `ANALYSIS_HARD_MS` en tout, le
 * worker est terminé et la vue refuse le fichier au lieu de figer la fenêtre.
 */
const ANALYSIS_IDLE_MS = 45_000;
const ANALYSIS_HARD_MS = 300_000;
/** Sans worker disponible, au-delà de cette taille on n'analyse pas sur le fil UI. */
const MAX_MAIN_THREAD_BYTES = 8 * 1024 * 1024;
/**
 * Au-delà de cette taille de DXF, la PRÉPARATION du texte (deux passes) coûte
 * plus que ce qu'une fenêtre peut encaisser sans paraître figée : voir le
 * commentaire de `render()`. 96 Mo ≈ 6 s et ~1,5 Go de tas ; le plus gros
 * fichier réellement affiché sans incident mesure 47 Mo (3,3 s jusqu'au canevas).
 */
const MAX_PREPARE_BYTES = 96 * 1024 * 1024;
/** Panneau d'échec borné : un dossier de 911 entrées ne doit rien coûter. */
const NEIGHBOR_LIMIT = 40;
const LOG_HEAD = 2_000;
const LOG_TAIL = 6_000;

/** Issue d'un chargement sous chien de garde. */
type LoadOutcome = "ok" | "timeout" | "no-worker";

interface Bounds {
	minX: number;
	maxX: number;
	minY: number;
	maxY: number;
}

/* bounds/origin/options sont posés par Load() mais absents du index.d.ts partiel. */
function viewerBounds(viewer: DxfViewer): Bounds | null {
	return (viewer as unknown as { bounds: Bounds | null }).bounds ?? null;
}

function viewerOrigin(viewer: DxfViewer): { x: number; y: number } | null {
	return (viewer as unknown as { origin: { x: number; y: number } | null }).origin ?? null;
}

/** Largeur du dessin actuellement visible, en unités du dessin. */
function currentViewWidth(viewer: DxfViewer): number {
	const cam = viewer.GetCamera();
	return (cam.right - cam.left) / cam.zoom;
}


/**
 * DWG/DXF lus NATIVEMENT : dxf-viewer (WebGL, traits fins constants à tout zoom,
 * batching pour gros fichiers). Un .dxf se charge tel quel ; un .dwg passe une
 * seule fois par dwg2dxf (LibreDWG, ~1 s, mis en cache) ; un .vkd sans solide
 * arrive ici par l'aiguillage VkdView et passe par `vikicad-cli export` (DXF) ;
 * un .brd/.sch EAGLE 6+ passe par l'import vikiCAD (aplati par calque, feuilles
 * côte à côte) puis le même export DXF.
 */
export class DwgView extends FileView {
	private plugin: VikicadViewerPlugin;
	private viewer: DxfViewer | null = null;
	private objectUrls: string[] = [];
	private renderToken = 0;
	/** URL blob du script du worker d'analyse (créée une fois, révoquée au déchargement). */
	private workerUrl: string | null = null;
	/** Worker en cours d'analyse (terminé par le chien de garde si besoin). */
	private worker: Worker | null = null;

	constructor(leaf: WorkspaceLeaf, plugin: VikicadViewerPlugin) {
		super(leaf);
		this.plugin = plugin;
	}

	getViewType(): string {
		return VIEW_TYPE_DWG;
	}

	getIcon(): string {
		return "layout-grid";
	}

	async onLoadFile(_file: TFile): Promise<void> {
		this.registerEvent(
			this.app.vault.on("modify", (f) => {
				if (f.path === this.file?.path) void this.render(false);
			})
		);
		await this.render(false);
	}

	async onUnloadFile(): Promise<void> {
		this.teardown();
	}

	async onClose(): Promise<void> {
		this.teardown();
	}

	private teardown(): void {
		this.renderToken++;
		this.worker?.terminate();
		this.worker = null;
		if (this.viewer) {
			this.viewer.Destroy();
			this.viewer = null;
		}
		for (const url of this.objectUrls) URL.revokeObjectURL(url);
		this.objectUrls = [];
		if (this.workerUrl) {
			URL.revokeObjectURL(this.workerUrl);
			this.workerUrl = null;
		}
	}

	private blobUrl(data: ArrayBuffer | string): string {
		const url = URL.createObjectURL(new Blob([data]));
		this.objectUrls.push(url);
		return url;
	}

	private showStatus(message: string, isError: boolean, detail?: string): void {
		const container = this.contentEl;
		container.empty();
		container.addClass("vikicad-view-container");
		const status = container.createDiv({ cls: `vikicad-status${isError ? " vikicad-status-error" : ""}` });
		status.createDiv({ text: message });
		if (detail) status.createEl("pre", { text: detail });
	}

	private async render(force: boolean): Promise<void> {
		this.teardown();
		const token = this.renderToken;
		const file = this.file;
		if (!file) return;

		const adapter = this.app.vault.adapter;
		if (!(adapter instanceof FileSystemAdapter)) {
			this.showStatus("Cette vue nécessite Obsidian sur ordinateur (accès au système de fichiers).", true);
			return;
		}
		const sourceAbsPath = adapter.getFullPath(file.path);
		const ext = file.extension.toLowerCase();
		const isDwg = ext === "dwg";
		const isVkd = ext === "vkd";
		const isEagle = ext === "brd" || ext === "sch" || ext === "lbr";

		let dxfPath = sourceAbsPath;
		if (isEagle) {
			this.showStatus("Conversion EAGLE → DXF via vikiCAD…", false);
			try {
				const result = await convertEagleToDxf(this.plugin.toolPaths(), sourceAbsPath, this.plugin.getCacheDir(), {
					force,
				});
				dxfPath = result.outputPath;
			} catch (e) {
				if (token !== this.renderToken) return;
				const err = e as ConversionError;
				this.showStatus(
					"Échec de la conversion EAGLE → DXF.",
					true,
					`${err.message}\n\n${err.log ?? ""}\n\n` +
						"Seuls les fichiers EAGLE 6+ (XML) sont lisibles. Un .brd/.sch d'EAGLE 5 ou " +
						"moins (binaire), ou un .sch écrit par un autre outil, doit d'abord être " +
						"resauvegardé en XML par EAGLE. Vérifie aussi le chemin de vikicad-cli dans " +
						"les réglages du plugin (VikiCAD Viewer)."
				);
				return;
			}
			if (token !== this.renderToken) return;
		} else if (isVkd) {
			this.showStatus("Conversion VKD → DXF via vikiCAD…", false);
			try {
				const result = await convertVkdToDxf(this.plugin.toolPaths(), sourceAbsPath, this.plugin.getCacheDir(), {
					force,
				});
				dxfPath = result.outputPath;
			} catch (e) {
				if (token !== this.renderToken) return;
				const err = e as ConversionError;
				this.showStatus(
					"Échec de la conversion VKD → DXF.",
					true,
					`${err.message}\n\n${err.log ?? ""}\n\nVérifie le chemin de vikicad-cli dans les réglages du plugin (VikiCAD Viewer).`
				);
				return;
			}
			if (token !== this.renderToken) return;
		} else if (isDwg) {
			this.showStatus("Conversion DWG → DXF (dwg2dxf, une seule fois)…", false);
			try {
				const result = await convertDwgToDxf(this.plugin.toolPaths(), sourceAbsPath, this.plugin.getCacheDir(), {
					force,
				});
				dxfPath = result.outputPath;
			} catch (e) {
				if (token !== this.renderToken) return;
				const err = e as ConversionError;
				const fullLog = `${err.message}\n${err.log ?? ""}`;
				if (err.kind === "unusable") {
					// Les deux convertisseurs ont rendu un code de succès avec un DXF
					// inutilisable : la conversion est enterrée, on nomme la raison.
					this.showConversionUnusable(file, err.message.replace(/^Conversion inutilisable\s*:\s*/, ""));
				} else if (/CRC mismatch|Failed to decode|READ ERROR|Invalid sections/i.test(fullLog)) {
					this.showCorruptedDwg(file, fullLog);
				} else {
					this.showStatus(
						"Échec de la conversion DWG → DXF.",
						true,
						`${err.message}\n\n${err.log ?? ""}\n\nVérifie les chemins de vikicad-cli et dwg2dxf dans les réglages du plugin (VikiCAD Viewer).`
					);
				}
				return;
			}
			if (token !== this.renderToken) return;
		}

		let rawDxf: string;
		let fontData: ArrayBuffer | null = null;
		// Budget de préparation — mesuré, pas deviné. Les deux passes de texte
		// (`prepareDxfText`, `stripHatchBoundaryRefs`) coûtent ~65 ms et ~15 Mo de
		// tas par Mo de DXF : sur le plan de 75 Mo du coffre de Lex, LibreDWG 0.15
		// écrit un DXF de **420 801 629 caractères / 25,8 M d'enregistrements**,
		// dont la préparation prend **27 s et 6,5 Go** (mesuré hors Obsidian). Sur
		// le fil du renderer, cela ne rend pas la fenêtre « lente », cela la fige
		// et la fait tomber en OOM. Au-delà de ce budget, on refuse AVANT de lire :
		// le message est immédiat et la fenêtre reste utilisable.
		const dxfBytes = statSync(dxfPath).size;
		if (dxfBytes > MAX_PREPARE_BYTES) {
			const converted = isDwg || isVkd || isEagle;
			this.showTooLarge(file, dxfBytes, dxfPath, converted ? sourceAbsPath : null, ext);
			return;
		}
		try {
			rawDxf = readFileSync(dxfPath, "utf-8");
			const fontPath = this.plugin.dejaVuFontPath();
			if (fontPath) {
				const buf = readFileSync(fontPath);
				fontData = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
			}
		} catch (e) {
			this.showStatus("Échec de lecture du fichier DXF.", true, String(e));
			return;
		}

		// Contrôle de lisibilité AVANT toute analyse : LibreDWG peut rendre un code
		// de succès en ayant écrit un DXF que dxf-viewer ne peut pas analyser (il
		// boucle alors à 100 % de CPU et gèle Obsidian). Le fichier fautif est
		// retiré du cache au passage, pour ne jamais être resservi.
		const verdict = validateDxfText(rawDxf);
		if (!verdict.ok) {
			if (token !== this.renderToken) return;
			const converted = isDwg || isVkd || isEagle;
			this.showUnusableDxf(file, verdict, dxfPath, converted ? sourceAbsPath : null, ext);
			return;
		}

		// Complément du groupe EOF (LibreDWG ne l'écrit pas), recollage des
		// continuations PUIS purge des références 97/330 des HATCH (l'ordre
		// compte : la purge suppose l'alternance code/valeur).
		const dxfText = stripHatchBoundaryRefs(prepareDxfText(completeDxfEnding(rawDxf)));

		const container = this.contentEl;
		container.empty();
		container.addClass("vikicad-view-container");

		const toolbar = container.createDiv({ cls: "vikicad-toolbar" });
		const fitBtn = toolbar.createEl("button", { text: "⤢ Ajuster" });
		const mode = this.plugin.settings.autoRegenMode;
		const settleMs = Math.round(this.plugin.settings.autoRegenDelaySec * 1000);
		const regenBtn = toolbar.createEl("button", { text: "⟳ Regen" });
		regenBtn.title =
			"Recalcule la finesse des courbes pour le zoom courant (comme REGEN dans AutoCAD)." +
			(mode === "off"
				? " Automatique désactivé dans les préférences du plugin."
				: ` Se déclenche aussi tout seul après ${this.plugin.settings.autoRegenDelaySec} s d'immobilité.`);
		if (isDwg || isVkd || isEagle) {
			const refreshBtn = toolbar.createEl("button", { text: "⟳ Reconvertir" });
			refreshBtn.onclick = () => void this.render(true);
		}

		const profile = detectRenderProfile();
		if (profile.mode === "software") {
			const badge = toolbar.createEl("button", { text: "⚠ rendu logiciel", cls: "vikicad-warn-badge" });
			badge.onclick = () => new Notice(SOFTWARE_HINT, 15000);
		}

		const host = container.createDiv({ cls: "vikicad-dxf-host" });

		const viewer = new DxfViewer(host, {
			autoResize: true,
			clearColor: new THREE.Color("#26262a"),
			antialias: profile.antialias,
			// entités noires AutoCAD invisibles sur fond sombre → inversées
			blackWhiteInversion: true,
			colorCorrection: true,
			retainParsedDxf: false,
			sceneOptions: sceneOptionsFor(BASE_ARC_ANGLE_DEG, profile.curveSubdivision),
		});
		// dxf-viewer impose window.devicePixelRatio dans son constructeur ; en rendu
		// logiciel c'est le facteur dominant (4× les pixels sur écran HiDPI).
		(viewer as unknown as { renderer: THREE.WebGLRenderer }).renderer.setPixelRatio(profile.pixelRatio);
		this.viewer = viewer;

		// Texte gardé en mémoire : un REGEN recharge d'ici, sans relire le disque.
		let dxfBlobUrl = this.blobUrl(dxfText);
		const fontUrls = fontData ? [this.blobUrl(fontData)] : null;

		this.showStatusOverlay(host, "Lecture du DXF…");
		let outcome: LoadOutcome;
		try {
			outcome = await this.loadWithWatchdog(viewer, host, dxfBlobUrl, fontUrls, dxfText.length);
		} catch (e) {
			if (token !== this.renderToken) return;
			this.showStatus("dxf-viewer n'a pas pu lire ce fichier.", true, String(e));
			return;
		}
		if (token !== this.renderToken) {
			return;
		}
		if (outcome !== "ok") {
			this.teardown();
			this.showAbortedAnalysis(file, outcome, dxfText.length);
			return;
		}
		this.clearStatusOverlay(host);

		fitBtn.onclick = () => {
			const b = viewerBounds(viewer);
			const o = viewerOrigin(viewer);
			if (b && o) {
				viewer.FitView(b.minX - o.x, b.maxX - o.x, b.minY - o.y, b.maxY - o.y, 0.1);
				viewer.Render();
			}
		};

		// ---- REGEN : re-tessellation des courbes pour le zoom courant ----
		// Les arcs/cercles/bulges sont tessellés UNE FOIS au chargement avec un angle
		// fixe (10° = 36 segments par cercle) : en zoomant, les courbes redeviennent
		// des polygones, exactement comme dans AutoCAD avant un REGEN.
		const fitWidth = currentViewWidth(viewer);
		let tessellatedAngle = BASE_ARC_ANGLE_DEG;
		let regenRunning = false;
		/** Durée du dernier REGEN : sert à couper l'automatique sur les gros dessins. */
		let lastRegenMs = 0;
		/** Automatique suspendu pour CE dessin parce qu'il coûte trop cher. */
		let autoSuspended = false;

		const regenTo = async (angleDeg: number) => {
			if (regenRunning || token !== this.renderToken) return;
			regenRunning = true;
			const startedAt = performance.now();
			regenBtn.setText("⟳ Regen…");
			this.showStatusOverlay(host, "REGEN — recalcul des courbes…");
			// laisse le navigateur peindre l'indicateur avant de bloquer le fil principal
			await new Promise((r) => window.setTimeout(r, 16));

			const originBefore = viewerOrigin(viewer);
			const cam = viewer.GetCamera();
			const width = currentViewWidth(viewer);
			const worldCenter = {
				x: cam.position.x + (originBefore?.x ?? 0),
				y: cam.position.y + (originBefore?.y ?? 0),
			};
			try {
				// Recentre la précision du float32 sur ce qui est regardé : sans ça, un
				// texte minuscule loin de l'origine se dessine en gros pixels.
				URL.revokeObjectURL(dxfBlobUrl);
				dxfBlobUrl = this.blobUrl(withOriginHint(dxfText, worldCenter.x, worldCenter.y));
				// Load() ignore les options passées en argument : il relit viewer.options.
				(viewer as unknown as { options: Record<string, unknown> }).options.sceneOptions =
					sceneOptionsFor(angleDeg, profile.curveSubdivision);
				const regenOutcome = await this.loadWithWatchdog(
					viewer,
					host,
					dxfBlobUrl,
					fontUrls,
					dxfText.length
				);
				if (regenOutcome !== "ok") {
					this.teardown();
					this.showAbortedAnalysis(file, regenOutcome, dxfText.length);
					return;
				}
				if (token !== this.renderToken) return;
				// Load() recadre sur l'ensemble du dessin : on restaure la vue de l'utilisateur.
				const originAfter = viewerOrigin(viewer);
				viewer.SetView(
					{ x: worldCenter.x - (originAfter?.x ?? 0), y: worldCenter.y - (originAfter?.y ?? 0) },
					width
				);
				viewer.Render();
				tessellatedAngle = angleDeg;
			} catch (e) {
				console.error("VikiCAD Viewer: REGEN a échoué", e);
			} finally {
				lastRegenMs = performance.now() - startedAt;
				regenRunning = false;
				if (mode === "ifFast" && lastRegenMs > AUTO_REGEN_COST_BUDGET_MS && !autoSuspended) {
					autoSuspended = true;
					regenBtn.setText("⟳ Regen •");
					regenBtn.title =
						`REGEN manuel : sur ce dessin il prend ${Math.round(lastRegenMs)} ms, ` +
						"l'automatique s'est donc coupé pour ne pas figer l'interface. " +
						"Réglable dans les préférences du plugin (VikiCAD Viewer).";
				} else if (!autoSuspended) {
					regenBtn.setText("⟳ Regen");
				} else {
					regenBtn.setText("⟳ Regen •");
				}
				this.clearStatusOverlay(host);
			}
		};

		regenBtn.onclick = () => void regenTo(idealArcAngleDeg(currentViewWidth(viewer), fitWidth));

		// Déclenchement automatique : seulement quand la finesse voulue s'écarte
		// nettement de celle en place, et une fois la navigation stabilisée.
		if (mode !== "off") {
			let settleTimer: number | null = null;
			viewer.Subscribe("viewChanged", () => {
				if (settleTimer !== null) window.clearTimeout(settleTimer);
				settleTimer = window.setTimeout(() => {
					if (autoSuspended) return;
					const width = currentViewWidth(viewer);
					const wanted = idealArcAngleDeg(width, fitWidth);
					// Deux motifs indépendants : courbes trop grossières, ou précision
					// float32 qui se dégrade parce qu'on regarde loin de l'origine.
					const cam = viewer.GetCamera();
					const distance = Math.hypot(cam.position.x, cam.position.y);
					if (needsRegen(tessellatedAngle, wanted) || needsReorigin(distance, width)) {
						void regenTo(wanted);
					}
				}, settleMs);
			});
			this.register(() => {
				if (settleTimer !== null) window.clearTimeout(settleTimer);
			});
		}
	}

	/**
	 * Fichier DWG dont le DÉCODAGE échoue (CRC invalide, sections illisibles) :
	 * les deux lecteurs (LibreDWG puis vikiCAD) l'ont refusé, donc le fichier
	 * lui-même est illisible en l'état — typiquement un téléchargement
	 * interrompu, ou un DWG que la version installée de LibreDWG ne sait pas
	 * lire. On le dit en clair, on nomme le remède, et on propose les
	 * équivalents affichables du dossier (liste BORNÉE : 911 entrées mesurées,
	 * le panneau doit rester instantané).
	 */
	private showCorruptedDwg(file: TFile, technicalLog: string): void {
		const container = this.contentEl;
		container.empty();
		container.addClass("vikicad-view-container");

		const panel = container.createDiv({ cls: "vikicad-info-panel" });
		panel.createEl("h3", { text: `${file.name} : DWG illisible` });
		panel.createEl("p", {
			text:
				"Aucun des deux convertisseurs du poste n'a pu produire un DXF lisible depuis ce " +
				"DWG. Ce n'est pas une lenteur : le fichier est illisible en l'état. Signature " +
				`mesurée : ${quoteSignature(technicalLog)}. Remèdes, dans l'ordre : réexporter le ` +
				"dessin en DXF depuis AutoCAD et le poser à côté ; convertir avec un dwg2dxf plus " +
				"récent (LibreDWG ≥ 0.15) ; re-télécharger l'original si le fichier vient du réseau.",
		});

		this.appendNeighbors(panel, file);

		const details = panel.createEl("details");
		details.createEl("summary", { text: "Détail technique des deux tentatives" });
		details.createEl("pre", { text: capLog(technicalLog) });
	}

	/**
	 * Conversion dont le DXF a été jugé inutilisable par le contrôle (les deux
	 * voies ont rendu un code de succès). La raison est déjà enregistrée dans
	 * le cache : la réouverture répondra instantanément le même verdict.
	 */
	private showConversionUnusable(file: TFile, reason: string): void {
		const container = this.contentEl;
		container.empty();
		container.addClass("vikicad-view-container");
		const panel = container.createDiv({ cls: "vikicad-info-panel" });
		// Un verdict « trop volumineux » rejoué depuis le cache doit garder son
		// nom : c'est la même cause, pas une conversion ratée.
		const tooLarge = reason.includes("budget de préparation");
		panel.createEl("h3", {
			text: tooLarge ? `${file.name} : DXF trop volumineux` : `${file.name} : conversion inutilisable`,
		});
		panel.createEl("p", {
			text: tooLarge
				? `Ce dessin donne un DXF hors budget : ${reason}. Ce n'est ni une corruption ni ` +
				  "une lenteur : il n'a pas été analysé, et Obsidian reste utilisable. Remèdes : ouvrir " +
				  "le DWG dans vikiCAD (lecture native, sans DXF) ; ou en exporter une zone à la fois " +
				  "depuis AutoCAD (Save As ▸ DXF, fenêtre réduite)."
				: `Le convertisseur a rendu un code de succès mais son DXF n'est pas lisible : ${reason}. ` +
				  "Ce n'est ni une lenteur ni une corruption du DWG : c'est la conversion qui échoue, et " +
				  "le plugin refuse de la donner au lecteur (elle le ferait boucler).",
		});
		if (!tooLarge) {
			panel.createEl("p", {
				text:
					"Remèdes, dans l'ordre : convertir le DWG avec un dwg2dxf plus récent " +
					"(LibreDWG ≥ 0.15) ; vérifier le chemin de vikiCAD CLI dans les réglages du plugin " +
					"(VikiCAD Viewer) pour que la voie de secours soit disponible ; ou réexporter en DXF " +
					"depuis AutoCAD (DXF 2013 ou plus récent).",
			});
		}
		this.appendNeighbors(panel, file);
	}

	/**
	 * DXF au-delà du budget de préparation (voir MAX_PREPARE_BYTES).
	 *
	 * Ce n'est ni une corruption ni une lenteur : le fichier est probablement
	 * valide, mais la préparation du texte (deux passes sur des dizaines de
	 * millions d'enregistrements) et l'analyse qui suit demandent plus que ce
	 * qu'une fenêtre peut encaisser. On refuse AVANT de lire, on dit le chiffre
	 * mesuré, et — quand le DXF vient d'une conversion — on retire l'artefact du
	 * cache : sur le coffre de Lex (97 % plein, synchronisé), 420 Mo de DXF par
	 * plan n'ont rien à y faire.
	 */
	private showTooLarge(
		file: TFile,
		dxfBytes: number,
		dxfPath: string,
		sourceAbsPath: string | null,
		ext: string
	): void {
		if (sourceAbsPath) {
			markConversionUnusable(
				this.plugin.getCacheDir(),
				dxfCacheLogicalId(sourceAbsPath, ext),
				sourceAbsPath,
				`DXF de ${Math.round(dxfBytes / 1e6)} Mo : au-delà du budget de préparation`
			);
		}

		const container = this.contentEl;
		container.empty();
		container.addClass("vikicad-view-container");
		const panel = container.createDiv({ cls: "vikicad-info-panel" });
		const mb = Math.round(dxfBytes / 1e6);
		const limit = Math.round(MAX_PREPARE_BYTES / 1e6);
		panel.createEl("h3", { text: `${file.name} : DXF trop volumineux` });
		panel.createEl("p", {
			text:
				`Ce dessin donne un DXF de ${mb} Mo, au-delà de ce que le lecteur prépare sans ` +
				`figer la fenêtre (budget ${limit} Mo). Ce n'est ni une corruption ni une lenteur : ` +
				"le fichier n'a pas été analysé, et Obsidian reste utilisable. Le DXF converti a été " +
				"retiré du cache pour ne pas gonfler le coffre.",
		});
		panel.createEl("p", {
			text:
				"Remèdes : ouvrir ce DWG dans vikiCAD (il lit le DWG nativement, sans passer par un " +
				"DXF) ; ou en exporter une zone à la fois depuis AutoCAD (Save As ▸ DXF, fenêtre " +
				"réduite) ; ou poser à côté un DXF déjà allégé.",
		});
		this.appendNeighbors(panel, file);

		const details = panel.createEl("details");
		details.createEl("summary", { text: "Détail technique" });
		details.createEl("pre", {
			text: capLog(
				`DXF : ${dxfPath}\n` +
					`taille : ${dxfBytes} octets (budget ${MAX_PREPARE_BYTES})\n` +
					`mesure : préparation ≈ 65 ms et ≈ 15 Mo de tas par Mo de DXF`
			),
		});
	}

	/**
	 * DXF produit par une conversion et jugé INUTILISABLE par `validateDxfText`
	 * alors que l'outil a rendu un code de succès (cas mesuré : LibreDWG 0.13.3
	 * sur `TEMPLATE COMPLET YVES REV.6.dwg`, hachures au type de courbe 0).
	 * L'entrée de cache est supprimée : la réouverture répondra par ce même
	 * verdict au lieu de resservir un fichier qui fige la fenêtre.
	 */
	private showUnusableDxf(
		file: TFile,
		verdict: DxfVerdict,
		dxfPath: string,
		sourceAbsPath: string | null,
		ext: string
	): void {
		if (sourceAbsPath) {
			markConversionUnusable(
				this.plugin.getCacheDir(),
				dxfCacheLogicalId(sourceAbsPath, ext),
				sourceAbsPath,
				verdict.reason ?? "DXF inutilisable"
			);
		}

		const container = this.contentEl;
		container.empty();
		container.addClass("vikicad-view-container");
		const panel = container.createDiv({ cls: "vikicad-info-panel" });
		// Two different situations, two different sentences: a file placed in the
		// vault as .dxf was never converted by us, so blaming "the converter"
		// would send the reader looking for the wrong culprit.
		const converted = sourceAbsPath !== null;
		panel.createEl("h3", {
			text: converted ? `${file.name} : conversion incomplète` : `${file.name} : DXF illisible`,
		});
		panel.createEl("p", {
			text:
				(converted
					? "Le convertisseur a rendu un code de succès mais écrit un DXF que le lecteur ne peut " +
					  `pas analyser : ${verdict.reason ?? "structure invalide"}. ` +
					  "Le fichier a été retiré du cache pour qu'il ne fige plus la fenêtre. "
					: "Ce fichier DXF ne peut pas être analysé : " +
					  `${verdict.reason ?? "structure invalide"}. ` +
					  "Il n'a pas été donné au lecteur, qui boucle dessus et gèle la fenêtre. ") +
				"Remèdes, dans l'ordre : convertir le DWG source avec un dwg2dxf plus récent " +
				"(LibreDWG ≥ 0.15 ; 0.13.3 écrit des hachures invalides sur certains plans 2004+) ; " +
				"ou réexporter le dessin en DXF depuis AutoCAD (DXF 2013 ou plus récent). " +
				"Le dessin lui-même n'est pas forcément corrompu.",
		});

		this.appendNeighbors(panel, file);

		const details = panel.createEl("details");
		details.createEl("summary", { text: "Détail technique du contrôle" });
		details.createEl("pre", {
			text: capLog(
				`DXF : ${dxfPath}\n` +
					`enregistrements : ${verdict.records}\n` +
					`sections : ${verdict.sections} ouverte(s) / ${verdict.endsecs} fermée(s)\n` +
					`arêtes de hachure invalides : ${verdict.hatchInvalid}\n` +
					`lignes-code non numériques : ${verdict.malformed}\n` +
					`dernier enregistrement : ${verdict.endRecord}`
			),
		});
	}

	/**
	 * Analyse coupée par le chien de garde (ou refusée faute de worker) : on
	 * rend la fenêtre utilisable et on dit précisément ce qui s'est passé.
	 */
	private showAbortedAnalysis(file: TFile, outcome: LoadOutcome, textBytes: number): void {
		const container = this.contentEl;
		container.empty();
		container.addClass("vikicad-view-container");
		const panel = container.createDiv({ cls: "vikicad-info-panel" });
		const mo = (textBytes / 1e6).toFixed(1);
		panel.createEl("h3", { text: `${file.name} : analyse interrompue` });
		panel.createEl("p", {
			text:
				outcome === "no-worker"
					? `Ce DXF pèse ${mo} Mo et le worker d'analyse n'a pas pu démarrer : ` +
						"l'analyse sur le fil principal figerait Obsidian, elle est donc refusée. " +
						"Vérifie que « dxf-worker.js » est présent à côté du main.js du plugin " +
						"(réinstalle le plugin si besoin)."
					: `L'analyse de ce DXF (${mo} Mo) a dépassé le budget de calcul ` +
						`(${Math.round(ANALYSIS_IDLE_MS / 1000)} s sans progrès, ` +
						`${Math.round(ANALYSIS_HARD_MS / 1000)} s au total) et a été coupée : la fenêtre ` +
						"reste utilisable. C'est le signe d'un fichier incohérent (hachures ou courbes " +
						"invalides) ; réexporte-le en DXF depuis AutoCAD, ou reconvertis-le avec un " +
						"dwg2dxf plus récent.",
		});
		this.appendNeighbors(panel, file);
	}

	/** Liste bornée des équivalents affichables + le reste annoncé en clair. */
	private appendNeighbors(panel: HTMLElement, file: TFile): void {
		const neighbors = collectViewableNeighbors(file, NEIGHBOR_LIMIT);
		if (neighbors.total === 0) return;
		panel.createEl("p", { text: "Équivalents affichables dans le même dossier :" });
		renderNeighborList(this.app, panel, neighbors.files);
		if (neighbors.total > neighbors.files.length) {
			panel.createEl("p", {
				text: `… et ${neighbors.total - neighbors.files.length} autre(s) fichier(s) affichable(s) dans le même dossier.`,
				cls: "vikicad-muted",
			});
		}
	}

	/**
	 * Charge le DXF dans un worker d'analyse (parse + tessellation hors du fil
	 * du renderer) sous chien de garde. Voir ANALYSIS_IDLE_MS.
	 */
	private async loadWithWatchdog(
		viewer: DxfViewer,
		host: HTMLElement,
		url: string,
		fonts: string[] | null,
		textBytes: number
	): Promise<LoadOutcome> {
		const makeWorker = this.workerFactory();
		if (!makeWorker && textBytes > MAX_MAIN_THREAD_BYTES) return "no-worker";

		const startedAt = Date.now();
		let lastProgress = startedAt;
		let stopped = false;
		let settleAbort: (() => void) | null = null;

		const stop = () => {
			if (stopped) return;
			stopped = true;
			this.worker?.terminate();
			this.worker = null;
			settleAbort?.();
		};
		const watchdog = window.setInterval(() => {
			const now = Date.now();
			if (now - lastProgress > ANALYSIS_IDLE_MS || now - startedAt > ANALYSIS_HARD_MS) stop();
		}, 1000);

		const aborted = new Promise<LoadOutcome>((resolve) => {
			settleAbort = () => resolve("timeout");
		});
		const progressCbk = (phase: string, size: number, totalSize: number | null) => {
			lastProgress = Date.now();
			const pct = totalSize && totalSize > 0 ? ` ${Math.round((size / totalSize) * 100)} %` : "";
			this.setStatusOverlay(host, `Analyse du DXF — ${phase}${pct}…`);
		};

		try {
			const load = viewer.Load({
				url,
				fonts,
				progressCbk,
				workerFactory: makeWorker
					? () => {
							const w = makeWorker();
							this.worker = w;
							return w;
					  }
					: null,
			});
			const outcome = await Promise.race([load.then((): LoadOutcome => "ok"), aborted]);
			if (outcome === "ok") return "ok";
			// Le worker est terminé : sa requête ne répondra jamais, on n'attend pas.
			load.catch(() => undefined);
			return "timeout";
		} finally {
			window.clearInterval(watchdog);
			this.worker = null;
		}
	}

	/** Fabrique de worker : le script est lu à côté du main.js et servi en blob. */
	private workerFactory(): (() => Worker) | null {
		if (this.workerUrl) return () => new Worker(this.workerUrl as string);
		try {
			const dir = this.plugin.manifest.dir;
			const adapter = this.app.vault.adapter;
			if (!dir || !(adapter instanceof FileSystemAdapter)) return null;
			const code = readFileSync(adapter.getFullPath(`${dir}/dxf-worker.js`), "utf-8");
			this.workerUrl = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
			return () => new Worker(this.workerUrl as string);
		} catch (e) {
			console.error("VikiCAD Viewer : worker d'analyse indisponible (dxf-worker.js)", e);
			return null;
		}
	}

	private showStatusOverlay(host: HTMLElement, text: string): void {
		host.createDiv({ cls: "vikicad-status vikicad-status-overlay", text });
	}

	private setStatusOverlay(host: HTMLElement, text: string): void {
		const existing = host.querySelector(".vikicad-status-overlay");
		if (existing) existing.setText(text);
		else this.showStatusOverlay(host, text);
	}

	private clearStatusOverlay(host: HTMLElement): void {
		host.querySelectorAll(".vikicad-status-overlay").forEach((el) => el.remove());
	}
}

/**
 * Borne un journal technique avant de le peindre : LibreDWG crache des milliers
 * de lignes (37 Ko sur un seul DWG), et un `<pre>` de cette taille n'apprend
 * rien à personne.
 */
function capLog(text: string): string {
	if (text.length <= LOG_HEAD + LOG_TAIL) return text;
	const omitted = text.length - LOG_HEAD - LOG_TAIL;
	return (
		`${text.slice(0, LOG_HEAD)}\n\n… ${omitted} caractère(s) omis ; fin du journal …\n\n` +
		text.slice(text.length - LOG_TAIL)
	);
}

/**
 * Signature lisible d'un échec de conversion : les premières lignes d'erreur du
 * journal, citées telles quelles. Un panneau qui annonce « read_R2004_section_info
 * out of range » pour un fichier dont l'échec est ailleurs mentirait — mesuré sur
 * `TEMPLATE COMPLET YVES REV.6.dwg`, dont dwg2dxf rend un code de succès.
 */
function quoteSignature(technicalLog: string): string {
	const lines = technicalLog
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter((l) => /^(ERROR|Warning|—|Aucune|Conversion inutilisable)/i.test(l) && l.length > 8);
	const picked: string[] = [];
	for (const line of lines) {
		if (picked.some((p) => p === line)) continue;
		picked.push(line);
		if (picked.length === 2) break;
	}
	if (picked.length === 0) return "aucune ligne d'erreur exploitable dans le journal";
	return picked.map((l) => `« ${l.length > 160 ? `${l.slice(0, 157)}…` : l} »`).join(" et ");
}
