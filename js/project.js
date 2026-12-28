/**
 * Forge Desktop Engine: js/project.js
 *
 * New / Open / Save .forge, Export playable .html, Download engine .zip.
 *
 * PUBLIC API (Forge.project)
 *   newProject()  openFile(file)  save()  exportHTML()  downloadZip()
 *   capture() -> Promise<project>   load(project) -> Promise<boolean>
 *   buildGameHTML() -> Promise<{ html, offline }>
 */

import { forge, forgeRuntime } from './runtime.js';
import { forgeWorld } from './world.js';
import { Forge } from './engine.js';
import './nodes.js';
import './assets.js';
import './editor.js';

const FORMAT = 'forge-project';
const ENGINE_FILES = [
  'index.html', 'style.css', 'favicon.svg', 'logo-full.svg', 'js/runtime.js', 'js/engine.js', 'js/nodes.js',
  'js/assets.js', 'js/physics.js', 'js/world.js', 'js/command.js', 'js/editor.js', 'js/project.js', 'js/tools.js', 'js/ai-agent.js',
];
/** Files the zip checklist can leave out. */
const OPTIONAL = { tools: 'js/tools.js', ai: 'js/ai-agent.js' };

const $ = (selector) => document.querySelector(selector);
const openInput = $('#input-open-project');

let projectName = 'Untitled';
let fileHandle = null;  // set when the browser supports saving in place
let working = false;

/* ========================================================================
 * 1. HELPERS
 * ===================================================================== */
function setName(name) {
  projectName = name.replace(/\.(forge|html|zip)$/i, '') || 'Untitled';
  $('#status-project').textContent = `${projectName}.forge`;
}

function download(blob, filename) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 30_000);
}

/** Runs one file operation at a time and reports failures. */
async function guard(label, task) {
  if (working) return false;
  working = true;
  Forge.setStatus(`${label}…`);
  try {
    return await task();
  } catch (err) {
    if (err.name === 'AbortError') return false;  // picker cancelled
    console.error(err);
    Forge.log(`${label} failed: ${err.message}`, 'error', 'project');
    Forge.toast(`${label} failed`, 'error');
    return false;
  } finally {
    working = false;
    Forge.setStatus('Ready');
  }
}

const okToDiscard = async () => !Forge.state.dirty
  || Forge.confirmDialog('Unsaved changes', 'Discard the changes to the current project?');

/* ========================================================================
 * 2. PROJECT DATA
 * ===================================================================== */
function captureView() {
  const { camera, orbit } = Forge.three;
  return {
    camera2D: { ...Forge.camera2D },
    camera3D: camera ? { position: camera.position.toArray(), target: orbit.target.toArray() } : null,
  };
}

async function capture() {
  const { mode, tool, snap, snapSize, overlays, selectedId } = Forge.state;
  return {
    format: FORMAT,
    version: 1,
    name: projectName,
    savedAt: new Date().toISOString(),
    editor: { mode, tool, snap, snapSize, overlays: { ...overlays }, selectedId, ...captureView() },
    scripts: Forge.scripts.serialize(),
    assets: await Forge.assets.serialize(),
    nodes: Forge.nodes.serialize(),
  };
}

function restoreEditor(editor = {}) {
  Forge.setMode(editor.mode);
  Forge.setTool(editor.tool);
  Forge.setSnap(editor.snap === true, Number(editor.snapSize));
  $('#input-snap-size').value = Forge.state.snapSize;
  for (const [name, value] of Object.entries(editor.overlays ?? {})) Forge.setOverlay(name, value === true);

  const c2 = editor.camera2D;
  if ([c2?.x, c2?.y, c2?.zoom].every(Number.isFinite) && c2.zoom > 0) {
    Object.assign(Forge.camera2D, { x: c2.x, y: c2.y, zoom: c2.zoom });
  }
  const c3 = editor.camera3D;
  const { camera, orbit } = Forge.three;
  if (camera && [c3?.position, c3?.target].every((v) => v?.length === 3 && v.every(Number.isFinite))) {
    camera.position.fromArray(c3.position);
    orbit.target.fromArray(c3.target);
    orbit.update();
  }
  Forge.select(editor.selectedId ?? null);
}

/** Order matters: nodes come last so their textures and models already exist. */
async function apply(project) {
  return Forge.scripts.deserialize(project.scripts)
    && await Forge.assets.deserialize(project.assets)
    && Forge.nodes.deserialize(project.nodes);
}

