/**
 * Construction de la scène dxf-viewer **au fil du flux**, dans le worker.
 *
 * Ce que coûtait l'ancien chemin, mesuré le 2026-12-07 sur le DXF de 421 Mo du
 * plan de 75 Mo de Lex : `DxfParser.parseSync` d'un bloc = **9,4 s et 4,5 Go de
 * tas** (51,7 M chaînes de ligne + 1,65 M objets d'entité retenus), alors que la
 * construction de scène qui suit ne demande que **2,95 s et 71 Mo de tampons**.
 * Le parseur garde tout ; la scène, non. On analyse donc par paquets d'entités
 * (`DxfEntityChunker`) et on jette chaque entité dès qu'elle est décomposée en
 * géométrie.
 *
 * `DxfScene.Build` fait trois passes sur `dxf.entities` (statistiques de blocs,
 * chargement des polices, puis rendu) : impossible sur un flux qu'on ne peut pas
 * rembobiner. On refait donc ses trois phases dans l'ordre, en une seule passe :
 *
 * 1. l'en-tête (HEADER, TABLES, BLOCKS) est analysé d'un bloc — 3 Mo sur le plan
 *    de Montréal, 183 000 enregistrements — puis la scène est initialisée comme
 *    le fait `Build` (variables d'en-tête, calques, styles de cote, polices,
 *    blocs) ;
 * 2. les définitions de blocs sont décomposées ; la décision de mise à plat
 *    (`SetFlatten`) utilise l'usage des blocs compté pendant la préparation
 *    (`DxfStreamMachine.blockUse`), puisque la passe qui le comptait n'existe
 *    plus ;
 * 3. les entités défilent une par une : filtre, polices, décomposition, oubli.
 *
 * Seule concession à la bibliothèque : la classe interne `Block` n'est pas
 * exportée par `DxfScene.js`. On la récupère une fois, par une scène sonde vide,
 * pour éviter de recopier ses règles de mise à plat et de transformation de bloc
 * (elles sont épinglées à dxf-viewer 1.0.48, comme le monkey-patch des HATCH).
 * Si la bibliothèque change, on lève une erreur nommée et la vue affiche
 * « analyse interrompue » avec la raison — jamais un gel.
 */
import DxfParser from "dxf-viewer/src/parser/DxfParser.js";
import { DxfScene } from "dxf-viewer/src/DxfScene.js";
import { MTextFormatParser } from "dxf-viewer/src/MTextFormatParser.js";
import { ParseSpecialChars, TextRenderer } from "dxf-viewer/src/TextRenderer.js";
import opentype from "opentype.js";

import { DxfEntityChunker } from "./dxfStream";

/** Nombre d'entités visées par paquet d'analyse (~1 Mo de texte). */
const ENTITIES_PER_CHUNK = 4000;

/** Entité DXF analysée : objet relâché dès qu'il est décomposé. */
type DxfEntity = Record<string, unknown> & { type?: string };

/** Sous-ensemble de la scène interne réellement utilisé (déclaré, pas deviné). */
interface SceneInternals {
	options: Record<string, unknown>;
	vars: Map<string, unknown>;
	layers: Map<string, unknown>;
	blocks: Map<string, BlockLike>;
	dimStyles: Map<string, unknown>;
	fontStyles: Map<string, unknown>;
	textRenderer: TextRendererLike;
	hasMissingChars: boolean;
	origin: { x: number; y: number } | null;
	angBase: number;
	angDir: number;
	pdMode: number;
	pdSize: number;
	isMetric: boolean;
	numBlocksFlattened: number;
	numEntitiesFiltered: number;
	_FilterEntity(entity: DxfEntity): boolean;
	_ProcessDxfEntity(entity: DxfEntity, blockCtx?: unknown): void;
	_BuildScene(): unknown;
	_CreateLinearDimension(entity: DxfEntity): { GetTexts(): string[] } | null;
	Build(doc: unknown, fontFetchers: unknown[]): Promise<void>;
	_FetchFonts(doc: unknown): Promise<void>;
}

interface BlockLike {
	data: { name?: string; entities?: DxfEntity[] } & Record<string, unknown>;
	useCount: number;
	SetFlatten(): boolean;
	HasGeometry(): boolean;
	DefinitionContext(): unknown;
}

interface TextRendererLike {
	FetchFonts(text: string): Promise<boolean>;
}

/** Options transmises par la vue dans `viewer.options` (chemin interne assumé). */
export interface StreamOptions {
	/** Taille totale du texte préparé, en octets (progression). */
	streamTotal?: number;
	/** Origine imposée (REGEN) : la scène est recentrée là pour la précision float32. */
	streamOrigin?: { x: number; y: number } | null;
	/** Usage des blocs (INSERT/DIMENSION) compté pendant la préparation. */
	streamBlockUse?: Record<string, number>;
}

