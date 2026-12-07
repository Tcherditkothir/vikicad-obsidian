# Journal de développement — vikiCAD Viewer (plugin Obsidian)

Antéchronologique : l'entrée la plus récente en tête. Chaque entrée dit ce qui est
livré, pourquoi, et la preuve mesurée.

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
