/**
 * Forge Desktop Engine: js/engine.js
 *
 * Core + viewports + IDE shell. Other modules use:
 *   import { Forge } from './engine.js';
 *
 * SECTIONS
 *   1 Core (bus, state)   4 Selection / registry   7 Modes, tools, play
 *   2 UI helpers          5 3D viewport            8 Shell (resizers, clicks, keys)
 *   3 History hook        6 2D viewport            9 Loop and boot
 *
 * EVENTS EMITTED
 *   engine:ready                      engine:tick (dt seconds, while playing)
 *   mode:change {mode}                tool:change {tool, snap, snapSize}
 *   overlay:change {name, value}      selection:change {id}
 *   dirty:change {dirty}              history:undo, history:redo
 *   play:start {resumed}              play:pause, play:stop
 *   transform:change {id}             transform:commit {id, mode, before, after}
 *   action:<name> {el, data, event}   (any data-action not handled here)
 *
 * 3D OBJECT CONVENTIONS (for nodes.js)
 *   userData.isCollider = true   shown only when the Colliders overlay is on
 *   userData.editorOnly = true   hidden while playing
 *
 * 2D RECORD (Forge.nodes2D: Map<id, record>), world pixels, +y is down
 *   { name, x, y, rotation (degrees), scaleX, scaleY, width, height,
 *     color, image, zIndex, visible, draw(ctx)?,
 *     collider?: { shape: 'box'|'circle', width, height, radius } }
 */

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { TransformControls } from 'three/addons/controls/TransformControls.js';
import { forge, world } from './world-physics.js';
const worldContext = {};
let focusPoint = null;

export const MAX_DT = 1 / 20;

const ROTATE_SNAP_DEG = 15;
const SCALE_SNAP = 0.1;
const MAX_LOG_ENTRIES = 500;
const LAYOUT_KEY = 'forge.layout.v1';
const LAYOUT_VARS = ['--left-w', '--right-w', '--bottom-h', '--dock-split', '--ai-split'];

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const clamp = (v, min, max) => Math.min(Math.max(v, min), Math.max(min, max));

const dom = {
  stage: $('#viewport-stage'),
  canvas3d: $('#canvas-3d'),
  canvas2d: $('#canvas-2d'),
  console: $('#console-output'),
  badge: $('#console-badge'),
  toasts: $('#toast-region'),
  banner: $('#play-banner'),
};

/* ========================================================================
 * 1. CORE: event bus and state
 * ===================================================================== */
const listeners = new Map();

function on(event, fn) {
  if (!listeners.has(event)) listeners.set(event, new Set());
  listeners.get(event).add(fn);
  return () => off(event, fn);
}

function off(event, fn) {
  listeners.get(event)?.delete(fn);
}

/** Calls every listener. Returns false if any of them threw. */
function emit(event, payload) {
  let ok = true;
  for (const fn of [...(listeners.get(event) ?? [])]) {
    try {
      fn(payload);
    } catch (err) {
      ok = false;
      console.error(err);
      log(`${event}: ${err.message}`, 'error', 'event');
    }
  }
  return ok;
}

const state = {
  mode: '3d',
  playState: 'stopped',
  tool: 'move',
  snap: false,
  snapSize: 1,
  selectedId: null,
  overlays: { grid: true, wireframe: false, colliders: false, stats: true },
  dirty: false,
};

/** THREE objects by node id. Change it through addObject / removeObject. */
const sceneObjects = new Map();
/** 2D records by node id. nodes.js may set/delete entries directly. */
const nodes2D = new Map();

/* ========================================================================
 * 2. UI HELPERS
 * ===================================================================== */
const counts = { log: 0, warn: 0, error: 0 };
let unread = 0;

function renderCounts() {
  for (const level of Object.keys(counts)) {
    const el = $(`[data-count="${level}"]`);
    if (el) el.textContent = counts[level];
  }
  if (dom.badge) {
    dom.badge.textContent = unread;
    dom.badge.hidden = unread === 0;
  }
}

function log(message, level = 'log', source = 'engine') {
  if (!(level in counts)) level = 'log';
  const tpl = $('#tpl-log-entry');
  if (!tpl || !dom.console) return;

  const li = tpl.content.firstElementChild.cloneNode(true);
  li.dataset.level = level;
  const time = $('time', li);
  const now = new Date();
  time.dateTime = now.toISOString();
  time.textContent = now.toLocaleTimeString([], { hour12: false });
  $('.log-message', li).textContent = String(message);
  $('.log-source', li).textContent = source;

  dom.console.append(li);
  counts[level]++;
  while (dom.console.children.length > MAX_LOG_ENTRIES) {
    counts[dom.console.firstElementChild.dataset.level]--;
    dom.console.firstElementChild.remove();
  }
  dom.console.scrollTop = dom.console.scrollHeight;

  if (level !== 'log' && $('#panel-console')?.hidden) unread++;
  renderCounts();
}

function clearConsole() {
  dom.console.replaceChildren();
  counts.log = counts.warn = counts.error = 0;
  unread = 0;
  renderCounts();
}

function toast(message, level = 'ok') {
  if (!dom.toasts) return;
  const el = document.createElement('div');
  el.className = 'toast';
  el.dataset.level = level;
  el.textContent = String(message);
  dom.toasts.append(el);
  while (dom.toasts.children.length > 4) dom.toasts.firstElementChild.remove();
  setTimeout(() => el.remove(), level === 'error' ? 6000 : 3200);
}

function setStatus(message) {
  const el = $('#status-message');
  if (el) el.textContent = message;
}

let confirmQueue = Promise.resolve();

/** Resolves true only if the user presses Confirm. Calls are queued. */
function confirmDialog(title, message) {
  const ask = () => new Promise((resolve) => {
    const dialog = $('#modal-confirm');
    $('#confirm-title').textContent = title;
    $('#confirm-message').textContent = message;
    dialog.returnValue = '';
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'confirm'), { once: true });
    dialog.showModal();
  });
  confirmQueue = confirmQueue.then(ask);
  return confirmQueue;
}

function setDirty(dirty = true) {
  if (state.dirty === dirty) return;
  state.dirty = dirty;
  $('#status-dirty').hidden = !dirty;
  emit('dirty:change', { dirty });
}

function openModal(id) {
  const dialog = document.getElementById(id);
  if (dialog instanceof HTMLDialogElement && !dialog.open) dialog.showModal();
}

/* ========================================================================
 * 3. HISTORY HOOK (the command stack lives in the module that listens)
 * ===================================================================== */
const history = {
  undo() { if (state.playState === 'stopped') emit('history:undo'); },
  redo() { if (state.playState === 'stopped') emit('history:redo'); },
  setAvailability(canUndo, canRedo) {
    $('#btn-undo').disabled = !canUndo;
    $('#btn-redo').disabled = !canRedo;
  },
};

/* ========================================================================
 * 4. SELECTION AND OBJECT REGISTRY
 * ===================================================================== */
