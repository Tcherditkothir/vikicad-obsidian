/**
 * Le index.d.ts de dxf-viewer ne couvre que la façade ; le correctif des
 * frontières de HATCH (hatchBoundary.ts), l'analyse en flux (dxfSceneStream.ts)
 * et le worker importent des modules internes par leur chemin. Déclarations
 * volontairement lâches : les signatures utiles sont typées dans les modules qui
 * les emploient, et l'épinglage est celui de package.json (dxf-viewer 1.0.48).
 */
declare module "dxf-viewer/src/DxfScene.js" {
	export class DxfScene {
		constructor(options?: unknown);
		[key: string]: unknown;
	}
}

declare module "dxf-viewer/src/parser/DxfParser.js" {
	export default class DxfParser {
		parseSync(source: string): unknown;
		registerEntityHandler(handler: unknown): void;
		[key: string]: unknown;
	}
}

declare module "dxf-viewer/src/TextRenderer.js" {
	export function ParseSpecialChars(text: string): string;
	export class TextRenderer {
		constructor(fontFetchers: unknown, options?: unknown);
		FetchFonts(text: string): Promise<boolean>;
	}
}

declare module "dxf-viewer/src/MTextFormatParser.js" {
	export class MTextFormatParser {
		Parse(text: string): void;
		GetText(): string[];
	}
}

declare module "opentype.js" {
	const opentype: { parse(data: ArrayBuffer): unknown };
	export default opentype;
}