/** Loads a project. On bad data the current one is put back. */
async function load(project) {
  if (project?.format !== FORMAT || project.version !== 1) return false;
  Forge.stop();
  const wasDirty = Forge.state.dirty;
  const backup = await capture();
  let ok = false;
  try {
    ok = await apply(project);
  } finally {
    if (!ok) {
      await apply(backup);
      restoreEditor(backup.editor);
      Forge.setDirty(wasDirty);
    }
  }
  if (!ok) return false;
  restoreEditor(project.editor);
  setName(String(project.name ?? 'Untitled').slice(0, 80));
  Forge.setDirty(false);
  return true;
}

async function newProject() {
  if (!(await okToDiscard())) return false;
  Forge.stop();
  Forge.nodes.clear();
  Forge.assets.clear();
  Forge.scripts.clear();
  Forge.select(null);
  Object.assign(Forge.camera2D, { x: 0, y: 0, zoom: 1 });
  fileHandle = null;
  setName('Untitled');
  Forge.setDirty(false);
  return true;
}

async function openFile(file) {
  if (!file || !(await okToDiscard())) return false;
  return guard('Open', async () => {
    let project;
    try {
      project = JSON.parse(await file.text());
    } catch {
      throw new Error(`${file.name} is not a .forge project`);
    }
    if (!(await load(project))) throw new Error(`${file.name} is damaged or from another version`);
    fileHandle = null;
    setName(file.name);
    Forge.toast(`Opened ${file.name}`);
    return true;
  });
}

function save() {
  return guard('Save', async () => {
    // Ask for the destination first: browsers require a fresh key press or click
    if (!fileHandle && window.showSaveFilePicker) {
      fileHandle = await window.showSaveFilePicker({
        suggestedName: `${projectName}.forge`,
        types: [{ description: 'Forge project', accept: { 'application/json': ['.forge'] } }],
      });
      setName(fileHandle.name);
    }
    Forge.setDirty(false);  // edits made while writing will mark it dirty again
    try {
      const blob = new Blob([JSON.stringify(await capture())], { type: 'application/json' });
      if (fileHandle) {
        const stream = await fileHandle.createWritable();
        await stream.write(blob);
        await stream.close();
      } else {
        download(blob, `${projectName}.forge`);
      }
    } catch (err) {
      Forge.setDirty(true);
      fileHandle = null;
      throw err;
    }
    Forge.toast(`Saved ${projectName}.forge`);
    return true;
  });
}

/* ========================================================================
 * 3. GAME PLAYER
 * This function is stringified into exported games. It must not use anything
 * from outside its own body. Visuals mirror js/nodes.js.
 * ===================================================================== */
