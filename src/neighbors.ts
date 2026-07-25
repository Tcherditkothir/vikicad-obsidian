import { App, TFile, TFolder } from "obsidian";
import { GERBER_EXTENSIONS } from "./cliBridge";

/** Extensions que le plugin sait afficher, par ordre d'intérêt de repli. */
export const VIEWABLE_EXTENSIONS = ["step", "stp", "schdoc", ...GERBER_EXTENSIONS, "dwg", "dxf"];

/** Fichiers affichables dans le dossier du fichier donné et ses sous-dossiers directs. */
export function collectViewableNeighbors(file: TFile): TFile[] {
	const parent = file.parent;
	if (!parent) return [];

	const found: TFile[] = [];
	const scan = (folder: TFolder, depth: number) => {
		for (const child of folder.children) {
			if (child instanceof TFile) {
				if (child.path !== file.path && VIEWABLE_EXTENSIONS.includes(child.extension.toLowerCase())) {
					found.push(child);
				}
			} else if (child instanceof TFolder && depth > 0) {
				scan(child, depth - 1);
			}
		}
	};
	scan(parent, 1);

	found.sort(
		(a, b) =>
			VIEWABLE_EXTENSIONS.indexOf(a.extension.toLowerCase()) -
				VIEWABLE_EXTENSIONS.indexOf(b.extension.toLowerCase()) || a.path.localeCompare(b.path)
	);
	return found;
}

/** Liste cliquable de fichiers du vault (chaque clic ouvre la vue adaptée). */
export function renderNeighborList(app: App, host: HTMLElement, neighbors: TFile[]): void {
	const list = host.createEl("ul", { cls: "vikicad-neighbor-list" });
	for (const neighbor of neighbors) {
		const item = list.createEl("li");
		const link = item.createEl("a", { text: neighbor.path, href: "#" });
		link.onclick = (ev) => {
			ev.preventDefault();
			void app.workspace.openLinkText(neighbor.path, "", true);
		};
	}
}
