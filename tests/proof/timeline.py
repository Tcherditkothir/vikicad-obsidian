#!/usr/bin/env python3
"""Chronologie : texte de la surcouche (phase du plugin) et trous du fil
principal, horodatés — pour situer un gel dans la chaîne.
usage : python3 tests/proof/timeline.py <chemin-dans-le-coffre> [limite_s]
"""
import json
import sys

from proof import ev

file = sys.argv[1]
limit = int(sys.argv[2]) if len(sys.argv) > 2 else 120

from proof import ensure_instance, ensure_plugin

print("instance prête:", ensure_instance())
print("plugin actif:", ensure_plugin())
ev("(async()=>{for (const l of app.workspace.getLeavesOfType('vikicad-dwg-view')) l.detach();"
   "return true})()", 20)

expr = """
(async () => {
  const T0 = performance.now();
  const marks = [];
  let last = T0;
  let lastText = '';
  const text = () => {
    const all = document.querySelectorAll('.vikicad-status, .vikicad-status-overlay');
    return Array.from(all).map(e => e.textContent).join(' | ').slice(0, 70);
  };
  const timer = setInterval(() => {
    const n = performance.now();
    const gap = Math.round(n - last);
    last = n;
    const t = text();
    if (t !== lastText) { marks.push({t: Math.round(n - T0), kind: 'phase', text: t}); lastText = t; }
    if (gap > 150) marks.push({t: Math.round(n - T0), kind: 'gap', gap});
  }, 50);
  app.workspace.openLinkText(%r, '', false);
  let seen = null;
  while (performance.now() - T0 < %d) {
    const v = app.workspace.activeLeaf.view;
    const b = v && v.viewer && v.viewer.bounds;
    if (!seen && b) { seen = Math.round(performance.now() - T0); break; }
    await new Promise(r => setTimeout(r, 50));
  }
  clearInterval(timer);
  return {seen, marks: marks.slice(0, 40)};
})()
""" % (file, limit * 1000)
print(json.dumps(ev(expr, limit + 20), ensure_ascii=False, indent=1))
