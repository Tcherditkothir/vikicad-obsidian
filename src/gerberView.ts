import { readdirSync } from "fs";
import { ConversionResult, convertGerberToSvg, findKitSiblings } from "./cliBridge";
import { SvgFileView } from "./svgView";

export const VIEW_TYPE_GERBER = "vikicad-gerber-view";

/** Gerber RS-274X / Excellon : rendu par gerbv (le calque cliqué, ou le kit du dossier). */
export class GerberView extends SvgFileView {
	private kitMode = false;

	getViewType(): string {
		return VIEW_TYPE_GERBER;
	}

	getIcon(): string {
		return "circuit-board";
	}

	protected converterLabel(): string {
		return this.kitMode ? "gerbv (kit complet du dossier)" : "gerbv (calque seul)";
	}

	protected convert(sourceAbsPath: string, force: boolean): Promise<ConversionResult> {
		const layers = this.kitMode
			? findKitSiblings(sourceAbsPath, (dir) => readdirSync(dir))
			: [sourceAbsPath];
		return convertGerberToSvg(this.plugin.toolPaths(), layers, this.plugin.getCacheDir(), { force });
	}

	protected extraToolbarButtons(toolbar: HTMLElement): void {
		const kitBtn = toolbar.createEl("button", {
			text: this.kitMode ? "◫ Calque seul" : "▣ Kit complet",
		});
		kitBtn.onclick = () => {
			this.kitMode = !this.kitMode;
			void this.render(false);
		};
	}
}
