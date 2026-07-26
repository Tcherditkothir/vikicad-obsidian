import { FileSystemAdapter, FileView, Notice, TFile, WorkspaceLeaf } from "obsidian";
import { readFileSync } from "fs";
import * as THREE from "three";
import { DxfViewer } from "dxf-viewer";
import type VikicadViewerPlugin from "./main";
import { ConversionError, convertDwgToDxf, convertEagleToDxf, convertVkdToDxf } from "./cliBridge";
import { prepareDxfText } from "./dxfText";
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
		if (this.viewer) {
			this.viewer.Destroy();
			this.viewer = null;
		}
		for (const url of this.objectUrls) URL.revokeObjectURL(url);
		this.objectUrls = [];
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
				if (/CRC mismatch|Failed to decode|READ ERROR|Invalid sections/i.test(fullLog)) {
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

		let dxfText: string;
		let fontData: ArrayBuffer | null = null;
		try {
			// Recollage des continuations PUIS purge des références 97/330 des
			// HATCH (l'ordre compte : la purge suppose l'alternance code/valeur).
			dxfText = stripHatchBoundaryRefs(prepareDxfText(readFileSync(dxfPath, "utf-8")));
			const fontPath = this.plugin.dejaVuFontPath();
			if (fontPath) {
				const buf = readFileSync(fontPath);
				fontData = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
			}
		} catch (e) {
			this.showStatus("Échec de lecture du fichier DXF.", true, String(e));
			return;
		}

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
		try {
			await viewer.Load({ url: dxfBlobUrl, fonts: fontUrls, workerFactory: null });
		} catch (e) {
			if (token !== this.renderToken) return;
			this.showStatus("dxf-viewer n'a pas pu lire ce fichier.", true, String(e));
			return;
		}
		if (token !== this.renderToken) {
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
				await viewer.Load({ url: dxfBlobUrl, fonts: fontUrls, workerFactory: null });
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
	 * Fichier DWG dont le DÉCODAGE échoue (CRC invalide, sections tronquées) :
	 * les deux lecteurs (vikiCAD puis LibreDWG) l'ont refusé, donc le fichier
	 * lui-même est endommagé — typiquement un téléchargement interrompu.
	 * On le dit en clair et on propose les équivalents affichables du dossier.
	 */
	private showCorruptedDwg(file: TFile, technicalLog: string): void {
		const container = this.contentEl;
		container.empty();
		container.addClass("vikicad-view-container");

		const panel = container.createDiv({ cls: "vikicad-info-panel" });
		panel.createEl("h3", { text: `${file.name} : fichier corrompu` });
		panel.createEl("p", {
			text:
				"Ce DWG est endommagé à la source (somme de contrôle invalide, sections tronquées) — " +
				"probablement un téléchargement interrompu. Aucun lecteur ne peut l'ouvrir ; " +
				"les deux moteurs du plugin (vikiCAD puis LibreDWG) l'ont refusé. " +
				"Re-télécharger l'original est la seule vraie réparation.",
		});

		const neighbors = collectViewableNeighbors(file);
		if (neighbors.length > 0) {
			panel.createEl("p", { text: "Équivalents affichables dans le même dossier :" });
			renderNeighborList(this.app, panel, neighbors);
		}

		const details = panel.createEl("details");
		details.createEl("summary", { text: "Détail technique des deux tentatives" });
		details.createEl("pre", { text: technicalLog });
	}

	private showStatusOverlay(host: HTMLElement, text: string): void {
		host.createDiv({ cls: "vikicad-status vikicad-status-overlay", text });
	}

	private clearStatusOverlay(host: HTMLElement): void {
		host.querySelectorAll(".vikicad-status-overlay").forEach((el) => el.remove());
	}
}
