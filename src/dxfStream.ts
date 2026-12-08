/**
 * Préparation et découpage du texte DXF **en flux** : le fichier n'est jamais
 * matérialisé en entier, ni en texte, ni en tableau de lignes.
 *
 * Pourquoi. Le plan de 75 Mo du coffre de Lex donne, via LibreDWG 0.15, un DXF
 * de **420 801 629 caractères / 25 844 626 enregistrements**. Le préparer d'un
 * bloc coûtait 27 s et 6,5 Go ; le donner d'un bloc à `DxfParser.parseSync`
 * coûte 9,4 s et **4,5 Go de tas** (mesuré le 2026-12-07 : 51,7 M chaînes de
 * ligne + 1,65 M objets d'entité), alors que la construction de la scène qui
 * suit ne demande que 2,95 s et 71 Mo de tampons. Tout le coût est donc dans le
 * « tout d'un coup » : mémoire et latence viennent de la matérialisation, pas
 * du travail utile.
 *
 * Deux machines, alimentées par les mêmes tranches de texte décodé :
 *
 * 1. `DxfStreamMachine` refait EXACTEMENT ce que faisaient, d'un bloc,
 *    `completeDxfEnding` puis `prepareDxfText` puis `stripHatchBoundaryRefs` :
 *    recollage des valeurs coupées, tabulations des textes, casse des styles de
 *    cotation, purge des références 97/330 des HATCH, complément du groupe EOF.
 *    Elle rend du texte préparé au fil de l'eau et compte au passage ce que
 *    `validateDxfText` mesure (mêmes règles, mêmes phrases de refus).
 * 2. `DxfEntityChunker` découpe ce texte préparé en paquets d'entités complètes,
 *    analysables un par un par `DxfParser.parseSync` (paquets de ~1 Mo au lieu
 *    de 420 Mo), sans jamais couper une POLYLINE de ses VERTEX ni un INSERT de
 *    ses ATTRIB.
 *
 * Optimisation qui rend le débit acceptable : tant qu'une paire code/valeur est
 * recopiée telle quelle, elle n'est pas recopiée ligne par ligne — on recopie la
 * TRANCHE d'origine entre deux modifications. Sur un DXF produit par dwg2dxf
 * (0 valeur coupée, 0 tabulation mesurés sur les 25,8 M d'enregistrements du
 * plan de Montréal) cela revient à un `slice` par tranche.
 *
 * Module PUR (aucune dépendance Node) : testé sous Node, utilisé par le plugin.
 *
 * Limites connues, assumées et documentées :
 * - le blanc de fin de flux n'est pas retiré ici (`completeDxfEnding` fait
 *   `replace(/\s+$/, "")`) : l'écrivain de l'artefact préparé rogne les blancs
 *   finaux. Comparer les sorties se fait donc après ce rognage ;
 * - un fichier qui se termine sur une ligne de CODE sans valeur produirait un
 *   groupe 0/EOF séparé là où l'ancien code recollait « EOF » à la valeur
 *   manquante. Aucun fichier réel du corpus n'est dans ce cas (mesuré : les 896
 *   DXF du dossier de Lex se terminent tous sur un enregistrement complet).
 */
import { DxfCounters, DxfCounterMachine, DxfVerdict, verdictFromCounters } from "./dxfValidate";

/** Largeur d'un taquet de tabulation, en caractères. */
const TAB_WIDTH = 4;

/**
 * Remplace les tabulations par des espaces jusqu'au taquet suivant, comme le
 * ferait un terminal. Le compteur de colonne repart à chaque `\P` (le saut de
 * ligne interne des MTEXT), sinon l'alignement dériverait de ligne en ligne.
 */
export function expandDxfTabs(value: string, tabWidth = TAB_WIDTH): string {
	if (!value.includes("\t")) return value;
	// `\P` littéral (barre oblique inverse + P) : séparateur de lignes MTEXT
	return value
		.split("\\P")
		.map((segment) => {
			let out = "";
			for (const ch of segment) {
				if (ch === "\t") {
					out += " ".repeat(tabWidth - (out.length % tabWidth));
				} else {
					out += ch;
				}
			}
			return out;
		})
		.join("\\P");
}

