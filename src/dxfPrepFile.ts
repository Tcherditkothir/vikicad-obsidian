/**
 * Artefact DXF préparé : la préparation en flux (`DxfStreamMachine`) écrit son
 * résultat dans le cache, et le verdict de lisibilité est rendu AVANT toute
 * analyse.
 *
 * Pourquoi un artefact plutôt que « préparation → worker » en un seul passage :
 * le contrôle de lisibilité ne conclut qu'à la fin du flux. Or c'est lui qui
 * empêche un DXF empoisonné (hachures au type de courbe 0) d'être donné au
 * lecteur, qui boucle dessus et gèle la fenêtre — mesuré le 2026-12-07, refus en
 * 299 ms. Sans artefact, il faudrait analyser avant de savoir, et le gel
 * reviendrait par la porte de derrière. En prime, l'artefact sert le REGEN et la
 * réouverture sans relire ni repréparer : sur le plan de 75 Mo, cela évite 25 s
 * à chaque recadrage automatique.
 *
 * Le fichier préparé vit dans le cache du plugin, HORS du coffre synchronisé
 * (voir `getCacheDir` dans main.ts) : 369 Mo par plan n'ont rien à faire dans un
 * coffre à 93 % que Syncthing réplique.
 */
import { createReadStream } from "fs";
import {
	closeSync,
	existsSync,
	ftruncateSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
	writeSync,
} from "fs";
import { join } from "path";

import { DxfStreamMachine } from "./dxfStream";
import { DxfCounters, DxfVerdict, verdictFromCounters } from "./dxfValidate";

/**
 * Version des règles de préparation. À incrémenter dès qu'une transformation de
 * `DxfStreamMachine` change : un artefact d'une version antérieure ne vaut plus.
 */
export const PREP_RULES_VERSION = 1;

/** Taille de lecture (mémoire bornée : une tranche à la fois). */
const READ_CHUNK_BYTES = 4 << 20;

export interface PreparedMeta {
	/** Empreinte de la source, pour invalider l'artefact quand elle change. */
	source: { path: string; mtimeMs: number; size: number };
	rules: number;
	/** Longueur du texte préparé, en caractères. */
	chars: number;
	counters: DxfCounters;
	verdict: DxfVerdict;
	/** Usage des blocs (INSERT/DIMENSION), pour la mise à plat côté worker. */
	blockUse: Record<string, number>;
	/** Durée de la préparation, en secondes (mesure). */
	seconds: number;
}

export interface PreparedArtifact {
	preparedPath: string;
	meta: PreparedMeta;
	fromCache: boolean;
}

function stampOf(path: string): PreparedMeta["source"] {
	const st = statSync(path);
	return { path, mtimeMs: st.mtimeMs, size: st.size };
}

function sameStamp(a: PreparedMeta["source"], b: PreparedMeta["source"]): boolean {
	return a.path === b.path && a.mtimeMs === b.mtimeMs && a.size === b.size;
}

/** Rogne les blancs finaux du fichier (ce que fait `completeDxfEnding` en tête). */
function trimTrailingWhitespace(fd: number, size: number): number {
	const window = Math.min(64 * 1024, size);
	if (window === 0) return size;
	const buf = Buffer.allocUnsafe(window);
	readSync(fd, buf, 0, window, size - window);
	let i = window - 1;
	while (i >= 0 && (buf[i] === 0x20 || buf[i] === 0x09 || buf[i] === 0x0a || buf[i] === 0x0d)) i--;
	const trimmed = size - (window - 1 - i);
	if (trimmed !== size) ftruncateSync(fd, trimmed);
	return trimmed;
}

/**
 * Prépare le DXF (ou réutilise l'artefact) et rend le verdict.
 *
 * @param key identifiant de cache (même clé que le DXF converti voisin)
 * @param onProgress (caractères préparés, octets lus, octets totaux)
 */
