# VikiCAD Viewer — plugin Obsidian

Ouvre les fichiers de CAO directement dans une note Obsidian, sans quitter le coffre.

| Extensions | Rendu | Outil |
| --- | --- | --- |
| `.vkd` | dessin natif vikiCAD : 2D ou 3D **selon le contenu** | `vikicad-cli` (aiguillage + export) |
| `.stl` | 3D interactif, **sans aucune conversion** | three.js seul — pas besoin de vikiCAD |
| `.step` `.stp` | 3D interactif, couleurs comprises | `vikicad-cli` → OBJ+MTL, puis three.js |
| `.dwg` `.dxf` | 2D natif, traits fins à tout zoom | `dwg2dxf` puis `dxf-viewer` (WebGL) |
| `.brd` `.sch` `.lbr` | planche/schéma **EAGLE 6+** (XML), feuilles côte à côte, bibliothèques en planche-contact | `vikicad-cli` → DXF, puis `dxf-viewer` |
| `.igs` `.iges` | modèles 3D fournisseurs (surfaces) | `vikicad-cli` → OBJ, puis three.js |
| Gerber, Excellon | 2D, calque seul ou kit complet — noms courts P-CAD/Protel (`.top/.bot/.smt…`), plans `.gpt/.gpb`, mécaniques `.gm13/15/16` et forets `.tap` compris | `gerbv` |
| `.schdoc` | schéma Altium | `python-altium` (inclus dans `tools/`) |
| `.schlib` | bibliothèque Altium en **planche-contact** (une cellule par composant et par partie, nom + description dessous) | `schlibgrid.py` (à nous, dans `tools/python-altium/`) |
| `.pcbdoc` | renvoi vers les exports voisins affichables | — |
| `.vsd` `.vsdx` | dessin Visio, page par page (boutons ◀ ▶) | LibreOffice Draw → PDF, puis `pdftocairo` → SVG |
| `.emf` `.wmf` | métafichier Windows (exports Altium, vieux schémas) | même chaîne LibreOffice |

Bureau seulement (accès au système de fichiers), et tout tourne hors ligne.

## Installation

- [ ] `npm install`
- [ ] `npm run build` (produit `main.js` **et** `dxf-worker.js`)
- [ ] Lier le dossier dans le coffre (le worker est alors à côté du bundle) :
      `ln -s <ce-dossier> <coffre>/.obsidian/plugins/vikicad-viewer`
      Pour une copie autoportante (coffre synchronisé, volume `ntfs3`) :
      copier `main.js`, `dxf-worker.js`, `manifest.json`, `styles.css` et `tools/`.
      **Les deux fichiers JS vont ensemble** : sans `dxf-worker.js`, un DXF de plus
      de 8 Mo n'est pas analysé (le plugin le refuse au lieu de figer la fenêtre).
- [ ] Activer « VikiCAD Viewer » dans Obsidian (Préférences ▸ Plugins communautaires)
- [ ] Vérifier les chemins d'outils dans les préférences du plugin (chaque ligne a un bouton de test)

Dépendances système : `libredwg-tools` (`dwg2dxf`), `gerbv`, `python3-olefile`,
`libreoffice-draw` + `poppler-utils` (`pdftocairo`/`pdfinfo`) pour les
Visio/métafichiers, et `vikicad-cli` pour les STEP.

## Bon à savoir

- **VKD s'affiche DANS Obsidian.** Le format natif de vikiCAD est du SQLite,
  donc rien d'affichable tel quel : la vue interroge le fichier
  (`vikicad-cli query --describe`, sans conversion) puis aiguille — au moins
  un solide → vue 3D (export OBJ+MTL), sinon vue 2D (export DXF, mêmes
  traits fins que les DWG). Avant ça, cliquer un `.vkd` sortait d'Obsidian
  pour lancer vikiCAD.
- **Les bibliothèques Altium aussi.** Un `.SchLib` s'ouvre en planche-contact
  des symboles : les graphiques sont les mêmes records que dans les SchDoc,
  mais les broches y sont stockées en records binaires — décodés par notre
  `schlibgrid.py` (layout documenté en tête du script, validé sur les
  5778 broches du coffre). Les composants multi-parties donnent une cellule
  par partie (« (2/4) »). Les `.PcbLib` restent hors de portée (binaires,
  aucun lecteur libre).
