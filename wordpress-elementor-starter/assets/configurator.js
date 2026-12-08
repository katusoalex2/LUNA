(function () {
	"use strict";

	const MAX_FILE_BYTES = 10 * 1024 * 1024;
	const THREE_VERSION = "0.175.0";
	const THREE_URL = `https://cdn.jsdelivr.net/npm/three@${THREE_VERSION}/+esm`;
	const ADDON_URL = `https://cdn.jsdelivr.net/npm/three@${THREE_VERSION}/examples/jsm/`;
	const MATERIALS = {
		PLA: { density: 1.24, rate: 0.045 },
		PETG: { density: 1.27, rate: 0.052 },
		ABS: { density: 1.04, rate: 0.048 },
		TPU: { density: 1.21, rate: 0.075 },
	};
	const QUALITY = {
		standard: { time: 1, finish: 4 },
		smooth: { time: 1.35, finish: 8 },
		detail: { time: 1.8, finish: 12 },
	};

	const instances = new WeakMap();

	function formatMoney(amount) {
		return `$${amount.toFixed(2)}`;
	}

	function addLine(container, label, amount) {
		const row = document.createElement("div");
		row.className = "luna-configurator__line";
		const name = document.createElement("span");
		name.textContent = label;
		const value = document.createElement("strong");
		value.textContent = formatMoney(amount);
		row.append(name, value);
		container.appendChild(row);
	}

	function getMeshVolume(root, THREE) {
		root.updateMatrixWorld(true);
		let totalVolume = 0;
		root.traverse((object) => {
			if (!object.isMesh || !object.geometry?.attributes?.position) {
				return;
			}

			const geometry = object.geometry.clone();
			geometry.applyMatrix4(object.matrixWorld);
			const positions = geometry.attributes.position;
			const index = geometry.index;
			const triangleCount = index ? index.count / 3 : positions.count / 3;
			let signedVolume = 0;
			const a = new THREE.Vector3();
			const b = new THREE.Vector3();
			const c = new THREE.Vector3();

			for (let triangle = 0; triangle < triangleCount; triangle += 1) {
				const offset = triangle * 3;
				const first = index ? index.getX(offset) : offset;
				const second = index ? index.getX(offset + 1) : offset + 1;
				const third = index ? index.getX(offset + 2) : offset + 2;
				a.fromBufferAttribute(positions, first);
				b.fromBufferAttribute(positions, second);
				c.fromBufferAttribute(positions, third);
				signedVolume += a.dot(b.cross(c)) / 6;
			}

			if (Number.isFinite(signedVolume)) {
				totalVolume += Math.abs(signedVolume);
			}
			geometry.dispose();
		});
		return totalVolume;
	}

	function setMeshColour(root, colour, THREE) {
		root.traverse((object) => {
			if (!object.isMesh) {
				return;
			}
			if (Array.isArray(object.material)) {
				object.material.forEach((material) => material.dispose());
			} else {
				object.material?.dispose();
			}
			object.material = new THREE.MeshStandardMaterial({
				color: colour,
				metalness: 0.05,
				roughness: 0.72,
				side: 2,
			});
		});
	}

	function updateEstimate(root, state) {
		if (!root) {
			state.total.textContent = "Upload a model";
			state.breakdown.replaceChildren();
			return;
		}

		const volumeMm3 = getMeshVolume(root, state.THREE);
		if (!Number.isFinite(volumeMm3) || volumeMm3 <= 0) {
			state.total.textContent = "Review required";
			state.breakdown.textContent =
				"Could not calculate a closed mesh volume. A technical review is needed.";
			return;
		}

		const volumeCm3 = volumeMm3 / 1000;
		const material = MATERIALS[state.material.value];
		const quality = QUALITY[state.quality.value];
		const infill = Number(state.infill.value) / 100;
		const grams = volumeCm3 * material.density * (0.25 + 0.75 * infill);
		const hours = Math.max(0.5, grams / 5) * quality.time;
		const materialCost = grams * material.rate;
		const machineCost = hours * 3.25;
		const finishCost = quality.finish;
		const deliveryCost = state.delivery.checked ? 7.5 : 0;
		const total = materialCost + machineCost + finishCost + deliveryCost;

		state.total.textContent = `${formatMoney(total)} USD`;
		state.breakdown.replaceChildren();
		addLine(state.breakdown, `Material (${grams.toFixed(1)} g)`, materialCost);
		addLine(state.breakdown, `Machine (${hours.toFixed(1)} hours)`, machineCost);
		addLine(state.breakdown, "Setup and finishing", finishCost);
		addLine(state.breakdown, "Delivery", deliveryCost);
		addLine(state.breakdown, "Illustrative 50% deposit", Math.round(total * 50) / 100);
	}

	async function loadThreeModules() {
		const [THREE, stl, obj, threeMf, controls] = await Promise.all([
			import(THREE_URL),
			import(`${ADDON_URL}loaders/STLLoader.js/+esm`),
			import(`${ADDON_URL}loaders/OBJLoader.js/+esm`),
			import(`${ADDON_URL}loaders/3MFLoader.js/+esm`),
			import(`${ADDON_URL}controls/OrbitControls.js/+esm`),
		]);
		return {
			THREE,
			STLLoader: stl.STLLoader,
			OBJLoader: obj.OBJLoader,
			ThreeMFLoader: threeMf.ThreeMFLoader,
			OrbitControls: controls.OrbitControls,
		};
	}

	async function parseModel(file, modules) {
		const extension = file.name.split(".").pop().toLowerCase();
		if (extension === "stl") {
			const geometry = new modules.STLLoader().parse(await file.arrayBuffer());
			geometry.computeVertexNormals();
			return new modules.THREE.Mesh(
				geometry,
				new modules.THREE.MeshStandardMaterial({ color: "#7155df", side: 2 }),
			);
		}
		if (extension === "obj") {
			return new modules.OBJLoader().parse(await file.text());
		}
		if (extension === "3mf") {
			return new modules.ThreeMFLoader().parse(await file.arrayBuffer());
		}
		throw new Error("Choose an STL, OBJ, or 3MF file.");
	}

	function fitModel(root, state) {
		const { THREE, camera, controls } = state;
		const bounds = new THREE.Box3().setFromObject(root);
		const dimensions = bounds.getSize(new THREE.Vector3());
		if (![dimensions.x, dimensions.y, dimensions.z].every(Number.isFinite)) {
			throw new Error("The model contains invalid dimensions.");
		}
		const largest = Math.max(dimensions.x, dimensions.y, dimensions.z);
		if (largest <= 0) {
			throw new Error("The model has zero size.");
		}

		const center = bounds.getCenter(new THREE.Vector3());
		root.position.sub(center);
		const distance = largest * 2.2;
		camera.position.set(distance, distance, distance);
		camera.near = Math.max(largest / 1000, 0.01);
		camera.far = largest * 100;
		camera.updateProjectionMatrix();
		controls.target.set(0, 0, 0);
		controls.update();

		state.dimensions.textContent =
			`Approximate dimensions: ${dimensions.x.toFixed(1)} × ` +
			`${dimensions.y.toFixed(1)} × ${dimensions.z.toFixed(1)} mm ` +
			"(model units assumed to be millimeters).";
		state.root = root;
		setMeshColour(root, state.colour.value, THREE);
		state.scene.add(root);
		state.placeholder.hidden = true;
		state.canvas.style.display = "block";
		updateEstimate(root, state);
	}

	function resize(state) {
		if (!state.renderer || !state.preview) {
			return;
		}
		const width = state.preview.clientWidth;
		const height = state.preview.clientHeight;
		if (!width || !height) {
			return;
		}
		state.renderer.setSize(width, height, false);
		state.camera.aspect = width / height;
		state.camera.updateProjectionMatrix();
	}

	function animate(state) {
		if (state.disposed) {
			return;
		}
		state.frame = requestAnimationFrame(() => animate(state));
		state.controls?.update();
		state.renderer?.render(state.scene, state.camera);
	}

	function setupViewer(modules, state) {
		const { THREE, OrbitControls } = modules;
		state.THREE = THREE;
		state.scene = new THREE.Scene();
		state.scene.background = new THREE.Color("#f7f8fb");
		state.camera = new THREE.PerspectiveCamera(42, 1, 0.01, 100000);
		state.renderer = new THREE.WebGLRenderer({
			canvas: state.canvas,
			antialias: true,
			alpha: false,
		});
		state.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
		state.renderer.outputColorSpace = THREE.SRGBColorSpace;

		state.scene.add(new THREE.HemisphereLight("#ffffff", "#74728b", 2));
		const keyLight = new THREE.DirectionalLight("#ffffff", 2.2);
		keyLight.position.set(1, 2, 3);
		state.scene.add(keyLight);

		state.controls = new OrbitControls(state.camera, state.canvas);
		state.controls.enableDamping = true;
		state.controls.dampingFactor = 0.07;
		state.resizeObserver = new ResizeObserver(() => resize(state));
		state.resizeObserver.observe(state.preview);
		resize(state);
		animate(state);
	}

	async function handleUpload(file, state) {
		state.status.classList.remove("luna-configurator__error");
		if (!file) {
			return;
		}
		const extension = file.name.split(".").pop().toLowerCase();
		if (!["stl", "obj", "3mf"].includes(extension)) {
			state.status.textContent = "Choose an STL, OBJ, or 3MF model.";
			state.status.classList.add("luna-configurator__error");
			return;
		}
		if (file.size > MAX_FILE_BYTES) {
			state.status.textContent = "The model exceeds the 10 MB file limit.";
			state.status.classList.add("luna-configurator__error");
			return;
		}

		state.status.textContent = "Loading model preview…";
		try {
			state.modules ??= await loadThreeModules();
			if (!state.renderer) {
				setupViewer(state.modules, state);
			}
			if (state.root) {
				state.scene.remove(state.root);
				state.root.traverse((object) => {
					object.geometry?.dispose();
					if (Array.isArray(object.material)) {
						object.material.forEach((material) => material.dispose());
					} else {
						object.material?.dispose();
					}
				});
				state.root = null;
			}
			const root = await parseModel(file, state.modules);
			fitModel(root, state);
			state.status.textContent = `Preview ready: ${file.name}`;
		} catch (error) {
			state.status.textContent =
				error instanceof Error
					? `Could not preview model: ${error.message}`
					: "Could not preview this model.";
			state.status.classList.add("luna-configurator__error");
		}
	}

	function mount(root) {
		if (instances.has(root)) {
			return;
		}
		const state = {
			root,
			preview: root.querySelector(".luna-configurator__preview"),
			canvas: root.querySelector(".luna-configurator__canvas"),
			placeholder: root.querySelector(".luna-configurator__placeholder"),
			file: root.querySelector("#luna-model-file"),
			status: root.querySelector("#luna-model-status"),
			dimensions: root.querySelector(".luna-configurator__dimensions"),
			total: root.querySelector(".luna-configurator__total"),
			breakdown: root.querySelector(".luna-configurator__breakdown"),
			material: root.querySelector("#luna-material"),
			colour: root.querySelector("#luna-colour"),
			quality: root.querySelector("#luna-quality"),
			infill: root.querySelector("#luna-infill"),
			infillValue: root.querySelector("#luna-infill-value"),
			delivery: root.querySelector("#luna-delivery"),
			disposed: false,
			frame: null,
			root: null,
			modules: null,
		};

		state.file.addEventListener("change", () => handleUpload(state.file.files[0], state));
		[state.material, state.quality, state.infill, state.delivery].forEach((input) =>
			input.addEventListener("input", () => updateEstimate(state.root, state)),
		);
		state.infill.addEventListener("input", () => {
			state.infillValue.textContent = `${state.infill.value}%`;
		});
		state.colour.addEventListener("input", () => {
			if (state.root) {
				setMeshColour(state.root, state.colour.value, state.THREE);
			}
		});
		instances.set(root, state);
	}

	function boot() {
		document.querySelectorAll(".luna-configurator").forEach(mount);
	}

	if (document.readyState === "loading") {
		document.addEventListener("DOMContentLoaded", boot, { once: true });
	} else {
		boot();
	}
})();
