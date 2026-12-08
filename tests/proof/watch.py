#!/usr/bin/env python3
"""Suit l'état de la vue seconde par seconde après l'ouverture d'un fichier :
type de vue, canevas, panneau, texte de statut, nombre de feuilles DWG.
usage : python3 tests/proof/watch.py <chemin-dans-le-coffre> [secondes]
"""
import json
import sys
import time

from proof import PORT, ev, targets  # noqa: F401

file = sys.argv[1]
seconds = float(sys.argv[2]) if len(sys.argv) > 2 else 60.0

from proof import ensure_instance, ensure_plugin

print("instance prête:", ensure_instance())
print("plugin actif:", ensure_plugin())
ev("(async()=>{for (const l of app.workspace.getLeavesOfType('vikicad-dwg-view')) l.detach();"
   "return true})()", 20)
ev("app.workspace.openLinkText(%r, '', false).then(()=>'opened')" % file, 20)

probe = """
(() => {
  const v = app.workspace.activeLeaf && app.workspace.activeLeaf.view;
  const s = document.querySelector('.vikicad-status');
  const p = document.querySelector('.vikicad-info-panel h3');
  return {
    type: v && v.getViewType ? v.getViewType() : null,
    dwgLeaves: app.workspace.getLeavesOfType('vikicad-dwg-view').length,
    canvas: document.querySelectorAll('.vikicad-view-container canvas').length,
    panel: p ? p.textContent : null,
    status: s ? s.textContent.slice(0, 90) : null,
  };
})()
"""
start = time.time()
while time.time() - start < seconds:
    st, val = ev(probe, 8)
    print(json.dumps({"t": round(time.time() - start, 1), "cdp": st, "state": val}, ensure_ascii=False))
    sys.stdout.flush()
    if val and val.get("canvas"):
        break
    time.sleep(2)
