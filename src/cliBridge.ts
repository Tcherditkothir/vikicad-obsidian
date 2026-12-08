import { execFile } from "child_process";
import { createHash } from "crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { pathToFileURL } from "url";
import { prepareDxfArtifact } from "./dxfPrepFile";

export interface ConversionResult {
	outputPath: string;
	fromCache: boolean;
	log: string;
}

/** Résultat d'une conversion qui produit une page SVG par page du document. */
export interface PagedConversionResult {
	pages: string[];
	fromCache: boolean;
	log: string;
}

export class ConversionError extends Error {
	/**
	 * `kind` distingue les échecs pour l'appelant :
	 * - `"refused"`   : l'outil a refusé le fichier source (rc ≠ 0) ;
	 * - `"unusable"`  : l'outil a rendu un code de succès mais son DXF est
	 *   inutilisable (contrôle `validateDxfText`) — le fichier source n'est pas
	 *   forcément corrompu, c'est la conversion qui l'est.
	 */
	constructor(
		message: string,
		public readonly log: string,
		public readonly kind: "refused" | "unusable" | undefined = undefined
	) {
		super(message);
	}
}

interface FileStamp {
	path: string;
	mtimeMs: number;
	size: number;
}

interface CacheMeta {
	files: FileStamp[];
	/**
	 * Version du format de cache ET des règles de contrôle. Un verdict rendu
	 * par une version antérieure (autre `format`) est ignoré : les règles
	 * changent, les verdicts anciens ne valent plus. À incrémenter dès qu'une
	 * règle de `validateDxfText` change.
	 */
	format?: number;
	/**
	 * Le DXF a passé le contrôle `validateDxfText` AVANT d'entrer dans le
	 * cache. Une entrée sans ce drapeau vient d'une version antérieure du
	 * plugin : elle est ignorée et reconvertie, sinon un DXF empoisonné écrit
	 * par une ancienne version resterait servi indéfiniment.
	 */
	validated?: boolean;
	/**
	 * Verdict « conversion inutilisable » : l'artefact a été supprimé et la
	 * raison est retenue ici, pour que la réouverture réponde instantanément
	 * au lieu de reconvertir un fichier qu'on sait illisible.
	 */
	invalid?: string;
	/**
	 * Horodatage du verdict `invalid`. Périmé au bout de `INVALID_TTL_MS` : un
	 * échec de secours peut être transitoire (machine chargée, timeout de 120 s,
	 * binaire momentanément absent), et un verdict définitif ne doit pas coller
	 * au fichier pour toujours.
	 */
	invalidAt?: number;
}

/** Version courante du cache et du contrôle de lisibilité DXF. */
const CACHE_FORMAT = 2;
/** Durée de vie d'un verdict « inutilisable » : au-delà, la conversion est retentée. */
const INVALID_TTL_MS = 15 * 60 * 1000;

function execFileP(
	cmd: string,
	args: string[],
	opts: { cwd?: string } = {}
): Promise<{ stdout: string; stderr: string }> {
	return new Promise((resolve, reject) => {
		execFile(
			cmd,
			args,
			{ timeout: 120_000, maxBuffer: 256 * 1024 * 1024, cwd: opts.cwd },
			(err, stdout, stderr) => {
				if (err) {
					const notFound = (err as NodeJS.ErrnoException).code === "ENOENT";
					reject(
						new ConversionError(
							notFound ? `Binaire introuvable : ${cmd}` : `${cmd} a échoué : ${err.message}`,
							`${stdout ?? ""}\n${stderr ?? ""}`.trim()
						)
					);
					return;
				}
				resolve({ stdout, stderr });
			}
		);
	});
}

function stampOf(path: string): FileStamp {
	const st = statSync(path);
	return { path, mtimeMs: st.mtimeMs, size: st.size };
}

function cacheKey(logicalId: string): string {
	return createHash("sha1").update(logicalId).digest("hex").slice(0, 16);
}

/**
 * Clé de cache d'un CHEMIN de fichier (le DXF converti, par exemple) : le même
 * calcul que les conversions, exposé pour que l'artefact préparé vive à côté de
 * son DXF source dans le cache.
 */
export function cacheKeyOf(path: string): string {
	return cacheKey(path);
}

function metaPath(cacheDir: string, key: string): string {
	return join(cacheDir, `${key}.meta.json`);
}

