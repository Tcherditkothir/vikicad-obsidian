#!/usr/bin/env python3
"""Diagnostic : où sont les trous du fil principal pendant l'ouverture ?
Imprime les cinq plus grands trous, chacun daté et accompagné du texte de la
surcouche (phase du plugin) au moment du trou.
usage : python3 tests/proof/gaps.py <chemin-dans-le-coffre> [limite_s]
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
  const events = [];
  let last = T0;
  const overlay = () => {
    const o = document.querySelector('.vikicad-status-overlay');
    const s = document.querySelector('.vikicad-status');
    return (o && o.textContent) || (s && s.textContent) || '';
  };
  const timer = setInterval(() => {
    const n = performance.now();
    const gap = Math.round(n - last);
    last = n;
    if (gap > 150) events.push({t: Math.round(n - T0), gap, phase: overlay().slice(0, 60)});
  }, 50);
  app.workspace.openLinkText(%r, '', false);
  const marks = {open: Math.round(performance.now() - T0)};
  let seen = null;
  while (performance.now() - T0 < %d) {
    const v = app.workspace.activeLeaf.view;
    const b = v && v.viewer && v.viewer.bounds;
    if (!seen && b) seen = Math.round(performance.now() - T0);
    if (b) break;
    await new Promise(r => setTimeout(r, 50));
  }
  clearInterval(timer);
  return {seen, events: events.sort((a,b)=>b.gap-a.gap).slice(0, 8),
          all: events.length, marks};
})()
""" % (file, limit * 1000)
print(json.dumps(ev(expr, limit + 20), ensure_ascii=False))
