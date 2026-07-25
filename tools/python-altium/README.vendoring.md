# python-altium — copie vendorisée

- Source : https://github.com/vadmium/python-altium
- Commit : 9e3cf5a16150e74ba2b7e6d1f2895e0ce16b9a05 (2021-03-17)
- Licence : GPL (fichier COPYING) — compatible avec la licence GPL-3.0 du plugin.
- Rôle : convertit un `.SchDoc` Altium en SVG sur stdout (`python3 altium.py fichier.SchDoc`).
- Dépendance système : `python3-olefile` (paquet Debian/Ubuntu, déjà présent sur Vivi).

## Patches locaux (à réappliquer si on met à jour la copie)

1. `vector/base.py` et `vector/svg.py` : `from collections import Iterable`
   → `from collections.abc import Iterable` (retiré de `collections` en Python 3.10).
