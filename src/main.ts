import { FileSystemAdapter, Notice, Plugin, WorkspaceLeaf } from "obsidian";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { GERBER_EXTENSIONS, PROTEL_GERBER_EXTENSIONS, ToolPaths } from "./cliBridge";
import { installHatchBoundaryFix } from "./hatchBoundary";
import { DwgView, VIEW_TYPE_DWG } from "./dwgView";
import { GerberView, VIEW_TYPE_GERBER } from "./gerberView";
import { PcbdocView, VIEW_TYPE_PCBDOC } from "./pcbdocView";
import { SchdocView, VIEW_TYPE_SCHDOC } from "./schdocView";
import { SchlibView, VIEW_TYPE_SCHLIB } from "./schlibView";
import { Mesh3dView, VIEW_TYPE_MESH3D } from "./mesh3dView";
import { VkdView, VIEW_TYPE_VKD } from "./vkdView";
import { VsdView, VIEW_TYPE_VSD } from "./vsdView";
import { guessDefaultSettings, VikicadSettingTab, VikicadViewerSettings } from "./settings";

export default class VikicadViewerPlugin extends Plugin {
	settings!: VikicadViewerSettings;

	async onload(): Promise<void> {
		await this.loadSettings();

		// Frontières de HATCH ré-enchaînées AVANT toute vue DWG/DXF (voir
		// hatchBoundary.ts : les arêtes en vrac inondaient des triangles).
		installHatchBoundaryFix();

		// Le cache a quitté le coffre synchronisé : on rend l'espace de l'ancien.
		this.migrateLegacyCache();

		this.registerView(VIEW_TYPE_MESH3D, (leaf: WorkspaceLeaf) => new Mesh3dView(leaf, this));
		this.registerView(VIEW_TYPE_DWG, (leaf: WorkspaceLeaf) => new DwgView(leaf, this));
		this.registerView(VIEW_TYPE_GERBER, (leaf: WorkspaceLeaf) => new GerberView(leaf, this));
		this.registerView(VIEW_TYPE_SCHDOC, (leaf: WorkspaceLeaf) => new SchdocView(leaf, this));
		this.registerView(VIEW_TYPE_SCHLIB, (leaf: WorkspaceLeaf) => new SchlibView(leaf, this));
		this.registerView(VIEW_TYPE_PCBDOC, (leaf: WorkspaceLeaf) => new PcbdocView(leaf, this));
		this.registerView(VIEW_TYPE_VKD, (leaf: WorkspaceLeaf) => new VkdView(leaf, this));
		this.registerView(VIEW_TYPE_VSD, (leaf: WorkspaceLeaf) => new VsdView(leaf, this));

		// .stl passe par la MÊME vue mais sans conversion : three.js le lit
		// directement, donc il marche même là où vikiCAD n'est pas installé.
		this.tryRegisterExtensions(["step", "stp", "stl", "igs", "iges"], VIEW_TYPE_MESH3D);
		this.tryRegisterExtensions(["dwg", "dxf"], VIEW_TYPE_DWG);
		// EAGLE 6+ XML : planches et schémas des vieux projets, convertis en
		// DXF par vikiCAD (aplatis par calque, feuilles côte à côte) puis lus
		// par la même vue dxf-viewer. Les EAGLE ≤5 binaires sont refusés avec
		// le remède en clair.
		this.tryRegisterExtensions(["brd", "sch", "lbr"], VIEW_TYPE_DWG);
		// .vkd : aiguillage 2D/3D selon le contenu (voir VkdView) — et surtout,
		// le fichier reste DANS Obsidian au lieu de s'ouvrir dans vikiCAD.
		this.tryRegisterExtensions(["vkd"], VIEW_TYPE_VKD);
		// .tap est cliquable (nos 11 .tap sont tous des forets Excellon) mais
		// n'entre dans un KIT que si son contenu ressemble à de l'Excellon ;
		// même prudence pour les noms courts Protel (.top/.bot/…), sniffés
		// Gerber avant d'entrer dans un kit.
		this.tryRegisterExtensions(
			[...GERBER_EXTENSIONS, ...PROTEL_GERBER_EXTENSIONS, "tap"],
			VIEW_TYPE_GERBER
		);
		this.tryRegisterExtensions(["schdoc"], VIEW_TYPE_SCHDOC);
		// .schlib : planche-contact des symboles (une cellule par composant
		// et par partie), via notre schlibgrid.py à côté du python-altium.
		this.tryRegisterExtensions(["schlib"], VIEW_TYPE_SCHLIB);
		this.tryRegisterExtensions(["pcbdoc"], VIEW_TYPE_PCBDOC);
		// Visio et métafichiers Windows : LibreOffice Draw → PDF → pages SVG.
		// Une page par vue, boutons ◀ ▶ pour les .vsd multi-pages.
		this.tryRegisterExtensions(["vsd", "vsdx", "emf", "wmf"], VIEW_TYPE_VSD);

		this.addSettingTab(new VikicadSettingTab(this.app, this));
	}

