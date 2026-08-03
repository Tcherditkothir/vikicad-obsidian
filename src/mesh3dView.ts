import { FileSystemAdapter, FileView, TFile, WorkspaceLeaf } from "obsidian";
import { existsSync, readFileSync } from "fs";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { MTLLoader } from "three/examples/jsm/loaders/MTLLoader.js";
import { OBJLoader } from "three/examples/jsm/loaders/OBJLoader.js";
import { STLLoader } from "three/examples/jsm/loaders/STLLoader.js";
import type VikicadViewerPlugin from "./main";
import { ConversionError, convertStepToObj, convertVkdToObj } from "./cliBridge";
import { detectRenderProfile } from "./renderMode";

export const VIEW_TYPE_MESH3D = "vikicad-mesh3d-view";

/** Couleur de repli quand le fichier n'en porte aucune. */
const DEFAULT_COLOR = 0x8ea0b8;

interface LoadedMesh {
	object: THREE.Group;
	/** Vrai si les matériaux viennent du fichier : ne pas les écraser. */
	hasMaterials: boolean;
	materialCount: number;
}

/**
 * Lit un STL directement, sans passer par vikiCAD.
 *
 * STLLoader détecte lui-même ASCII ou binaire par le contenu — indispensable :
 * un STL binaire dont les 80 octets d'en-tête commencent par le mot « solid »
 * est courant (les 13 STL du coffre sont exactement dans ce cas) et piège toute
 * détection par préfixe. Le format ne porte aucune couleur, jamais.
 */
function loadStl(absPath: string): LoadedMesh {
	const buf = readFileSync(absPath);
	// Vue exacte sur les octets du Buffer : buf.buffer peut être un pool partagé
	// plus grand, donc le décalage et la longueur sont obligatoires.
	const view = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
	const geometry = new STLLoader().parse(view);
	const group = new THREE.Group();
	group.add(new THREE.Mesh(geometry));
	return { object: group, hasMaterials: false, materialCount: 0 };
}

/**
 * Lit l'OBJ produit par vikiCAD, avec son `.mtl` voisin s'il existe.
 *
 * vikiCAD n'écrit le `.mtl` que si le modèle a des couleurs, donc son absence
 * est une information, pas une panne.
 */
function loadObjWithMaterials(objPath: string): LoadedMesh {
	const objText = readFileSync(objPath, "utf-8");
	const loader = new OBJLoader();
	let materialCount = 0;

	const mtlPath = objPath.replace(/\.obj$/i, ".mtl");
	if (existsSync(mtlPath)) {
		const creator = new MTLLoader().parse(readFileSync(mtlPath, "utf-8"), "");
		creator.preload();
		loader.setMaterials(creator);
		materialCount = Object.keys(creator.materialsInfo ?? {}).length;
	}

	return { object: loader.parse(objText), hasMaterials: materialCount > 0, materialCount };
}

/**
 * Vue 3D interactive, pour deux chemins bien différents :
 *
 * - **STL** : lu DIRECTEMENT par three.js, sans conversion et sans vikicad-cli.
 *   C'est le seul format 3D qui marche donc sur toutes les machines de Lex,
 *   pas seulement là où vikiCAD est installé.
 * - **STEP** : converti en OBJ par `vikicad-cli`, avec son `.mtl` voisin quand
 *   le modèle a des couleurs (vikiCAD les lit désormais du STEP via XCAF).
 * - **VKD** (dessin natif avec solides, routé ici par VkdView) : même chemin
 *   OBJ+MTL, l'export étant direct puisque le fichier est déjà du vikiCAD.
 */
export class Mesh3dView extends FileView {
	private plugin: VikicadViewerPlugin;
	private renderer: THREE.WebGLRenderer | null = null;
	private scene: THREE.Scene | null = null;
	private camera: THREE.PerspectiveCamera | null = null;
	private controls: OrbitControls | null = null;
	private resizeObserver: ResizeObserver | null = null;
	private rafHandle: number | null = null;
	private renderToken = 0;

	constructor(leaf: WorkspaceLeaf, plugin: VikicadViewerPlugin) {
		super(leaf);
		this.plugin = plugin;
	}

	getViewType(): string {
		return VIEW_TYPE_MESH3D;
	}

	getIcon(): string {
		return "box";
	}