function syncGizmo() {
  if (!three.transform) return;
  const object = sceneObjects.get(state.selectedId);
  if (object && state.mode === '3d' && state.playState === 'stopped') three.transform.attach(object);
  else three.transform.detach();
}

function select(id) {
  const next = id != null && (sceneObjects.has(id) || nodes2D.has(id)) ? id : null;
  const changed = next !== state.selectedId;
  state.selectedId = next;
  syncGizmo();
  const item = sceneObjects.get(next) ?? nodes2D.get(next);
  $('#status-selected').textContent = next === null ? 'None' : item?.name || String(next);
  if (changed) emit('selection:change', { id: next });
}

function addObject(id, object, parentId = null) {
  if (!three.scene) return object;
  if (sceneObjects.has(id)) removeObject(id);
  object.userData.forgeId = id;
  (sceneObjects.get(parentId) ?? three.scene).add(object);
  sceneObjects.set(id, object);
  refreshOverlays();
  return object;
}

/** Detaches the object and its registered children. Nothing is disposed, so undo can re-add it. */
function removeObject(id) {
  const object = sceneObjects.get(id);
  if (!object) return null;
  const removed = [];
  object.traverse((child) => {
    const childId = child.userData.forgeId;
    if (childId !== undefined && sceneObjects.get(childId) === child) removed.push(childId);
  });
  if (removed.includes(state.selectedId)) select(null);
  removed.forEach((childId) => sceneObjects.delete(childId));
  object.removeFromParent();
  return object;
}

/** Call again after loading async children (for example a GLB). */
function refreshOverlays() {
  const playing = state.playState !== 'stopped';
  if (three.grid) three.grid.visible = state.overlays.grid && !playing;
  for (const root of sceneObjects.values()) {
    root.traverse((child) => {
      if (child.userData.isCollider) child.visible = state.overlays.colliders && !playing;
      else if (child.userData.editorOnly) child.visible = !playing;
      if (child.material && !child.userData.isCollider && !child.userData.editorOnly) {
        for (const material of [].concat(child.material)) {
          if (!('wireframe' in material)) continue;
          material.userData.baseWireframe ??= material.wireframe;
          material.wireframe = state.overlays.wireframe || material.userData.baseWireframe;
        }
      }
    });
  }
}

/* ========================================================================
 * 5. 3D VIEWPORT
 * ===================================================================== */
const three = {
  renderer: null, scene: null, camera: null, orbit: null, transform: null, grid: null,
  /** Set by nodes.js to render through an in-game camera while playing. */
  gameCamera: null,
};

function readTransform(object) {
  return {
    position: object.position.clone(),
    rotation: object.rotation.clone(),
    scale: object.scale.clone(),
  };
}

function writeTransform(object, t) {
  object.position.copy(t.position);
  object.rotation.copy(t.rotation);
  object.scale.copy(t.scale);
}

function init3D() {
  const canvas = dom.canvas3d;
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 2000);
  camera.position.set(8, 6, 10);

  // Gizmo listeners must be registered before orbit so dragging can disable orbit
  const transform = new TransformControls(camera, canvas);
  scene.add(transform.getHelper());

  const orbit = new OrbitControls(camera, canvas);
  orbit.enableDamping = true;
  // Dragging pans; the XYZ gizmo (or right drag) rotates, so clicks never spin the view
  orbit.mouseButtons = { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.PAN };
  orbit.touches = { ONE: THREE.TOUCH.ROTATE, TWO: THREE.TOUCH.DOLLY_PAN };
  orbit.screenSpacePanning = true;
  orbit.minDistance = 0.5;
  orbit.maxDistance = 220;
  transform.size = 0.85;
  orbit.dampingFactor = 0.08;

  // Fine lines near the view and coarse lines to the horizon; both follow the camera
  const grid = new THREE.Group();
  const coarse = new THREE.GridHelper(4000, 400, 0x4a5878, 0x2f3a52);
  coarse.position.y = -0.002;
  grid.add(new THREE.GridHelper(200, 200, 0x4a5878, 0x283145), coarse);
  // No built-in lights: a scene is only lit by the lights placed in it
  scene.add(grid);

  Object.assign(three, { renderer, scene, camera, orbit, transform, grid });
  applyQuality();

  // Gizmo drag: freeze orbit and record one undoable change
  let before = null;
  let gizmoUsed = false;
  transform.addEventListener('dragging-changed', (e) => { orbit.enabled = !e.value; });
  transform.addEventListener('mouseDown', () => {
    gizmoUsed = true;
    before = readTransform(transform.object);
  });
  // Gizmo calibration: slower when the camera is far, very fine with Shift
  let fine = false;
  for (const type of ['keydown', 'keyup', 'pointermove']) {
    window.addEventListener(type, (e) => { fine = e.shiftKey; }, true);
  }
  transform.addEventListener('objectChange', () => {
    const object = transform.object;
    if (before && object) {  // the control recomputes from the drag start every move
      const far = camera.position.distanceTo(object.getWorldPosition(new THREE.Vector3()));
      const k = fine ? 0.1 : clamp(14 / far, 0.3, 1);
      if (transform.mode === 'translate') object.position.lerpVectors(before.position, object.position.clone(), k);
      else if (transform.mode === 'scale') object.scale.lerpVectors(before.scale, object.scale.clone(), fine ? 0.1 : 0.5);
      else {
        const turned = object.quaternion.clone();
        object.quaternion.setFromEuler(before.rotation).slerp(turned, fine ? 0.1 : 0.6);
      }
    }
    emit('transform:change', { id: state.selectedId });
  });
  transform.addEventListener('mouseUp', () => {
    if (!before || !transform.object) return;
    const after = readTransform(transform.object);
    const moved = !after.position.equals(before.position)
      || !after.rotation.equals(before.rotation)
      || !after.scale.equals(before.scale);
    if (moved) {
      setDirty();
      emit('transform:commit', { id: state.selectedId, mode: '3d', before, after });
    }
    before = null;
  });

  // Click to select (a drag, orbit or gizmo use is not a click)
  const raycaster = new THREE.Raycaster();
  const pointer = new THREE.Vector2();
  let down = null;

  canvas.addEventListener('pointerdown', (e) => {
    gizmoUsed = false;
    down = e.button === 0 ? { x: e.clientX, y: e.clientY } : null;
  }, { capture: true });

  canvas.addEventListener('pointerup', (e) => {
    const start = down;
    down = null;
    if (!start || gizmoUsed || state.playState === 'playing') return;
    if (Math.hypot(e.clientX - start.x, e.clientY - start.y) > 4) return;

    const rect = canvas.getBoundingClientRect();
    pointer.set(
      ((e.clientX - rect.left) / rect.width) * 2 - 1,
      -((e.clientY - rect.top) / rect.height) * 2 + 1,
    );
    raycaster.setFromCamera(pointer, camera);

    let found = null;
    for (const hit of raycaster.intersectObjects([...sceneObjects.values()], true)) {
      let id = null;
      let visible = true;
      for (let o = hit.object; o; o = o.parent) {
        visible &&= o.visible;
        if (id === null && sceneObjects.get(o.userData.forgeId) === o) id = o.userData.forgeId;
      }
      if (visible && id !== null) { found = id; break; }
    }
    select(found);
  });

  canvas.addEventListener('webglcontextlost', (e) => {
    e.preventDefault();
    log('WebGL context lost', 'error', 'renderer');
  });
  canvas.addEventListener('webglcontextrestored', () => log('WebGL context restored', 'log', 'renderer'));
}