/** Vrai si la ligne est un code de groupe (entier, espaces de bourrage tolérés). */
export function isGroupCodeLine(line: string): boolean {
	let i = 0;
	const n = line.length;
	while (i < n && (line.charCodeAt(i) === 32 || line.charCodeAt(i) === 9)) i++;
	if (i < n && line.charCodeAt(i) === 45) i++;
	let digits = 0;
	while (i < n) {
		const c = line.charCodeAt(i);
		if (c < 48 || c > 57) break;
		digits++;
		i++;
	}
	if (digits === 0) return false;
	while (i < n && (line.charCodeAt(i) === 32 || line.charCodeAt(i) === 9)) i++;
	return i === n;
}

/** Vrai si la ligne ne contient que des blancs. */
export function isBlankLine(line: string): boolean {
	for (let i = 0; i < line.length; i++) {
		const c = line.charCodeAt(i);
		if (c !== 32 && c !== 9 && c !== 13) return false;
	}
	return true;
}

/**
 * Préparation du texte DXF en flux.
 *
 * `push(tranche)` rend le texte préparé des enregistrements COMPLETS de la
 * tranche ; une paire code/valeur qui chevauche la fin de tranche est reportée
 * à la tranche suivante. `flush()` rend la fin, groupe 0/EOF complété si absent.
 */
export class DxfStreamMachine {
	/** Nombre de caractères produits (progression). */
	produced = 0;
	/** Nombre de paires code/valeur terminées. */
	pairs = 0;
	/** Usage des blocs par les INSERT/DIMENSION (décision de mise à plat). */
	readonly blockUse = new Map<string, number>();
	/** Contrôle de lisibilité : mêmes règles que `validateDxfText`. */
	readonly counters = new DxfCounterMachine();

	/** Report : fin de tranche non encore émise (une paire, ou une ligne). */
	private partial = "";
	private out: string[] = [];
	/** Un saut de ligne est dû entre le dernier remplacement et la suite. */
	private pendingNewline = false;
	/** Curseur de la suite recopiable telle quelle, pendant un `scan`. */
	private runFrom = 0;

	/* ---- état de préparation (celui de `prepareDxfText`) ---- */
	private expectCode = true;
	/** Enregistrement courant (valeur d'un code 0). */
	private record = "";
	/** NOM EN MAJUSCULES → orthographe exacte déclarée dans la table DIMSTYLE. */
	private readonly dimStyleNames = new Map<string, string>();

	/* ---- paire en cours ---- */
	private pairCode: string | null = null;
	private pairStart = 0;
	private codeEnd = 0;
	/** Offsets de la première ligne de valeur de la paire (-1 : aucune). */
	private valueStart = -1;
	private valueEnd = -1;
	/** Valeur transformée ou recollée (null : recopier la tranche telle quelle). */
	private pairValue: string | null = null;
	/** Offset juste après le saut de ligne de la dernière ligne de la paire. */
	private pairEnd = 0;
	private pairDropped = false;

	/* ---- purge des frontières de HATCH ---- */
	private inHatch = false;
	private dropping330 = false;

	/**
	 * État AVANT la paire en cours. La dernière paire d'une tranche est reportée
	 * et re-scannée : ses effets sur l'état doivent donc être annulés, sinon une
	 * paire re-jouée (le couple 97/330 d'une HATCH, par exemple) verrait un état
	 * déjà avancé. Mesuré : sans cette restauration, un 330 restait dans le flux
	 * quand la tranche tombait entre le 97 et lui.
	 */
	private snapRecord = "";
	private snapInHatch = false;
	private snapDropping330 = false;
	private snapSawEof = false;

