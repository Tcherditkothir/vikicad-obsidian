#!/usr/bin/env python3
"""Preuve CDP du plugin vikiCAD Viewer dans une instance Obsidian séparée.

Trois commandes :

    proof.py setup          prépare le coffre de test (plugin déployé + cas)
    proof.py run [cas…]     lance Obsidian, ouvre chaque cas, mesure, imprime
    proof.py kill           arrête l'instance

Ce que chaque cas mesure, DANS la page (donc sensible au gel du renderer) :
  - le délai jusqu'au premier signe de rendu (canevas ou panneau),
  - le plus grand trou du fil principal (setInterval de 100 ms),
  - l'étendue/les calques/les blocs quand la scène se charge,
et, côté système, le RSS de crête du processus renderer (VmHWM).
"""
import json
import os
import shutil
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

from websockets.sync.client import connect

PORT = 9222
VAULT = "/tmp/obs-vault-mtl"
USER_DATA = "/tmp/obs-h"
PLUGIN_SRC = Path(__file__).resolve().parents[2]
OBSIDIAN = "/opt/Obsidian/obsidian"
DWG2DXF_0133 = "/home/lex/.local/bin/dwg2dxf"
DWG2DXF_015 = str(Path.home() / "vikicad-deps/install-0.15/bin/dwg2dxf")
CORPUS = Path(
    "/mnt/ssd120/ConceptsVariables/Concepts Variables/11-TPlants/DATA/exemples/"
    "Autocad_donnees/base de donnee"
)

CASES = {
    "poison": "essais/poison-0.13.dxf",
    "template": "essais/TEMPLATE COMPLET YVES REV.6.dwg",
    "a30": "essais/A-30 ET RTE 116.dwg",
    "carto": "essais/info_index_carto_1000.dxf",
    "montreal": "essais/Fond de plan montreal.dwg",
}


# ---------------------------------------------------------------- CDP
def targets():
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{PORT}/json", timeout=5) as r:
            return [t for t in json.load(r) if t.get("type") == "page"]
    except (urllib.error.URLError, OSError, ValueError):
        return []


def ev(expr, timeout=30.0, awaitp=True):
    ts = targets()
    if not ts:
        return ("no-target", None)
    with connect(ts[0]["webSocketDebuggerUrl"], max_size=64 * 1024 * 1024) as ws:
        ws.send(
            json.dumps(
                {
                    "id": 1,
                    "method": "Runtime.evaluate",
                    "params": {
                        "expression": expr,
                        "awaitPromise": awaitp,
                        "returnByValue": True,
                        "userGesture": True,
                    },
                }
            )
        )
        deadline = time.time() + timeout
        while time.time() < deadline:
            try:
                msg = json.loads(ws.recv(timeout=max(0.1, deadline - time.time())))
            except TimeoutError:
                return ("timeout", None)
            if msg.get("id") != 1:
                continue
            res = msg.get("result", {})
            if "exceptionDetails" in res:
                return ("error", str(res["exceptionDetails"].get("text"))[:400])
            return ("ok", res.get("result", {}).get("value"))
    return ("timeout", None)


def wait_ready(limit=90):
    start = time.time()
    while time.time() - start < limit:
        st, val = ev("!!(window.app && window.app.workspace && window.app.workspace.activeLeaf)", 5)
        if st == "ok" and val:
            return True
        time.sleep(1)
    return False


def renderer_hwm_mb():
    """RSS de crête (VmHWM) du processus renderer d'Obsidian, en Mo."""
    total = 0
    try:
        out = subprocess.run(["ps", "-eo", "pid,args"], capture_output=True, text=True).stdout
    except OSError:
        return None
    for line in out.splitlines():
        if "obsidian" not in line or "--type=renderer" not in line:
            continue
        pid = line.strip().split()[0]
        try:
            with open(f"/proc/{pid}/status") as f:
                for l in f:
                    if l.startswith("VmHWM:"):
                        total += int(l.split()[1])
        except OSError:
            continue
    return round(total / 1024) if total else None