function cachedIfFresh(
	cacheDir: string,
	key: string,
	sources: string[],
	outExt: string,
	requireValidated = false
): string | null {
	const outPath = join(cacheDir, `${key}.${outExt}`);
	if (!existsSync(outPath)) return null;
	let meta: CacheMeta;
	try {
		meta = JSON.parse(readFileSync(metaPath(cacheDir, key), "utf-8"));
	} catch {
		return null;
	}
	if (requireValidated && meta.validated !== true) return null;
	if (meta.format !== undefined && meta.format > CACHE_FORMAT) return null; // cache d'une version plus récente
	if (!Array.isArray(meta.files) || meta.files.length !== sources.length) return null;
	for (let i = 0; i < sources.length; i++) {
		const m = meta.files[i];
		if (m.path !== sources[i]) return null;
		let st: FileStamp;
		try {
			st = stampOf(sources[i]);
		} catch {
			return null;
		}
		if (st.mtimeMs !== m.mtimeMs || st.size !== m.size) return null;
	}
	return outPath;
}

function writeMeta(cacheDir: string, key: string, sources: string[], validated = false): void {
	writeFileSync(
		metaPath(cacheDir, key),
		JSON.stringify({
			files: sources.map(stampOf),
			format: CACHE_FORMAT,
			...(validated ? { validated: true } : {}),
		} satisfies CacheMeta)
	);
}

/**
 * Raison pour laquelle la conversion de cette source a été jugée inutilisable,
 * si le verdict est encore à jour (même source, même mtime, même taille).
 */
export function cachedInvalidReason(cacheDir: string, logicalId: string, sourcePath: string): string | null {
	let meta: CacheMeta;
	try {
		meta = JSON.parse(readFileSync(metaPath(cacheDir, cacheKey(logicalId)), "utf-8"));
	} catch {
		return null;
	}
	if (typeof meta.invalid !== "string" || meta.invalid === "") return null;
	// Un verdict d'une AUTRE version des règles ne vaut plus (ni plus ancienne,
	// ni plus récente) : il est ignoré, la conversion sera refaite et re-jugée.
	if (meta.format !== CACHE_FORMAT) return null;
	if (typeof meta.invalidAt !== "number" || Date.now() - meta.invalidAt > INVALID_TTL_MS) return null;
	if (!Array.isArray(meta.files) || meta.files.length !== 1) return null;
	const stamp = meta.files[0];
	if (stamp.path !== sourcePath) return null;
	try {
		const now = stampOf(sourcePath);
		if (now.mtimeMs !== stamp.mtimeMs || now.size !== stamp.size) return null;
	} catch {
		return null;
	}
	return meta.invalid;
}

/**
 * Enterre une conversion inutilisable : supprime l'artefact du cache (il ne
 * doit JAMAIS être redonné au parseur) et retient la raison. Sur un coffre
 * synchronisé, cela rend aussi les dizaines de Mo au disque.
 */
export function markConversionUnusable(
	cacheDir: string,
	logicalId: string,
	sourcePath: string,
	reason: string
): void {
	const key = cacheKey(logicalId);
	for (const ext of ["dxf", "vkd", "obj", "svg"]) {
		rmSync(join(cacheDir, `${key}.${ext}`), { force: true });
	}
	try {
		writeFileSync(
			metaPath(cacheDir, key),
			JSON.stringify({
				files: [stampOf(sourcePath)],
				format: CACHE_FORMAT,
				invalid: reason,
				invalidAt: Date.now(),
			} satisfies CacheMeta)
		);
	} catch {
		// disque plein ou source disparue : le cache restera simplement sans verdict
	}
}

/**
 * Identifiant logique du cache DXF selon la famille de la source — le même que
 * celui employé par les fonctions de conversion (chaque famille a son préfixe,
 * sinon l'export OBJ d'un même .vkd écraserait son DXF).
 */
export function dxfCacheLogicalId(sourcePath: string, ext: string): string {
	if (ext === "vkd") return `vkd2dxf:${sourcePath}`;
	if (ext === "brd" || ext === "sch" || ext === "lbr") return `eagle2dxf:${sourcePath}`;
	return sourcePath;
}

function assertSvgContent(text: string, toolName: string, log: string): void {
	const trimmed = text.trimStart();
	if (!trimmed.startsWith("<?xml") && !trimmed.startsWith("<svg")) {
		throw new ConversionError(`${toolName} n'a produit aucune sortie SVG valide`, log);
	}
}