	/** Le dernier enregistrement lu est-il 0/EOF ? */
	private sawEof = false;
	/** Le flux brut s'est-il arrêté juste après un saut de ligne ? */
	private rawEndsWithNewline = false;

	/**
	 * Alimente avec une tranche de texte (déjà décodée en UTF-8).
	 * @returns le texte préparé des enregistrements complets de la tranche.
	 */
	push(text: string): string {
		if (text === "") return "";
		// Normalisation CRLF : `prepareDxfText` retire un « \r » final de chaque
		// ligne ; le faire une fois par tranche coûte ~0,4 s sur 420 Mo et rend
		// la recopie à l'identique possible.
		const s = (this.partial + text).replace(/\r\n/g, "\n");
		this.partial = "";
		this.rawEndsWithNewline = s.endsWith("\n");
		this.out = [];
		this.runFrom = 0;
		this.expectCode = this.pairCode === null ? this.expectCode : true;

		const incompleteStart = this.scan(s, false);

		let consumedEnd: number;
		if (this.pairCode !== null) {
			// La dernière paire peut encore recevoir une ligne de continuation :
			// elle est reportée TELLE QUELLE et re-scannée avec la tranche suivante.
			this.pushRun(s, this.pairStart);
			consumedEnd = this.pairStart;
			this.partial = s.slice(this.pairStart);
			this.pairCode = null;
			this.pairValue = null;
			this.pairDropped = false;
			this.valueStart = -1;
			this.valueEnd = -1;
			this.expectCode = true;
			// La paire reportée sera re-jouée : on rend à l'état sa valeur d'avant.
			this.record = this.snapRecord;
			this.inHatch = this.snapInHatch;
			this.dropping330 = this.snapDropping330;
			this.sawEof = this.snapSawEof;
		} else if (incompleteStart >= 0) {
			this.pushRun(s, incompleteStart);
			consumedEnd = incompleteStart;
			this.partial = s.slice(incompleteStart);
		} else {
			this.pushRun(s, s.length);
			consumedEnd = s.length;
		}
		// Le contrôle ne voit que ce qui est définitivement consommé : le report
		// sera compté à la tranche suivante, jamais deux fois.
		this.counters.feedRange(s, 0, consumedEnd);
		return this.take();
	}

	/** Fin de flux : complète le groupe 0/EOF manquant et rend le reste. */
	flush(): string {
		this.out = [];
		this.runFrom = 0;

		if (this.partial !== "") {
			const s = this.partial;
			this.partial = "";
			this.rawEndsWithNewline = false;
			this.scan(s, true);
			this.emitPair(s);
			this.pushRun(s, s.length);
			this.counters.feedRange(s, 0, s.length);
		} else {
			this.emitPair("");
			this.endedWithNewline = true;
		}

		if (!this.sawEof) {
			// `completeDxfEnding` : LibreDWG n'écrit pas toujours le groupe final,
			// et le scanner de dxf-viewer refuse alors le flux. Ce complément n'est
			// PAS compté par le contrôle : il ne fait pas partie du fichier lu.
			if (this.out.length > 0 && !this.lastPieceEndsWithNewline()) this.out.push("\n");
			const s = "0\nEOF\n";
			this.runFrom = 0;
			this.scan(s, true);
			this.emitPair(s);
			this.pushRun(s, s.length);
		}
		return this.take();
	}

	/** Le flux brut s'est-il arrêté juste après un saut de ligne ? */
	private endedWithNewline = false;

	/** Verdict de lisibilité du flux consommé jusqu'ici. */
	verdict(): DxfVerdict {
		return verdictFromCounters(this.countersSnapshot());
	}

	/** Compteurs bruts (pour l'artefact préparé). */
	countersSnapshot(): DxfCounters {
		return this.counters.end(this.endedWithNewline || (this.partial === "" && this.rawEndsWithNewline));
	}

	private take(): string {
		this.out.push("");
		const text = this.out.join("");
		this.produced += text.length;
		return text;
	}

