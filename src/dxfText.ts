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

/** Recolle les valeurs coupées, normalise les tabulations et la casse des styles de cote. */
export function prepareDxfText(dxfText: string): string {
	const lines = dxfText.split(/\r\n|\n/);
	const out: string[] = [];
	let expectCode = true;
	let lastValueIdx = -1;
	let currentCode = "";
	/** Type de l'enregistrement courant (valeur du code 0). */
	let currentRecord = "";
	/** NOM EN MAJUSCULES → orthographe exacte déclarée dans la table DIMSTYLE. */
	const dimStyleNames = new Map<string, string>();

	for (const line of lines) {
		if (expectCode) {
			if (/^\s*-?\d+\s*$/.test(line)) {
				out.push(line);
				currentCode = line.trim();
				expectCode = false;
			} else if (/^\s*$/.test(line)) {
				// ligne vide entre les paires (ou en fin de fichier) : à ignorer,
				// surtout ne pas la recoller sur la valeur précédente (casserait « EOF »)
			} else if (lastValueIdx >= 0) {
				out[lastValueIdx] += " " + line;
			}
			// ligne orpheline avant toute valeur : ignorée
		} else {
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
			out.push(value);
			lastValueIdx = out.length - 1;
			expectCode = true;
		}
	}
	return out.join("\n");
}