function loadQuality() {
  try {
    const saved = localStorage.getItem('forge.quality');
    if (Object.hasOwn(forge.QUALITY, saved)) return saved;
  } catch { /* storage unavailable */ }
  return 'high';
}
let quality = loadQuality();

function applyQuality() {
  const { renderer, scene, camera } = three;
  if (renderer) forge.applyQuality(THREE, quality, { renderer, scene, camera, background: 0x0d1117 });
}

/** Graphics preset: only the preset name is remembered. */
function setQuality(name) {
  if (!Object.hasOwn(forge.QUALITY, name)) return;
  quality = name;
  try { localStorage.setItem('forge.quality', name); } catch { /* ignore */ }
  applyQuality();
  resize();
  $$('.quality-select').forEach((el) => { el.value = name; });
}

function focus3D() {
  const { camera, orbit } = three;
  if (!camera) return;
  const selected = sceneObjects.get(state.selectedId);
  const targets = selected ? [selected] : [...sceneObjects.values()];
  const box = new THREE.Box3();
  targets.forEach((o) => box.expandByObject(o));

  const center = new THREE.Vector3();
  let radius = 6;
  if (!box.isEmpty()) {
    const sphere = box.getBoundingSphere(new THREE.Sphere());
    center.copy(sphere.center);
    radius = Math.max(sphere.radius, 0.5);
  } else if (selected) {
    selected.getWorldPosition(center);  // lights, empties
    radius = 2;
  }
  const direction = camera.position.clone().sub(orbit.target).normalize();
  const distance = (radius / Math.sin(THREE.MathUtils.degToRad(camera.fov / 2))) * 1.2;
  orbit.target.copy(center);
  camera.position.copy(center).addScaledVector(direction, distance);
  orbit.update();
}

/* ========================================================================
 * 6. 2D VIEWPORT
 * ===================================================================== */
const ctx = dom.canvas2d.getContext('2d');
const camera2D = { x: 0, y: 0, zoom: 1 };
let stageW = 1;
let stageH = 1;

function screenToWorld(e) {
  const rect = dom.canvas2d.getBoundingClientRect();
  return {
    x: (e.clientX - rect.left - rect.width / 2) / camera2D.zoom + camera2D.x,
    y: (e.clientY - rect.top - rect.height / 2) / camera2D.zoom + camera2D.y,
  };
}

const sorted2D = () => [...nodes2D].sort((a, b) => (a[1].zIndex ?? 0) - (b[1].zIndex ?? 0));

function hitTest2D(point) {
  for (const [id, n] of sorted2D().reverse()) {
    if (n.visible === false) continue;
    const angle = -THREE.MathUtils.degToRad(n.rotation ?? 0);
    const dx = point.x - (n.x ?? 0);
    const dy = point.y - (n.y ?? 0);
    const lx = (dx * Math.cos(angle) - dy * Math.sin(angle)) / (n.scaleX || 1);
    const ly = (dx * Math.sin(angle) + dy * Math.cos(angle)) / (n.scaleY || 1);
    // Tiny or heavily scaled-down nodes stay clickable (at least 12 screen px)
    const minX = 6 / (camera2D.zoom * Math.abs(n.scaleX || 1));
    const minY = 6 / (camera2D.zoom * Math.abs(n.scaleY || 1));
    if (Math.abs(lx) <= Math.max((n.width ?? 64) / 2, minX) && Math.abs(ly) <= Math.max((n.height ?? 64) / 2, minY)) return id;
  }
  return null;
}

const read2D = (n) => ({
  x: n.x ?? 0, y: n.y ?? 0, rotation: n.rotation ?? 0,
  scaleX: n.scaleX ?? 1, scaleY: n.scaleY ?? 1,
});

function init2D() {
  const canvas = dom.canvas2d;
  let drag = null;  // { type: 'pan' | 'node', ... }

  canvas.addEventListener('contextmenu', (e) => e.preventDefault());

  let space = false;
  window.addEventListener('keydown', (e) => {
    if (e.code !== 'Space' || state.mode !== '2d' || state.playState === 'playing'
      || e.target.closest?.('input, textarea, select, dialog, button')) return;
    e.preventDefault();
    space = true;
    canvas.style.cursor = 'grab';
  });
  window.addEventListener('keyup', (e) => { if (e.code === 'Space') { space = false; canvas.style.cursor = ''; } });
  window.addEventListener('blur', () => { space = false; canvas.style.cursor = ''; });

  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    // A trackpad sends small or sideways steps (pan); a wheel or pinch zooms
    if (!e.ctrlKey && e.deltaMode === 0 && (e.deltaX !== 0 || Math.abs(e.deltaY) < 40)) {
      camera2D.x += e.deltaX / camera2D.zoom;
      camera2D.y += e.deltaY / camera2D.zoom;
      return;
    }
    const anchor = screenToWorld(e);
    camera2D.zoom = clamp(camera2D.zoom * Math.exp(-e.deltaY * 0.0015), 0.2, 16);
    const moved = screenToWorld(e);
    camera2D.x += anchor.x - moved.x;
    camera2D.y += anchor.y - moved.y;
  }, { passive: false });

  canvas.addEventListener('pointerdown', (e) => {
    canvas.setPointerCapture(e.pointerId);
    canvas.focus();
    if (e.button === 1 || e.button === 2 || (e.button === 0 && space)) {
      e.preventDefault();
      drag = { type: 'pan', x: e.clientX, y: e.clientY };
    } else if (e.button === 0 && state.playState !== 'playing') {
      const start = screenToWorld(e);
      const id = hitTest2D(start);
      select(id);
      const node = nodes2D.get(id);
      if (node && state.playState === 'stopped') drag = { type: 'node', id, start, before: read2D(node), moved: false };
    }
  });

  canvas.addEventListener('pointermove', (e) => {
    if (!drag) return;
    if (drag.type === 'pan') {
      camera2D.x -= (e.clientX - drag.x) / camera2D.zoom;
      camera2D.y -= (e.clientY - drag.y) / camera2D.zoom;
      drag.x = e.clientX;
      drag.y = e.clientY;
      return;
    }
    const node = nodes2D.get(drag.id);
    if (!node) return;
    const { start, before } = drag;
    const point = screenToWorld(e);
    if (!drag.moved && Math.hypot(point.x - start.x, point.y - start.y) * camera2D.zoom < 3) return;
    drag.moved = true;
    const snap = (v, step) => (state.snap ? Math.round(v / step) * step : v);

    if (state.tool === 'move') {
      const k = e.shiftKey ? 0.1 : 1;
      node.x = snap(before.x + (point.x - start.x) * k, state.snapSize);
      node.y = snap(before.y + (point.y - start.y) * k, state.snapSize);
    } else if (state.tool === 'rotate') {
      const angle = (p) => THREE.MathUtils.radToDeg(Math.atan2(p.y - before.y, p.x - before.x));
      node.rotation = snap(before.rotation + angle(point) - angle(start), ROTATE_SNAP_DEG);
    } else {
      const distance = (p) => Math.hypot(p.x - before.x, p.y - before.y);
      let factor = distance(point) / Math.max(distance(start), 16 / camera2D.zoom);
      if (e.shiftKey) factor = 1 + (factor - 1) * 0.1;
      // Never collapse to zero, and keep a mirrored node mirrored
      const size = (from) => (Math.sign(from) || 1) * Math.max(Math.abs(snap(from * factor, SCALE_SNAP)), SCALE_SNAP);
      node.scaleX = size(before.scaleX);
      node.scaleY = size(before.scaleY);
    }
    emit('transform:change', { id: drag.id });
  });

  const end = () => {
    if (drag?.type === 'node' && drag.moved && nodes2D.has(drag.id)) {
      setDirty();
      emit('transform:commit', { id: drag.id, mode: '2d', before: drag.before, after: read2D(nodes2D.get(drag.id)) });
    }
    drag = null;
  };
  canvas.addEventListener('pointerup', end);
  canvas.addEventListener('pointercancel', end);
  canvas.addEventListener('dblclick', focus2D);
}

