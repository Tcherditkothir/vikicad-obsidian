/**
 * Script du worker d'analyse DXF.
 *
 * Il remplace le worker de dxf-viewer (`DxfViewer.SetupWorker()`) par le même
 * protocole de messages, mais il **consomme un flux** : le fil principal lui
 * pousse des tranches du DXF PRÉPARÉ (`CHUNK`), il les analyse entité par
 * entité (`buildSceneStreamed`) et renvoie la scène sérialisée.
 *
 * Pourquoi. Le worker de dxf-viewer matérialise tout : `DxfFetcher` accumule le
 * texte entier puis `DxfParser.parseSync` le découpe en 51,7 M chaînes — 4,5 Go
 * de tas et 9,4 s sur le DXF de 421 Mo du plan de 75 Mo de Lex, mesuré le
 * 2026-12-07. Le flux supprime les deux : ni texte entier, ni tableau de lignes.
 *
 * Deux garanties portées par ce fichier :
 * - le fil du renderer n'exécute que des opérations bornées (lecture de 4 Mo,
 *   `postMessage`) : c'est ce qui rend la fenêtre réactive pendant l'analyse ;
 * - le chien de garde du plugin peut tuer ce worker à tout moment : aucune
 *   ressource partagée n'est laissée dans un état incohérent.
 *
 * Le correctif des frontières de HATCH (`installHatchBoundaryFix`) est un
 * monkey-patch du prototype de `DxfScene` : il doit être installé ICI, sinon la
 * scène n'est plus construite par le code corrigé (voir l'avertissement en tête
 * de hatchBoundary.ts).
 */
import { installHatchBoundaryFix } from "./hatchBoundary";
import { buildSceneStreamed } from "./dxfSceneStream";

installHatchBoundaryFix();

/** Signature attendue par le `DxfWorker` de dxf-viewer (fil principal). */
const MSG_SIGNATURE = "DxfWorkerMsg";

interface WorkerRequest {
	signature?: string;
	seq?: number;
	type?: string;
	data?: unknown;
}

/** File d'octets poussée par le fil principal, lue par l'analyseur. */
class ByteQueue {
	private readonly queue: ArrayBuffer[] = [];
	private waiters: Array<() => void> = [];
	private closed = false;

	push(buffer: ArrayBuffer): void {
		this.queue.push(buffer);
		this.wake();
	}

	close(): void {
		this.closed = true;
		this.wake();
	}

	private wake(): void {
		const waiter = this.waiters.shift();
		if (waiter) waiter();
	}

	async read(): Promise<ArrayBuffer | null> {
		while (this.queue.length === 0) {
			if (this.closed) return null;
			await new Promise<void>((resolve) => this.waiters.push(resolve));
		}
		return this.queue.shift() as ArrayBuffer;
	}
}

let queue: ByteQueue | null = null;

function post(message: Record<string, unknown>, transfers?: Transferable[]): void {
	(message as { signature?: string }).signature = MSG_SIGNATURE;
	// `self` est un contexte de worker : `postMessage(message, transfer)` n'est pas
	// dans les surcharges DOM de TypeScript, d'où le cast.
	(self as unknown as { postMessage(m: unknown, t?: Transferable[]): void }).postMessage(message, transfers ?? []);
}

/** Décode la file en texte et signale la progression en OCTETS consommés. */
async function* decodeQueue(
	bytes: ByteQueue,
	onProgress: (consumed: number) => void
): AsyncGenerator<string> {
	const decoder = new TextDecoder("utf-8");
	let consumed = 0;
	for (;;) {
		const chunk = await bytes.read();
		if (chunk === null) break;
		consumed += chunk.byteLength;
		onProgress(consumed);
		const text = decoder.decode(new Uint8Array(chunk), { stream: true });
		if (text !== "") yield text;
	}
	const tail = decoder.decode(new ArrayBuffer(0), { stream: false });
	if (tail !== "") yield tail;
}

async function handleLoad(seq: number, data: { fonts?: string[] | null; options?: Record<string, unknown> }): Promise<void> {
	const options = (data.options ?? {}) as Record<string, unknown> & { streamTotal?: number };
	const total = typeof options.streamTotal === "number" ? options.streamTotal : null;
	const source = new ByteQueue();
	queue = source;
	try {
		const scene = await buildSceneStreamed({
			text: decodeQueue(source, (consumed) => post({ seq, type: "PROGRESS", data: { phase: "parse", size: consumed, totalSize: total } })),
			options,
			fontUrls: data.fonts ?? null,
			totalBytes: total,
			progress: (phase, size, totalSize) => post({ seq, type: "PROGRESS", data: { phase, size, totalSize } }),
		});
		const serialized = scene as { vertices: ArrayBuffer; indices: ArrayBuffer; transforms: ArrayBuffer };
		post({ seq, type: "LOAD", data: { scene } }, [serialized.vertices, serialized.indices, serialized.transforms]);
	} catch (error) {
		post({ seq, type: "LOAD", error: String((error as Error)?.stack ?? error) });
	} finally {
		queue = null;
	}
}

self.onmessage = (event: MessageEvent): void => {
	const msg = event.data as WorkerRequest;
	if (!msg || msg.signature !== MSG_SIGNATURE) return;
	switch (msg.type) {
		case "LOAD":
			void handleLoad(msg.seq ?? 0, (msg.data ?? {}) as { fonts?: string[] | null; options?: Record<string, unknown> });
			return;
		case "CHUNK": {
			const buf = (msg.data as { buf?: ArrayBuffer } | undefined)?.buf;
			if (buf) queue?.push(buf);
			return;
		}
		case "END":
			queue?.close();
			return;
		case "DESTROY":
			post({ seq: msg.seq, type: "DESTROY", data: null });
			return;
		default:
			return;
	}
};
