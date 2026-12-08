# Journal de développement — vikiCAD Viewer (plugin Obsidian)

Antéchronologique : l'entrée la plus récente en tête. Chaque entrée dit ce qui est
livré, pourquoi, et la preuve mesurée.

## 2026-12-07 — Un DXF que le lecteur ne peut pas analyser ne fige plus Obsidian (carte `t_e1b70394`)

**Le gel, reproduit et daté.** Ouvrir le DXF que LibreDWG 0.13.3 écrit pour
`TEMPLATE COMPLET YVES REV.6.dwg` (10,5 Mo → 30 526 172 o) avec le bundle
d'`origin/main` tue le renderer : `Runtime.evaluate` ne répond plus (3 timeouts
de 6 s, puis 0/5 allers-retours après coup, page à 73 % de CPU, RSS stable).
Ce n'était donc ni une lenteur ni le fichier de Lex lui-même : c'était un DXF
aux **22 arêtes de hachure au type de courbe 0** (groupe 72 hors 1..4, que
LibreDWG signale lui-même par `ERROR: Invalid HATCH.curve_type 0`) que
dxf-viewer 1.0.48 analyse en boucle.

**Trois garde-fous, du moins cher au plus cher.**

1. `src/dxfValidate.ts` (nouveau, pur, testable sous Node) juge le TEXTE avant
   de le donner au lecteur : dernier enregistrement `0/ENDSEC` ou `0/EOF`,
   autant de `ENDSEC` que de `SECTION`, une section `ENTITIES`, aucune arête de
   hachure au type invalide. Une seule passe, 313 ms sur 30 Mo, 37 ms sur 5 Mo.
   Zéro faux positif sur le corpus réel du dossier de Lex : **896 DXF, 0 refus**
   (les 896 `.dxf` de « Fond de plan MTL », 5,1 Go de dossier). Refus → panneau
   nommé, artefact du cache supprimé, verdict retenu 15 min (la réouverture
   répond en 51 ms au lieu de reconvertir).
2. `dxf-worker.js` (nouveau, construit à côté de `main.js` par
   `esbuild.config.mjs`, format iife autonome) : dxf-viewer parse et tesselise
   dans un worker, sous chien de garde (45 s sans progrès, 300 s au total) qui
   termine le worker et affiche « analyse interrompue » au lieu de laisser une
   fenêtre morte. Sans worker (fichier absent), au-delà de 8 Mo on refuse au
   lieu d'analyser sur le fil UI.
3. `prepareDxfText` / `stripHatchBoundaryRefs` lisent désormais par tranches de
   1 M de caractères au lieu de `split()` le fichier entier. Mesure du défaut :
   le DXF du plan de 75 Mo fait **420 801 629 caractères, 25 844 626
   enregistrements** ; l'ancien code fabriquait 51 millions de chaînes et
   bloquait le fil principal **plus de 330 s** (CDP muet). Au-delà de
   `MAX_PREPARE_BYTES = 96 Mo` de DXF, le plugin refuse AVANT de lire, avec les
   chiffres mesurés (65 ms et ~15 Mo de tas par Mo de DXF), et supprime
   l'artefact converti — le coffre de Lex est à 97 % et synchronisé.

**Réécritures prouvées équivalentes.** Les deux passes en flux produisent des
octets identiques aux fonctions livrées sur trois fichiers réels (1,1 / 5,3 /
30,5 Mo) et sur le DXF de 420 Mo (même sha256), et sont invariantes à la taille
de tranche (7 / 1 M / 100 003 caractères) — c'est ce test qui a attrapé le seul
bug de la réécriture (une tranche finissant au milieu d'une ligne décalait la
parité code/valeur).

**Preuve dans une instance séparée** (coffre de test, Obsidian 1.13.7 puis
1.15.1, Xvfb + CDP, `main.js` sha256 `06688d83…`) :

| Fichier | Avant (`origin/main`) | Après |
|---|---|---|
| DXF 0.13.3 de TEMPLATE (30,5 Mo, 22 hachures invalides) | gel, CDP muet | panneau « DXF illisible » en **299 ms** |
| `TEMPLATE COMPLET YVES REV.6.dwg` (LibreDWG 0.15) | — | canevas en **3,4 s**, 38 118 × 16 749, 40 calques, 870 blocs |
| `A-30 ET RTE 116.dwg` | — | canevas en **2,7 s**, 587 159 × 10 079 440, 77 calques, 530 blocs |
| `info_index_carto_1000-1.dxf` (5,3 Mo) | — | canevas en **223 ms** |
| `Fond de plan montreal.dwg` (75 Mo → DXF 421 Mo) | (conversion refusée par 0.13.3) | panneau « DXF trop volumineux » en **13,5 s** (dont 9,8 s de conversion), fenêtre réactive (trou médian 100 ms) |

