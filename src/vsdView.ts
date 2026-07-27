import { TFile } from "obsidian";
import { ConversionResult, PagedConversionResult, convertDrawToSvgPages } from "./cliBridge";
import { SvgFileView } from "./svgView";

export const VIEW_TYPE_VSD = "vikicad-vsd-view";

/**
 * Dessins Visio .vsd/.vsdx et métafichiers .emf/.wmf : LibreOffice Draw les
 * convertit en PDF, pdftocairo découpe le PDF en pages SVG, et la vue SVG
 * partagée affiche la page courante (boutons ◀ ▶ quand il y en a plusieurs —
 * le changement de page repasse par le cache, donc il est instantané).
 */
export class VsdView extends SvgFileView {
	private pages: string[] = [];
	private page = 0;

	getViewType(): string {
		return VIEW_TYPE_VSD;
	}

	getIcon(): string {
		return "shapes";
	}

	protected converterLabel(): string {
		return "LibreOffice Draw + pdftocairo (→ pages SVG)";
	}

	async onLoadFile(file: TFile): Promise<void> {
		this.page = 0;
		this.pages = [];
		await super.onLoadFile(file);
	}

	protected async convert(sourceAbsPath: string, force: boolean): Promise<ConversionResult> {
		const result: PagedConversionResult = await convertDrawToSvgPages(
			this.plugin.toolPaths(),
			sourceAbsPath,
			this.plugin.getCacheDir(),
			{ force }
		);
		this.pages = result.pages;
		if (this.page >= result.pages.length) this.page = 0;
		return { outputPath: result.pages[this.page], fromCache: result.fromCache, log: result.log };
	}

	protected extraToolbarButtons(toolbar: HTMLElement): void {
		if (this.pages.length <= 1) return;
		const prev = toolbar.createEl("button", { text: "◀" });
		toolbar.createSpan({ text: ` page ${this.page + 1}/${this.pages.length} ` });
		const next = toolbar.createEl("button", { text: "▶" });
		prev.disabled = this.page === 0;
		next.disabled = this.page + 1 >= this.pages.length;
		prev.onclick = () => {
			if (this.page > 0) {
				this.page--;
				void this.render(false);
			}
		};
		next.onclick = () => {
			if (this.page + 1 < this.pages.length) {
				this.page++;
				void this.render(false);
			}
		};
	}
}