# ---------------------------------------------------------------- setup
def setup():
    shutil.rmtree(VAULT, ignore_errors=True)
    essais = Path(VAULT) / "essais"
    plug = Path(VAULT) / ".obsidian" / "plugins" / "vikicad-viewer"
    essais.mkdir(parents=True)
    plug.mkdir(parents=True)

    # Plugin : les octets DÉPLOYÉS, pas ceux du dépôt (sha256 comparé).
    for name in ("main.js", "dxf-worker.js", "manifest.json", "styles.css"):
        shutil.copy2(PLUGIN_SRC / name, plug / name)
    shutil.copytree(PLUGIN_SRC / "tools" / "fonts", plug / "tools" / "fonts", dirs_exist_ok=True)
    (Path(VAULT) / ".obsidian" / "community-plugins.json").write_text('[\n  "vikicad-viewer"\n]\n')

    # data.json : chemins d'outils absolus, ceux du poste.
    (plug / "data.json").write_text(
        json.dumps(
            {
                "vikicadCliPath": "/home/lex/projects/vikiCAD/build/release/cli/vikicad-cli",
                "dwg2dxfPath": DWG2DXF_015,
            },
            indent=1,
        )
    )

    # Cas d'essai.
    shutil.copy2(CORPUS / "TEMPLATES/A-30 ET RTE 116.dwg", essais / "A-30 ET RTE 116.dwg")
    shutil.copy2(CORPUS / "Fond de plan MTL/FICHIER INSTALLATION CAD/TEMPLATE COMPLET YVES REV.6.dwg", essais / "TEMPLATE COMPLET YVES REV.6.dwg")
    shutil.copy2(CORPUS / "Fond de plan MTL/Fond de plan montreal.dwg", essais / "Fond de plan montreal.dwg")
    carto = CORPUS / "Fond de plan MTL/info_index_carto_1000.dxf"
    if carto.exists():
        shutil.copy2(carto, essais / "info_index_carto_1000.dxf")
    else:
        shutil.copy2(CORPUS / "Fond de plan MTL/Update 2017-2019/info_index_carto_1000.dxf", essais / "info_index_carto_1000.dxf")

    # DXF empoisonné : celui que LibreDWG 0.13.3 écrit pour TEMPLATE (22 arêtes
    # de hachure au type de courbe 0) — la cause du gel historique.
    poison = essais / "poison-0.13.dxf"
    subprocess.run(
        [DWG2DXF_0133, "-o", str(poison), str(essais / "TEMPLATE COMPLET YVES REV.6.dwg")],
        check=False,
        capture_output=True,
    )
    print(json.dumps({p.name: p.stat().st_size for p in sorted(essais.iterdir())}, indent=1))


# ---------------------------------------------------------------- run
def launch():
    Path(USER_DATA).mkdir(parents=True, exist_ok=True)
    # Disposition neuve : une vue DWG laissée ouverte par la mesure précédente
    # serait restaurée au démarrage et Obsidian abandonne une vue différée au
    # bout de 10 s (`Failed to load deferred view`) — bruit de harnais.
    Path(VAULT, ".obsidian", "workspace.json").unlink(missing_ok=True)
    stamp = int(time.time() * 1000)
    Path(USER_DATA, "obsidian.json").write_text(
        json.dumps({"vaults": {"deadbeef": {"path": VAULT, "ts": stamp, "open": True}}})
    )
    log = open("/tmp/obs-vault-mtl.log", "w")
    proc = subprocess.Popen(
        [
            "xvfb-run", "-a", "-s", "-screen 0 1600x1000x24", OBSIDIAN,
            f"--user-data-dir={USER_DATA}", "--no-sandbox", "--disable-dev-shm-usage",
            "--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader",
            f"--remote-debugging-port={PORT}", "--enable-logging=stderr",
        ],
        stdout=log,
        stderr=subprocess.STDOUT,
        start_new_session=True,
    )
    return proc


def open_case(rel, limit):
    """Ouvre un fichier et mesure ; tout se passe DANS la page."""
    ev("(async()=>{for (const l of app.workspace.getLeavesOfType('vikicad-dwg-view')) l.detach();"
       "return true})()", 20)
    expr = """
    (async () => {
      const T0 = performance.now();
      const gaps = [];
      let last = T0;
      const timer = setInterval(() => { const n = performance.now(); gaps.push(Math.round(n - last)); last = n; }, 100);
      const done = () => { clearInterval(timer); const g = gaps.slice().sort((a,b)=>a-b);
        return {samples: g.length, median: g.length ? g[Math.floor(g.length/2)] : null,
                max: g.length ? g[g.length-1] : null}; };
      app.workspace.openLinkText(%r, '', false);
      let seen = null;
      while (performance.now() - T0 < %d) {
        const panel = document.querySelector('.vikicad-info-panel');
        const canvas = document.querySelector('.vikicad-view-container canvas');
        const overlay = document.querySelector('.vikicad-status-overlay');
        if (!seen && (panel || canvas)) seen = {ms: Math.round(performance.now() - T0),
                                                kind: panel ? 'panel' : 'canvas',
                                                overlay: overlay ? overlay.textContent : null};
        const v = app.workspace.activeLeaf.view;
        const b = v && v.viewer && v.viewer.bounds;
        if (panel) return {kind: 'panel', elapsed: Math.round(performance.now() - T0), seen, title: panel.querySelector('h3').textContent,
                           text: panel.innerText.slice(0, 500), gaps: done()};
        if (b) return {kind: 'loaded', elapsed: Math.round(performance.now() - T0), seen,
                       bounds: {dx: Math.round(b.maxX - b.minX), dy: Math.round(b.maxY - b.minY)},
                       layers: v.viewer.layers ? v.viewer.layers.size : null,
                       blocks: v.viewer.blocks ? v.viewer.blocks.size : null,
                       batches: v.viewer._batches ? null : null,
                       overlay_left: overlay ? overlay.textContent : null,
                       gaps: done()};
        await new Promise(r => setTimeout(r, 100));
      }
      return {kind: 'timeout', seen, gaps: done(), body: document.body.innerText.slice(0, 300)};
    })()
    """ % (rel, int(limit * 1000))
    st, val = ev(expr, limit + 20)
    return {"case": rel, "cdp": st, "result": val}


