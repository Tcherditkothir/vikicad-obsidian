/**
 * Script du worker d'analyse DXF (dxf-viewer, mode worker).
 *
 * dxf-viewer parse le DXF et construit la scène (tessellation des arcs,
 * hachures, blocs) sur le fil qui exécute ce script. Le mettre dans un worker
 * est la seule façon de garantir qu'un fichier pathologique ne fige PAS
 * Obsidian : au pire le worker tourne à vide et le watchdog du plugin
 * l'interrompt (voir `DwgView.loadWithWatchdog`).
 *
 * Le correctif des frontières de HATCH (`installHatchBoundaryFix`) est un
 * monkey-patch du prototype de `DxfScene` : il doit donc être installé ICI
 * aussi, sinon la scène n'est plus construite par le code corrigé (voir
 * l'avertissement en tête de hatchBoundary.ts).
 */
import { DxfViewer } from "dxf-viewer";
import { installHatchBoundaryFix } from "./hatchBoundary";

installHatchBoundaryFix();
DxfViewer.SetupWorker();