/** Centres the selected node, or frames everything when nothing is selected. */
function focus2D() {
  const node = nodes2D.get(state.selectedId);
  if (node) {
    camera2D.x = node.x ?? 0;
    camera2D.y = node.y ?? 0;
    return;
  }
  fitGameWindow();
}

/* The 2D Game Window: what the exported game shows, centred on (0, 0) */
const FRAMES = { '16:9': [960, 540], '9:16': [540, 960] };
let aspect = '16:9';
try { if (FRAMES[localStorage.getItem('forge.aspect')]) aspect = localStorage.getItem('forge.aspect'); } catch { /* private mode */ }
const frameSize = () => FRAMES[aspect];

function drawGameWindow() {
  const [w, h] = frameSize();
  ctx.save();
  ctx.lineWidth = 2 / camera2D.zoom;
  ctx.fillStyle = 'rgba(108, 140, 255, 0.05)';
  ctx.strokeStyle = '#6c8cff';
  ctx.fillRect(-w / 2, -h / 2, w, h);
  ctx.strokeRect(-w / 2, -h / 2, w, h);
  if (state.playState === 'stopped') {  // safe area and centre mark
    ctx.setLineDash([6 / camera2D.zoom, 6 / camera2D.zoom]);
    ctx.lineWidth = 1 / camera2D.zoom;
    ctx.strokeStyle = 'rgba(141, 153, 174, 0.45)';
    ctx.strokeRect(-w * 0.45, -h * 0.45, w * 0.9, h * 0.9);
    ctx.setLineDash([]);
  }
  if (state.playState === 'stopped') {
    ctx.fillStyle = '#8d99ae';
    ctx.font = `${12 / camera2D.zoom}px system-ui`;
    ctx.textAlign = 'left';
    ctx.fillText(`${w} × ${h} · ${aspect}`, -w / 2, -h / 2 - 6 / camera2D.zoom);
  }
  ctx.restore();
}

function fitGameWindow() {
  const [w, h] = frameSize();
  camera2D.x = camera2D.y = 0;
  camera2D.zoom = clamp(Math.min(stageW / (w + 60), stageH / (h + 80)), 0.2, 16);
}

/* XYZ orientation gizmo, top right of the 3D view */
function initViewGizmo() {
  const canvas = $('#view-gizmo');
  const g = canvas.getContext('2d');
  const AXES = [
    ['x', 1, 0, 0, '#ff5d6c'], ['y', 0, 1, 0, '#6fd46f'], ['z', 0, 0, 1, '#5b9dff'],
    ['-x', -1, 0, 0, '#ff5d6c'], ['-y', 0, -1, 0, '#6fd46f'], ['-z', 0, 0, -1, '#5b9dff'],
  ];
  let dots = [];
  let drag = null;
  let drawnFor = '';

  const orbitBy = (change) => {
    const { camera, orbit } = three;
    const offset = camera.position.clone().sub(orbit.target);
    const sphere = new THREE.Spherical().setFromVector3(offset);
    change(sphere);
    sphere.phi = clamp(sphere.phi, 0.001, Math.PI - 0.001);
    camera.position.copy(orbit.target).add(offset.setFromSpherical(sphere));
    camera.lookAt(orbit.target);
    orbit.update();
  };
  const local = (e) => {
    const r = canvas.getBoundingClientRect();
    return [((e.clientX - r.left) / r.width) * 192, ((e.clientY - r.top) / r.height) * 192];
  };

  canvas.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    canvas.setPointerCapture(e.pointerId);
    drag = { x: e.clientX, y: e.clientY, moved: 0 };
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!drag || !three.camera) return;
    const dx = e.clientX - drag.x;
    const dy = e.clientY - drag.y;
    drag.moved += Math.abs(dx) + Math.abs(dy);
    Object.assign(drag, { x: e.clientX, y: e.clientY });
    orbitBy((s) => { s.theta -= dx * 0.012; s.phi -= dy * 0.012; });
  });
  canvas.addEventListener('pointerup', (e) => {
    const clicked = drag && drag.moved < 5;
    drag = null;
    if (!clicked || !three.camera) return;
    const [px, py] = local(e);
    const hit = [...dots].reverse().find((d) => Math.hypot(d.x - px, d.y - py) < 24);
    if (!hit) return;
    const angles = { x: [Math.PI / 2, Math.PI / 2], '-x': [-Math.PI / 2, Math.PI / 2], y: [0, 0], '-y': [0, Math.PI], z: [0, Math.PI / 2], '-z': [Math.PI, Math.PI / 2] };
    orbitBy((s) => { [s.theta, s.phi] = angles[hit.name]; });
  });

  return () => {
    const q = three.camera.quaternion;
    const key = `${q.x.toFixed(3)},${q.y.toFixed(3)},${q.z.toFixed(3)},${q.w.toFixed(3)}`;
    if (key === drawnFor) return;
    drawnFor = key;
    const inverse = q.clone().invert();
    dots = AXES.map(([name, x, y, z, color]) => {
      const v = new THREE.Vector3(x, y, z).applyQuaternion(inverse);
      return { name, color, x: 96 + v.x * 66, y: 96 - v.y * 66, depth: v.z };
    }).sort((a, b) => a.depth - b.depth);
    g.clearRect(0, 0, 192, 192);
    g.fillStyle = 'rgba(20, 25, 35, 0.6)';
    g.beginPath();
    g.arc(96, 96, 92, 0, Math.PI * 2);
    g.fill();
    for (const d of dots) {
      const positive = d.name.length === 1;
      g.strokeStyle = g.fillStyle = d.color;
      g.lineWidth = 5;
      if (positive) { g.beginPath(); g.moveTo(96, 96); g.lineTo(d.x, d.y); g.stroke(); }
      g.globalAlpha = positive ? 1 : 0.45;
      g.beginPath();
      g.arc(d.x, d.y, positive ? 20 : 13, 0, Math.PI * 2);
      g.fill();
      g.globalAlpha = 1;
      if (!positive) continue;
      g.fillStyle = '#10141d';
      g.font = 'bold 24px system-ui';
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.fillText(d.name.toUpperCase(), d.x, d.y + 1);
    }
  };
}
let updateGizmo = null;