/**
 * Contrôle d'un DXF produit par une conversion, AVANT de le cacher ou de
 * l'afficher. Un DXF refusé est supprimé : il ne doit jamais entrer dans le
 * cache, ni être donné au lecteur (qui boucle dessus et gèle Obsidian).
 *
 * Le contrôle se fait EN FLUX et, au passage, il écrit l'artefact préparé
 * (`prepareDxfArtifact`) : une seule passe sert au verdict ET à l'affichage qui
 * suit. Mesuré le 2026-12-07 : lire les 421 Mo du plan de Montréal d'un bloc
 * pour les valider bloquait le fil principal 3,4 s — exactement le trou que la
 * lecture par tranches doit supprimer.
 */
async function assertUsableDxf(
	cacheDir: string,
	dxfPath: string,
	label: string,
	log: string
): Promise<void> {
	const { meta } = await prepareDxfArtifact(dxfPath, cacheDir, cacheKeyOf(dxfPath));
	if (meta.verdict.ok) return;

	const verdict = meta.verdict;
	rmSync(dxfPath, { force: true });
	throw new ConversionError(`${label} a produit un DXF inutilisable — ${verdict.reason}`, log, "unusable");
}

export interface ToolPaths {
	vikicadCliPath: string;
	dwg2dxfPath: string;
	gerbvPath: string;
	python3Path: string;
	altiumPyPath: string;
	sofficePath: string;
	pdftocairoPath: string;
}

/** STEP → OBJ via vikicad-cli (import puis export), tout hors-ligne. */
export async function convertStepToObj(
	tools: ToolPaths,
	sourcePath: string,
	cacheDir: string,
	opts: { force?: boolean } = {}
): Promise<ConversionResult> {
	mkdirSync(cacheDir, { recursive: true });
	const key = cacheKey(sourcePath);

	if (!opts.force) {
		const cached = cachedIfFresh(cacheDir, key, [sourcePath], "obj");
		if (cached) return { outputPath: cached, fromCache: true, log: "" };
	}

	const vkdPath = join(cacheDir, `${key}.vkd`);
	const objPath = join(cacheDir, `${key}.obj`);

	let log = "";
	const importRes = await execFileP(tools.vikicadCliPath, ["import", sourcePath, "--save-as", vkdPath]);
	log += importRes.stdout + importRes.stderr;
	const exportRes = await execFileP(tools.vikicadCliPath, ["export", vkdPath, objPath]);
	log += exportRes.stdout + exportRes.stderr;

	if (!existsSync(objPath)) {
		throw new ConversionError("Export OBJ : aucun fichier de sortie produit", log);
	}
	writeMeta(cacheDir, key, [sourcePath]);
	return { outputPath: objPath, fromCache: false, log };
}

/**
 * Dessin natif vikiCAD (.vkd, SQLite) → DXF, pour lecture par dxf-viewer.
 * Le préfixe de clé sépare ce cache de celui de l'export OBJ du même fichier.
 */
export async function convertVkdToDxf(
	tools: ToolPaths,
	sourcePath: string,
	cacheDir: string,
	opts: { force?: boolean } = {}
): Promise<ConversionResult> {
	mkdirSync(cacheDir, { recursive: true });
	const key = cacheKey(`vkd2dxf:${sourcePath}`);

	const unusable = cachedInvalidReason(cacheDir, `vkd2dxf:${sourcePath}`, sourcePath);
	if (unusable && !opts.force) {
		throw new ConversionError(`Conversion déjà jugée inutilisable — ${unusable}`, "");
	}

	if (!opts.force) {
		const cached = cachedIfFresh(cacheDir, key, [sourcePath], "dxf", true);
		if (cached) return { outputPath: cached, fromCache: true, log: "" };
	}

	const dxfPath = join(cacheDir, `${key}.dxf`);
	const { stdout, stderr } = await execFileP(tools.vikicadCliPath, ["export", sourcePath, dxfPath]);
	if (!existsSync(dxfPath)) throw new ConversionError("vikiCAD n'a pas produit de DXF", stdout + stderr);
	await assertUsableDxf(cacheDir, dxfPath, "vikiCAD", stderr);
	writeMeta(cacheDir, key, [sourcePath], true);
	return { outputPath: dxfPath, fromCache: false, log: stderr };
}

