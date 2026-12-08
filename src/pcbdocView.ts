import { FileView, TFile, WorkspaceLeaf } from "obsidian";
import { collectViewableNeighbors, renderNeighborList } from "./neighbors";
import type VikicadViewerPlugin from "./main";

export const VIEW_TYPE_PCBDOC = "vikicad-pcbdoc-view";

/**
 * .PcbDoc : aucun lecteur libre autonome n'existe (format binaire OLE propriétaire ;
 * l'importateur de KiCad est GUI-only). Au lieu d'un échec muet, cette vue explique
 * la situation et liste les exports voisins qu'on SAIT afficher (Gerber, STEP, SchDoc…).
 */
export class PcbdocView extends FileView {
	private plugin: VikicadViewerPlugin;

	constructor(leaf: WorkspaceLeaf, plugin: VikicadViewerPlugin) {
		super(leaf);
		this.plugin = plugin;
	}

	getViewType(): string {
		return VIEW_TYPE_PCBDOC;
	}

	getIcon(): string {
		return "cpu";
	}

	async onLoadFile(file: TFile): Promise<void> {
		const container = this.contentEl;
		container.empty();
		container.addClass("vikicad-view-container");

		const panel = container.createDiv({ cls: "vikicad-info-panel" });
		panel.createEl("h3", { text: file.name });
		panel.createEl("p", {
			text:
				"Les .PcbDoc d'Altium n'ont pas de lecteur libre (format binaire propriétaire ; " +
				"l'importateur de KiCad n'existe qu'en interface graphique). " +
				"Par contre, les exports voisins de cette carte s'affichent ici même :",
		});

		const neighbors = collectViewableNeighbors(file);
		if (neighbors.total === 0) {
			panel.createEl("p", {
				text:
					"Aucun export affichable trouvé à côté de ce fichier. " +
					"Depuis Altium : exporter les Gerbers (fab) ou un STEP (3D), et ils apparaîtront ici.",
				cls: "vikicad-muted",
			});
			return;
		}
		renderNeighborList(this.app, panel, neighbors.files);
		if (neighbors.total > neighbors.files.length) {
			panel.createEl("p", {
				text: `… et ${neighbors.total - neighbors.files.length} autre(s) fichier(s) affichable(s) dans le même dossier.`,
				cls: "vikicad-muted",
			});
		}
	}
}