export async function prepareDxfArtifact(
	dxfPath: string,
	cacheDir: string,
	key: string,
	opts: { force?: boolean; onProgress?: (chars: number, bytes: number, total: number) => void } = {}
): Promise<PreparedArtifact> {
	mkdirSync(cacheDir, { recursive: true });
	const preparedPath = join(cacheDir, `${key}.prep`);
	const metaPath = join(cacheDir, `${key}.prep.json`);
	const source = stampOf(dxfPath);

	if (!opts.force && existsSync(preparedPath) && existsSync(metaPath)) {
		try {
			const meta = JSON.parse(readFileSync(metaPath, "utf-8")) as PreparedMeta;
			if (meta.rules === PREP_RULES_VERSION && sameStamp(meta.source, source) && meta.verdict.ok) {
				return { preparedPath, meta, fromCache: true };
			}
		} catch {
			// métadonnées illisibles : on reprépare
		}
	}

	const startedAt = Date.now();
	const machine = new DxfStreamMachine();
	const tmpPath = `${preparedPath}.tmp`;
	// « w+ » : il faut RELIRE la fin du fichier pour rogner les blancs finaux.
	const fd = openSync(tmpPath, "w+");
	let bytes = 0;
	let chars = 0;
	/** Octets réellement écrits (l'UTF-8 n'a pas la même longueur que les caractères). */
	let written = 0;
	try {
		const decoder = new TextDecoder("utf-8");
		const stream = createReadStream(dxfPath, { highWaterMark: READ_CHUNK_BYTES });
		for await (const chunk of stream) {
			const buf = chunk as Buffer;
			bytes += buf.length;
			const piece = machine.push(decoder.decode(buf, { stream: true }));
			if (piece !== "") {
				written += writeSync(fd, piece);
				chars += piece.length;
			}
			opts.onProgress?.(chars, bytes, source.size);
		}
		const tailPiece = `${decoder.decode(new ArrayBuffer(0), { stream: false })}${machine.flush()}`;
		if (tailPiece !== "") {
			written += writeSync(fd, tailPiece);
			chars += tailPiece.length;
		}
		// Les blancs finaux rognés ne comptent pas dans la longueur publiée.
		chars -= written - trimTrailingWhitespace(fd, written);
	} finally {
		closeSync(fd);
	}

	const counters = machine.countersSnapshot();
	const verdict = verdictFromCounters(counters);
	const meta: PreparedMeta = {
		source,
		rules: PREP_RULES_VERSION,
		chars,
		counters,
		verdict,
		blockUse: Object.fromEntries(machine.blockUse),
		seconds: +((Date.now() - startedAt) / 1000).toFixed(2),
	};

	if (verdict.ok) {
		renameSync(tmpPath, preparedPath);
	} else {
		// Un DXF refusé n'a aucune raison d'occuper des centaines de Mo : le
		// verdict est retenu, l'artefact ne l'est pas.
		rmSync(tmpPath, { force: true });
		rmSync(preparedPath, { force: true });
	}
	writeFileSync(metaPath, JSON.stringify(meta));
	enforceCacheBudget(cacheDir, [preparedPath, metaPath]);
	return { preparedPath: verdict.ok ? preparedPath : "", meta, fromCache: false };
}

/**
 * Budget disque du cache : les artefacts de plusieurs centaines de Mo ne doivent
 * pas s'accumuler indéfiniment dans `~/.cache`. Au-delà de `CACHE_BUDGET_BYTES`,
 * on supprime les plus anciens (mtime), en épargnant les fichiers qu'on vient
 * d'écrire.
 */
export const CACHE_BUDGET_BYTES = 4 * 1024 ** 3;

export function enforceCacheBudget(cacheDir: string, keep: string[] = []): void {
	let entries: Array<{ path: string; size: number; mtimeMs: number }>;
	try {
		entries = readdirSync(cacheDir)
			.map((name) => {
				const path = join(cacheDir, name);
				try {
					const st = statSync(path);
					return st.isFile() ? { path, size: st.size, mtimeMs: st.mtimeMs } : null;
				} catch {
					return null;
				}
			})
			.filter((e): e is { path: string; size: number; mtimeMs: number } => e !== null);
	} catch {
		return;
	}
	let total = entries.reduce((sum, e) => sum + e.size, 0);
	if (total <= CACHE_BUDGET_BYTES) return;
	const protectedPaths = new Set(keep.flatMap((p) => [p, `${p}.meta.json`, `${p}.prep.json`]));
	entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
	for (const entry of entries) {
		if (total <= CACHE_BUDGET_BYTES) break;
		if (protectedPaths.has(entry.path)) continue;
		try {
			rmSync(entry.path, { force: true });
			total -= entry.size;
		} catch {
			// verrouillé : on passera au suivant
		}
	}
}