	private lastPieceEndsWithNewline(): boolean {
		for (let i = this.out.length - 1; i >= 0; i--) {
			const p = this.out[i];
			if (p.length === 0) continue;
			return p.endsWith("\n");
		}
		return false;
	}

	/** Pousse la suite recopiable [runFrom, upTo) puis avance le curseur. */
	private pushRun(s: string, upTo: number): void {
		const end = this.pairCode !== null ? Math.min(upTo, this.pairStart) : upTo;
		if (end > this.runFrom) this.pushPiece(s.slice(this.runFrom, end));
		this.runFrom = upTo;
	}

	private pushPiece(piece: string): void {
		if (piece === "") return;
		if (this.pendingNewline) {
			this.pendingNewline = false;
			this.out.push("\n");
		}
		this.out.push(piece);
	}

	/**
	 * Parcourt les lignes complètes de `s`.
	 * @returns l'offset de la ligne incomplète (-1 si `s` finit sur un saut).
	 */
	private scan(s: string, complete: boolean): number {
		const n = s.length;
		let lineStart = 0;
		let pos = 0;
		while (pos < n) {
			const nl = s.indexOf("\n", pos);
			if (nl === -1) {
				if (!complete) return lineStart;
				this.handleLine(s, lineStart, n, n);
				return -1;
			}
			this.handleLine(s, lineStart, nl, nl + 1);
			pos = nl + 1;
			lineStart = pos;
		}
		return -1;
	}

	private handleLine(s: string, lineStart: number, lineEnd: number, nextLine: number): void {
		if (this.expectCode) {
			const raw = s.slice(lineStart, lineEnd);
			if (isGroupCodeLine(raw)) {
				this.emitPair(s);
				this.snapRecord = this.record;
				this.snapInHatch = this.inHatch;
				this.snapDropping330 = this.dropping330;
				this.snapSawEof = this.sawEof;
				this.pairCode = raw.trim();
				this.pairStart = lineStart;
				this.codeEnd = lineEnd;
				this.valueStart = -1;
				this.valueEnd = -1;
				this.pairValue = null;
				this.pairDropped = false;
				this.pairEnd = nextLine;
				this.expectCode = false;
				return;
			}
			if (isBlankLine(raw)) {
				// ligne vide entre deux paires : retirée du flux
				this.emitPair(s);
				this.pushRun(s, lineStart);
				this.runFrom = nextLine;
				return;
			}
			// Valeur coupée par le writer (dwg2dxf coupe à 254 octets) : recollée
			// à la valeur de la paire en cours, avec une espace comme l'ancien code.
			this.emitPairIfNoValue(s);
			if (this.pairCode !== null && (this.valueStart >= 0 || this.pairValue !== null)) {
				if (this.pairValue === null) this.pairValue = s.slice(this.valueStart, this.valueEnd);
				this.pairValue = `${this.pairValue} ${raw}`;
				this.pairEnd = nextLine;
				this.pushRun(s, lineStart);
				this.runFrom = nextLine;
			} else {
				// ligne orpheline : ignorée
				this.pushRun(s, lineStart);
				this.runFrom = nextLine;
			}
			return;
		}

		// Ligne de valeur.
		this.expectCode = true;
		this.valueStart = lineStart;
		this.valueEnd = lineEnd;
		this.pairEnd = nextLine;
		this.applyValue(s, lineStart, lineEnd);
	}

	/** Une paire sans valeur ne peut pas être recollée : on la clôt. */
	private emitPairIfNoValue(s: string): void {
		if (this.pairCode !== null && this.valueStart < 0 && this.pairValue === null) {
			this.emitPair(s);
		}
	}

