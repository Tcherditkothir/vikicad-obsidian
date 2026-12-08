/**
 * Préparation du texte DXF avant lecture par dxf-viewer. Module pur (aucune
 * dépendance Node) : utilisé par le plugin ET le harnais navigateur.
 *
 * Deux corrections, faites en une seule passe sur les paires code/valeur :
 *
 * 1. RECOLLAGE des valeurs multi-lignes. Le format alterne strictement
 *    ligne-code (entier) / ligne-valeur, mais certains émetteurs (dwg2dxf, le
 *    DxfExporter de vikiCAD sur les textes de cote) laissent des sauts de ligne
 *    BRUTS dans les valeurs, ce qui fait dérailler les parseurs ligne à ligne.
 *
 * 2. TABULATIONS des textes converties en espaces. Une tabulation n'a pas de
 *    glyphe dans une police TTF : dxf-viewer la remplace par son caractère de
 *    substitution et l'écran se remplit de losanges (signalé par Lex sur
 *    `Domaine_Bichonnerie_BelleMaison.dwg`, dont les MTEXT alignent les montants
 *    en colonne avec des séries de tabulations).
 *
 * 3. CASSE des noms de style de cote alignée sur la table DIMSTYLE. Les noms DXF
 *    sont insensibles à la casse pour AutoCAD, mais dxf-viewer fait un `Map.get`
 *    strict : une cote référençant « STANDARD » quand la table déclare
 *    « Standard » perd son style et retombe sur les variables d'en-tête, ce qui
 *    donnait des cotes 35× trop grandes (DIMTXT 2,5 × DIMSCALE 2,5 au lieu de
 *    0,18). La section TABLES précède toujours les entités, donc une seule passe
 *    avant suffit pour construire la correspondance puis corriger les références.
 */

/** Largeur d'un taquet de tabulation, en caractères. */
const TAB_WIDTH = 4;

/**
 * Ajoute le groupe terminal `0/EOF` quand il manque.
 *
 * LibreDWG (dwg2dxf 0.13.3) n'écrit pas TOUJOURS le `EOF` final — mesuré le
 * 2026-12-07 sur trois DWG du dossier « Fond de plan MTL » : `papineau
 * -marie-anne.dwg` (1,06 Mo de DXF) finit sur `0/ENDSEC`, alors que
 * `info_index_carto_1000-1.dwg` et `TEMPLATE COMPLET YVES REV.6.dwg` (avec la
 * 0.15) finissent sur `0/EOF`. Or le scanner de dxf-viewer lève « Unexpected
 * end of input: EOF group not read before end of file » quand le flux s'arrête
 * sans ce groupe : sans ce complément, un DXF issu de dwg2dxf peut échouer pour
 * une raison qui n'appartient qu'au writer. Le fichier reste intact sur le
 * disque : le complément n'existe qu'en mémoire, pour la lecture.
 */
export function completeDxfEnding(dxfText: string): string {
	const trimmed = dxfText.replace(/\s+$/, "");
	if (/(^|\n)\s*EOF\s*$/.test(trimmed)) return dxfText;
	return `${trimmed}\n0\nEOF\n`;
}

/** Codes de groupe porteurs de texte affiché (1 = texte, 3 = suite d'un MTEXT long). */
const TEXT_CODES = new Set(["1", "3"]);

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

/**
 * Taille d'une tranche de lecture, en caractères.
 *
 * Les deux passes de texte (`prepareDxfText`, `stripHatchBoundaryRefs`) lisent
 * des DXF de plusieurs centaines de Mo : le plan de 75 Mo du coffre de Lex donne
 * un DXF de **420 801 629 caractères, 25 844 626 enregistrements**. Découper un
 * tel fichier en `split()` fabrique 51 millions de petites chaînes (plusieurs
 * Go, et le fil du renderer reste bloqué : mesuré le 2026-12-07, Obsidian ne
 * répond plus à CDP pendant plus de 330 s sur ce fichier). Les passes lisent donc
 * par tranches et n'accumulent que des morceaux de ~1 Mo : la mémoire reste
 * bornée et l'état (code attendu, valeur recollable, hachure en cours) traverse
 * les tranches.
 */
export const TEXT_CHUNK_CHARS = 1 << 20;

/** Recolle les valeurs coupées, normalise les tabulations et la casse des styles de cote. */
export function prepareDxfText(dxfText: string, chunkChars = TEXT_CHUNK_CHARS): string {
	const parts: string[] = [];
	/** Sortie accumulée, versée dans `parts` par tranches. */
	let buf = "";
	let firstLine = true;
	const emit = (line: string) => {
		if (!firstLine) buf += "\n";
		firstLine = false;
		buf += line;
		if (buf.length >= chunkChars) {
			parts.push(buf);
			buf = "";
		}
	};

	let expectCode = true;
	let currentCode = "";
	/** Type de l'enregistrement courant (valeur du code 0). */
	let currentRecord = "";
	/** Dernière valeur produite : encore recollable tant qu'aucun code ne suit. */
	let openValue: string | null = null;
	/** NOM EN MAJUSCULES → orthographe exacte déclarée dans la table DIMSTYLE. */
	const dimStyleNames = new Map<string, string>();

	const handleLine = (rawLine: string) => {
		const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
		if (expectCode) {
			if (/^\s*-?\d+\s*$/.test(line)) {
				// Un code clôt la valeur précédente, qui ne peut plus être recollée.
				if (openValue !== null) {
					emit(openValue);
					openValue = null;
				}
				emit(line);
				currentCode = line.trim();
				expectCode = false;
			} else if (/^\s*$/.test(line)) {
				// ligne vide entre les paires (ou en fin de fichier) : à ignorer,
				// surtout ne pas la recoller sur la valeur précédente (casserait « EOF »)
			} else if (openValue !== null) {
				openValue += " " + line;
			}
			// ligne orpheline avant toute valeur : ignorée
			return;
		}

		let value = line;
		if (currentCode === "0") {
			currentRecord = value.trim();
		} else if (currentCode === "2" && currentRecord === "DIMSTYLE") {
			// enregistrement de la table : l'orthographe qui fait foi
			dimStyleNames.set(value.trim().toUpperCase(), value.trim());
		} else if (currentCode === "3" && currentRecord === "DIMENSION") {
			// code 3 d'une DIMENSION = nom du style de cote
			const exact = dimStyleNames.get(value.trim().toUpperCase());
			if (exact !== undefined && exact !== value.trim()) value = exact;
		} else if (TEXT_CODES.has(currentCode)) {
			value = expandDxfTabs(value);
		}
		openValue = value;
		expectCode = true;
	};

	let pos = 0;
	const n = dxfText.length;
	while (pos < n) {
		let end = Math.min(pos + chunkChars, n);
		if (end < n) {
			// La tranche doit finir sur une ligne ENTIÈRE, sinon la fin de ligne
			// serait traitée comme une ligne à elle seule (décalage de parité) :
			// on avance jusqu'au prochain saut, jamais en arrière.
			const nl = dxfText.indexOf("\n", end);
			end = nl === -1 ? n : nl + 1;
		}
		const chunk = dxfText.slice(pos, end);
		pos = end;
		let start = 0;
		while (start < chunk.length) {
			const nl = chunk.indexOf("\n", start);
			if (nl === -1) {
				handleLine(chunk.slice(start));
				start = chunk.length;
			} else {
				handleLine(chunk.slice(start, nl));
				start = nl + 1;
			}
		}
	}
	if (openValue !== null) emit(openValue);
	parts.push(buf);
	return parts.join("");
}

