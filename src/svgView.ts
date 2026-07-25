import { FileSystemAdapter, FileView, TFile, WorkspaceLeaf } from "obsidian";
import { readFileSync } from "fs";
import type VikicadViewerPlugin from "./main";
import { ConversionError, ConversionResult } from "./cliBridge";

interface ViewBox {
	x: number;
	y: number;
	w: number;
	h: number;
}

/**
 * Base commune des vues 2D : convertit le fichier source en SVG (hook `convert`),
 * l'injecte dans la note avec pan (drag), zoom (molette) et bouton Ajuster.
 */
export abstract class SvgFileView extends FileView {
	protected plugin: VikicadViewerPlugin;
	protected renderToken = 0;
	private originalViewBox: ViewBox | null = null;

	constructor(leaf: WorkspaceLeaf, plugin: VikicadViewerPlugin) {
		super(leaf);
		this.plugin = plugin;
	}

	/** Convertit le fichier source en SVG et retourne le chemin du SVG produit. */
	protected abstract convert(sourceAbsPath: string, force: boolean): Promise<ConversionResult>;

	/** Nom du convertisseur pour les messages d'erreur (« la conversion X a échoué »). */
	protected abstract converterLabel(): string;

	/** Boutons additionnels dans la barre d'outils (optionnel). */
	protected extraToolbarButtons(_toolbar: HTMLElement): void {}

	async onLoadFile(_file: TFile): Promise<void> {
		this.registerEvent(
			this.app.vault.on("modify", (f) => {
				if (f.path === this.file?.path) void this.render(false);
			})
		);
		await this.render(false);
	}

	async onUnloadFile(): Promise<void> {
		this.renderToken++;
	}

	async onClose(): Promise<void> {
		this.renderToken++;
	}

	protected showStatus(message: string, isError: boolean, detail?: string): void {
		const container = this.contentEl;
		container.empty();
		container.addClass("vikicad-view-container");
		const status = container.createDiv({ cls: `vikicad-status${isError ? " vikicad-status-error" : ""}` });
		status.createDiv({ text: message });
		if (detail) status.createEl("pre", { text: detail });
	}

	protected async render(force: boolean): Promise<void> {
		this.renderToken++;
		const token = this.renderToken;
		const file = this.file;
		if (!file) return;

		const adapter = this.app.vault.adapter;
		if (!(adapter instanceof FileSystemAdapter)) {
			this.showStatus("Cette vue nécessite Obsidian sur ordinateur (accès au système de fichiers).", true);
			return;
		}
		const sourceAbsPath = adapter.getFullPath(file.path);

		this.showStatus(`Conversion via ${this.converterLabel()}…`, false);

		let result: ConversionResult;
		try {
			result = await this.convert(sourceAbsPath, force);
		} catch (e) {
			if (token !== this.renderToken) return;
			const err = e as ConversionError;
			this.showStatus(
				`Échec de la conversion (${this.converterLabel()}).`,
				true,
				`${err.message}\n\n${err.log ?? ""}\n\nVérifie les chemins d'outils dans les réglages du plugin (VikiCAD Viewer).`
			);
			return;
		}
		if (token !== this.renderToken) return;

		let svgText: string;
		try {
			svgText = readFileSync(result.outputPath, "utf-8");
		} catch (e) {
			this.showStatus("Échec de lecture du fichier SVG converti.", true, String(e));
			return;
		}

		const container = this.contentEl;
		container.empty();
		container.addClass("vikicad-view-container");

		const toolbar = container.createDiv({ cls: "vikicad-toolbar" });
		const fitBtn = toolbar.createEl("button", { text: "⤢ Ajuster" });
		const refreshBtn = toolbar.createEl("button", { text: "⟳ Reconvertir" });
		refreshBtn.onclick = () => void this.render(true);
		this.extraToolbarButtons(toolbar);

		const host = container.createDiv({ cls: "vikicad-dwg-svg-host" });
		host.innerHTML = svgText;
		const svg = host.querySelector("svg");
		if (!svg) {
			this.showStatus("Le SVG produit est vide ou invalide.", true, svgText.slice(0, 500));
			return;
		}

		// Le viewBox déclaré par les convertisseurs n'est pas toujours fiable
		// (extents de Paper_Space vide chez dwg2SVG, par ex.) : on recalcule
		// la vraie boîte englobante du rendu et on ne fait confiance à
		// l'attribut qu'en dernier recours.
		this.originalViewBox = this.computeContentBBox(svg) ?? this.parseViewBox(svg);
		let current: ViewBox = this.originalViewBox ? { ...this.originalViewBox } : { x: 0, y: 0, w: 100, h: 100 };

		const apply = () => svg.setAttribute("viewBox", `${current.x} ${current.y} ${current.w} ${current.h}`);
		apply();

		fitBtn.onclick = () => {
			if (this.originalViewBox) {
				current = { ...this.originalViewBox };
				apply();
			}
		};

		svg.addEventListener(
			"wheel",
			(ev: WheelEvent) => {
				ev.preventDefault();
				const rect = svg.getBoundingClientRect();
				const mx = current.x + ((ev.clientX - rect.left) / rect.width) * current.w;
				const my = current.y + ((ev.clientY - rect.top) / rect.height) * current.h;
				const factor = ev.deltaY > 0 ? 1.15 : 1 / 1.15;
				current = {
					x: mx - (mx - current.x) * factor,
					y: my - (my - current.y) * factor,
					w: current.w * factor,
					h: current.h * factor,
				};
				apply();
			},
			{ passive: false }
		);

		let dragging = false;
		let lastX = 0;
		let lastY = 0;
		host.addEventListener("pointerdown", (ev: PointerEvent) => {
			dragging = true;
			lastX = ev.clientX;
			lastY = ev.clientY;
			host.setPointerCapture(ev.pointerId);
		});
		host.addEventListener("pointermove", (ev: PointerEvent) => {
			if (!dragging) return;
			const rect = svg.getBoundingClientRect();
			const dx = ((ev.clientX - lastX) / rect.width) * current.w;
			const dy = ((ev.clientY - lastY) / rect.height) * current.h;
			current = { ...current, x: current.x - dx, y: current.y - dy };
			lastX = ev.clientX;
			lastY = ev.clientY;
			apply();
		});
		const stopDrag = () => (dragging = false);
		host.addEventListener("pointerup", stopDrag);
		host.addEventListener("pointerleave", stopDrag);
	}

	private parseViewBox(svg: SVGElement): ViewBox | null {
		const attr = svg.getAttribute("viewBox");
		if (!attr) return null;
		// séparateurs : espaces et/ou virgules (python-altium émet des virgules)
		const parts = attr.trim().split(/[\s,]+/).map(Number);
		if (parts.length !== 4 || parts.some(Number.isNaN)) return null;
		const [x, y, w, h] = parts;
		return { x, y, w, h };
	}

	/** Boîte englobante réelle du rendu (avec marge), pas l'attribut viewBox du fichier. */
	private computeContentBBox(svg: SVGSVGElement, marginRatio = 0.05): ViewBox | null {
		let box: DOMRect;
		try {
			box = svg.getBBox();
		} catch {
			return null;
		}
		if (!(box.width > 0) || !(box.height > 0)) return null;
		const mx = box.width * marginRatio;
		const my = box.height * marginRatio;
		return { x: box.x - mx, y: box.y - my, w: box.width + 2 * mx, h: box.height + 2 * my };
	}
}
