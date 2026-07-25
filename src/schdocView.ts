import { ConversionResult, convertSchdocToSvg } from "./cliBridge";
import { SvgFileView } from "./svgView";

export const VIEW_TYPE_SCHDOC = "vikicad-schdoc-view";

/** Schéma Altium .SchDoc : rendu SVG par python-altium (vendorisé dans tools/). */
export class SchdocView extends SvgFileView {
	getViewType(): string {
		return VIEW_TYPE_SCHDOC;
	}

	getIcon(): string {
		return "waypoints";
	}

	protected converterLabel(): string {
		return "python-altium (SchDoc → SVG)";
	}

	protected convert(sourceAbsPath: string, force: boolean): Promise<ConversionResult> {
		return convertSchdocToSvg(this.plugin.toolPaths(), sourceAbsPath, this.plugin.getCacheDir(), { force });
	}
}