	private tryRegisterExtensions(extensions: string[], viewType: string): void {
		try {
			this.registerExtensions(extensions, viewType);
		} catch (e) {
			new Notice(
				`VikiCAD Viewer : impossible de prendre en charge .${extensions.join("/.")} ` +
					`(déjà pris par un autre plugin ?)`
			);
			console.error("VikiCAD Viewer registerExtensions failed", extensions, e);
		}
	}

	async loadSettings(): Promise<void> {
		const stored = (await this.loadData()) as Partial<VikicadViewerSettings> | null;
		const defaults = guessDefaultSettings(this.getVaultBasePath(), this.getPluginDir());
		this.settings = { ...defaults, ...stored };
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
	}

	toolPaths(): ToolPaths {
		return { ...this.settings };
	}

	private getVaultBasePath(): string {
		const adapter = this.app.vault.adapter;
		if (adapter instanceof FileSystemAdapter) return adapter.getBasePath();
		return "";
	}

	private getPluginDir(): string {
		return join(this.getVaultBasePath(), this.manifest.dir ?? "");
	}

	/**
	 * Cache des artefacts convertis (DXF, VKD, OBJ, SVG) et des DXF préparés.
	 *
	 * HORS du coffre : le plan de 75 Mo de Lex donne 421 Mo de DXF et 369 Mo de
	 * DXF préparé, et le coffre est synchronisé (Syncthing) et plein à 93 % —
	 * un artefact régénérable n'a rien à y faire. `~/.cache` est l'emplacement
	 * prévu par la convention XDG pour ce genre de fichier ; la variable
	 * VIKICAD_VIEWER_CACHE_DIR permet de le déplacer (autre disque).
	 */
	getCacheDir(): string {
		const dir = process.env.VIKICAD_VIEWER_CACHE_DIR || join(homedir(), ".cache", "vikicad-viewer");
		mkdirSync(dir, { recursive: true });
		return dir;
	}

	/**
	 * Vide l'ancien cache logé DANS le coffre (versions ≤ 2026-12-07) et rend
	 * l'espace : ces fichiers sont régénérables, et leur nom est entièrement
	 * déterminé par le plugin (`<16 hex>.<ext>` ou `<16 hex>.meta.json`). On ne
	 * touche à rien d'autre.
	 */
	private migrateLegacyCache(): void {
		const legacy = join(this.getPluginDir(), "cache");
		if (!existsSync(legacy)) return;
		let freed = 0;
		let removed = 0;
		for (const entry of readdirSync(legacy)) {
			if (!/^[0-9a-f]{16}\.(dxf|vkd|obj|svg|prep)$/.test(entry) && !/^[0-9a-f]{16}\.(meta|prep)\.json$/.test(entry)) {
				continue;
			}
			const path = join(legacy, entry);
			try {
				freed += statSync(path).size;
				rmSync(path, { force: true });
				removed++;
			} catch {
				// fichier verrouillé ou déjà parti : sans conséquence
			}
		}
		if (removed > 0) {
			console.log(
				`VikiCAD Viewer : cache du coffre migré hors du coffre synchro (${removed} fichier(s), ${(freed / 1e6).toFixed(0)} Mo rendus)`
			);
		}
	}

	/** Police TTF embarquée pour les textes DXF (null si absente). */
	dejaVuFontPath(): string | null {
		const p = join(this.getPluginDir(), "tools", "fonts", "DejaVuSans.ttf");
		return existsSync(p) ? p : null;
	}

	async clearCache(): Promise<void> {
		const dir = this.getCacheDir();
		for (const entry of readdirSync(dir)) {
			rmSync(join(dir, entry), { force: true, recursive: true });
		}
	}
}