/** F: true browser fullscreen of the game view; F again restores the layout. */
function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen();
  else document.documentElement.requestFullscreen?.().catch((err) => toast(`Fullscreen refused: ${err.message}`, 'warn'));
}

function initFullscreen() {
  document.addEventListener('keydown', (e) => {
    if (e.code !== 'KeyF' || e.repeat || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    if (e.target.closest?.('input, textarea, select, [contenteditable="true"]') || $('dialog[open]')) return;
    e.preventDefault();
    toggleFullscreen();
  });
  document.addEventListener('fullscreenchange', () => requestAnimationFrame(resize));
  $('#aspect-2d').value = aspect;
  $('#aspect-2d').addEventListener('change', (e) => {
    aspect = e.target.value;
    try { localStorage.setItem('forge.aspect', aspect); } catch { /* private mode */ }
    fitGameWindow();
  });
}

function drawGrid2D() {
  const { x, y, zoom } = camera2D;
  let step = 32;
  while (step * zoom < 16) step *= 4;
  const left = x - stageW / 2 / zoom;
  const right = x + stageW / 2 / zoom;
  const top = y - stageH / 2 / zoom;
  const bottom = y + stageH / 2 / zoom;

  const line = (x1, y1, x2, y2, color) => {
    ctx.strokeStyle = color;
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
  };
  ctx.lineWidth = 1 / zoom;
  for (let gx = Math.floor(left / step) * step; gx <= right; gx += step) line(gx, top, gx, bottom, 'rgba(108,140,255,.12)');
  for (let gy = Math.floor(top / step) * step; gy <= bottom; gy += step) line(left, gy, right, gy, 'rgba(108,140,255,.12)');
  line(left, 0, right, 0, 'rgba(255,107,107,.7)');   // X axis
  line(0, top, 0, bottom, 'rgba(111,207,111,.7)');   // Y axis
}

/** Draws the 2D scene and returns the number of nodes drawn. */
function render2D() {
  const dpr = dom.canvas2d.width / stageW;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, dom.canvas2d.width, dom.canvas2d.height);
  ctx.setTransform(
    dpr * camera2D.zoom, 0, 0, dpr * camera2D.zoom,
    dpr * (stageW / 2 - camera2D.x * camera2D.zoom),
    dpr * (stageH / 2 - camera2D.y * camera2D.zoom),
  );
  if (state.overlays.grid && state.playState === 'stopped') drawGrid2D();
  drawGameWindow();

  let drawn = 0;
  for (const [id, n] of sorted2D()) {
    if (n.visible === false) continue;
    const w = n.width ?? 64;
    const h = n.height ?? 64;
    ctx.save();
    ctx.translate(n.x ?? 0, n.y ?? 0);
    ctx.rotate(THREE.MathUtils.degToRad(n.rotation ?? 0));
    ctx.scale(n.scaleX ?? 1, n.scaleY ?? 1);

    ctx.save();
    try {
      if (typeof n.draw === 'function') {
        n.draw(ctx);
      } else if (n.image?.complete && n.image.naturalWidth) {
        ctx.drawImage(n.image, -w / 2, -h / 2, w, h);
      } else {
        ctx.fillStyle = n.color ?? '#6c8cff';
        ctx.fillRect(-w / 2, -h / 2, w, h);
        ctx.fillStyle = '#dbe2ee';
        ctx.font = '12px system-ui';
        ctx.textAlign = 'center';
        ctx.fillText(n.name ?? String(id), 0, h / 2 + 16);
      }
    } catch (err) {
      n.visible = false;  // report once instead of every frame
      log(`2D draw failed for ${n.name ?? id}: ${err.message}`, 'error', 'viewport');
    }
    ctx.restore();

    ctx.lineWidth = 1.5 / camera2D.zoom;
    if (state.overlays.wireframe) {
      ctx.strokeStyle = '#8d99ae';
      ctx.strokeRect(-w / 2, -h / 2, w, h);
    }
    if (state.overlays.colliders && n.collider && state.playState === 'stopped') {
      ctx.strokeStyle = '#4fd1e0';
      ctx.setLineDash([6, 4]);
      ctx.beginPath();
      if (n.collider.shape === 'circle') ctx.arc(0, 0, n.collider.radius ?? w / 2, 0, Math.PI * 2);
      else ctx.rect(-(n.collider.width ?? w) / 2, -(n.collider.height ?? h) / 2, n.collider.width ?? w, n.collider.height ?? h);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    if (id === state.selectedId && state.playState !== 'playing') {
      ctx.strokeStyle = '#f0b44c';
      ctx.strokeRect(-w / 2, -h / 2, w, h);
    }
    ctx.restore();
    drawn++;
  }
  return drawn;
}

/* ========================================================================
 * 7. MODES, TOOLS, OVERLAYS, PLAY
 * ===================================================================== */
const pressed = (el, value) => el?.setAttribute('aria-pressed', String(value));

let framed2D = false;
function setMode(mode) {
  queueMicrotask(() => {
    document.body.dataset.mode = state.mode;
    resize();
    if (state.mode === '2d' && !framed2D && stageW > 1) { framed2D = true; fitGameWindow(); }
  });
  if (mode !== '2d' && mode !== '3d') return;
  if (mode === '3d' && !three.renderer) {
    toast('3D is unavailable: WebGL failed to start', 'error');
    return;
  }
  state.mode = mode;
  document.body.dataset.mode = mode;
  dom.canvas3d.hidden = mode !== '3d';
  dom.canvas2d.hidden = mode !== '2d';
  $$('[data-action="mode.set"]').forEach((b) => pressed(b, b.dataset.modeValue === mode));
  $('#status-mode').textContent = mode.toUpperCase();
  if (three.orbit) three.orbit.enabled = mode === '3d';
  syncGizmo();
  emit('mode:change', { mode });
}

function applyTool() {
  const { transform } = three;
  if (transform) {
    transform.setMode({ move: 'translate', rotate: 'rotate', scale: 'scale' }[state.tool]);
    transform.setTranslationSnap(state.snap ? state.snapSize : null);
    transform.setRotationSnap(state.snap ? THREE.MathUtils.degToRad(ROTATE_SNAP_DEG) : null);
    transform.setScaleSnap(state.snap ? SCALE_SNAP : null);
  }
  document.body.dataset.tool = state.tool;
  $$('[data-action="tool.set"]').forEach((b) => pressed(b, b.dataset.toolValue === state.tool));
  pressed($('#btn-snap'), state.snap);
  emit('tool:change', { tool: state.tool, snap: state.snap, snapSize: state.snapSize });
}

function setTool(tool) {
  if (!['move', 'rotate', 'scale'].includes(tool)) return;
  state.tool = tool;
  applyTool();
}

function setSnap(snap, size = state.snapSize) {
  state.snap = Boolean(snap);
  if (Number.isFinite(size) && size > 0) state.snapSize = size;
  applyTool();
}

function setOverlay(name, value) {
  if (!(name in state.overlays)) return;
  state.overlays[name] = Boolean(value);
  pressed($(`[data-overlay="${name}"]`), state.overlays[name]);
  $('#viewport-stats').hidden = !state.overlays.stats;
  refreshOverlays();
  emit('overlay:change', { name, value: state.overlays[name] });
}

let snapshot = null;

/** Remember edit-time transforms so Stop can restore them. */
function takeSnapshot() {
  snapshot = {
    three: new Map([...sceneObjects].map(([id, o]) => [id, readTransform(o)])),
    two: new Map([...nodes2D].map(([id, n]) => [id, read2D(n)])),
  };
}

function restoreSnapshot() {
  snapshot?.three.forEach((t, id) => sceneObjects.has(id) && writeTransform(sceneObjects.get(id), t));
  snapshot?.two.forEach((t, id) => nodes2D.has(id) && Object.assign(nodes2D.get(id), t));
  snapshot = null;
}

function renderPlayState() {
  queueMicrotask(refreshOverlays);  // hides or restores editor helpers
  const s = state.playState;
  document.body.dataset.playState = s;
  document.body.dataset.mode = state.mode;
  const bar = $('#play-bar [data-play-toggle]');
  bar.dataset.action = s === 'paused' ? 'game.play' : 'game.pause';
  bar.textContent = s === 'paused' ? '▶ Resume' : '⏸ Pause';
  requestAnimationFrame(resize);  // the viewport changes size in Play View
  $('#btn-play').disabled = s === 'playing';
  $('#btn-pause').disabled = s !== 'playing';
  $('#btn-stop').disabled = s === 'stopped';
  dom.banner.hidden = s === 'stopped';
  dom.banner.textContent = s === 'paused'
    ? 'Paused: changes reset on Stop'
    : 'Play mode: changes reset on Stop';
  syncGizmo();
  refreshOverlays();
  setStatus({ stopped: 'Ready', playing: 'Running', paused: 'Paused' }[s]);
}

function play() {
  if (state.playState === 'playing') return;
  const resumed = state.playState === 'paused';
  if (!resumed) takeSnapshot();
  state.playState = 'playing';
  renderPlayState();
  emit('play:start', { resumed });
}

function pause() {
  if (state.playState !== 'playing') return;
  state.playState = 'paused';
  renderPlayState();
  emit('play:pause');
}

function stop() {
  if (state.playState === 'stopped') return;
  state.playState = 'stopped';
  emit('play:stop');  // modules remove spawned objects first
  restoreSnapshot();
  renderPlayState();
}

/* ========================================================================
 * 8. SHELL: tabs, layout, clicks, shortcuts
 * ===================================================================== */
function selectTab(tab) {
  for (const t of $$('[role="tab"]', tab.parentElement)) {
    const active = t === tab;
    t.setAttribute('aria-selected', String(active));
    t.tabIndex = active ? 0 : -1;
    document.getElementById(t.getAttribute('aria-controls')).hidden = !active;
  }
  if (tab.id === 'tab-console') {
    unread = 0;
    renderCounts();
    dom.console.scrollTop = dom.console.scrollHeight;
  }
}

const rootStyle = document.documentElement.style;

function saveLayout() {
  try {
    const data = Object.fromEntries(LAYOUT_VARS.map((v) => [v, rootStyle.getPropertyValue(v)]));
    localStorage.setItem(LAYOUT_KEY, JSON.stringify(data));
  } catch { /* storage unavailable: layout just isn't remembered */ }
}

function loadLayout() {
  try {
    const data = JSON.parse(localStorage.getItem(LAYOUT_KEY)) ?? {};
    for (const v of LAYOUT_VARS) if (data[v]) rootStyle.setProperty(v, data[v]);
  } catch { /* ignore missing or corrupt data */ }
}

function resetLayout() {
  LAYOUT_VARS.forEach((v) => rootStyle.removeProperty(v));
  try { localStorage.removeItem(LAYOUT_KEY); } catch { /* ignore */ }
}

/* Each resizer: its CSS variable, unit, current value and pointer-to-value mapping */
const rectOf = (selector) => $(selector).getBoundingClientRect();
const RESIZERS = {
  left: {
    axis: 'v', name: '--left-w', unit: 'px', sign: 1,
    size: () => rectOf('#dock-left').width,
    fromPointer: (e) => e.clientX - rectOf('#dock-left').left,
    limit: (v) => clamp(v, 180, Math.min(520, window.innerWidth - rectOf('#dock-right').width - 328)),
  },
  right: {
    axis: 'v', name: '--right-w', unit: 'px', sign: -1,
    size: () => rectOf('#dock-right').width,
    fromPointer: (e) => rectOf('#dock-right').right - e.clientX,
    limit: (v) => clamp(v, 220, Math.min(600, window.innerWidth - rectOf('#dock-left').width - 328)),
  },
  bottom: {
    axis: 'h', name: '--bottom-h', unit: 'px', sign: -1,
    size: () => rectOf('#bottom-panel').height,
    fromPointer: (e) => rectOf('#center').bottom - e.clientY,
    limit: (v) => clamp(v, 100, rectOf('#center').height - 124),
  },
  'dock-split': {
    axis: 'h', name: '--dock-split', unit: '%', sign: 1,
    size: () => (rectOf('#scene-panel').height / rectOf('#dock-left').height) * 100,
    fromPointer: (e) => ((e.clientY - rectOf('#dock-left').top) / rectOf('#dock-left').height) * 100,
    limit: (v) => clamp(v, 20, 75),
  },
  'ai-split': {
    axis: 'h', name: '--ai-split', unit: '%', sign: -1,
    size: () => (rectOf('#ai-panel').height / rectOf('#dock-right').height) * 100,
    fromPointer: (e) => ((rectOf('#dock-right').bottom - e.clientY) / rectOf('#dock-right').height) * 100,
    limit: (v) => clamp(v, 25, 75),
  },
};

function initResizers() {
  for (const handle of $$('[data-resizer]')) {
    const config = RESIZERS[handle.dataset.resizer];
    if (!config) continue;

    const apply = (value) => {
      const next = Math.round(config.limit(value) * 10) / 10;
      rootStyle.setProperty(config.name, `${next}${config.unit}`);
      handle.setAttribute('aria-valuenow', String(Math.round(next)));
    };
    const finish = () => {
      if (!handle.classList.contains('is-dragging')) return;
      handle.classList.remove('is-dragging');
      delete document.body.dataset.resizing;
      saveLayout();
    };

    handle.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      handle.setPointerCapture(e.pointerId);
      handle.classList.add('is-dragging');
      document.body.dataset.resizing = config.axis;
    });
    handle.addEventListener('pointermove', (e) => {
      if (handle.classList.contains('is-dragging')) apply(config.fromPointer(e));
    });
    handle.addEventListener('pointerup', finish);
    handle.addEventListener('lostpointercapture', finish);

    handle.addEventListener('keydown', (e) => {
      const keys = config.axis === 'v' ? ['ArrowLeft', 'ArrowRight'] : ['ArrowUp', 'ArrowDown'];
      const index = keys.indexOf(e.key);
      if (index < 0) return;
      e.preventDefault();
      const step = (e.shiftKey ? 5 : 1) * (config.unit === '%' ? 2 : 10);
      apply(config.size() + (index === 0 ? -1 : 1) * config.sign * step);
      saveLayout();
    });
  }
}

