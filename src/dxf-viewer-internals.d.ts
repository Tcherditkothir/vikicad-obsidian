/**
 * Le index.d.ts de dxf-viewer ne couvre que la façade ; le correctif des
 * frontières de HATCH (hatchBoundary.ts) patche la classe interne DxfScene,
 * importée par son chemin de module. Déclaration volontairement lâche : les
 * signatures utiles sont typées localement dans hatchBoundary.ts.
 */
declare module "dxf-viewer/src/DxfScene.js" {
	export class DxfScene {
		[key: string]: unknown;
	}
}