async function player(DATA, WORKER_SOURCE, forge, openWorld) {
  const canvas3d = document.getElementById('c3');
  const canvas2d = document.getElementById('c2');
  const hudCanvas = document.getElementById('hud');
  const qualitySelect = document.getElementById('quality');
  const overlay = document.getElementById('overlay');
  const startButton = document.getElementById('start');
  const errorBox = document.getElementById('error');

  const fail = (message) => {
    console.error(message);
    errorBox.textContent = message;
    errorBox.hidden = false;
  };

  const nodes = DATA.nodes;  // parents come before children
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const flat = new Set(DATA.types2D);
  const is2D = (n) => flat.has(n.type);
  const rad = (d) => (d * Math.PI) / 180;
  const assets = DATA.assets;

  const images = {};
  await Promise.all(Object.entries(assets).filter(([, a]) => a.type === 'image').map(async ([id, a]) => {
    const image = new Image();
    image.src = a.url;
    try { await image.decode(); images[id] = image; } catch { fail(`Image failed: ${a.name}`); }
  }));

  /* ---------- 3D ---------- */
  const RENDERED_3D = ['MeshInstance3D', 'Model3D', 'Camera3D', 'DirectionalLight3D', 'OmniLight3D', 'SpotLight3D', 'AmbientLight3D', 'Terrain3D', 'Road3D',
    'VehicleBody3D', 'Scatter3D', 'Foliage3D', 'Weather3D'];
  const objects = new Map();
  let renderer = null;
  let scene = null;
  let camera = null;
  let sun = null;
  let THREE = null;
  let ground = [];
  const systems = [];
  const animators = new Map();

  async function build3D() {
    THREE = await import('three');
    renderer = new THREE.WebGLRenderer({ canvas: canvas3d, antialias: true });
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    scene = new THREE.Scene();
    scene.background = new THREE.Color(0x10141d);
    sun = new THREE.DirectionalLight(0xffffff, 2);
    sun.position.set(6, 12, 8);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    Object.assign(sun.shadow.camera, { left: -20, right: 20, top: 20, bottom: -20 });
    scene.add(new THREE.HemisphereLight(0xdfe8ff, 0x30281f, 1.4), sun);

    let Loader = null;
    if (nodes.some((n) => n.components.model?.asset || n.components.scatter?.model || n.components.foliage?.model)) {
      Loader = (await import('three/addons/loaders/GLTFLoader.js')).GLTFLoader;
    }

    async function addModel(group, asset) {
      const manager = new THREE.LoadingManager();
      manager.setURLModifier((url) => {
        if (url.startsWith('data:') || url.startsWith('blob:')) return url;
        let name = url.split(/[\\/]/).pop();
        try { name = decodeURIComponent(name); } catch { /* keep raw */ }
        return Object.values(assets).find((a) => a.folder === asset.folder && a.name === name)?.url ?? 'data:,';
      });
      const bytes = Uint8Array.from(atob(asset.url.split(',')[1]), (c) => c.charCodeAt(0));
      const data = asset.ext === 'gltf' ? new TextDecoder().decode(bytes) : bytes.buffer;
      const gltf = await new Loader(manager).parseAsync(data, '');
      gltf.scene.traverse((o) => { if (o.isMesh) o.castShadow = o.receiveShadow = true; });
      gltf.scene.animations = gltf.animations;
      group.add(gltf.scene);
      return gltf.scene;
    }

    async function loadParts(id) {
      const asset = assets[id];
      if (!asset) return null;
      const model = await addModel(new THREE.Group(), asset);
      return openWorld.partsFromModel(model);
    }

    async function addSystem(node, group) {
      const { scatter, foliage, weather } = node.components;
      const terrains = ground.filter((c) => c.terrain);
      const heightAt = (x, z) => forge.groundHeight(terrains, x, z);
      const origin = { ...node.transform.position };
      let system;
      if (scatter) {
        const variants = (await Promise.all([loadParts(scatter.model), loadParts(scatter.model2)])).filter((p) => p?.length);
        if (!variants.length) variants.push(openWorld.primitive(THREE, scatter.source));
        system = openWorld.createScatter(THREE, openWorld.scatterPoints(scatter, origin, ground, heightAt), variants, origin);
      } else if (foliage) {
        const parts = (await loadParts(foliage.model)) ?? openWorld.primitive(THREE, 'grass', foliage.color);
        system = openWorld.createFoliage(THREE, foliage, origin, ground, heightAt, parts);
      } else {
        system = openWorld.createWeather(THREE, weather, origin);
      }
      group.add(system.group);
      systems.push({ system, node });
    }

    ground = forge.colliders(THREE, nodes);
    const loading = [];
    for (const node of nodes) {
      if (is2D(node)) continue;
      const group = new THREE.Group();
      const { position: p, rotation: r, scale: s } = node.transform;
      group.position.set(p.x, p.y, p.z);
      group.rotation.set(rad(r.x), rad(r.y), rad(r.z));
      group.scale.set(s.x, s.y, s.z);
      group.visible = node.visible;

      const m = node.components.material;
      const color = m?.color ?? '#ffffff';
      if (node.type === 'VehicleBody3D') {
        group.add(openWorld.createCar(THREE, m?.color));
      } else if (node.components.scatter || node.components.foliage || node.components.weather) {
        loading.push(addSystem(node, group).catch((e) => fail(`${node.name}: ${e.message}`)));
      } else if (node.type === 'MeshInstance3D') {
        const options = m
          ? { color, metalness: m.metalness, roughness: m.roughness, opacity: m.opacity, transparent: m.opacity < 1, emissive: m.emissive ?? '#000000' }
          : {};
        if (images[m?.texture]) {
          options.map = new THREE.Texture(images[m.texture]);
          options.map.colorSpace = THREE.SRGBColorSpace;
          options.map.needsUpdate = true;
        }
        const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial(options));
        mesh.castShadow = mesh.receiveShadow = true;
        group.add(mesh);
      } else if (node.type === 'Terrain3D' || node.type === 'Road3D') {
        const surface = new THREE.MeshStandardMaterial({
          color, metalness: m?.metalness ?? 0, roughness: m?.roughness ?? 1, emissive: m?.emissive ?? '#000000',
        });
        if (images[m?.texture]) {
          surface.map = new THREE.Texture(images[m.texture]);
          surface.map.colorSpace = THREE.SRGBColorSpace;
          surface.map.wrapS = surface.map.wrapT = THREE.RepeatWrapping;
          surface.map.needsUpdate = true;
        }
        if (node.type === 'Road3D') {
          forge.roadMeshes(THREE, node.components.road, surface, ground.filter((c) => c.terrain), forge.chainOf(byId, node))
            .forEach((mesh) => group.add(mesh));
        } else {
          const mesh = new THREE.Mesh(forge.terrainGeometry(THREE, node.components.terrain), surface);
          mesh.receiveShadow = true;
          group.add(mesh);
        }
      } else if (node.type === 'Camera3D') {
        const lens = node.components.camera ?? { fov: 60, near: 0.1, far: 1000, current: true };
        const view = new THREE.PerspectiveCamera(lens.fov, 16 / 9, lens.near, lens.far);
        group.add(view);
        if (!camera && node.visible && lens.current) camera = view;
      } else if (/^(Directional|Omni|Spot|Ambient)Light3D$/.test(node.type)) {
        const l = node.components.light;
        let lamp;
        if (node.type === 'DirectionalLight3D') lamp = new THREE.DirectionalLight(color, l?.intensity ?? 1.5);
        else if (node.type === 'OmniLight3D') lamp = new THREE.PointLight(color, l?.intensity ?? 20, l?.range ?? 20);
        else if (node.type === 'SpotLight3D') lamp = new THREE.SpotLight(color, l?.intensity ?? 40, l?.range ?? 30, rad(l?.angle ?? 30), 0.3);
        else lamp = new THREE.AmbientLight(color, l?.intensity ?? 0.6);
        group.add(lamp);
        if (lamp.target) {
          lamp.position.set(0, 0, 0);
          lamp.target.position.set(0, 0, -1);
          group.add(lamp.target);
        }
      }
      const asset = assets[node.components.model?.asset];
      if (asset) {
        loading.push(addModel(group, asset).then((model) => {
          const animator = openWorld.createAnimator(THREE, model);
          if (!animator) return;
          animator.play(node.components.model.animation ?? '');
          animators.set(node.id, animator);
        }).catch((e) => fail(`Model ${asset.name}: ${e.message}`)));
      }

      let parent = byId.get(node.parentId);
      while (parent && is2D(parent)) parent = byId.get(parent.parentId);
      (objects.get(parent?.id) ?? scene).add(group);
      objects.set(node.id, group);
    }
    await Promise.all(loading);

    if (!camera) {  // no Camera3D: use the editor viewpoint
      camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 2000);
      const view = DATA.view.camera3D ?? { position: [8, 6, 10], target: [0, 0, 0] };
      camera.position.fromArray(view.position);
      camera.lookAt(...view.target);
    }
  }

  if (nodes.some((n) => RENDERED_3D.includes(n.type))) {
    try {
      await build3D();
    } catch (e) {
      renderer = null;  // keep 2D and scripts running
      fail(`3D failed to start: ${e.message}`);
    }
  }

  /* ---------- 2D ---------- */
  const ctx = canvas2d.getContext('2d');
  let records = [];
  let view2D = DATA.view.camera2D;

  function place2D() {
    const worlds = new Map();
    const shown = new Map();
    records = [];
    let followed = false;
    for (const node of nodes) {
      const parent = worlds.get(node.parentId) ?? { x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1 };
      const visible = (shown.get(node.parentId) ?? true) && node.visible;
      shown.set(node.id, visible);
      if (!is2D(node)) { worlds.set(node.id, parent); continue; }
      const t = node.transform;
      const a = rad(parent.rotation);
      const x = t.position.x * parent.scaleX;
      const y = t.position.y * parent.scaleY;
      const world = {
        x: parent.x + x * Math.cos(a) - y * Math.sin(a),
        y: parent.y + x * Math.sin(a) + y * Math.cos(a),
        rotation: parent.rotation + t.rotation.z,
        scaleX: parent.scaleX * t.scale.x,
        scaleY: parent.scaleY * t.scale.y,
      };
      worlds.set(node.id, world);
      if (visible) records.push({ node, ...world, z: t.position.z });
      if (visible && !followed && node.type === 'Camera2D') {
        view2D = { x: world.x, y: world.y, zoom: 1 };
        followed = true;
      }
    }
    records.sort((a, b) => a.z - b.z);
  }

  function draw2D(dpr) {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas2d.width, canvas2d.height);
    const k = dpr * view2D.zoom;
    ctx.setTransform(k, 0, 0, k,
      canvas2d.width / 2 - view2D.x * k, canvas2d.height / 2 - view2D.y * k);
    for (const r of records) {
      const { type, name, components } = r.node;
      const sprite = type.includes('Sprite');
      if (!sprite && type !== 'Label2D' && type !== 'TileMap2D') continue;
      const m = components.material;
      ctx.save();
      ctx.translate(r.x, r.y);
      ctx.rotate(rad(r.rotation));
      ctx.scale(r.scaleX, r.scaleY);
      ctx.globalAlpha = m?.opacity ?? 1;
      ctx.fillStyle = m?.color ?? '#8d99ae';
      if (type === 'Label2D') {
        ctx.font = '24px system-ui';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(name, 0, 0);
      } else if (type === 'TileMap2D') {
        for (let i = 0; i < 4; i++) {
          for (let j = 0; j < 4; j++) ctx.fillRect(-64 + i * 32 + 1, -64 + j * 32 + 1, 30, 30);
        }
      } else if (images[m?.texture]) {
        ctx.drawImage(images[m.texture], -32, -32, 64, 64);
      } else {
        ctx.fillRect(-32, -32, 64, 64);
      }
      ctx.restore();
    }
  }

  let quality = DATA.quality;
  const hasHud = nodes.some((n) => forge.HUD_TYPES.includes(n.type));
  hudCanvas.hidden = !hasHud;
  const hud = hasHud
    ? forge.createHud(hudCanvas, () => records.map((r) => r.node))
    : null;
  let wasDown = new Set();

  function resize() {
    const dpr = Math.min(window.devicePixelRatio, forge.QUALITY[quality].dpr);
    canvas2d.width = Math.round(innerWidth * dpr);
    canvas2d.height = Math.round(innerHeight * dpr);
    if (renderer) {
      forge.applyQuality(THREE, quality, { renderer, scene, camera, sun });
      renderer.setSize(innerWidth, innerHeight, false);
      camera.aspect = innerWidth / innerHeight;
      camera.updateProjectionMatrix();
    }
  }
  addEventListener('resize', resize);
  qualitySelect.value = quality;
  qualitySelect.addEventListener('change', () => { quality = qualitySelect.value; resize(); });

  /* ---------- Scripts ---------- */
  let worker = null;
  let watchdog = null;
  let busy = false;
  let pendingDt = 0;
  const held = new Set();
  const pressed = new Set();

  function post(message, timeout = 2000) {
    busy = true;
    worker.postMessage(message);
    watchdog = setTimeout(() => {
      worker.terminate();
      worker = null;
      fail('A script stopped responding and was shut down.');
    }, timeout);
  }

  function receive({ data }) {
    clearTimeout(watchdog);
    busy = false;
    for (const change of data.changes) {
      const node = byId.get(change.id);
      if (!node) continue;
      for (const group of ['position', 'rotation', 'scale']) {
        for (const axis of ['x', 'y', 'z']) {
          if (Number.isFinite(change[group]?.[axis])) node.transform[group][axis] = change[group][axis];
        }
      }
      node.visible = change.visible === true;
      if (change.animation !== node.animation) {
        node.animation = change.animation;
        const targets = animators.has(node.id) ? [node] : nodes.filter((n) => n.parentId === node.id);
        targets.forEach((n) => animators.get(n.id)?.play(change.animation));
      }
      const object = objects.get(node.id);
      if (object) {
        const { position: p, rotation: r, scale: s } = node.transform;
        object.position.set(p.x, p.y, p.z);
        object.rotation.set(rad(r.x), rad(r.y), rad(r.z));
        object.scale.set(s.x, s.y, s.z);
        object.visible = node.visible;
      }
    }
    if (data.changes.length) place2D();
    data.logs.forEach((line) => console.log(line));
    data.errors.forEach((e) => fail(`Script error on ${e.node}${e.line ? `, line ${e.line}` : ''}: ${e.message}`));
  }

  function startScripts() {
    const scriptOf = (n) => (Object.hasOwn(DATA.scripts, n.components.script?.id ?? '') ? n.components.script.id : null);
    const isBody = (n) => !n.parentId && forge.BODY_TYPES.includes(n.type);
    const specs = forge.bodySpecs(nodes);
    const moving = [...specs.values()].some((s) => s.type === 'dynamic');
    if (!nodes.some(scriptOf) && !moving) return;
    const url = URL.createObjectURL(new Blob([WORKER_SOURCE], { type: 'text/javascript' }));
    worker = new Worker(url);
    URL.revokeObjectURL(url);
    worker.onmessage = receive;
    worker.onerror = (e) => fail(e.message);
    post({
      type: 'init',
      scripts: DATA.scripts,
      colliders: ground,
      cannon: moving ? DATA.cannon : null,
      nodes: nodes.map((n) => ({
        id: n.id, scriptId: scriptOf(n),
        body: specs.get(n.id) ?? null,
        animation: n.components.model?.animation ?? '',
        half: isBody(n) ? (n.components.physics?.shape === 'capsule' ? 0.8 : 0.5) : 0,
        health: n.components.health && { ...n.components.health }, name: n.name, visible: n.visible, ...structuredClone(n.transform),
      })),
    }, 15000);
  }

  addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey || /^(F\d+|Tab|Escape)$/.test(e.key) || !overlay.hidden) return;
    e.preventDefault();
    held.add(e.code);
    if (!e.repeat) pressed.add(e.code);
  });
  addEventListener('keyup', (e) => held.delete(e.code));
  addEventListener('blur', () => held.clear());

  /* ---------- Start ---------- */
  let last = 0;
  function frame(now) {
    requestAnimationFrame(frame);
    const dt = Math.min(Math.max((now - last) / 1000, 0), 1 / 20);
    last = now;
    if (worker) {
      pendingDt = Math.min(pendingDt + dt, 0.25);
      if (!busy) {
        const touch = hud?.input() ?? { held: [], joystick: { x: 0, y: 0 } };
        for (const code of touch.held) if (!wasDown.has(code)) pressed.add(code);
        wasDown = new Set(touch.held);
        hud?.consume();
        post({
          type: 'tick', dt: pendingDt, held: [...new Set([...held, ...touch.held])],
          pressed: [...pressed], joystick: touch.joystick,
        });
        pendingDt = 0;
        pressed.clear();
      }
    }
    animators.forEach((a) => a.update(dt));
    if (renderer) {
      for (const { system, node } of systems) if (node.visible) system.update(camera, dt, quality);
      renderer.render(scene, camera);
    }
    draw2D(canvas2d.width / innerWidth);
    hud?.draw();
  }

  place2D();
  resize();
  startButton.disabled = false;
  startButton.textContent = '▶ Play';
  startButton.focus();
  startButton.addEventListener('click', () => {
    overlay.hidden = true;
    startButton.blur();
    for (const node of nodes) {  // the click above lets audio start
      const settings = node.components.audio;
      const asset = assets[settings?.clip];
      if (!settings?.autoplay || !asset) continue;
      const audio = new Audio(asset.url);
      audio.volume = settings.volume;
      audio.loop = settings.loop;
      audio.preservesPitch = false;
      audio.playbackRate = settings.pitch ?? 1;
      audio.play().catch((e) => fail(`Audio ${asset.name}: ${e.message}`));
    }
    startScripts();
    last = performance.now();
    requestAnimationFrame(frame);
  }, { once: true });
}