/** Dessin natif vikiCAD (.vkd) → OBJ (+ .mtl voisin si couleurs), pour la vue 3D. */
export async function convertVkdToObj(
	tools: ToolPaths,
	sourcePath: string,
	cacheDir: string,
	opts: { force?: boolean } = {}
): Promise<ConversionResult> {
	mkdirSync(cacheDir, { recursive: true });
	const key = cacheKey(`vkd2obj:${sourcePath}`);

	if (!opts.force) {
		const cached = cachedIfFresh(cacheDir, key, [sourcePath], "obj");
		if (cached) return { outputPath: cached, fromCache: true, log: "" };
	}

	const objPath = join(cacheDir, `${key}.obj`);
	const { stdout, stderr } = await execFileP(tools.vikicadCliPath, ["export", sourcePath, objPath]);
	if (!existsSync(objPath)) throw new ConversionError("Export OBJ : aucun fichier de sortie produit", stdout + stderr);
	writeMeta(cacheDir, key, [sourcePath]);
	return { outputPath: objPath, fromCache: false, log: stderr };
}

/** Résumé d'un VKD pour l'aiguillage 2D/3D (pas de conversion, juste `query --describe`). */
export async function queryVkdDescribe(
	tools: ToolPaths,
	sourcePath: string
): Promise<{ entityCount: number; solidCount: number }> {
	const { stdout, stderr } = await execFileP(tools.vikicadCliPath, ["query", sourcePath, "--describe"]);
	let parsed: {
		ok?: boolean;
		result?: { describe?: { entityCount?: number; solids?: unknown[] } };
		error?: { message?: string };
	};
	try {
		parsed = JSON.parse(stdout);
	} catch {
		throw new ConversionError("réponse query illisible de vikicad-cli", `${stdout}\n${stderr}`.trim());
	}
	const describe = parsed.result?.describe;
	if (!parsed.ok || !describe) {
		throw new ConversionError(
			parsed.error?.message ?? "réponse query invalide de vikicad-cli",
			`${stdout}\n${stderr}`.trim()
		);
	}
	return { entityCount: describe.entityCount ?? 0, solidCount: (describe.solids ?? []).length };
}

/**
 * EAGLE 6+ XML (.brd/.sch) → DXF via vikiCAD (import puis export DXF).
 * L'import vikiCAD aplatit la planche/le schéma en entités 2D par calque
 * (couleurs EAGLE, feuilles côte à côte) ; dxf-viewer fait le reste.
 * En échec (EAGLE ≤5 binaire, .sch d'un autre outil), le message JSON de
 * vikicad-cli est remonté tel quel — il nomme le remède.
 */
export async function convertEagleToDxf(
	tools: ToolPaths,
	sourcePath: string,
	cacheDir: string,
	opts: { force?: boolean } = {}
): Promise<ConversionResult> {
	mkdirSync(cacheDir, { recursive: true });
	const key = cacheKey(`eagle2dxf:${sourcePath}`);

	if (!opts.force) {
		const cached = cachedIfFresh(cacheDir, key, [sourcePath], "dxf", true);
		if (cached) return { outputPath: cached, fromCache: true, log: "" };
	}

	const vkdPath = join(cacheDir, `${key}.vkd`);
	const dxfPath = join(cacheDir, `${key}.dxf`);
	let log = "";
	try {
		const importRes = await execFileP(tools.vikicadCliPath, ["import", sourcePath, "--save-as", vkdPath]);
		log += importRes.stdout + importRes.stderr;
		const exportRes = await execFileP(tools.vikicadCliPath, ["export", vkdPath, dxfPath]);
		log += exportRes.stdout + exportRes.stderr;
	} catch (e) {
		const ce = e as ConversionError;
		const jsonMsg = /"message":"([^"]+)"/.exec(ce.log ?? "");
		throw new ConversionError(jsonMsg ? jsonMsg[1] : ce.message, `${log}\n${ce.log ?? ""}`.trim());
	}
	if (!existsSync(dxfPath)) throw new ConversionError("vikiCAD n'a pas produit de DXF depuis le fichier EAGLE", log);
	await assertUsableDxf(cacheDir, dxfPath, "vikiCAD (EAGLE)", log);
	writeMeta(cacheDir, key, [sourcePath], true);
	return { outputPath: dxfPath, fromCache: false, log };
}

