import { App, TFile, TFolder } from "obsidian";
import { GERBER_EXTENSIONS } from "./cliBridge";

/** Extensions que le plugin sait afficher, par ordre d'intérêt de repli. */
export const VIEWABLE_EXTENSIONS = ["step", "stp", "schdoc", ...GERBER_EXTENSIONS, "dwg", "dxf"];

/**
 * Fichiers affichables dans le dossier du fichier donné et ses sous-dossiers
 * directs.
 *
 * `limit` borne la LISTE rendue, jamais le comptage : sur un dossier de 911
 * entrées (5,1 Go, mesuré sur « Fond de plan MTL »), rendre les 891 voisins en
 * `<li>` est inutile et coûteux — le panneau d'erreur doit rester instantané.
 * `total` dit combien il y en a réellement, pour l'annoncer en clair.
 */
export function collectViewableNeighbors(
	file: TFile,
	limit = 40
): { files: TFile[]; total: number } {
	const parent = file.parent;
	if (!parent) return { files: [], total: 0 };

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
	return { files: found.slice(0, Math.max(0, limit)), total: found.length };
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