**Ce qui n'est pas résolu, et qui est nommé.** Le plan de 75 Mo reste non
affichable : LibreDWG **0.15** (construit le jour même dans
`~/vikicad-deps/install-0.15`, et déjà pointé par `data.json`) le convertit en
420 Mo de DXF, au-delà du budget de préparation du plugin. Le remède est dans le
panneau (ouvrir le DWG dans vikiCAD, qui le lit nativement) ; une analyse par
flux de bout en bout reste à faire.

**Déploiement.** Le coffre de Lex reçoit `main.js` + `dxf-worker.js` (les deux
vont ensemble) et ses deux entrées de cache empoisonnées sont supprimées ;
Obsidian doit être rechargé (Ctrl+R) pour prendre le nouveau bundle.

## 2026-12-07 — Panneau de réglages : altium.py sondé avec python3 · copie du coffre LSB remise à niveau

**Livré**

- `src/settings.ts` : chaque `ToolRow` déclare sa sonde (`probe: "binary"` ou
  `"python-script"`). La ligne `altium.py` utilise la seconde.
- `checkPythonScript()` sonde le script **avec l'interpréteur `python3Path`**,
  comme le fait l'aperçu (`cliBridge` : `python3 altium.py <source>`) : `python3 -c`
  compile le fichier, importe les modules dont il dépend, puis affiche ce qu'il a
  testé. L'ancienne sonde exécutait `altium.py` directement (elle ne regardait que
  le bit exécutable, puis seulement l'existence du fichier) : un script en 644 —
  le cas d'une copie de coffre sur volume `ntfs3` — affichait toujours une erreur
  alors que l'appel réel fonctionnait.
- Les six autres lignes gardent exactement leur sonde (`checkBinary`, inchangée).

**Déploiement** : `/mnt/ssd120/LSB/.obsidian/plugins/vikicad-viewer/` remis à
niveau d'`origin/main` par copie autoportante (bundle + `tools/` + `styles.css` +
`manifest.json`), `data.json` avec chemins d'outils absolus et **sans**
`altiumPyPath` (le défaut se calcule depuis `manifest.dir`, le coffre reste
portable). Ancien bundle du 25 juillet (1 838 487 o, sha `318ce01e…`) remplacé.

**Preuve**

- `npm run build` vert (`tsc -noEmit` + esbuild production) ; `main.js`
  1 851 652 o, sha256 `6894ef06a4059d72c7659d42df644887c560d7a0eff567f5bae560e06bd57918`,
  identique entre le build et la copie déployée.
- Obsidian 1.13.7 headless (Xvfb + CDP) sur une copie du coffre portant les
  fichiers déployés : plugin chargé, **8 vues** (`vikicad-mesh3d-view`,
  `-dwg-`, `-gerber-`, `-schdoc-`, `-schlib-`, `-pcbdoc-`, `-vkd-`, `-vsd-view`),
  **42 extensions** enregistrées, onglet de réglages présent,
  `altiumPyPath` par défaut = `<dir du plugin>/tools/python-altium/altium.py`.
- Panneau de réglages, les 7 lignes de chemin testées : toutes ✓. Cas mesurés :
  `altium.py` en mode **644** → « ✓ script compilé · python 3.14.4 · olefile 0.47 » ;
  chemin inexistant → « ✗ FileNotFoundError: [Errno 2] No such file or directory » ;
  fichier non-Python → « ✗ SyntaxError: invalid syntax ».
- Aperçu réel depuis cette instance : `BDGL_QaS.SchDoc` ouvert en
  `vikicad-schdoc-view` (schéma complet rendu, capture `/tmp/obs-lsb-proof-schdoc.png`),
  cache `b932994eec56eb9f.svg` de 46 642 o — `python-altium` a bien tourné avec le
  script en 644.

**Note d'exploitation** : une instance Obsidian déjà ouverte garde l'ancien bundle
en mémoire ; le nouveau `main.js` n'est pris en compte qu'au rechargement de
l'application (Ctrl+R) ou à sa réouverture.