	/** Applique transformations et règles de purge à la valeur lue. */
	private applyValue(s: string, lineStart: number, lineEnd: number): void {
		const code = this.pairCode ?? "";
		const raw = s.slice(lineStart, lineEnd);

		if (code === "0") {
			this.record = raw.trim();
			this.sawEof = this.record === "EOF";
			this.inHatch = this.record === "HATCH";
			this.dropping330 = false;
			return;
		}

		if (this.inHatch) {
			if (code === "97") {
				this.pairDropped = true;
				this.dropping330 = true;
				return;
			}
			if (code === "330" && this.dropping330) {
				this.pairDropped = true;
				this.dropping330 = false;
				return;
			}
			this.dropping330 = false;
		}

		if (code === "2" && this.record === "DIMSTYLE") {
			const name = raw.trim();
			this.dimStyleNames.set(name.toUpperCase(), name);
			return;
		}
		if (code === "3" && this.record === "DIMENSION") {
			const exact = this.dimStyleNames.get(raw.trim().toUpperCase());
			if (exact !== undefined && exact !== raw.trim()) this.pairValue = exact;
			return;
		}
		if (code === "1" || code === "3") {
			// Une tabulation n'a pas de glyphe : dxf-viewer la remplace par son
			// caractère de substitution (losanges à l'écran, signalé par Lex).
			if (raw.indexOf("\t") >= 0) this.pairValue = expandDxfTabs(raw);
		}
	}

	/** Émet la paire en cours (recopie à l'identique, remplacement, ou purge). */
	private emitPair(s: string): void {
		if (this.pairCode === null) return;
		this.pairs++;
		// Usage des blocs compté ICI (une paire n'est émise qu'une fois, même si
		// elle a été reportée puis re-jouée) : il décide de la mise à plat des
		// blocs, comme la première passe de `DxfScene.Build`.
		if (s !== "" && this.valueStart >= 0 && this.pairCode === "2" && (this.record === "INSERT" || this.record === "DIMENSION")) {
			const name = s.slice(this.valueStart, this.valueEnd).trim();
			this.blockUse.set(name, (this.blockUse.get(name) ?? 0) + 1);
		}

		if (this.pairDropped) {
			this.pushRun(s, this.pairStart);
			this.runFrom = this.pairEnd;
		} else if (this.pairValue !== null || this.valueStart < 0) {
			// Remplacement : la paire sort de la suite recopiable.
			this.pushRun(s, this.pairStart);
			const codeText = s.slice(this.pairStart, this.codeEnd);
			if (this.pendingNewline) {
				this.pendingNewline = false;
				this.out.push("\n");
			}
			this.out.push(codeText);
			if (this.valueStart >= 0 || this.pairValue !== null) {
				const valueText =
					this.pairValue !== null ? this.pairValue : s.slice(this.valueStart, this.valueEnd);
				this.out.push("\n");
				this.out.push(valueText);
			}
			this.pendingNewline = true;
			this.runFrom = this.pairEnd;
		}

		this.pairCode = null;
		this.pairValue = null;
		this.pairDropped = false;
		this.valueStart = -1;
		this.valueEnd = -1;
	}
}

/** En-tête DXF et paquets d'entités rendus par le découpeur. */
export interface DxfChunkBatch {
	/** Tout ce qui précède la section ENTITIES (livré une seule fois, avant les paquets). */
	preamble?: string;
	/** Paquets d'entités complètes : texte DXF nu, à envelopper dans une section. */
	chunks: string[];
}

/**
 * Découpe le texte DXF préparé en paquets d'entités complètes.
 *
 * Le découpage ne tombe jamais au milieu d'un groupe : une POLYLINE garde ses
 * VERTEX et son SEQEND, un INSERT garde ses ATTRIB (dxf-viewer n'a pas de
 * handler VERTEX : c'est le parseur POLYLINE qui les avale).
 */
export class DxfEntityChunker {
	/** Nombre d'entités visées par paquet. */
	readonly entitiesPerChunk: number;

	private hold = "";
	/** Offset de la première ligne non encore traitée dans `hold`. */
	private lineStart = 0;
	/** Offset du début du paquet (ou du préambule) dans `hold`. */
	private keepStart = 0;
	/** Offset de la ligne de CODE de la paire courante. */
	private codePairStart = 0;
	private expectCode = true;
	private afterSection = false;
	private sectionPairStart = -1;
	private inEntities = false;
	private closed = false;
	private entities = 0;
	private awaitChildren = false;
	private preambleDelivered = false;