def ensure_instance():
    """Lance l'instance séparée si elle ne tourne pas, et attend qu'elle réponde."""
    if targets():
        return True
    launch()
    return wait_ready()


def ensure_plugin():
    """Active le plugin communautaire (coffre neuf = mode restreint)."""
    st, is_on = ev("!!(app.plugins && app.plugins.isEnabled('vikicad-viewer'))", 10)
    if not is_on:
        ev("(async()=>{await app.plugins.setEnable(true);"
           "await app.plugins.enablePlugin('vikicad-viewer');return true})()", 40)
        ev("(async()=>{for (const l of app.workspace.getLeavesOfType('empty')) l.detach();return true})()", 10)
    return ev("!!(app.plugins && app.plugins.isEnabled('vikicad-viewer'))", 10)[1]


def run(names):
    if not Path(VAULT).exists():
        print(json.dumps({"error": "coffre absent : lancer setup"}))
        return 1
    proc = None
    if not targets():
        proc = launch()
        if not wait_ready():
            print(json.dumps({"error": "Obsidian pas prêt (voir /tmp/obs-vault-mtl.log)"}))
            return 1
    st, is_on = ev("!!(app.plugins && app.plugins.isEnabled('vikicad-viewer'))", 10)
    if not is_on:
        ev("(async()=>{await app.plugins.setEnable(true);"
           "await app.plugins.enablePlugin('vikicad-viewer');return true})()", 40)
        ev("(async()=>{for (const l of app.workspace.getLeavesOfType('empty')) l.detach();return true})()", 10)

    out = []
    for name in names:
        rel = CASES[name]
        limit = 300 if name == "montreal" else 120
        res = open_case(rel, limit)
        res["renderer_hwm_mb"] = renderer_hwm_mb()
        res["cache_dir"] = sorted(os.listdir("/home/lex/.cache/vikicad-viewer")) if Path("/home/lex/.cache/vikicad-viewer").exists() else []
        out.append(res)
        print(json.dumps(res, ensure_ascii=False))
        sys.stdout.flush()
    if proc is not None:
        print(json.dumps({"instance": "laissée en vie pour enchaîner", "pid": proc.pid}))
    return 0


def kill():
    """Arrête l'instance séparée (profil /tmp/obs-h) : le lanceur xvfb-run et,
    à défaut, le binaire Obsidian lui-même."""
    out = subprocess.run(["ps", "-eo", "pid,args"], capture_output=True, text=True).stdout
    killed = []
    for line in out.splitlines():
        if "xvfb-run" in line and "obs-h" in line:
            pid = line.strip().split()[0]
            subprocess.run(["kill", pid], check=False)
            killed.append(pid)
    # Le lanceur xvfb-run ne tue pas son enfant : on tue aussi les processus
    # Obsidian du profil séparé (motif exact, pour ne pas viser la session de Lex).
    for line in out.splitlines():
        if "--user-data-dir=/tmp/obs-h" in line and "pkill" not in line:
            pid = line.strip().split()[0]
            subprocess.run(["kill", pid], check=False)
            killed.append(pid)
    # Laisse le port CDP se libérer avant un relancement.
    for _ in range(30):
        if not targets():
            break
        time.sleep(0.5)
    print(json.dumps({"killed": killed}))
    return 0


def main():
    cmd = sys.argv[1] if len(sys.argv) > 1 else "run"
    if cmd == "setup":
        setup()
        return 0
    if cmd == "run":
        names = sys.argv[2:] or list(CASES)
        if "--keep" not in sys.argv:
            # Mesure propre : toujours une instance neuve (le bundle déployé change
            # d'une mesure à l'autre et Obsidian ne recharge pas les plugins).
            kill()
        return run(names)
    if cmd == "kill":
        return kill()
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main())