	async onLoadFile(file: TFile): Promise<void> {
		this.registerEvent(
			this.app.vault.on("modify", (f) => {
				if (f.path === this.file?.path) void this.render(false);
			})
		);
		await this.render(false);
	}

	async onUnloadFile(file: TFile): Promise<void> {
		this.teardownScene();
	}

	async onClose(): Promise<void> {
		this.teardownScene();
	}

	private teardownScene(): void {
		this.renderToken++; // périme toute conversion/chargement en vol
		if (this.rafHandle !== null) {
			cancelAnimationFrame(this.rafHandle);
			this.rafHandle = null;
		}
		this.resizeObserver?.disconnect();
		this.resizeObserver = null;
		this.controls?.dispose();
		this.controls = null;
		if (this.renderer) {
			this.renderer.dispose();
			this.renderer.forceContextLoss();
		}
		this.renderer = null;
		this.scene = null;
		this.camera = null;
	}

	private showStatus(message: string, isError: boolean, detail?: string): void {
		const container = this.contentEl;
		container.empty();
		container.addClass("vikicad-view-container");
		const status = container.createDiv({ cls: `vikicad-status${isError ? " vikicad-status-error" : ""}` });
		status.createDiv({ text: message });
		if (detail) status.createEl("pre", { text: detail });
	}