/**
 * DWG → DXF pour lecture native par dxf-viewer.
 *
 * Voie primaire : **dwg2dxf (GNU LibreDWG)**, une seule passe, la plus FIDÈLE.
 * Passer par vikiCAD (import puis ré-export DXF) fait un aller-retour qui perd de
 * l'information : mesuré sur `Domaine_Bichonnerie_BelleMaison.dwg`, les 22 styles
 * de cote du dessin sont écrasés en un seul « Standard », les MTEXT deviennent des
 * TEXT, et surtout les cotes référencent « STANDARD » alors que la table déclare
 * « Standard » — dxf-viewer cherchant sans tolérance de casse, il ne trouve pas le
 * style et retombe sur les variables d'en-tête (DIMTXT 2,5 × DIMSCALE 2,5 = 6,25
 * au lieu de 0,18), d'où des cotes 35× trop grandes signalées par Lex. dwg2dxf
 * sort les 22 styles avec une casse exacte. (De toute façon, pour un DWG 2018+
 * vikiCAD appelle dwg2dxf en interne : le passage par vikiCAD n'ajoute qu'une
 * perte.) Secours : vikiCAD, dont le lecteur DWG encaisse des fichiers que
 * LibreDWG refuse.
 */
export async function convertDwgToDxf(
	tools: ToolPaths,
	sourcePath: string,
	cacheDir: string,
	opts: { force?: boolean } = {}
): Promise<ConversionResult> {
	mkdirSync(cacheDir, { recursive: true });
	const key = cacheKey(sourcePath);

	// Verdict déjà rendu sur ce fichier : inutile de reconvertir, on le dit.
	const unusable = cachedInvalidReason(cacheDir, sourcePath, sourcePath);
	if (unusable && !opts.force) {
		throw new ConversionError(`Conversion inutilisable : ${unusable}`, "", "unusable");
	}

	if (!opts.force) {
		const cached = cachedIfFresh(cacheDir, key, [sourcePath], "dxf", true);
		if (cached) return { outputPath: cached, fromCache: true, log: "" };
	}

	const dxfPath = join(cacheDir, `${key}.dxf`);
	try {
		const { stdout, stderr } = await execFileP(tools.dwg2dxfPath, ["-o", dxfPath, sourcePath]);
		if (!existsSync(dxfPath)) throw new ConversionError("dwg2dxf n'a pas produit de DXF", stdout + stderr);
		await assertUsableDxf(cacheDir, dxfPath, "dwg2dxf", stderr);
		writeMeta(cacheDir, key, [sourcePath], true);
		return { outputPath: dxfPath, fromCache: false, log: stderr };
	} catch (primaryErr) {
		const pe = primaryErr as ConversionError;
		try {
			const vkdPath = join(cacheDir, `${key}.vkd`);
			let log = "";
			const importRes = await execFileP(tools.vikicadCliPath, ["import", sourcePath, "--save-as", vkdPath]);
			log += importRes.stdout + importRes.stderr;
			const exportRes = await execFileP(tools.vikicadCliPath, ["export", vkdPath, dxfPath]);
			log += exportRes.stdout + exportRes.stderr;
			if (!existsSync(dxfPath)) throw new ConversionError("vikiCAD n'a pas produit de DXF", log);
			await assertUsableDxf(cacheDir, dxfPath, "vikiCAD", log);
			writeMeta(cacheDir, key, [sourcePath], true);
			// Le .vkd intermédiaire (35 Mo sur un plan de bâtiment) n'est pas
			// l'artefact du cache : le DXF l'est. On le supprime, avec son
			// journal SQLite, pour ne pas gonfler un coffre synchronisé.
			for (const leftover of [`${vkdPath}`, `${vkdPath}-shm`, `${vkdPath}-wal`]) {
				rmSync(leftover, { force: true });
			}
			return { outputPath: dxfPath, fromCache: false, log: `[dwg2dxf a échoué, converti par vikiCAD]\n${log}` };
		} catch (fallbackErr) {
			const fe = fallbackErr as ConversionError;
			if (fe.kind === "unusable") {
				// Les deux voies ont rendu un code de succès avec un DXF inutilisable :
				// on enterre la conversion pour que la réouverture réponde tout de suite.
				markConversionUnusable(cacheDir, sourcePath, sourcePath, fe.message);
				throw new ConversionError(`Conversion inutilisable : ${fe.message}`, fe.log, "unusable");
			}
			if (pe.kind === "unusable") {
				// La voie principale a écrit un DXF inutilisable et la voie de secours
				// n'a pas abouti (elle peut coûter des minutes) : on retient le verdict
				// pour que la réouverture réponde immédiatement au lieu de refaire
				// cette double tentative.
				markConversionUnusable(
					cacheDir,
					sourcePath,
					sourcePath,
					`${pe.message} ; secours vikiCAD : ${fe.message}`
				);
			}
			throw new ConversionError(
				`Aucune des deux voies n'a pu lire ce DWG.\n— dwg2dxf : ${pe.message}\n— vikiCAD : ${fe.message}`,
				`${pe.log ?? ""}\n---\n${fe.log ?? ""}`.trim()
			);
		}
	}
}


