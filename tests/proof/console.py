#!/usr/bin/env python3
"""Ouvre un fichier et rapporte la console du renderer + les exceptions.
usage : python3 tests/proof/console.py <chemin-dans-le-coffre> [secondes]
"""
import json
import sys
import time

from websockets.sync.client import connect

from proof import PORT, ev, targets

file = sys.argv[1]
seconds = float(sys.argv[2]) if len(sys.argv) > 2 else 45.0

from proof import ensure_instance, ensure_plugin

print("instance prête:", ensure_instance())
print("plugin actif:", ensure_plugin())
ev("(async()=>{for (const l of app.workspace.getLeavesOfType('vikicad-dwg-view')) l.detach();"
   "return true})()", 20)

ts = targets()
if not ts:
    print(json.dumps({"error": "aucune cible CDP"}))
    sys.exit(1)

with connect(ts[0]["webSocketDebuggerUrl"], max_size=64 * 1024 * 1024) as ws:
    for i, method in enumerate(("Runtime.enable", "Log.enable"), start=1):
        ws.send(json.dumps({"id": i, "method": method}))
    ws.send(
        json.dumps(
            {
                "id": 99,
                "method": "Runtime.evaluate",
                "params": {
                    "expression": f"app.workspace.openLinkText({file!r}, '', false).then(()=>'opened')",
                    "awaitPromise": True,
                    "returnByValue": True,
                },
            }
        )
    )
    deadline = time.time() + seconds
    events = []
    while time.time() < deadline:
        try:
            msg = json.loads(ws.recv(timeout=max(0.1, deadline - time.time())))
        except TimeoutError:
            break
        method = msg.get("method")
        if method == "Runtime.consoleAPICalled":
            args = [a.get("value", a.get("description", "")) for a in msg["params"].get("args", [])]
            events.append({"kind": msg["params"].get("type"), "text": " ".join(str(a) for a in args)[:300]})
        elif method == "Runtime.exceptionThrown":
            d = msg["params"].get("exceptionDetails", {})
            events.append({"kind": "EXCEPTION", "text": (d.get("exception", {}).get("description") or d.get("text") or "")[:600]})
        elif method == "Log.entryAdded":
            e = msg["params"]["entry"]
            events.append({"kind": f"log-{e.get('level')}", "text": str(e.get("text"))[:300]})
print(json.dumps(events[:60], ensure_ascii=False, indent=1))