/* ========================================================================
 * 4. EXPORT .html
 * ===================================================================== */
const escapeHTML = (s) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
/* Nothing embedded may close its <script> element early */
const safeJSON = (value) => JSON.stringify(value).replace(/</g, '\\u003c');
const safeJS = (code) => code.replace(/<\/script/gi, '<\\/script');

const toDataURL = (blob) => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result);
  reader.onerror = () => reject(reader.error);
  reader.readAsDataURL(blob);
});

/** Same fix assets.js applies: an SVG needs a pixel size to be drawn. */
async function sizedSvg(blob) {
  const doc = new DOMParser().parseFromString(await blob.text(), 'image/svg+xml');
  const svg = doc.documentElement;
  const box = svg.getAttribute('viewBox')?.trim().split(/[\s,]+/).map(Number);
  for (const [attr, i] of [['width', 2], ['height', 3]]) {
    const value = svg.getAttribute(attr);
    if (!value || value.endsWith('%')) svg.setAttribute(attr, String(box?.[i] > 0 ? box[i] : 512));
  }
  return new Blob([new XMLSerializer().serializeToString(doc)], { type: 'image/svg+xml' });
}

/** Only assets the scene uses, plus the companions of any .gltf. */
async function gameAssets(nodes) {
  const used = new Set(nodes.flatMap((n) => [
    n.components.material?.texture, n.components.model?.asset, n.components.audio?.clip,
    n.components.scatter?.model, n.components.scatter?.model2, n.components.foliage?.model,
  ]).filter(Boolean));
  const all = Forge.assets.getAll();
  const gltfFolders = new Set(all.filter((a) => used.has(a.id) && a.ext === 'gltf').map((a) => a.folder));

  const result = {};
  for (const a of all) {
    if (!used.has(a.id) && !gltfFolders.has(a.folder)) continue;
    let blob = Forge.assets.getBlob(a.id);
    if (a.ext === 'svg') blob = await sizedSvg(blob);
    result[a.id] = { name: a.name, folder: a.folder, type: a.type, ext: a.ext, url: await toDataURL(blob) };
  }
  return result;
}