/** Extensions Gerber/perçage prises en charge (sans .txt, trop générique pour
    être capturé). gm13/gm15/gm16 = calques mécaniques Altium, gpt/gpb = plans
    d'alimentation — le vault en est plein (Aki3, AGC) et sans eux les kits
    s'affichaient amputés. */
export const GERBER_EXTENSIONS = [
	"gtl", "gbl", "gts", "gbs", "gto", "gbo", "gtp", "gbp",
	"gko", "gm1", "gm13", "gm15", "gm16", "gbr", "drl",
];

/** Forets Excellon sous extension trop générique pour une capture aveugle :
    .txt (rapports, notes) et .tap (G-code CNC ailleurs). Cliquables via
    l'enregistrement séparé, mais inclus dans un KIT seulement si le CONTENU
    ressemble à de l'Excellon. */
export const DRILL_SNIFF_EXTENSIONS = ["txt", "tap"];

/** Noms courts P-CAD/Protel (kits Aki3/AGC) : cuivre TOP/BOT, masque SMT/SMB,
    sérigraphie SST/SSB, pâte SPT/SPB. Assez génériques pour exiger un sniff
    Gerber avant d'entrer dans un kit. */
export const PROTEL_GERBER_EXTENSIONS = ["top", "bot", "smt", "smb", "sst", "ssb", "spt", "spb"];

/* Ordre d'empilement d'un kit, du DESSUS au DESSOUS : comme dans sa GUI, gerbv
   dessine le PREMIER fichier de la ligne de commande par-dessus les autres
   (vérifié visuellement : l'ordre inverse noie le cuivre top sous le plan bottom).
   Les plans (gpt/gpb) vont tout au fond : ce sont de grandes nappes pleines. */
const KIT_STACK_ORDER = ["drl", "txt", "tap", "gko", "gm1", "gm13", "gm15", "gm16",
	"gtp", "spt", "gts", "smt", "gto", "sst", "gtl", "top",
	"gbl", "bot", "gbo", "ssb", "gbs", "smb", "gbp", "spb", "gpt", "gpb"];

/* Palette pour fond blanc, alpha pour voir les couches au travers.
   Les noms courts Protel héritent des couleurs de leurs jumeaux Altium. */
const KIT_COLORS: Record<string, string> = {
	gtl: "#cc2200aa", gbl: "#0033ccaa", top: "#cc2200aa", bot: "#0033ccaa",
	gts: "#88008855", gbs: "#00888855", smt: "#88008855", smb: "#00888855",
	gto: "#111111ff", gbo: "#555555ff", sst: "#111111ff", ssb: "#555555ff",
	gtp: "#99775577", gbp: "#77995577", spt: "#99775577", spb: "#77995577",
	gko: "#009900ff", gm1: "#009900ff",
	gm13: "#009900ff", gm15: "#009900ff", gm16: "#009900ff",
	gpt: "#cc220055", gpb: "#0033cc55",
	drl: "#222222ff", txt: "#222222ff", tap: "#222222ff",
};
const MONO_COLOR = "#1a5fb4";

function extOf(path: string): string {
	const m = /\.([^.]+)$/.exec(path);
	return m ? m[1].toLowerCase() : "";
}

/** Un .TXT voisin est retenu comme Excellon seulement si son début y ressemble. */
function looksLikeExcellon(path: string): boolean {
	try {
		const head = readFileSync(path, { encoding: "latin1", flag: "r" }).slice(0, 400);
		return /^(M48|%|;|METRIC|INCH)/m.test(head);
	} catch {
		return false;
	}
}

/** Un .top/.bot/… voisin est retenu comme Gerber seulement si le contenu suit. */
function looksLikeGerber(path: string): boolean {
	try {
		const head = readFileSync(path, { encoding: "latin1", flag: "r" }).slice(0, 800);
		return /%(FS|MO|ADD|AM)|^G04/m.test(head);
	} catch {
		return false;
	}
}