	constructor(entitiesPerChunk = 4000) {
		this.entitiesPerChunk = entitiesPerChunk;
	}

	/** Vrai si la section ENTITIES a été trouvée. */
	get foundEntities(): boolean {
		return this.inEntities || this.closed;
	}

	/** Alimente avec du texte préparé ; rend ce qui est complet. */
	push(text: string): DxfChunkBatch {
		if (text !== "") this.hold += text;
		const chunks = this.scan();
		const preamble = this.takePreamble();
		this.compact();
		return preamble === undefined ? { chunks } : { preamble, chunks };
	}

	/** Fin de flux : rend le dernier paquet. */
	flush(): DxfChunkBatch {
		const chunks = this.scan();
		if (!this.closed && this.inEntities) {
			const text = this.hold.slice(this.keepStart);
			if (text.trim() !== "") chunks.push(text);
			this.keepStart = this.hold.length;
		}
		this.closed = true;
		const preamble = this.takePreamble();
		return preamble === undefined ? { chunks } : { preamble, chunks };
	}

	private preambleText: string | null = null;

	private takePreamble(): string | undefined {
		if (this.preambleDelivered || this.preambleText === null) return undefined;
		this.preambleDelivered = true;
		return this.preambleText;
	}

	/** Parcourt les paires complètes de `hold`, rend les paquets terminés. */
	private scan(): string[] {
		const chunks: string[] = [];
		const s = this.hold;
		let pos = this.lineStart;
		let lineStart = this.lineStart;
		while (!this.closed) {
			const nl = s.indexOf("\n", pos);
			if (nl === -1) break;
			const lineEnd = nl;
			const nextLine = nl + 1;
			const raw = s.slice(lineStart, lineEnd);

			if (this.expectCode) {
				if (isGroupCodeLine(raw)) {
					this.code = raw.trim();
					this.codePairStart = lineStart;
					this.expectCode = false;
				}
				lineStart = nextLine;
				pos = nextLine;
				continue;
			}

			this.expectCode = true;
			const code = this.code;
			if (code === "0") {
				const record = raw.trim();
				if (record === "SECTION") {
					this.afterSection = true;
					this.sectionPairStart = this.codePairStart;
				} else if (record === "ENDSEC" && this.inEntities) {
					const text = s.slice(this.keepStart, this.codePairStart);
					if (text.trim() !== "") chunks.push(text);
					this.keepStart = this.codePairStart;
					this.inEntities = false;
					this.closed = true;
				} else if (this.inEntities) {
					const child = record === "VERTEX" || record === "SEQEND" || record === "ATTRIB";
					if (!child && !this.awaitChildren && this.entities >= this.entitiesPerChunk) {
						chunks.push(s.slice(this.keepStart, this.codePairStart));
						this.keepStart = this.codePairStart;
						this.entities = 0;
					}
					if (!child) {
						this.entities++;
						this.awaitChildren = record === "POLYLINE" || record === "INSERT";
					}
				}
			} else if (code === "2" && this.afterSection) {
				this.afterSection = false;
				if (raw.trim().toUpperCase() === "ENTITIES" && !this.inEntities) {
					this.preambleText = s.slice(0, this.sectionPairStart);
					this.inEntities = true;
					this.keepStart = nextLine;
					this.entities = 0;
					this.awaitChildren = false;
				}
			}

			lineStart = nextLine;
			pos = nextLine;
		}
		this.lineStart = lineStart;
		return chunks;
	}

	/** Libère le texte consommé (le paquet en cours reste dans `hold`). */
	private compact(): void {
		const drop = this.closed ? this.hold.length : this.keepStart;
		if (drop <= 0) return;
		this.hold = this.hold.slice(drop);
		this.lineStart -= drop;
		this.keepStart -= drop;
	}

	private code = "";
}
