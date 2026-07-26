import { FileSystemAdapter, FileView, TFile, WorkspaceLeaf } from "obsidian";
import type VikicadViewerPlugin from "./main";
import { ConversionError, queryVkdDescribe } from "./cliBridge";
import { VIEW_TYPE_DWG } from "./dwgView";
import { VIEW_TYPE_MESH3D } from "./mesh3dView";

export const VIEW_TYPE_VKD = "vikicad-vkd-view";

/**
 * Aiguillage des dessins natifs vikiCAD (.vkd = SQLite, rien d'affichable
 * directement) : au moins un solide → vue 3D (export OBJ), sinon vue 2D
 * (export DXF). La vue ne fait QUE décider (un `query --describe`, sans
 * conversion) puis bascule le leaf vers la vraie vue — qui fait alors sa
 * conversion habituelle, avec le même cache que les autres formats.
 */
export class VkdView extends FileView {
	private plugin: VikicadViewerPlugin;

	constructor(leaf: WorkspaceLeaf, plugin: VikicadViewerPlugin) {
		super(leaf);
		this.plugin = plugin;
	}

	getViewType(): string {
		return VIEW_TYPE_VKD;
	}

	getIcon(): string {
		return "drafting-compass";
	}

	async onLoadFile(file: TFile): Promise<void> {
		const container = this.contentEl;
		container.empty();
		container.addClass("vikicad-view-container");
		container.createDiv({ cls: "vikicad-status", text: "Analyse du dessin vikiCAD…" });

		const adapter = this.app.vault.adapter;
		if (!(adapter instanceof FileSystemAdapter)) {
			this.showError("Cette vue nécessite Obsidian sur ordinateur (accès au système de fichiers).");
			return;
		}

		let solidCount: number;
		try {
			const d = await queryVkdDescribe(this.plugin.toolPaths(), adapter.getFullPath(file.path));
			solidCount = d.solidCount;
		} catch (e) {
			const err = e as ConversionError;
			this.showError(
				"Impossible d'interroger ce fichier VikiCAD.",
				`${err.message}\n\n${err.log ?? ""}\n\nVérifie le chemin de vikicad-cli dans les réglages du plugin (VikiCAD Viewer).`
			);
			return;
		}
		if (this.file?.path !== file.path) return; // l'onglet montre déjà autre chose

		const target = solidCount > 0 ? VIEW_TYPE_MESH3D : VIEW_TYPE_DWG;
		// Bascule APRÈS le cycle de chargement : changer le type du leaf pendant
		// onLoadFile ferait cohabiter deux vies de vue dans le même événement.
		window.setTimeout(() => {
			void this.leaf.setViewState({ type: target, state: { file: file.path }, active: true });
		}, 0);
	}

	private showError(message: string, detail?: string): void {
		const container = this.contentEl;
		container.empty();
		container.addClass("vikicad-view-container");
		const status = container.createDiv({ cls: "vikicad-status vikicad-status-error" });
		status.createDiv({ text: message });
		if (detail) status.createEl("pre", { text: detail });
	}
}