/* Actions handled by the engine. Anything else is emitted as action:<name>. */
const ACTIONS = {
  'modal.open': (el) => openModal(el.dataset.target),
  'tab.select': (el) => selectTab(el),
  'mode.set': (el) => setMode(el.dataset.modeValue),
  'tool.set': (el) => setTool(el.dataset.toolValue),
  'tool.snap': () => setSnap(!state.snap),
  'view.toggle': (el) => setOverlay(el.dataset.overlay, !state.overlays[el.dataset.overlay]),
  'view.focus': () => (state.mode === '3d' ? focus3D() : focus2D()),
  'layout.reset': resetLayout,
  'console.clear': clearConsole,
  'console.filter': (el) => pressed(el, el.getAttribute('aria-pressed') !== 'true'),
  'ai.toggle': () => {
    const button = $('#btn-ai-toggle');
    const open = button.getAttribute('aria-pressed') !== 'true';
    pressed(button, open);
    $('#ai-panel').hidden = !open;
    if (open) $('#ai-prompt').focus();
  },
  'game.play': play,
  'game.pause': pause,
  'game.stop': stop,
  'history.undo': () => history.undo(),
  'history.redo': () => history.redo(),
};

/** Lets a window be dragged by its header. */
function initFloatingWindow(panel) {
  const header = panel.querySelector('header');
  let grab = null;
  header.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button')) return;
    const rect = panel.getBoundingClientRect();
    grab = { x: e.clientX - rect.left, y: e.clientY - rect.top };
    header.setPointerCapture(e.pointerId);
  });
  header.addEventListener('pointermove', (e) => {
    if (!grab) return;
    panel.style.left = `${clamp(e.clientX - grab.x, 0, window.innerWidth - 120)}px`;
    panel.style.top = `${clamp(e.clientY - grab.y, 0, window.innerHeight - 40)}px`;
    panel.style.right = panel.style.bottom = 'auto';
  });
  header.addEventListener('lostpointercapture', () => { grab = null; });
}

