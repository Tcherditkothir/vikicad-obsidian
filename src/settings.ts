import { App, Notice, PluginSettingTab, Setting } from "obsidian";
import { existsSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { execFile } from "child_process";
import type VikicadViewerPlugin from "./main";

/**
 * Politique de REGEN automatique.
 * - `ifFast` : automatique, mais s'arrête de lui-même sur un dessin où le REGEN
 *   coûte trop cher (le recalcul bloque le fil principal ~1 s sur un DXF de 30 Mo).
 * - `always` : toujours automatique, quel que soit le coût.
 * - `off`    : jamais ; seul le bouton ⟳ Regen agit.
 */
export type AutoRegenMode = "ifFast" | "always" | "off";

export interface VikicadViewerSettings {
	vikicadCliPath: string;
	dwg2dxfPath: string;
	gerbvPath: string;
	python3Path: string;
	altiumPyPath: string;
	sofficePath: string;
	pdftocairoPath: string;
	autoRegenMode: AutoRegenMode;
	/** Temps d'immobilité avant de lancer un REGEN automatique. */
	autoRegenDelaySec: number;
}

/** Essaie quelques emplacements plausibles avant de se rabattre sur le PATH. */
export function guessDefaultSettings(vaultBasePath: string, pluginDir: string): VikicadViewerSettings {
	const cliCandidates = [
		join(vaultBasePath, "_1_Projets", "vikicad", "build", "release", "cli", "vikicad-cli"),
		join(vaultBasePath, "_1_Projets", "vikicad", "build", "debug", "cli", "vikicad-cli"),
	];
	const dwg2dxfCandidates = [join(homedir(), ".local", "bin", "dwg2dxf")];

	return {
		vikicadCliPath: cliCandidates.find((p) => existsSync(p)) ?? "vikicad-cli",
		dwg2dxfPath: dwg2dxfCandidates.find((p) => existsSync(p)) ?? "dwg2dxf",
		gerbvPath: "/usr/bin/gerbv",
		python3Path: "/usr/bin/python3",
		altiumPyPath: join(pluginDir, "tools", "python-altium", "altium.py"),
		sofficePath: "/usr/bin/soffice",
		pdftocairoPath: "/usr/bin/pdftocairo",
		autoRegenMode: "ifFast",
		autoRegenDelaySec: 1.2,
	};
}

function checkBinary(path: string, versionArgs: string[]): Promise<{ ok: boolean; detail: string }> {
	return new Promise((resolve) => {
		execFile(path, versionArgs, { timeout: 5000 }, (err, stdout, stderr) => {
			if (err) {
				resolve({
					ok: false,
					detail: (err as NodeJS.ErrnoException).code === "ENOENT" ? "introuvable" : err.message,
				});
				return;
			}
			resolve({ ok: true, detail: (stdout || stderr).trim().split("\n")[0] ?? "ok" });
		});
	});
}

/** Seuls les réglages qui sont des chemins d'exécutables (les autres ne se testent pas). */
type ToolPathKey =
	| "vikicadCliPath"
	| "dwg2dxfPath"
	| "gerbvPath"
	| "python3Path"
	| "altiumPyPath"
	| "sofficePath"
	| "pdftocairoPath";

interface ToolRow {
	key: ToolPathKey;
	name: string;
	desc: string;
	versionArgs: string[];
}

const TOOL_ROWS: ToolRow[] = [
	{
		key: "vikicadCliPath",
		name: "vikicad-cli",
		desc: "CLI de vikiCAD — conversion STEP → OBJ pour la vue 3D.",
		versionArgs: ["--help"],
	},
	{
		key: "dwg2dxfPath",
		name: "dwg2dxf",
		desc: "GNU LibreDWG — convertit un .dwg en .dxf, lu ensuite nativement.",
		versionArgs: ["--version"],
	},
	{
		key: "gerbvPath",
		name: "gerbv",
		desc: "Rendu des Gerber RS-274X et perçages Excellon.",
		versionArgs: ["--version"],
	},
	{
		key: "python3Path",
		name: "python3",
		desc: "Interpréteur pour python-altium (module olefile requis).",
		versionArgs: ["--version"],
	},
	{
		key: "altiumPyPath",
		name: "altium.py",
		desc: "Script python-altium (vendorisé dans tools/) — schémas .SchDoc.",
		versionArgs: [],
	},
	{
		key: "sofficePath",
		name: "soffice",
		desc: "LibreOffice headless — convertit les dessins Visio .vsd (et .emf/.wmf) en PDF.",
		versionArgs: ["--version"],
	},
	{
		key: "pdftocairoPath",
		name: "pdftocairo",
		desc: "poppler-utils — découpe le PDF de LibreOffice en pages SVG (pdfinfo doit être son voisin).",
		versionArgs: ["-v"],
	},
];

export class VikicadSettingTab extends PluginSettingTab {
	plugin: VikicadViewerPlugin;

	constructor(app: App, plugin: VikicadViewerPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();

		containerEl.createEl("h2", { text: "VikiCAD Viewer" });
		containerEl.createEl("p", {
			text:
				"Aperçus dans Obsidian : .step/.stp (3D vikiCAD), .dwg/.dxf (lecture native dxf-viewer, " +
				".dwg converti une fois par dwg2dxf), Gerber/Excellon (gerbv), .schdoc (python-altium). " +
				"Tout tourne hors-ligne, à la demande.",
		});

		for (const row of TOOL_ROWS) {
			let statusEl: HTMLElement;
			new Setting(containerEl)
				.setName(`Chemin de ${row.name}`)
				.setDesc(row.desc)
				.addText((text) =>
					text
						.setPlaceholder(row.name)
						.setValue(this.plugin.settings[row.key])
						.onChange(async (value) => {
							this.plugin.settings[row.key] = value.trim();
							await this.plugin.saveSettings();
						})
				)
				.addExtraButton((btn) =>
					btn
						.setIcon("check-circle")
						.setTooltip("Tester")
						.onClick(async () => {
							const path = this.plugin.settings[row.key];
							const result =
								row.versionArgs.length === 0
									? existsSync(path)
										? { ok: true, detail: "fichier présent" }
										: { ok: false, detail: "introuvable" }
									: await checkBinary(path, row.versionArgs);
							statusEl.setText(result.ok ? `✓ ${result.detail}` : `✗ ${result.detail}`);
							statusEl.className = `vikicad-settings-status ${result.ok ? "ok" : "bad"}`;
							new Notice(result.ok ? `${row.name} : OK` : `${row.name} : ${result.detail}`);
						})
				);
			statusEl = containerEl.createDiv({ cls: "vikicad-settings-status" });
		}

		containerEl.createEl("h3", { text: "REGEN des courbes" });
		containerEl.createEl("p", {
			text:
				"Les arcs et le texte sont calculés pour un niveau de zoom donné. Un REGEN les " +
				"recalcule pour le zoom courant (et recentre la précision), comme la commande " +
				"REGEN d'AutoCAD. Le bouton ⟳ Regen de la vue reste toujours disponible.",
			cls: "vikicad-muted",
		});

		new Setting(containerEl)
			.setName("REGEN automatique")
			.setDesc(
				"Le recalcul bloque brièvement l'interface (environ 0,2 s sur un petit dessin, " +
					"1 s sur un DXF de 30 Mo). « Seulement si rapide » le coupe de lui-même sur " +
					"les dessins où il coûte trop cher."
			)
			.addDropdown((dd) =>
				dd
					.addOption("ifFast", "Seulement si rapide (recommandé)")
					.addOption("always", "Toujours")
					.addOption("off", "Désactivé — bouton seulement")
					.setValue(this.plugin.settings.autoRegenMode)
					.onChange(async (value) => {
						this.plugin.settings.autoRegenMode = value as AutoRegenMode;
						await this.plugin.saveSettings();
						new Notice("Réglage pris en compte à la prochaine ouverture d'un dessin.");
					})
			);

		new Setting(containerEl)
			.setName("Délai avant REGEN automatique")
			.setDesc("Temps d'immobilité, en secondes, avant que le recalcul se déclenche (0,3 à 10).")
			.addText((text) =>
				text
					.setPlaceholder("1.2")
					.setValue(String(this.plugin.settings.autoRegenDelaySec))
					.onChange(async (value) => {
						const parsed = Number(value.replace(",", "."));
						if (!Number.isFinite(parsed)) return;
						this.plugin.settings.autoRegenDelaySec = Math.min(10, Math.max(0.3, parsed));
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Vider le cache")
			.setDesc("Supprime les OBJ/SVG déjà convertis (régénérés au prochain aperçu).")
			.addButton((btn) =>
				btn.setButtonText("Vider").onClick(async () => {
					await this.plugin.clearCache();
					new Notice("Cache VikiCAD Viewer vidé.");
				})
			);
	}
}
