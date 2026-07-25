# VikiCAD Viewer — plugin Obsidian

Ouvre les fichiers de CAO directement dans une note Obsidian, sans quitter le coffre.

| Extensions | Rendu | Outil |
| --- | --- | --- |
| `.stl` | 3D interactif, **sans aucune conversion** | three.js seul — pas besoin de vikiCAD |
| `.step` `.stp` | 3D interactif, couleurs comprises | `vikicad-cli` → OBJ+MTL, puis three.js |
| `.dwg` `.dxf` | 2D natif, traits fins à tout zoom | `dwg2dxf` puis `dxf-viewer` (WebGL) |
| Gerber, Excellon | 2D, calque seul ou kit complet | `gerbv` |
| `.schdoc` | schéma Altium | `python-altium` (inclus dans `tools/`) |
| `.pcbdoc` | renvoi vers les exports voisins affichables | — |

Bureau seulement (accès au système de fichiers), et tout tourne hors ligne.

## Installation

- [ ] `npm install`
- [ ] `npm run build`
- [ ] Lier le dossier dans le coffre :
      `ln -s <ce-dossier> <coffre>/.obsidian/plugins/vikicad-viewer`
- [ ] Activer « VikiCAD Viewer » dans Obsidian (Préférences ▸ Plugins communautaires)
- [ ] Vérifier les chemins d'outils dans les préférences du plugin (chaque ligne a un bouton de test)

Dépendances système : `libredwg-tools` (`dwg2dxf`), `gerbv`, `python3-olefile`,
et `vikicad-cli` pour les STEP.

## Bon à savoir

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
- Les conversions sont mises en cache dans `cache/` (invalidé sur la date et la
  taille du fichier source).
- Un DWG endommagé est signalé comme tel, avec la liste des équivalents
  affichables du même dossier.

## Licence

**GPL-3.0-or-later** — voir [LICENSE](LICENSE). Même licence que vikiCAD.

Composants tiers redistribués ou utilisés :

- `tools/python-altium/` — GPL, copie vendorisée (voir `README.vendoring.md`)
- `dxf-viewer` — MPL-2.0 · `three.js` — MIT (dépendances npm)
- `tools/fonts/DejaVuSans.ttf` — licence DejaVu (libre de redistribution)