/** Fabriques de polices : une par URL, chargée à la première demande de glyphe. */
function makeFontFetchers(
	urls: string[] | null,
	progress: ProgressFn
): Array<() => Promise<unknown>> {
	if (!urls || urls.length === 0) return [];
	return urls.map((url) => async () => {
		progress("font", 0, null);
		const data = await fetch(url).then((response) => response.arrayBuffer());
		progress("prepare", 0, null);
		return opentype.parse(data);
	});
}

type ProgressFn = (phase: string, size: number, totalSize: number | null) => void;

/**
 * Classe interne `Block` de dxf-viewer, récupérée par une scène sonde : elle
 * n'est pas exportée par le module, et la recopier serait pire que la sonder.
 */
let blockCtorCache: (new (data: unknown) => BlockLike) | null = null;

async function blockConstructor(options: Record<string, unknown>): Promise<new (data: unknown) => BlockLike> {
	if (blockCtorCache) return blockCtorCache;
	const probe = new DxfScene(options) as unknown as SceneInternals;
	const captured: { blocks: Map<string, BlockLike> | null } = { blocks: null };
	// `Build` appelle `_FetchFonts` APRÈS avoir rempli `this.blocks` : c'est le
	// seul point d'observation accessible sans toucher à la bibliothèque.
	probe._FetchFonts = async () => {
		captured.blocks = probe.blocks;
	};
	await probe.Build(
		{
			header: {},
			tables: {},
			blocks: { __vikicad_probe__: { name: "__vikicad_probe__", position: { x: 0, y: 0 }, entities: [] } },
			entities: [],
		},
		[]
	);
	const sample = captured.blocks?.get("__vikicad_probe__");
	if (!sample) {
		throw new Error(
			"dxf-viewer : classe Block introuvable (version de la bibliothèque changée ?) — " +
				"l'analyse en flux est épinglée à dxf-viewer 1.0.48"
		);
	}
	const ctor = Object.getPrototypeOf(sample).constructor as new (data: unknown) => BlockLike;
	blockCtorCache = ctor;
	return ctor;
}

/** Vrai pour les entités dont dxf-viewer a besoin de charger les glyphes. */
function isTextEntity(entity: DxfEntity): boolean {
	const type = entity.type;
	return type === "TEXT" || type === "MTEXT" || type === "DIMENSION" || type === "ATTDEF" || type === "ATTRIB";
}

/**
 * Charge les polices nécessaires à CETTE entité, comme `DxfScene._FetchFonts`
 * le faisait pour toutes avant le rendu. Un glyphe manquant marque la scène
 * (`hasMissingChars`) sans interrompre le flux : le spectateur voit l'avertissement
 * de dxf-viewer au lieu d'un dessin tronqué sans explication.
 */
async function ensureFonts(scene: SceneInternals, entity: DxfEntity): Promise<void> {
	const renderer = scene.textRenderer;
	const type = entity.type;
	try {
		if (type === "TEXT" || type === "ATTRIB" || type === "ATTDEF") {
			const ok = await renderer.FetchFonts(ParseSpecialChars(String(entity.text ?? "")));
			if (!ok) scene.hasMissingChars = true;
		} else if (type === "MTEXT") {
			const parser = new MTextFormatParser();
			parser.Parse(String(entity.text ?? ""));
			for (const text of parser.GetText()) {
				if (!(await renderer.FetchFonts(ParseSpecialChars(text)))) {
					scene.hasMissingChars = true;
					break;
				}
			}
		} else if (type === "DIMENSION") {
			const dim = scene._CreateLinearDimension(entity);
			if (dim) {
				for (const text of dim.GetTexts()) {
					if (!(await renderer.FetchFonts(text))) {
						scene.hasMissingChars = true;
						break;
					}
				}
			}
		}
	} catch {
		// Une entité de texte exotique ne doit pas interrompre le dessin entier.
		scene.hasMissingChars = true;
	}
}

/** Initialise la scène depuis l'en-tête analysé, exactement comme `Build`. */
function initScene(scene: SceneInternals, doc: Record<string, unknown>, fontFetchers: unknown[]): void {
	const header = (doc.header ?? {}) as Record<string, unknown>;
	for (const [name, value] of Object.entries(header)) {
		if (name.startsWith("$")) scene.vars.set(name.slice(1), value);
	}

	// `angBase`, `angDir`, `pdMode`, `pdSize`, `isMetric` sont posés par Build sur
	// des champs non déclarés dans le index.d.ts : cast assumé.
	scene.angBase = (scene.vars.get("ANGBASE") as number) ?? 0;
	scene.angDir = (scene.vars.get("ANGDIR") as number) ?? 0;
	scene.pdMode = (scene.vars.get("PDMODE") as number) ?? 0;
	scene.pdSize = (scene.vars.get("PDSIZE") as number) ?? 0;
	scene.isMetric = ((scene.vars.get("MEASUREMENT") as number) ?? 1) == 1;

	const tables = (doc.tables ?? {}) as Record<string, Record<string, Record<string, Record<string, unknown>>>>;
	if (tables.layer) {
		for (const [, layer] of Object.entries(tables.layer.layers ?? {})) {
			(layer as { displayName: string }).displayName = ParseSpecialChars(String((layer as { name: string }).name));
			scene.layers.set(String((layer as { name: string }).name), layer);
		}
	}
	if (tables.dimstyle) {
		for (const [, style] of Object.entries(tables.dimstyle.dimStyles ?? {})) {
			scene.dimStyles.set(String((style as { name: string }).name), style);
		}
	}
	if (tables.style) {
		for (const [, style] of Object.entries(tables.style.styles ?? {})) {
			scene.fontStyles.set(String((style as { styleName: string }).styleName), style);
		}
	}

	scene.textRenderer = new TextRenderer(fontFetchers, scene.options.textOptions) as unknown as TextRendererLike;
	scene.hasMissingChars = false;
}

