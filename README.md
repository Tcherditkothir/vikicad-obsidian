# VikiCAD Viewer — plugin Obsidian

Ouvre les fichiers de CAO directement dans une note Obsidian, sans quitter le coffre.

| Extensions | Rendu | Outil |
| --- | --- | --- |
| `.step` `.stp` | 3D interactif (rotation, zoom) | `vikicad-cli` → OBJ, puis three.js |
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

- **Bouton ⟳ Regen** : recalcule la finesse des courbes pour le zoom courant et
  recentre la précision, comme la commande `REGEN` d'AutoCAD. Il se déclenche
  aussi tout seul ; le comportement est réglable dans les préférences.
- Les conversions sont mises en cache dans `cache/` (invalidé sur la date et la
  taille du fichier source).
- Un DWG endommagé est signalé comme tel, avec la liste des équivalents
  affichables du même dossier.

## Licences

Le code du plugin est de Lex Richer. Composants tiers :

- `tools/python-altium/` — GPL, copie vendorisée (voir `README.vendoring.md`)
- `dxf-viewer` — MPL-2.0 · `three.js` — MIT (dépendances npm)
- `tools/fonts/DejaVuSans.ttf` — licence DejaVu (libre de redistribution)

La présence de code GPL vendorisé oriente le plugin vers **GPL-3.0**, comme
vikiCAD ; à confirmer par un fichier `LICENSE` avant toute publication.