/**
 * Import map for the game. Three.js is embedded so the file works offline;
 * if it can't be downloaded now, the game links to the CDN instead.
 */
async function gameImports(nodes) {
  if (!nodes.some((n) => !Forge.nodes.is2D(n.type) && /Mesh|Model|Camera|Light|Terrain|Road|Vehicle|Scatter|Foliage|Weather|Body3D/.test(n.type))) {
    return { imports: {}, offline: true };
  }
  const { imports } = JSON.parse($('script[type="importmap"]').textContent);
  const addons = imports['three/addons/'];
  const needsLoader = nodes.some((n) => n.components.model?.asset || n.components.scatter?.model || n.components.foliage?.model);
  const get = async (url) => {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`${response.status} for ${url}`);
    return response.text();
  };
  const embed = (code) => toDataURL(new Blob([code], { type: 'text/javascript' }));

  try {
    const map = { three: await embed(await get(imports.three)) };
    if (needsLoader) {
      const loader = await get(`${addons}loaders/GLTFLoader.js`);
      map['forge/geometry-utils'] = await embed(await get(`${addons}utils/BufferGeometryUtils.js`));
      map['three/addons/loaders/GLTFLoader.js'] = await embed(
        loader.replace(/(['"])\.\.\/utils\/BufferGeometryUtils\.js\1/, "'forge/geometry-utils'"),
      );
    }
    return { imports: map, offline: true };
  } catch (err) {
    Forge.log(`Three.js not embedded (${err.message}); the game will need internet`, 'warn', 'project');
    return { imports: { three: imports.three, 'three/addons/': addons }, offline: false };
  }
}

/** The physics library, embedded for offline play when it can be fetched. */
async function physicsURL(nodes) {
  if (![...forge.bodySpecs(nodes).values()].some((s) => s.type === 'dynamic')) return null;
  const url = JSON.parse($('script[type="importmap"]').textContent).imports['cannon-es'];
  try {
    const response = await fetch(url);
    if (!response.ok) throw new Error(String(response.status));
    return await toDataURL(new Blob([await response.text()], { type: 'text/javascript' }));
  } catch (err) {
    Forge.log(`Physics not embedded (${err.message}); the game will need internet`, 'warn', 'project');
    return url;
  }
}

async function buildGameHTML() {
  const { nodes } = Forge.nodes.serialize();
  const scripts = {};
  for (const node of nodes) {
    const script = Forge.scripts.get(node.components.script?.id);
    if (!script) continue;
    const result = Forge.scripts.check(script.code);
    if (!result.ok) {
      Forge.scripts.open(script.id);
      throw new Error(`${script.name} has a syntax error: ${result.message}`);
    }
    scripts[script.id] = script.code;
  }
  const { imports, offline } = await gameImports(nodes);
  const types2D = Forge.nodes.types.filter(Forge.nodes.is2D);
  const data = { view: captureView(), cannon: await physicsURL(nodes), quality: Forge.quality, types2D, nodes, scripts, assets: await gameAssets(nodes) };

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHTML(projectName)}</title>
<style>
  html, body { margin: 0; height: 100%; overflow: hidden; background: #0b0f16; color: #dbe2ee; font: 14px system-ui, sans-serif; }
  canvas { position: fixed; inset: 0; width: 100%; height: 100%; }
  #hud { touch-action: none; }
  #hud[hidden] { display: none; }
  select { font: 14px system-ui; padding: 4px 8px; }
  #overlay { z-index: 1; position: fixed; inset: 0; display: grid; place-content: center; gap: 16px; text-align: center; background: rgb(11 15 22 / .85); }
  #overlay[hidden], #error[hidden] { display: none; }
  button { font: 600 18px system-ui; padding: 12px 36px; border: 0; border-radius: 999px; background: #6c8cff; color: #0b1020; cursor: pointer; }
  #error { position: fixed; left: 8px; right: 8px; bottom: 8px; z-index: 2; padding: 8px 12px; border-radius: 6px; background: #5c1f27; }
</style>
<script type="importmap">${safeJSON({ imports })}</script>
</head>
<body>
<canvas id="c3"></canvas>
<canvas id="c2"></canvas>
<canvas id="hud"></canvas>
<div id="overlay"><h1>${escapeHTML(projectName)}</h1><button id="start" type="button" disabled>Loading…</button>
<label>Graphics <select id="quality"><option value="low">Low</option><option value="medium">Medium</option><option value="high">High</option></select></label></div>
<div id="error" role="alert" hidden></div>
<script type="application/json" id="game">${safeJSON(data)}</script>
<script type="module">
const forge = (${safeJS(forgeRuntime.toString())})();
const openWorld = (${safeJS(forgeWorld.toString())})();
const player = ${safeJS(player.toString())};
player(JSON.parse(document.getElementById('game').textContent), ${safeJSON(Forge.scripts.workerSource)}, forge, openWorld);
</script>
</body>
</html>
`;
  return { html, offline };
}

function exportHTML() {
  $('#modal-export').close();
  return guard('Export', async () => {
    const { html, offline } = await buildGameHTML();
    download(new Blob([html], { type: 'text/html' }), `${projectName}.html`);
    Forge.toast(offline ? `Exported ${projectName}.html` : 'Exported, but the game needs internet', offline ? 'ok' : 'warn');
    return true;
  });
}

/* ========================================================================
 * 5. DOWNLOAD ENGINE .zip
 * ===================================================================== */
/** Two small starter projects, written in the .forge format. */
function starterTemplates() {
  const node = (id, type, position = {}, extra = {}) => ({
    id, type, name: type, parentId: null, transform: { position }, components: {}, ...extra,
  });
  const script = (code) => ({ version: 1, scripts: [{ id: 'player', name: 'player.js', code }] });
  const project = (name, mode, scripts, nodes) => JSON.stringify({
    format: FORMAT, version: 1, name, editor: { mode },
    scripts, assets: { version: 1, folders: ['res://'], assets: [] }, nodes: { version: 1, nodes },
  });
  const player = (speed, down) => `function update(dt) {
  this.position.x += input.axis('x') * ${speed} * dt;
  this.position.${down} += input.axis('y') * ${speed} * dt;
}
`;
  const uses = { components: { script: { id: 'player' } } };
  return {
    'templates/2d-mobile.forge': project('2d-mobile', '2d', script(player(220, 'y')), [
      node('hero', 'Sprite2D', {}, uses), node('stick', 'VirtualJoystick', { x: -360, y: 150 }),
    ]),
    'templates/3d-hills.forge': project('3d-hills', '3d', script(player(6, 'z')), [
      node('land', 'Terrain3D'), node('hero', 'CharacterBody3D', { y: 3 }, uses),
      node('body', 'MeshInstance3D', {}, { parentId: 'hero' }), node('stick', 'VirtualJoystick', { x: -360, y: 150 }),
    ]),
  };
}

function downloadZip({ tools = true, ai = true, templates = true } = {}) {
  const skipped = Object.entries({ tools, ai }).filter(([, on]) => !on).map(([key]) => OPTIONAL[key]);
  return guard('Download', async () => {
    const { default: JSZip } = await import('jszip');
    const zip = new JSZip();
    const folder = zip.folder('Forge-Desktop-Engine');
    const base = new URL('../', import.meta.url);
    const missing = [];

    for (const path of ENGINE_FILES.filter((p) => !skipped.includes(p))) {
      const response = await fetch(new URL(path, base), { cache: 'no-store' });
      const type = response.headers.get('content-type') ?? '';
      // Some servers answer a missing file with an HTML page
      if (!response.ok || (path.endsWith('.js') && type.includes('text/html'))) {
        missing.push(path);
        continue;
      }
      let text = await response.text();
      // Live-reload servers inject a script into served HTML
      if (path === 'index.html') text = text.replace(/\s*<!-- Code injected by live-server -->[\s\S]*?<\/script>/i, '');
      if (path === 'index.html' && !ai) {
        text = text.replace(/\s*<script type="module" src="js\/ai-agent\.js"><\/script>/, '').replace('<body ', '<body data-no-ai ');
      }
      folder.file(path, text);
    }
    const required = missing.filter((p) => !Object.values(OPTIONAL).includes(p));
    if (required.length) throw new Error(`could not read ${required.join(', ')}`);

    folder.file('README.txt', 'Forge Desktop Engine\n\nServe this folder over HTTP (for example: npx serve) and open the address shown.\nOpening index.html directly from disk will not work.\nAn internet connection is needed to load Three.js and the other libraries.\n');
    if (templates) Object.entries(starterTemplates()).forEach(([path, text]) => folder.file(path, text));
    download(await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' }), 'Forge-Desktop-Engine.zip');
    if (missing.length) Forge.log(`Not in the zip (not built yet): ${missing.join(', ')}`, 'warn', 'project');
    Forge.toast('Engine zip downloaded');
    return true;
  });
}

/* ========================================================================
 * 6. WIRING
 * ===================================================================== */
Forge.project = { newProject, openFile, save, exportHTML, downloadZip, capture, load, buildGameHTML };

Forge.on('action:file.new', newProject);
Forge.on('action:file.open', () => openInput.click());
Forge.on('action:file.save', save);
Forge.on('action:file.export-html', exportHTML);
Forge.on('action:file.download-zip', () => Forge.openModal('modal-zip'));

const zipForm = $('#zip-form');
zipForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const { tools, ai, templates } = zipForm.elements;
  $('#modal-zip').close();
  downloadZip({ tools: tools.checked, ai: ai.checked, templates: templates.checked });
});
$('[data-zip-all]').addEventListener('click', () => {
  zipForm.querySelectorAll('input:not(:disabled)').forEach((box) => { box.checked = true; });
});

openInput.addEventListener('change', async () => {
  const [file] = openInput.files;
  openInput.value = '';  // allow opening the same file again
  await openFile(file);
});