/**
 * Analyse un flux de texte DXF PRÉPARÉ (sortie de `DxfStreamMachine`) et rend la
 * scène sérialisée prête pour `viewer.Load`.
 */
export async function buildSceneStreamed(params: {
	text: AsyncIterable<string>;
	options: Record<string, unknown>;
	fontUrls: string[] | null;
	totalBytes: number | null;
	progress: ProgressFn;
}): Promise<unknown> {
	const { text, options, fontUrls, totalBytes, progress } = params;
	const streamOptions = options as StreamOptions;
	const scene = new DxfScene(options) as unknown as SceneInternals;
	const parser = new DxfParser();
	const chunker = new DxfEntityChunker(ENTITIES_PER_CHUNK);
	const fontFetchers = makeFontFetchers(fontUrls, progress);
	const blockUse = streamOptions.streamBlockUse ?? {};
	let blockCtor: (new (data: unknown) => BlockLike) | null = null;
	let initialized = false;
	let chars = 0;

	const initFromPreamble = async (preamble: string): Promise<void> => {
		const tail = preamble.endsWith("\n") ? "" : "\n";
		const doc = parser.parseSync(`${preamble}${tail}0\nEOF\n`) as Record<string, unknown> | null;
		if (!doc) throw new Error("en-tête DXF illisible (HEADER/TABLES/BLOCKS)");
		initScene(scene, doc, fontFetchers);
		blockCtor = await blockConstructor(options);
		const blocks = (doc.blocks ?? {}) as Record<string, BlockLike["data"]>;
		for (const [, data] of Object.entries(blocks)) {
			scene.blocks.set(String(data.name), new blockCtor(data));
		}
		// Origine imposée (REGEN) : posée AVANT tout sommet, comme le faisait
		// l'entité technique insérée en tête de ENTITIES.
		if (streamOptions.streamOrigin) scene.origin = { ...streamOptions.streamOrigin };

		// Usage des blocs : la passe de statistiques de `Build` n'existe plus, la
		// préparation l'a compté pour nous.
		for (const [name, count] of Object.entries(blockUse)) {
			const block = scene.blocks.get(name);
			if (block) block.useCount = count;
		}

		// Définitions de blocs, puis décision de mise à plat (ordre de `Build`).
		for (const block of scene.blocks.values()) {
			if (Array.isArray(block.data.entities)) {
				const blockCtx = block.DefinitionContext();
				for (const entity of block.data.entities) {
					if (!scene._FilterEntity(entity)) continue;
					await ensureFonts(scene, entity);
					scene._ProcessDxfEntity(entity, blockCtx);
				}
			}
			if (block.SetFlatten()) scene.numBlocksFlattened++;
		}
		initialized = true;
	};

	const processChunk = async (chunk: string): Promise<void> => {
		const doc = parser.parseSync(`0\nSECTION\n2\nENTITIES\n${chunk}0\nENDSEC\n0\nEOF\n`) as {
			entities?: DxfEntity[];
		} | null;
		const entities = doc?.entities ?? [];
		for (const entity of entities) {
			if (!scene._FilterEntity(entity)) {
				scene.numEntitiesFiltered++;
				continue;
			}
			if (isTextEntity(entity)) await ensureFonts(scene, entity);
			scene._ProcessDxfEntity(entity);
		}
	};

	for await (const piece of text) {
		if (piece === "") continue;
		chars += piece.length;
		const batch = chunker.push(piece);
		if (batch.preamble !== undefined) await initFromPreamble(batch.preamble);
		for (const chunk of batch.chunks) await processChunk(chunk);
		progress("parse", chars, totalBytes);
	}
	const last = chunker.flush();
	if (last.preamble !== undefined) await initFromPreamble(last.preamble);
	for (const chunk of last.chunks) await processChunk(chunk);

	if (!initialized) throw new Error("aucune section ENTITIES dans le flux préparé");
	progress("prepare", chars, totalBytes);
	return scene._BuildScene();
}
