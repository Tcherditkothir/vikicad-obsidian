# Journal de développement — vikiCAD Viewer (plugin Obsidian)

Antéchronologique : l'entrée la plus récente en tête. Chaque entrée dit ce qui est
livré, pourquoi, et la preuve mesurée.

## 2026-12-08 — L'aiguillage DWG vient de vikiCAD ; dwg2dxf devient facultatif (carte `t_d9cd5e9e`)

**Le défaut.** Le plugin tenait sa propre idée de ce que vikiCAD sait lire (ordre figé
dwg2dxf → vikiCAD, puis l'inverse) et traitait le réglage `dwg2dxf` comme **obligatoire** — chemin
vide = ligne de réglages en erreur — alors que le lecteur natif de vikiCAD lit désormais tout le
corpus. Deux tables de versions, deux réponses possibles pour un même fichier.

**Livré.**

1. **`src/dwgRoute.ts` — la décision est EMPRUNTÉE.** `askDwgRoute()` appelle
   `vikicad-cli dwg-route` (verbe livré par vikiCAD DWG-C4), qui lit six octets et répond
   `native | converter | refused`. `refused` arrête tout : aucun convertisseur n'est lancé, la cause
   et le remède du produit deviennent le message du panneau. La partie décision (analyse de la
   réponse, étiquettes de cache, ordre des voies) est un module pur, couvert par
   `tests/dwgRoute.test.mjs` (5 cas).
2. **L'ordre des voies est mesuré, pas deviné.** dwg2dxf reste **prioritaire pour l'affichage**
   quand il est configuré : il expanse les blocs (le DXF des plans de 496/545 Mo pèse 2,4/2,7 Go et
   porte 8,4 M entités de blocs) et garde les styles de cote, là où le lecteur natif **compte** les
   entités possédées par un bloc sans les instancier (politique de palier P2) et où l'export DXF de
   vikiCAD écrase les styles de cote (cotes 35× constatées par Lex sur
   `Domaine_Bichonnerie_BelleMaison.dwg`). Le lecteur natif est la voie qui rend le plugin
   **indépendant de LibreDWG** quand dwg2dxf n'est pas configuré.
3. **`dwg2dxf` facultatif.** Chemin vide = état normal : la ligne s'intitule « Chemin de dwg2dxf
   (facultatif) », la sonde répond « facultatif — non configuré (le lecteur natif de vikiCAD lit les
   DWG) » sans la compter comme une erreur, et la conversion ne lance l'outil que s'il est configuré.
   Le panneau d'introduction ne dit plus « .dwg converti une fois par dwg2dxf ».
4. **Cache invalidé par producteur.** La clé porte désormais le producteur de la première voie
   tentée (`dwg:dwg2dxf:<chemin>` / `dwg:vikicad:<chemin>`) : les entrées fabriquées par l'ancienne
   voie (clé = chemin seul) ne sont plus jamais relues et sont supprimées au passage
   (`dropLegacyDwgEntry`), et changer le réglage dwg2dxf change la clé — donc l'artefact est refait
   au lieu d'être servi avec les défauts de l'autre producteur.
5. **Budget partagé, refus avant préparation** (`src/dxfBudget.ts`). Un DXF au-delà de 2 Go est
   refusé **avant** d'être préparé : préparer 2,4 Go de texte coûtait ~40 s et 2,4 Go de disque pour
   un verdict déjà connu. Le verdict est **final** (`too-large`) : aucune autre voie n'est tentée
   (elle rendrait un DXF plus gros ou moins complet, jamais mieux), il est enterré dans le cache, et
   le panneau « DXF trop volumineux » garde ses remèdes.
6. **Remèdes réordonnés** dans tous les panneaux d'échec : réexport DXF depuis AutoCAD / ouverture du
   DWG dans vikiCAD (lecture native) d'abord, dwg2dxf plus récent ensuite — l'ordre du produit.

**Preuve.** Bundle construit puis **déployé** dans
`/mnt/ssd120/ConceptsVariables/.obsidian/plugins/vikicad-viewer` : `main.js` sha256
`fdcf3d5e13631b382369dddb438a99148a7a7ed498cd86bdca28a69a7002adb6`, `dxf-worker.js`
`3dcda405613f6eb697a85512929f83d0c4974f5b527158d216f745cba2c7e948`. Instance Obsidian **séparée**
(profil `/tmp/obs-c4`, coffre de test monté avec les octets DÉPLOYÉS et des liens vers les trois DWG
du coffre — le coffre vivant de Lex est ouvert, on n'y lance aucune instance) :

- plugin **chargé** : vues enregistrées `dwg`/`dxf` → `vikicad-dwg-view`, `vkd` → `vikicad-vkd-view`,
  `step`/`stp` → `vikicad-mesh3d-view` ; le bundle chargé contient bien le code neuf
  (`dwg-route` et le garde-fou de budget présents dans les octets lus par `app.vault.adapter`) ;
- `papineau -marie-anne.dwg` (8,5 Mo) — canevas **1,8 s**, 1 954 × 1 391, 36 calques ;
- `info_index_carto_1000-1.dwg` (1,3 Mo) — canevas **0,4 s**, 64 calques ;
- `Fond de plan montreal.dwg` (72 Mo) — canevas **17,2 s**, 27,5 s au total, 35 223 × 11 024,
  57 calques, renderer 1 155 Mo de crête, plus grand trou du fil principal **208 ms** ;
- `Fond de plan montreal Natacha.dwg` (496 Mo) → panneau **« DXF trop volumineux »** nommé :
  « DXF de 2408 Mo, au-delà du budget de flux de 2 Go : il ne sera ni préparé ni analysé », verdict
  enterré (réouverture instantanée) ; `Natacha - Update 1.dwg` (545 Mo) → même verdict à 2 673 Mo.

Les deux plans de 496/545 Mo ne s'affichent donc pas dans Obsidian, et c'est **dit** : leur DXF
(dwg2dxf 0.15) pèse plus que le budget de la fenêtre, et la voie native rendrait un dessin
incomplet (blocs comptés, non instanciés) — le panneau renvoie à vikiCAD, qui les lit nativement en
20,4 s / 821 Mo et 19,7 s / 887 Mo (mesuré côté vikiCAD).

## 2026-12-07 — Le plan de 75 Mo s'affiche : préparation et analyse par flux (carte `t_8481d3e3`)

**Le mur, mesuré.** `DxfParser.parseSync` sur le DXF de 421 Mo du plan de Montréal
coûte **9,4 s et 4,5 Go de tas** (51,7 M chaînes de ligne + 1,65 M objets
d'entité retenus), alors que la construction de scène qui suit ne demande que
**2,95 s et 71 Mo de tampons**. Tout le coût était donc dans le « tout d'un
coup » : ni la tessellation, ni la conversion, ni le disque. Le fichier :
1 217 841 LINE, 203 448 TEXT, 119 863 LWPOLYLINE (1,67 M sommets), 66 252 ARC,
26 227 CIRCLE, 17 792 ELLIPSE, 3 548 POINT, 5 blocs, 0 INSERT, 57 calques,
**0 valeur coupée**, 0 tabulation — mais 51,7 M lignes en CRLF.

**Deux machines, un seul passage sur les octets.**

1. `src/dxfStream.ts` — `DxfStreamMachine` refait exactement
   `completeDxfEnding` + `prepareDxfText` + `stripHatchBoundaryRefs` sur des
   tranches de 4 Mo (recollage des valeurs coupées, tabulations, casse des styles
   de cote, purge 97/330 des HATCH, complément du groupe EOF) et compte au
   passage les mêmes mesures que `validateDxfText`. `DxfEntityChunker` découpe
   ensuite en paquets d'entités complètes (jamais au milieu d'une POLYLINE ni
   d'un INSERT), ~1 Mo chacun.
2. `src/dxfSceneStream.ts` — `buildSceneStreamed` fait dans le worker les trois
   phases de `DxfScene.Build` (en-tête+tables+blocs, définitions de blocs avec
   mise à plat décidée par l'usage compté pendant la préparation, puis entités
   une par une, oubliées dès qu'elles sont décomposées). Seule concession : la
   classe interne `Block` n'étant pas exportée par dxf-viewer 1.0.48, elle est
   récupérée par une scène sonde vide (erreur nommée si la bibliothèque change).

**Équivalence, pas approximation.** Le texte préparé en flux a le **même
sha256** que l'ancien `prepareDxfText` d'un bloc sur le plan (2bf1c229…,
369 112 376 caractères), et la scène produite a **le même hash de tampons**
(sommets + indices + transformations + lots + calques + bornes) que
`DxfScene.Build` sur quatre fichiers réels, dont le plan : 337 lots, 55 Mo de
sommets, 16,5 Mo d'indices, 57 calques. Chaîne complète hors Obsidian : 469 Mo
de RSS de crête pour préparer puis analyser les 421 Mo (contre 4,5 Go pour le
seul parse d'avant).

**Preuve dans une instance séparée** (coffre de test, Obsidian 1.15.1,
Xvfb + CDP, `main.js` sha256 `f64ae629…`, `dxf-worker.js` `3dcda405…`) :

| Cas | Avant | Après |
|---|---|---|
| `Fond de plan montreal.dwg` (75 Mo → DXF 421 Mo) | panneau « trop volumineux », refusé | **affiché** : 35 223 × 11 024, 57 calques, 2 blocs — froid : canevas 19,9 s, plan en ~30 s, **trou max 358 ms**, **RSS 1 157 Mo** ; chaud : 11,2 s, trou max 256 ms, 1 169 Mo |
| DXF 0.13.3 de TEMPLATE (22 hachures invalides) | gel, CDP muet | panneau « DXF illisible » en **723 ms**, 431 Mo |
| `TEMPLATE COMPLET YVES REV.6.dwg` | canevas 3,4 s | canevas **1,66 s**, 38 118 × 16 750, 40 calques, 870 blocs |
| `A-30 ET RTE 116.dwg` | canevas 2,7 s | canevas **1,53 s**, 587 159 × 10 079 440, 77 calques, 530 blocs |
| `info_index_carto_1000.dxf` (5,3 Mo) | canevas 223 ms | canevas **202 ms**, 64 calques |

REGEN (recentrage de la précision float32) passe désormais par l'option
`streamOrigin` au lieu de réécrire le texte : origine déplacée de
(269 574, 5 029 681) à (267 147, 5 029 478), 12,9 s, trou max 262 ms.

**Le cache sort du coffre (décision produit).** Un plan de 75 Mo laisse 421 Mo de
DXF **et** 369 Mo de DXF préparé : les loger dans un coffre synchronisé (Syncthing)
et plein à 93 % n'a aucun sens pour un artefact régénérable. `getCacheDir()`
pointe donc sur `~/.cache/vikicad-viewer` (surchargeable par
`VIKICAD_VIEWER_CACHE_DIR`), avec un budget de 4 Go et éviction des plus anciens,
et `onload` vide l'ancien `cache/` du coffre — uniquement les noms que le plugin
écrit lui-même (`<16 hex>.<dxf|vkd|obj|svg|prep>` et leurs `.json`) : mesuré,
3 Mo retirés et un fichier étranger laissé intact. Si Lex préfère un autre
emplacement (autre disque), c'est la variable d'environnement, pas le code.

**Outils de mesure livrés avec le correctif** (il doit être rejouable) :
`npm test` (9 cas : équivalence octet pour octet sur cas limites + corpus réel +
empreinte épinglée du plan), `npm run test:scene` (équivalence de scène sur un ou
plusieurs DXF), `tests/proof/proof.py` (preuve CDP : coffre de test, mesures de
délai, de trous et de RSS), `tests/stream-measure.mjs` (temps, débit et RSS de la
chaîne en flux hors Obsidian).

**Ce qui reste nommé.** Le premier affichage d'un plan de cette taille coûte
~30 s (10 s de conversion, 8 s de préparation, 11 s d'analyse) ; le trou maximal
(~360 ms) vient des tranches de 4 Mo préparées sur le fil principal. Le DXF
converti (421 Mo) et son préparé (369 Mo) restent sur disque jusqu'à éviction du
budget. Un DXF de plus de 2 Go est refusé avec le chiffre, avant lecture.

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