function initClicks() {
  document.addEventListener('click', (event) => {
    const contextMenu = $('#context-menu');
    const el = event.target.closest('[data-action]');
    if (!contextMenu.contains(event.target) || el) contextMenu.hidden = true;
    if (!el || el.disabled) return;

    const name = el.dataset.action;
    if (Object.hasOwn(ACTIONS, name)) ACTIONS[name](el, event);
    else emit(`action:${name}`, { el, data: { ...el.dataset }, event });
  });

  // No form here should reload the page; <form method="dialog"> still closes its dialog
  document.addEventListener('submit', (e) => {
    if (e.target.method !== 'dialog') e.preventDefault();
  });

  // A file dropped outside a drop zone must not navigate away from the editor
  for (const type of ['dragover', 'drop']) {
    window.addEventListener(type, (e) => {
      if (e.dataTransfer?.types.includes('Files')) e.preventDefault();
    });
  }

  $('#input-snap-size').addEventListener('change', (e) => {
    setSnap(state.snap, Number.parseFloat(e.target.value));
    e.target.value = state.snapSize;
  });

  // Arrow keys move between tabs
  $('[role="tablist"]').addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    const tabs = $$('[role="tab"]', e.currentTarget);
    const step = e.key === 'ArrowRight' ? 1 : -1;
    const next = tabs[(tabs.indexOf(document.activeElement) + step + tabs.length) % tabs.length];
    next.focus();
    selectTab(next);
  });
}

/** "Ctrl+Shift+Z", "F5", "W" from a KeyboardEvent (Cmd counts as Ctrl). */
function comboOf(e) {
  let key = e.key;
  if (/^Key[A-Z]$/.test(e.code)) key = e.code.slice(3);
  else if (key.length === 1) key = key.toUpperCase();
  return [(e.ctrlKey || e.metaKey) && 'Ctrl', e.altKey && 'Alt', e.shiftKey && 'Shift', key]
    .filter(Boolean).join('+');
}

/** Shortcuts come from the data-shortcut attributes in index.html. */
function initShortcuts() {
  document.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.isComposing) return;
    const combo = comboOf(e);
    const typing = e.target.closest('input, textarea, select, [contenteditable="true"]');
    const modal = $('dialog[open]');

    // While typing, only Save works. F5 is swallowed so it can't reload and lose work.
    if ((typing || modal) && combo !== 'Ctrl+S') {
      if (combo === 'F5') e.preventDefault();
      return;
    }
    const el = $(`[data-shortcut="${CSS.escape(combo)}"]`);
    if (!el) return;
    e.preventDefault();
    if (!e.repeat && !modal) el.click();
  });
}

/* ========================================================================
 * 9. LOOP AND BOOT
 * ===================================================================== */
function resize() {
  const { width, height } = dom.stage.getBoundingClientRect();
  if (width < 1 || height < 1) return;
  stageW = width;
  stageH = height;
  const dpr = Math.min(window.devicePixelRatio, forge.QUALITY[quality].dpr);
  dom.canvas2d.width = Math.round(width * dpr);
  dom.canvas2d.height = Math.round(height * dpr);
  if (three.renderer) {
    three.renderer.setPixelRatio(dpr);
    three.renderer.setSize(width, height, false);  // CSS controls display size
    for (const cam of [three.camera, three.gameCamera]) {
      if (!cam?.isPerspectiveCamera) continue;
      cam.aspect = width / height;
      cam.updateProjectionMatrix();
    }
  }
}

let last = performance.now();
let statsTime = 0;
let statsFrames = 0;

