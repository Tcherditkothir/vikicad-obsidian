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
	// dwg2dxf est un SECOURS facultatif : s'il n'est pas là, le réglage reste
	// vide et le panneau le dit sans le compter comme une erreur (le lecteur
	// natif de vikiCAD lit les DWG du corpus, docs/DWG_NATIF.md §5).
	const dwg2dxfCandidates = [join(homedir(), ".local", "bin", "dwg2dxf")];

	return {
		vikicadCliPath: cliCandidates.find((p) => existsSync(p)) ?? "vikicad-cli",
		dwg2dxfPath: dwg2dxfCandidates.find((p) => existsSync(p)) ?? "",
		gerbvPath: "/usr/bin/gerbv",
		python3Path: "/usr/bin/python3",
		altiumPyPath: join(pluginDir, "tools", "python-altium", "altium.py"),
		sofficePath: "/usr/bin/soffice",
		pdftocairoPath: "/usr/bin/pdftocairo",
		autoRegenMode: "ifFast",
		autoRegenDelaySec: 1.2,
	};
}

/** Sondage d'un exécutable autonome (interprété par le noyau via son shebang). */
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

/**
 * Sonde un script Python exactement comme le plugin l'appelle réellement :
 * avec l'interpréteur `python3` configuré (`python3 altium.py …`, cf.
 * cliBridge), jamais via le bit exécutable du fichier — un volume ntfs3 ou une
 * copie de coffre ne le préservent pas. Compile le script, importe les modules
 * dont il dépend, et rapporte ce qui a été testé.
 */
function checkPythonScript(
	pythonPath: string,
	scriptPath: string,
	modules: string[]
): Promise<{ ok: boolean; detail: string }> {
	const probe = [
		"import importlib, sys",
		"path = sys.argv[1]",
		"with open(path, 'rb') as fh:",
		"    compile(fh.read(), path, 'exec')",
		"seen, missing = [], []",
		"for name in sys.argv[2:]:",
		"    try:",
		"        mod = importlib.import_module(name)",
		"    except ImportError:",
		"        missing.append(name)",
		"    else:",
		"        seen.append(name + ' ' + str(getattr(mod, '__version__', 'présent')))",
		"if missing:",
		"    print('script compilé · module(s) manquant(s) : ' + ', '.join(missing))",
		"    sys.exit(3)",
		"print(' · '.join(['script compilé', 'python ' + sys.version.split()[0]] + seen))",
	].join("\n");

	return new Promise((resolve) => {
		execFile(
			pythonPath,
			["-c", probe, scriptPath, ...modules],
			{ timeout: 5000 },
			(err, stdout, stderr) => {
				const said = `${stdout || ""}\n${stderr || ""}`
					.split("\n")
					.map((line) => line.trim())
					.filter(Boolean)
					.pop();
				if (!err) {
					resolve({ ok: true, detail: said ?? "script compilé" });
					return;
				}
				const errno = (err as NodeJS.ErrnoException).code;
				resolve({
					ok: false,
					detail:
						said ??
						(errno === "ENOENT" ? `introuvable : ${pythonPath}` : err.message),
				});
			}
		);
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
	/**
	 * `binary` : exécutable autonome sondé directement (versionArgs).
	 * `python-script` : script Python sondé AVEC l'interpréteur `python3Path`,
	 * comme le fait cliBridge au moment de l'aperçu.
	 */
	probe: "binary" | "python-script";
	versionArgs: string[];
	/** Modules Python dont le script dépend, vérifiés par la sonde. */
	requires?: string[];
	/**
	 * Outil FACULTATIF : un chemin vide est un état normal (pas une erreur), et
	 * la sonde n'est pas lancée. dwg2dxf est un secours — le lecteur natif de
	 * vikiCAD lit les DWG du corpus sans lui (docs/DWG_NATIF.md).
	 */
	optional?: boolean;
}

const TOOL_ROWS: ToolRow[] = [
	{
		key: "vikicadCliPath",
		name: "vikicad-cli",
		desc: "CLI de vikiCAD — conversion STEP → OBJ pour la vue 3D.",
		probe: "binary",
		versionArgs: ["--help"],
	},
	{
		key: "dwg2dxfPath",
		name: "dwg2dxf",
		desc:
			"FACULTATIF — secours de conversion (GNU LibreDWG) pour les DWG que le lecteur " +
			"natif de vikiCAD ne décode pas (AC1018, R13/R14). Laisser vide : vikiCAD lit le " +
			"corpus (R2000, R2007, R2010-R2018) sans convertisseur.",
		probe: "binary",
		versionArgs: ["--version"],
		optional: true,
	},
	{
		key: "gerbvPath",
		name: "gerbv",
		desc: "Rendu des Gerber RS-274X et perçages Excellon.",
		probe: "binary",
		versionArgs: ["--version"],
	},
	{
		key: "python3Path",
		name: "python3",
		desc: "Interpréteur pour python-altium (module olefile requis).",
		probe: "binary",
		versionArgs: ["--version"],
	},
	{
		key: "altiumPyPath",
		name: "altium.py",
		desc:
			"Script python-altium (vendorisé dans tools/) — schémas .SchDoc. " +
			"Testé avec l'interpréteur python3 ci-dessus, comme à l'aperçu : le script " +
			"n'a pas besoin d'être exécutable.",
		probe: "python-script",
		versionArgs: [],
		requires: ["olefile"],
	},
	{
		key: "sofficePath",
		name: "soffice",
		desc: "LibreOffice headless — convertit les dessins Visio .vsd (et .emf/.wmf) en PDF.",
		probe: "binary",
		versionArgs: ["--version"],
	},
	{
		key: "pdftocairoPath",
		name: "pdftocairo",
		desc: "poppler-utils — découpe le PDF de LibreOffice en pages SVG (pdfinfo doit être son voisin).",
		probe: "binary",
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
				.setName(`Chemin de ${row.name}${row.optional ? " (facultatif)" : ""}`)
				.setDesc(row.desc)
				.addText((text) =>
					text
						.setPlaceholder(row.optional ? "facultatif — laisser vide" : row.name)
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
							if (row.optional && path.trim() === "") {
								statusEl.setText("facultatif — non configuré");
								statusEl.className = "vikicad-settings-status";
								new Notice(`${row.name} : facultatif, non configuré`);
								return;
							}
							const result =
								row.probe === "python-script"
									? await checkPythonScript(
											this.plugin.settings.python3Path,
											path,
											row.requires ?? []
									  )
									: await checkBinary(path, row.versionArgs);
							statusEl.setText(result.ok ? `✓ ${result.detail}` : `✗ ${result.detail}`);
							statusEl.className = `vikicad-settings-status ${result.ok ? "ok" : "bad"}`;
							new Notice(result.ok ? `${row.name} : OK` : `${row.name} : ${result.detail}`);
						})
				);
			statusEl = containerEl.createDiv({ cls: "vikicad-settings-status" });
			// Un outil facultatif non configuré n'est pas une erreur à l'écran :
			// on l'annonce une fois, en gris, sans sonde.
			if (row.optional && this.plugin.settings[row.key].trim() === "") {
				statusEl.setText("facultatif — non configuré (le lecteur natif de vikiCAD lit les DWG)");
			}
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