- **Les Visio d'école et de jobs se relisent.** Un `.vsd` passe par
  LibreOffice headless (filtre libvisio) vers un PDF de travail, découpé en
  une page SVG par page ; la vue affiche la page courante avec ◀ ▶ et le
  changement de page est instantané (cache). LibreOffice n'accepte qu'une
  instance à la fois : les conversions sont mises en file, la première
  ouverture d'un lot peut donc patienter quelques secondes. Même route pour
  les `.emf`/`.wmf` (gabarits Altium, vieux exports).
- **Les vieux projets EAGLE se relisent.** Un `.brd`/`.sch` d'EAGLE 6+
  (XML) passe par l'import vikiCAD — planche aplatie par calque aux couleurs
  EAGLE, schéma avec broches/nets/étiquettes, feuilles multiples côte à
  côte — puis par le même `dxf-viewer` que les DWG. Un `.lbr` s'affiche en
  planche-contact (grille de packages et symboles, noms dessous). Les
  EAGLE 5 et moins (binaires) et les `.sch` d'autres outils sont refusés
  avec le remède en clair.
- **STL ne dépend de rien.** three.js lit le fichier directement, donc les `.stl`
  s'affichent sur n'importe quelle machine, contrairement aux `.step` qui ont
  besoin de `vikicad-cli` (Linux seulement pour l'instant). Les deux dialectes
  (ASCII et binaire) sont reconnus par le contenu : un STL binaire dont
  l'en-tête commence par le mot `solid` est courant et ne trompe pas le lecteur.
- **Couleurs des STEP.** vikiCAD lit désormais les couleurs, la transparence et
  les noms de pièces du STEP (entités `STYLED_ITEM` / `COLOUR_RGB`) et les
  transmet dans un `.mtl` à côté de l'OBJ. La barre d'outils indique combien de
  matières venaient du fichier — « aucune couleur dans le fichier » veut dire que
  le STEP n'en portait pas (fréquent en AP203), pas qu'elles ont été perdues.
- **Bouton ⟳ Regen** : recalcule la finesse des courbes pour le zoom courant et
  recentre la précision, comme la commande `REGEN` d'AutoCAD. Il se déclenche
  aussi tout seul ; le comportement est réglable dans les préférences.
- **Hachures fidèles.** dxf-viewer 1.0.48 a deux défauts sur les frontières de
  HATCH (arêtes en vrac concaténées telles quelles, et boucles perdues après
  les références d'associativité 97/330) qui inondaient des plans entiers de
  faux triangles hachurés. Le plugin les corrige lui-même (`src/hatchBoundary.ts`) :
  purge des références au chargement et ré-enchaînement eulérien des arêtes,
  seulement quand la boucle est réellement brouillée.
- Les conversions et les DXF préparés sont mis en cache **hors du coffre**, dans
  `~/.cache/vikicad-viewer` (surchargeable par `VIKICAD_VIEWER_CACHE_DIR`),
  invalidés sur la date et la taille de la source, avec un budget de 4 Go et
  éviction des plus anciens. Un plan de 75 Mo y laisse 421 Mo de DXF et 369 Mo de
  DXF préparé : rien de tout cela n'a sa place dans un coffre synchronisé.
- Les DXF sont lus et analysés **par flux** (tranches de 4 Mo, analyse entité par
  entité dans un worker) : un plan de 75 Mo s'affiche sans jamais matérialiser
  420 Mo de texte, la fenêtre restant réactive (trou maximal mesuré 358 ms, RSS
  du renderer 1,2 Go).
- Un DWG endommagé est signalé comme tel, avec la liste des équivalents
  affichables du même dossier.

## Licence

**GPL-3.0-or-later** — voir [LICENSE](LICENSE). Même licence que vikiCAD.

Composants tiers redistribués ou utilisés :

- `tools/python-altium/` — GPL, copie vendorisée (voir `README.vendoring.md`)
- `dxf-viewer` — MPL-2.0 · `three.js` — MIT (dépendances npm)
- `tools/fonts/DejaVuSans.ttf` — licence DejaVu (libre de redistribution)