	private async render(force: boolean): Promise<void> {
		this.teardownScene();
		const token = this.renderToken;
		const file = this.file;
		if (!file) return;

		const adapter = this.app.vault.adapter;
		if (!(adapter instanceof FileSystemAdapter)) {
			this.showStatus("Cette vue nécessite Obsidian sur ordinateur (accès au système de fichiers).", true);
			return;
		}
		const sourceAbsPath = adapter.getFullPath(file.path);
		const isStl = file.extension.toLowerCase() === "stl";

		// Chargement AVANT de vider le conteneur : un échec doit laisser le
		// message d'erreur en place, pas une vue blanche.
		let loaded: LoadedMesh;
		if (isStl) {
			try {
				loaded = loadStl(sourceAbsPath);
			} catch (e) {
				this.showStatus("Échec de lecture du STL.", true, String(e));
				return;
			}
		} else {
			const ext = file.extension.toLowerCase();
			const isVkd = ext === "vkd";
			// convertStepToObj est en fait générique (import vikiCAD puis
			// export OBJ) : les IGES passent par le même chemin.
			const label = isVkd ? "VKD" : ext === "igs" || ext === "iges" ? "IGES" : "STEP";
			this.showStatus(`Conversion ${label} → OBJ via vikiCAD…`, false);
			let objPath: string;
			try {
				const convert = isVkd ? convertVkdToObj : convertStepToObj;
				const result = await convert(this.plugin.toolPaths(), sourceAbsPath, this.plugin.getCacheDir(), {
					force,
				});
				objPath = result.outputPath;
			} catch (e) {
				if (token !== this.renderToken) return;
				const err = e as ConversionError;
				this.showStatus(
					`Échec de la conversion ${label} → OBJ.`,
					true,
					`${err.message}\n\n${err.log ?? ""}\n\nVérifie le chemin de vikicad-cli dans les réglages du plugin (VikiCAD Viewer).`
				);
				return;
			}
			if (token !== this.renderToken) return;
			try {
				loaded = loadObjWithMaterials(objPath);
			} catch (e) {
				this.showStatus("Échec de lecture du fichier OBJ converti.", true, String(e));
				return;
			}
		}
		if (token !== this.renderToken) return;

		const container = this.contentEl;
		container.empty();
		container.addClass("vikicad-view-container");

		const toolbar = container.createDiv({ cls: "vikicad-toolbar" });
		// Un STL n'est pas converti : il n'y a rien à refaire, seulement à relire.
		const refreshBtn = toolbar.createEl("button", { text: isStl ? "⟳ Recharger" : "⟳ Reconvertir" });
		refreshBtn.onclick = () => void this.render(true);
		toolbar.createSpan({
			cls: "vikicad-muted",
			text:
				loaded.materialCount > 0
					? `${loaded.materialCount} matière(s) lue(s) du fichier`
					: "aucune couleur dans le fichier",
		});

		const scene = new THREE.Scene();
		scene.background = new THREE.Color(0x2b2b2e);

		const camera = new THREE.PerspectiveCamera(45, 1, 0.01, 1);
		const profile = detectRenderProfile();
		let renderer: THREE.WebGLRenderer;
		try {
			renderer = new THREE.WebGLRenderer({
				antialias: profile.antialias,
				failIfMajorPerformanceCaveat: false,
			});
		} catch (e) {
			this.showStatus(
				"WebGL indisponible dans cette fenêtre Obsidian.",
				true,
				`${String(e)}\n\nSi Obsidian est lancé avec --disable-gpu (contournement graphique connu sur cette machine), ` +
					"WebGL peut être bloqué. Essaie de relancer Obsidian sans ce drapeau, ou vérifie chrome://gpu équivalent."
			);
			return;
		}
		if (!renderer.getContext()) {
			this.showStatus(
				"WebGL indisponible dans cette fenêtre Obsidian.",
				true,
				"Le contexte WebGL n'a pas pu être créé (souvent lié à --disable-gpu). Relance Obsidian sans ce drapeau pour la vue 3D."
			);
			return;
		}
		renderer.setPixelRatio(profile.pixelRatio);
		container.appendChild(renderer.domElement);

		scene.add(new THREE.AmbientLight(0xffffff, 0.65));
		const key = new THREE.DirectionalLight(0xffffff, 1.0);
		key.position.set(1.5, -2, 3);
		scene.add(key);
		const fill = new THREE.DirectionalLight(0xffffff, 0.35);
		fill.position.set(-2, 1.5, -1);
		scene.add(fill);

		const object = loaded.object;
		// Repli SEULEMENT là où le fichier ne dit rien. L'ancienne version
		// écrasait inconditionnellement le matériau, ce qui rendait tout gris
		// même quand le .mtl portait les bonnes couleurs.
		const fallback = new THREE.MeshStandardMaterial({
			color: DEFAULT_COLOR,
			metalness: 0.15,
			roughness: 0.65,
		});
		object.traverse((child) => {
			if (child instanceof THREE.Mesh) {
				if (!loaded.hasMaterials) child.material = fallback;
				const geom = child.geometry;
				if (!geom.attributes.normal) geom.computeVertexNormals();
				const edges = new THREE.EdgesGeometry(geom, 25);
				const line = new THREE.LineSegments(edges, new THREE.LineBasicMaterial({ color: 0x1b1b1d }));
				child.add(line);
			}
		});
		scene.add(object);

		const box = new THREE.Box3().setFromObject(object);
		const sphere = box.getBoundingSphere(new THREE.Sphere());
		const radius = Number.isFinite(sphere.radius) && sphere.radius > 0 ? sphere.radius : 1;
		camera.near = radius / 100;
		camera.far = radius * 100;
		// Les modèles vikiCAD/CAO (et les STL) sont Z-VERS-LE-HAUT. Sans cette
		// ligne, l'orbite tourne autour de l'axe Y (convention three.js) : le
		// drag horizontal fait CULBUTER la pièce au lieu de la faire pivoter
		// sur elle-même, et près des pôles le drag vertical meurt d'un côté —
		// le « clic-glisse qui ne marche pas dans tous les sens ». Même axe
		// vertical que la vue 3D de vikiCAD (OCCT).
		camera.up.set(0, 0, 1);
		camera.position.copy(sphere.center).add(new THREE.Vector3(1, -1, 0.7).normalize().multiplyScalar(radius * 2.4));
		camera.updateProjectionMatrix();

		const controls = new OrbitControls(camera, renderer.domElement);
		controls.target.copy(sphere.center);
		controls.enableDamping = true;
		controls.dampingFactor = 0.08;
		controls.update();

		this.renderer = renderer;
		this.scene = scene;
		this.camera = camera;
		this.controls = controls;

		const resize = () => {
			const w = Math.max(1, container.clientWidth);
			const h = Math.max(1, container.clientHeight);
			renderer.setSize(w, h);
			camera.aspect = w / h;
			camera.updateProjectionMatrix();
		};
		this.resizeObserver = new ResizeObserver(resize);
		this.resizeObserver.observe(container);
		resize();

		const loop = () => {
			controls.update();
			renderer.render(scene, camera);
			this.rafHandle = requestAnimationFrame(loop);
		};
		loop();
	}
}
