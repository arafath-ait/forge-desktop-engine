/**
 * Forge Desktop Engine: js/tools.js
 *
 * Terrain sculpting and road building. Loaded on first use. Every stroke and
 * every road point is one undoable Forge.nodes.setProp call.
 */
import * as THREE from 'three';
import { Forge } from './engine.js';
import { forge } from './runtime.js';

const $ = (selector, root = document) => root.querySelector(selector);
const stage = $('#viewport-stage');
const canvas = $('#canvas-3d');

const panel = $('#tpl-tool-panel').content.firstElementChild.cloneNode(true);
panel.hidden = true;
$('#viewport').append(panel);

const raycaster = new THREE.Raycaster();
const pointer = new THREE.Vector2();
let tool = null;      // 'terrain' | 'road' | null
let stroke = null;    // sculpt in progress
let press = null;     // possible road click
let roadId = null;

const setting = (name) => $(`[name="${name}"]`, panel).value;
const stopped = () => Forge.state.playState === 'stopped';
const selected = () => Forge.nodes.get(Forge.state.selectedId);

function cast(e) {
  const rect = canvas.getBoundingClientRect();
  pointer.set(((e.clientX - rect.left) / rect.width) * 2 - 1, -((e.clientY - rect.top) / rect.height) * 2 + 1);
  raycaster.setFromCamera(pointer, Forge.three.camera);
}

const surfaceOf = (id) => Forge.sceneObjects.get(id)?.children.find((c) => c.userData.isTerrain);

/** Point on any terrain under the pointer, else on the ground plane. */
function pick(e) {
  cast(e);
  const terrains = Forge.nodes.getAll().map((n) => surfaceOf(n.id)).filter(Boolean);
  const [hit] = raycaster.intersectObjects(terrains, false);
  return hit?.point ?? raycaster.ray.intersectPlane(new THREE.Plane(new THREE.Vector3(0, 1, 0), 0), new THREE.Vector3());
}

/* ---------- Sculpting ---------- */
function dab(e) {
  cast(e);
  const [hit] = raycaster.intersectObject(stroke.mesh, false);
  if (!hit) return;
  const local = stroke.mesh.worldToLocal(hit.point.clone());
  stroke.target ??= local.y;  // flatten towards the height first touched
  const now = performance.now();
  const dt = Math.min((now - stroke.time) / 1000, 0.05);
  stroke.time = now;
  forge.brush(stroke.heights, stroke.terrain, local.x, local.z, {
    mode: setting('mode'), radius: Number(setting('size')), strength: Number(setting('strength')), target: stroke.target,
  }, dt);
  forge.updateTerrain(stroke.mesh.geometry, stroke.heights);
  stroke.last = e;
}

function endStroke() {
  if (!stroke) return;
  clearInterval(stroke.timer);
  const { id, heights } = stroke;
  stroke = null;
  Forge.three.orbit.enabled = true;
  Forge.nodes.setProp(id, 'terrain.heights', heights);
}

stage.addEventListener('pointerdown', (e) => {
  if (!tool || e.button !== 0 || !stopped() || Forge.state.mode !== '3d' || e.target !== canvas) return;
  if (tool === 'road') {
    press = { x: e.clientX, y: e.clientY };
    return;
  }
  const node = selected();
  const mesh = node?.components.terrain && surfaceOf(node.id);
  if (!mesh) {
    Forge.toast('Select a Terrain3D node to sculpt it', 'warn');
    return;
  }
  e.stopPropagation();  // no orbit, gizmo or selection while sculpting
  e.preventDefault();
  canvas.setPointerCapture(e.pointerId);
  Forge.three.orbit.enabled = false;
  Forge.three.transform.detach();
  stroke = {
    id: node.id, mesh, terrain: node.components.terrain,
    heights: forge.terrainHeights(node.components.terrain), time: performance.now() - 16,
  };
  stroke.timer = setInterval(() => stroke?.last && dab(stroke.last), 40);  // holding still keeps working
  dab(e);
}, true);

stage.addEventListener('pointermove', (e) => {
  if (!stroke) return;
  e.stopPropagation();
  dab(e);
}, true);

stage.addEventListener('pointerup', (e) => {
  if (stroke) {
    e.stopPropagation();
    endStroke();
  }
}, true);
stage.addEventListener('pointercancel', endStroke, true);

// Bubble phase: runs after the engine's own click selection, then reselects
stage.addEventListener('pointerup', (e) => {
  const start = press;
  press = null;
  if (tool !== 'road' || !start || !stopped() || Math.hypot(e.clientX - start.x, e.clientY - start.y) > 4) return;
  const point = pick(e);
  if (point) addPoint(point);
});

/* ---------- Roads ---------- */
function addPoint(world) {
  if (!Forge.nodes.get(roadId)) roadId = Forge.nodes.create('Road3D', {});
  if (!roadId) return;
  const object = Forge.sceneObjects.get(roadId);
  object.updateWorldMatrix(true, false);
  const p = object.worldToLocal(world.clone());
  const { points } = Forge.nodes.get(roadId).components.road;
  const round = (v) => Math.round(v * 100) / 100;
  Forge.nodes.setProp(roadId, 'road.points', [...points, [round(p.x), round(p.y), round(p.z)]]);
  Forge.select(roadId);
  Forge.three.transform.detach();
}

/* ---------- Panel ---------- */
function show(next) {
  endStroke();
  tool = next;
  panel.hidden = !tool;
  if (!tool) return;
  Forge.setMode('3d');
  for (const section of panel.querySelectorAll('[data-tool-section]')) {
    section.hidden = section.dataset.toolSection !== tool;
  }
  $('h3', panel).textContent = tool === 'terrain' ? 'Terrain Sculpt' : 'Road Builder';
  const node = selected();
  if (tool === 'road') roadId = node?.components.road ? node.id : null;
  if (tool === 'terrain' && !node?.components.terrain) {
    const existing = Forge.nodes.getAll().find((n) => n.components.terrain);
    const id = existing?.id ?? (stopped() ? Forge.nodes.create('Terrain3D', {}) : null);
    if (id) Forge.select(id);
  }
}

$('[data-tool-close]', panel).addEventListener('click', () => show(null));
$('[data-road-new]', panel).addEventListener('click', () => { roadId = null; Forge.select(null); });
$('[data-road-back]', panel).addEventListener('click', () => {
  const points = Forge.nodes.get(roadId)?.components.road.points;
  if (points?.length) Forge.nodes.setProp(roadId, 'road.points', points.slice(0, -1));
});
Forge.on('play:start', () => show(null));

export const openTool = show;