/** Les calques frères d'un fichier Gerber (même dossier), ordonnés pour l'empilement. */
export function findKitSiblings(sourcePath: string, listDir: (dir: string) => string[]): string[] {
	const dir = dirname(sourcePath);
	const entries = listDir(dir);
	const picked: string[] = [];
	for (const name of entries) {
		const full = join(dir, name);
		const ext = extOf(name);
		if (GERBER_EXTENSIONS.includes(ext)) picked.push(full);
		else if (DRILL_SNIFF_EXTENSIONS.includes(ext) && looksLikeExcellon(full)) picked.push(full);
		else if (PROTEL_GERBER_EXTENSIONS.includes(ext) && looksLikeGerber(full)) picked.push(full);
	}
	picked.sort((a, b) => {
		const ia = KIT_STACK_ORDER.indexOf(extOf(a));
		const ib = KIT_STACK_ORDER.indexOf(extOf(b));
		return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib) || a.localeCompare(b);
	});
	return picked;
}

/** Gerber/Excellon → SVG via gerbv. Un seul calque, ou un kit complet ordonné. */
export async function convertGerberToSvg(
	tools: ToolPaths,
	layerPaths: string[],
	cacheDir: string,
	opts: { force?: boolean } = {}
): Promise<ConversionResult> {
	mkdirSync(cacheDir, { recursive: true });
	const key = cacheKey(layerPaths.join("\n"));

	if (!opts.force) {
		const cached = cachedIfFresh(cacheDir, key, layerPaths, "svg");
		if (cached) return { outputPath: cached, fromCache: true, log: "" };
	}

	const svgPath = join(cacheDir, `${key}.svg`);
	const args = ["-x", "svg", "-o", svgPath, "-b", "#ffffff"];
	for (const layer of layerPaths) {
		const color = layerPaths.length === 1 ? MONO_COLOR : KIT_COLORS[extOf(layer)] ?? "#666666aa";
		args.push("-f", color, layer);
	}
	const { stdout, stderr } = await execFileP(tools.gerbvPath, args);
	if (!existsSync(svgPath)) {
		throw new ConversionError("gerbv n'a pas produit de SVG", stdout + stderr);
	}
	writeMeta(cacheDir, key, layerPaths);
	return { outputPath: svgPath, fromCache: false, log: stderr };
}

/** SchDoc Altium → SVG via python-altium (vendorisé dans tools/). */
export async function convertSchdocToSvg(
	tools: ToolPaths,
	sourcePath: string,
	cacheDir: string,
	opts: { force?: boolean } = {}
): Promise<ConversionResult> {
	mkdirSync(cacheDir, { recursive: true });
	const key = cacheKey(sourcePath);

	if (!opts.force) {
		const cached = cachedIfFresh(cacheDir, key, [sourcePath], "svg");
		if (cached) return { outputPath: cached, fromCache: true, log: "" };
	}

	const svgPath = join(cacheDir, `${key}.svg`);
	// cwd = dossier du script : altium.py fait `import vector` depuis son propre dossier.
	const { stdout, stderr } = await execFileP(tools.python3Path, [tools.altiumPyPath, sourcePath], {
		cwd: dirname(tools.altiumPyPath),
	});
	assertSvgContent(stdout, "python-altium", stderr);
	writeFileSync(svgPath, stdout, "utf-8");
	writeMeta(cacheDir, key, [sourcePath]);
	return { outputPath: svgPath, fromCache: false, log: stderr };
}

/**
 * Bibliothèque Altium .SchLib → planche-contact SVG via schlibgrid.py
 * (script à nous, dans le même dossier que le python-altium vendorisé).
 */
export async function convertSchlibToSvg(
	tools: ToolPaths,
	sourcePath: string,
	cacheDir: string,
	opts: { force?: boolean } = {}
): Promise<ConversionResult> {
	mkdirSync(cacheDir, { recursive: true });
	const key = cacheKey(`schlibgrid:${sourcePath}`);

	if (!opts.force) {
		const cached = cachedIfFresh(cacheDir, key, [sourcePath], "svg");
		if (cached) return { outputPath: cached, fromCache: true, log: "" };
	}

	const scriptPath = join(dirname(tools.altiumPyPath), "schlibgrid.py");
	const svgPath = join(cacheDir, `${key}.svg`);
	const { stdout, stderr } = await execFileP(tools.python3Path, [scriptPath, sourcePath], {
		cwd: dirname(tools.altiumPyPath),
	});
	assertSvgContent(stdout, "schlibgrid", stderr);
	writeFileSync(svgPath, stdout, "utf-8");
	writeMeta(cacheDir, key, [sourcePath]);
	return { outputPath: svgPath, fromCache: false, log: stderr };
}