function frame(now) {
  requestAnimationFrame(frame);
  const elapsed = Math.max((now - last) / 1000, 0);
  last = now;
  const dt = Math.min(elapsed, MAX_DT);

  if (state.playState === 'playing' && !emit('engine:tick', dt)) {
    pause();
    toast('Paused: a script threw an error', 'error');
  }

  let calls = 0;
  let triangles = 0;
  if (state.mode === '3d' && three.renderer) {
    const playCamera = state.playState !== 'stopped' ? three.gameCamera : null;
    if (!playCamera) three.orbit.update();
    if (playCamera?.isPerspectiveCamera && playCamera.aspect !== stageW / stageH) {
      playCamera.aspect = stageW / stageH;
      playCamera.updateProjectionMatrix();
    }
    // Keep the grid under the view so it never ends
    const focus = three.orbit.target;
    three.grid.position.set(Math.round(focus.x / 10) * 10, 0, Math.round(focus.z / 10) * 10);
    const view = playCamera ?? three.camera;
    // In Edit mode, grass and rain stay on their own object. In Play they follow the player.
    const playing = state.playState !== 'stopped';
    let hero = null;
    if (playing) {
      hero = [...sceneObjects.values()].find((o) => o.visible && o.userData.hero) ?? null;
    }
    focusPoint ??= new THREE.Vector3();
    world.nextFrame(worldContext);
    const systemDt = state.playState === 'paused' ? 0 : dt;
    three.scene.traverseVisible((o) => {
      const system = o.userData.system;
      if (!system) return;
      worldContext.playing = state.playState === 'playing';
      worldContext.focus = playing ? (hero ?? view).getWorldPosition(focusPoint) : o.getWorldPosition(focusPoint);
      system.update(view, systemDt, quality, worldContext);
    });
    three.renderer.render(three.scene, view);
    updateGizmo?.();
    ({ calls, triangles } = three.renderer.info.render);
  } else {
    calls = render2D();  // 2D reports drawn nodes
  }

  statsTime += elapsed;
  statsFrames++;
  if (statsTime >= 0.25) {
    if (state.overlays.stats) {
      $('#stat-fps').textContent = Math.round(statsFrames / statsTime);
      $('#stat-calls').textContent = calls;
      $('#stat-tris').textContent = triangles.toLocaleString();
      $('#stat-camera').textContent = state.mode === '3d' && three.camera
        ? three.camera.position.toArray().map((v) => v.toFixed(1)).join(', ')
        : `${camera2D.x.toFixed(0)}, ${camera2D.y.toFixed(0)} @ ${Math.round(camera2D.zoom * 100)}%`;
    }
    statsTime = 0;
    statsFrames = 0;
  }
}

/* ---------- Public API ---------- */
/* ---------- Plugins: future plugins/*.js call window.Forge.registerPlugin ---------- */
const plugins = new Map();
const readEnabled = () => {
  try { return new Set(JSON.parse(localStorage.getItem('forge.plugins') ?? '[]')); } catch { return new Set(); }
};

function renderPlugins() {
  const list = $('#plugin-list');
  if (!list) return;
  $('#plugin-empty').hidden = plugins.size > 0;
  list.replaceChildren(...[...plugins.values()].map((plugin) => {
    const item = document.createElement('li');
    const label = document.createElement('label');
    label.className = 'field-check';
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = plugin.enabled;
    box.addEventListener('change', () => setPluginEnabled(plugin.id, box.checked));
    const text = document.createElement('span');
    text.textContent = plugin.description ? `${plugin.name}: ${plugin.description}` : plugin.name;
    label.append(box, text);
    item.append(label);
    return item;
  }));
}

/** Calls onEnable(api) / onDisable(api). Listeners added through api.on are removed for you. */
function setPluginEnabled(id, enabled) {
  const plugin = plugins.get(id);
  if (!plugin || plugin.enabled === enabled) return false;
  try {
    if (enabled) {
      const added = [];
      plugin.api = {
        Forge: window.Forge,
        on: (type, fn) => { on(type, fn); added.push([type, fn]); },
        release: () => added.forEach(([type, fn]) => off(type, fn)),
      };
      plugin.onEnable?.(plugin.api);
    } else {
      plugin.onDisable?.(plugin.api);
      plugin.api.release();
    }
    plugin.enabled = enabled;
  } catch (err) {
    plugin.api?.release();
    plugin.enabled = false;
    log(`Plugin ${plugin.name}: ${err.message}`, 'error', 'plugins');
  }
  const saved = readEnabled();
  if (plugin.enabled) saved.add(id); else saved.delete(id);
  try { localStorage.setItem('forge.plugins', JSON.stringify([...saved])); } catch { /* private mode */ }
  renderPlugins();
  return plugin.enabled === enabled;
}

function registerPlugin({ id, name, description = '', onEnable, onDisable } = {}) {
  if (!id || plugins.has(id)) return false;
  plugins.set(id, { id, name: String(name ?? id), description: String(description), onEnable, onDisable, enabled: false });
  if (readEnabled().has(id)) queueMicrotask(() => setPluginEnabled(id, true));
  renderPlugins();
  return true;
}

export const Forge = {
  registerPlugin, setPluginEnabled,
  get plugins() { return [...plugins.values()].map(({ id, name, description, enabled }) => ({ id, name, description, enabled })); },
  frameSize, toggleFullscreen, screenToWorld2D: (e) => screenToWorld(e),
  on, off, emit,
  state, three, sceneObjects, nodes2D, camera2D, setQuality,
  get quality() { return quality; },
  log, toast, setStatus, confirmDialog, setDirty, openModal, history,
  select, addObject, removeObject, refreshOverlays,
  setMode, setTool, setSnap, setOverlay,
  play, pause, stop,
  MAX_DT,
};
window.Forge = Forge;

function boot() {
  window.addEventListener('error', (e) => log(e.message, 'error', e.filename?.split('/').pop() || 'window'));
  window.addEventListener('unhandledrejection', (e) => log(e.reason?.message ?? e.reason, 'error', 'promise'));
  window.addEventListener('beforeunload', (e) => {
    if (state.dirty) e.preventDefault();
  });

  loadLayout();
  initClicks();
  initShortcuts();
  initResizers();
  init2D();
  initFullscreen();
  initFloatingWindow($('#ai-panel'));
  $$('.quality-select').forEach((el) => {
    el.value = quality;
    el.addEventListener('change', () => setQuality(el.value));
  });
  try {
    init3D();
    updateGizmo = initViewGizmo();  // needs the camera
  } catch (err) {
    console.error(err);
    log(`3D viewport unavailable: ${err.message}`, 'error', 'renderer');
    setMode('2d');
  }
  new ResizeObserver(resize).observe(dom.stage);
  resize();
  applyTool();
  renderPlayState();
  requestAnimationFrame(frame);

  // Fires after every module script has run, so their listeners exist
  const ready = () => {
    log('Engine ready');
    emit('engine:ready');
  };
  if (document.readyState === 'complete') ready();
  else document.addEventListener('DOMContentLoaded', ready, { once: true });
}

boot();
