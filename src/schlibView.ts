import { ConversionResult, convertSchlibToSvg } from "./cliBridge";
import { SvgFileView } from "./svgView";

export const VIEW_TYPE_SCHLIB = "vikicad-schlib-view";

/**
 * Bibliothèque Altium .SchLib : planche-contact des symboles (une cellule par
 * composant et par partie), rendue en SVG par tools/python-altium/schlibgrid.py.
 */
export class SchlibView extends SvgFileView {
	getViewType(): string {
		return VIEW_TYPE_SCHLIB;
	}

	getIcon(): string {
		return "layout-grid";
	}

	protected converterLabel(): string {
		return "schlibgrid (SchLib → planche-contact SVG)";
	}

	protected convert(sourceAbsPath: string, force: boolean): Promise<ConversionResult> {
		return convertSchlibToSvg(this.plugin.toolPaths(), sourceAbsPath, this.plugin.getCacheDir(), { force });
	}
}