// LibreOffice ne tolère qu'une instance à la fois par profil utilisateur :
// on met les conversions en file (profil partagé dans le cache) plutôt que
// de payer un profil jetable par document.
let sofficeChain: Promise<unknown> = Promise.resolve();
function withSoffice<T>(job: () => Promise<T>): Promise<T> {
	const next = sofficeChain.then(job, job);
	sofficeChain = next.catch(() => undefined);
	return next;
}

/** pdfinfo vit dans le même paquet (poppler-utils) que pdftocairo : on le
 * cherche à côté, sinon dans le PATH. */
function pdfinfoPathFrom(pdftocairoPath: string): string {
	const sibling = join(dirname(pdftocairoPath), "pdfinfo");
	return existsSync(sibling) ? sibling : "pdfinfo";
}

/**
 * Dessin lisible par LibreOffice Draw (Visio .vsd/.vsdx, métafichiers
 * .emf/.wmf) → une page SVG par page du document, via PDF intermédiaire :
 * soffice --headless → PDF, pdfinfo → nombre de pages, pdftocairo -svg →
 * chaque page. Le PDF ne survit pas à la conversion.
 */
export async function convertDrawToSvgPages(
	tools: ToolPaths,
	sourcePath: string,
	cacheDir: string,
	opts: { force?: boolean } = {}
): Promise<PagedConversionResult> {
	mkdirSync(cacheDir, { recursive: true });
	const key = cacheKey(`draw2svg:${sourcePath}`);
	const countPath = join(cacheDir, `${key}.pagecount`);
	const pagePath = (n: number) => join(cacheDir, `${key}-p${n}.svg`);

	if (!opts.force) {
		const cached = cachedIfFresh(cacheDir, key, [sourcePath], "pagecount");
		if (cached) {
			const count = Number(readFileSync(countPath, "utf-8"));
			const pages = Array.from({ length: count }, (_, i) => pagePath(i + 1));
			if (count >= 1 && pages.every((p) => existsSync(p))) {
				return { pages, fromCache: true, log: "" };
			}
		}
	}

	// 1) source → PDF (LibreOffice headless, sérialisé)
	const workDir = join(cacheDir, `${key}.lo`);
	rmSync(workDir, { recursive: true, force: true });
	mkdirSync(workDir, { recursive: true });
	const profileUrl = pathToFileURL(join(cacheDir, "lo-profile")).href;
	const lo = await withSoffice(() =>
		execFileP(tools.sofficePath, [
			"--headless",
			`-env:UserInstallation=${profileUrl}`,
			"--convert-to",
			"pdf",
			"--outdir",
			workDir,
			sourcePath,
		])
	);
	const pdfName = readdirSync(workDir).find((f) => f.toLowerCase().endsWith(".pdf"));
	if (!pdfName) {
		throw new ConversionError(
			"LibreOffice n'a pas produit de PDF (format non reconnu par Draw ?)",
			`${lo.stdout}\n${lo.stderr}`.trim()
		);
	}
	const pdfPath = join(workDir, pdfName);

	// 2) nombre de pages
	const info = await execFileP(pdfinfoPathFrom(tools.pdftocairoPath), [pdfPath]);
	const pagesMatch = /^Pages:\s+(\d+)/m.exec(info.stdout);
	if (!pagesMatch) {
		throw new ConversionError("pdfinfo n'a pas donné le nombre de pages", info.stdout + info.stderr);
	}
	const count = Number(pagesMatch[1]);

	// 3) une page SVG par page
	const logs: string[] = [lo.stderr.trim()];
	const pages: string[] = [];
	for (let n = 1; n <= count; n++) {
		const out = pagePath(n);
		const res = await execFileP(tools.pdftocairoPath, ["-svg", "-f", String(n), "-l", String(n), pdfPath, out]);
		if (res.stderr.trim()) logs.push(res.stderr.trim());
		if (!existsSync(out)) {
			throw new ConversionError(`pdftocairo n'a pas produit la page ${n}`, logs.join("\n"));
		}
		pages.push(out);
	}

	rmSync(workDir, { recursive: true, force: true });
	writeFileSync(countPath, String(count), "utf-8");
	writeMeta(cacheDir, key, [sourcePath]);
	return { pages, fromCache: false, log: logs.filter(Boolean).join("\n") };
}
