/**
 * Forge Desktop Engine: js/assets.js
 *
 * In-memory asset library with virtual folders (res://) and the code that
 * attaches textures, models and audio to nodes. Node data stores only asset
 * ids; this module turns them into live views on node:built / node:updated.
 *
 * PUBLIC API (Forge.assets)
 *   importFiles(files, folder?) -> Promise<ids>   get(id)  getAll()  getBlob(id)
 *   createFolder(name, parent?)  move(id, folder)  remove(id)  clear()
 *   assign(assetId, nodeId) -> boolean
 *   serialize() -> Promise<data>   deserialize(data) -> Promise<boolean>
 *
 * EVENTS  assets:change
 *
 * Attach by: double-click / Enter on a card (selected node), or drag a card
 * onto a tree row (that node) or the viewport (creates a node).
 */

import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { clone as cloneModel } from 'three/addons/utils/SkeletonUtils.js';
import { Forge } from './engine.js';
import './nodes.js';

const ROOT = 'res://';
const DRAG_TYPE = 'application/x-forge-asset';
const MAX_BYTES = 100 * 1024 * 1024;
const TEXTURABLE = new Set(['MeshInstance3D', 'Terrain3D', 'Road3D', 'Sprite2D', 'AnimatedSprite2D']);

/* .bin is only needed as a companion of a multi-file .gltf */
const KINDS = {
  glb: ['model', 'model/gltf-binary'],
  gltf: ['model', 'model/gltf+json'],
  bin: ['data', 'application/octet-stream'],
  png: ['image', 'image/png'],
  jpg: ['image', 'image/jpeg'],
  jpeg: ['image', 'image/jpeg'],
  svg: ['image', 'image/svg+xml'],
  mp3: ['audio', 'audio/mpeg'],
  wav: ['audio', 'audio/wav'],
  json: ['json', 'application/json'],
};
const ICONS = { model: '3D', audio: '♪', json: '{ }', data: 'BIN', folder: '📁' };

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

const dom = {
  panel: $('#asset-panel'),
  grid: $('#asset-grid'),
  path: $('#asset-path ol'),
  zone: $('#asset-dropzone'),
  input: $('#input-assets'),
  stage: $('#viewport-stage'),
  tree: $('#scene-tree'),
};

/** id -> { id, name, type, ext, folder, blob, url, image? } */
const assets = new Map();
const folders = new Set([ROOT]);
let currentFolder = ROOT;
let selected = null;  // asset id or folder path

const newId = () => `a${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
const extension = (name) => name.slice(name.lastIndexOf('.') + 1).toLowerCase();
const parentOf = (path) => path.slice(0, path.slice(0, -1).lastIndexOf('/') + 1);
const folderName = (path) => path.slice(parentOf(path).length, -1);
const meta = ({ id, name, type, ext, folder, blob }) => ({ id, name, type, ext, folder, size: blob.size });

function uniqueName(name, folder) {
  const taken = new Set([...assets.values()].filter((a) => a.folder === folder).map((a) => a.name));
  const dot = name.lastIndexOf('.');
  let result = name;
  for (let n = 2; taken.has(result); n++) result = `${name.slice(0, dot)} (${n})${name.slice(dot)}`;
  return result;
}

function changed() {
  render();
  fillSelects();
  Forge.setDirty();
  Forge.emit('assets:change');
}

/* ========================================================================
 * 1. IMPORT
 * ===================================================================== */

/** SVGs without width/height have no pixel size for canvas or WebGL. */
async function sizedSvg(blob) {
  const doc = new DOMParser().parseFromString(await blob.text(), 'image/svg+xml');
  const svg = doc.documentElement;
  if (svg.nodeName !== 'svg') throw new Error('not a valid SVG');
  const box = svg.getAttribute('viewBox')?.trim().split(/[\s,]+/).map(Number);
  for (const [attr, index] of [['width', 2], ['height', 3]]) {
    const value = svg.getAttribute(attr);
    if (!value || value.endsWith('%')) svg.setAttribute(attr, String(box?.[index] > 0 ? box[index] : 512));
  }
  return new Blob([new XMLSerializer().serializeToString(doc)], { type: 'image/svg+xml' });
}

/** Validates a file and builds its record. Throws on bad content. */
async function makeAsset(file, name, folder, id = newId()) {
  const ext = extension(name);
  if (!Object.hasOwn(KINDS, ext)) throw new Error('unsupported file type');
  if (file.size > MAX_BYTES) throw new Error('larger than 100 MB');
  const [type, mime] = KINDS[ext];
  const blob = new Blob([await file.arrayBuffer()], { type: mime });

  if (ext === 'glb' && (await blob.slice(0, 4).text()) !== 'glTF') throw new Error('not a binary glTF');
  if (ext === 'json' || ext === 'gltf') JSON.parse(await blob.text());

  const asset = { id, name, type, ext, folder, blob, url: null, image: null };
  asset.url = URL.createObjectURL(ext === 'svg' ? await sizedSvg(blob) : blob);
  if (type === 'image') {
    asset.image = new Image();
    asset.image.src = asset.url;
    try {
      await asset.image.decode();
    } catch {
      URL.revokeObjectURL(asset.url);
      throw new Error('image could not be decoded');
    }
  }
  return asset;
}

async function importFiles(files, folder = currentFolder) {
  if (!folders.has(folder)) return [];
  const ids = [];
  for (const file of [...files]) {
    try {
      const asset = await makeAsset(file, file.name, folder);
      asset.name = uniqueName(asset.name, folder);  // decided after the awaits
      assets.set(asset.id, asset);
      ids.push(asset.id);
    } catch (err) {
      Forge.log(`${file.name}: ${err.message}`, 'error', 'assets');
      Forge.toast(`Could not import ${file.name}`, 'error');
    }
  }
  if (ids.length) {
    modelCache.clear();  // a new file may be a missing .gltf companion
    changed();
    applyAll();
    Forge.toast(`Imported ${ids.length} file${ids.length > 1 ? 's' : ''}`);
  }
  return ids;
}

/* ========================================================================
 * 2. FOLDERS AND REMOVAL
 * ===================================================================== */
function createFolder(name, parent = currentFolder) {
  const clean = String(name).replace(/[\\/:]/g, '').trim().slice(0, 60);
  if (!clean || !folders.has(parent)) return null;
  const path = `${parent}${clean}/`;
  if (folders.has(path)) return null;
  folders.add(path);
  changed();
  return path;
}

function move(id, folder) {
  const asset = assets.get(id);
  if (!asset || !folders.has(folder) || asset.folder === folder) return false;
  asset.name = uniqueName(asset.name, folder);
  asset.folder = folder;
  changed();
  return true;
}

function release(asset) {
  URL.revokeObjectURL(asset.url);
  textureCache.get(asset.id)?.dispose();
  textureCache.delete(asset.id);
  modelCache.delete(asset.id);
  assets.delete(asset.id);
}

/** Removes an asset, or a folder with everything in it. Not undoable. */
function remove(key) {
  if (assets.has(key)) {
    release(assets.get(key));
  } else if (folders.has(key) && key !== ROOT) {
    [...assets.values()].filter((a) => a.folder.startsWith(key)).forEach(release);
    [...folders].filter((f) => f.startsWith(key)).forEach((f) => folders.delete(f));
    if (currentFolder.startsWith(key)) currentFolder = parentOf(key);
  } else {
    return false;
  }
  selected = null;
  changed();
  applyAll();
  return true;
}

function clear() {
  stopAllAudio();
  [...assets.values()].forEach(release);
  folders.clear();
  folders.add(ROOT);
  currentFolder = ROOT;
  selected = null;
  changed();
  applyAll();
}

async function confirmRemove(key) {
  const doomed = new Set(assets.has(key) ? [key]
    : [...assets.values()].filter((a) => a.folder.startsWith(key)).map((a) => a.id));
  const users = Forge.nodes.getAll().filter((n) => (
    [n.components.material?.texture, n.components.model?.asset, n.components.audio?.clip,
      n.components.scatter?.model, n.components.scatter?.model2, n.components.foliage?.model]
      .some((ref) => doomed.has(ref))));
  const label = assets.get(key)?.name ?? folderName(key);
  const warning = users.length ? ` ${users.length} node(s) use it and will lose it.` : '';
  if (await Forge.confirmDialog('Delete asset?', `Delete "${label}"?${warning} This cannot be undone.`)) remove(key);
}

/* ========================================================================
 * 3. BROWSER UI
 * ===================================================================== */
const cardFor = (key) => $(`[data-asset-id="${CSS.escape(key)}"]`, dom.grid);

function makeCard(key, name, type, image) {
  const li = $('#tpl-asset-card').content.firstElementChild.cloneNode(true);
  li.dataset.assetId = key;
  li.dataset.assetType = type;
  li.title = name;
  li.setAttribute('aria-selected', String(key === selected));
  $('.asset-name', li).textContent = name;
  if (image) {
    const img = document.createElement('img');
    img.src = image;
    img.alt = '';
    img.draggable = false;
    $('.asset-thumb', li).append(img);
  } else {
    $('.asset-thumb', li).textContent = ICONS[type];
  }
  return li;
}

function renderPath() {
  const chain = [];
  for (let p = currentFolder; p !== ROOT; p = parentOf(p)) chain.unshift(p);
  dom.path.replaceChildren(...[ROOT, ...chain].map((path) => {
    const li = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.action = 'asset.cd';
    button.dataset.path = path;
    button.textContent = path === ROOT ? ROOT : folderName(path);
    if (path === currentFolder) button.setAttribute('aria-current', 'location');
    li.append(button);
    return li;
  }));
}

function render() {
  const hadFocus = dom.grid.contains(document.activeElement);
  const byName = (a, b) => a.localeCompare(b);
  const subfolders = [...folders]
    .filter((f) => f !== ROOT && parentOf(f) === currentFolder)
    .sort(byName)
    .map((f) => makeCard(f, folderName(f), 'folder'));
  const files = [...assets.values()]
    .filter((a) => a.folder === currentFolder)
    .sort((a, b) => byName(a.name, b.name))
    .map((a) => makeCard(a.id, a.name, a.type, a.type === 'image' ? a.url : null));
  dom.grid.replaceChildren(...subfolders, ...files);

  const focusable = (selected && cardFor(selected)) || dom.grid.firstElementChild;
  if (focusable) focusable.tabIndex = 0;
  if (hadFocus) focusable?.focus();
  renderPath();
  updateDeleteButton();
}

function updateDeleteButton() {
  $('[data-action="asset.delete"]').disabled = !(selected && cardFor(selected));
}

function selectCard(key) {
  selected = key;
  $$('.asset-card', dom.grid).forEach((li) => {
    const active = li.dataset.assetId === key;
    li.setAttribute('aria-selected', String(active));
    li.tabIndex = active ? 0 : -1;
  });
  updateDeleteButton();
}

function openFolder(path) {
  if (!folders.has(path)) return;
  currentFolder = path;
  selected = null;
  render();
}

function activate(key) {
  if (folders.has(key)) openFolder(key);
  else assign(key, Forge.state.selectedId);
}

/** A temporary card with a text field; Enter or blur creates the folder. */
function promptFolder() {
  if ($('input', dom.grid)) return;
  const card = makeCard('', '', 'folder');
  const input = document.createElement('input');
  input.type = 'text';
  input.setAttribute('aria-label', 'Folder name');
  input.placeholder = 'Name';
  $('.asset-name', card).replaceWith(input);
  dom.grid.prepend(card);
  input.focus();

  let done = false;
  const finish = (save) => {
    if (done) return;
    done = true;
    card.remove();
    if (save && input.value.trim() && !createFolder(input.value)) {
      Forge.toast('That folder name is already used or invalid', 'warn');
    }
  };
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') finish(true);
    if (e.key === 'Escape') finish(false);
  });
  input.addEventListener('blur', () => finish(true));
}

/* ========================================================================
 * 4. ASSIGNING ASSETS TO NODES
 * ===================================================================== */
function assign(assetId, nodeId) {
  const asset = assets.get(assetId);
  const node = Forge.nodes.get(nodeId);
  if (!asset) return false;
  if (!node) {
    Forge.toast('Select a node first, or drag the asset into the viewport', 'warn');
    return false;
  }
  if (Forge.state.playState !== 'stopped') {
    Forge.toast('Stop the game before editing', 'warn');
    return false;
  }

  let path = null;
  if (asset.type === 'image' && TEXTURABLE.has(node.type)) path = 'material.texture';
  if (asset.type === 'model' && node.components.model) path = 'model.asset';
  if (asset.type === 'audio') {
    if (!node.components.audio) Forge.nodes.addComponent(nodeId, 'audio');
    path = 'audio.clip';
  }
  if (!path || !Forge.nodes.setProp(nodeId, path, assetId)) {
    Forge.toast(`A ${node.type} can't use this ${asset.type} file`, 'warn');
    return false;
  }
  Forge.toast(`Attached ${asset.name} to ${node.name}`);
  return true;
}

/** Dropping into the viewport creates a matching node (one undo step). */
function createFromAsset(assetId, event) {
  const asset = assets.get(assetId);
  if (!asset) return;
  const is2D = Forge.state.mode === '2d';
  let type = null;
  let components;
  let transform;

  if (asset.type === 'image') {
    type = is2D ? 'Sprite2D' : 'MeshInstance3D';
    components = { material: { texture: assetId, color: '#ffffff' } };
  } else if (asset.type === 'model') {
    type = 'Model3D';
    components = { model: { asset: assetId } };
    Forge.setMode('3d');
  } else if (asset.type === 'audio') {
    type = 'AudioStreamPlayer';
    components = { audio: { clip: assetId } };
  }
  if (!type) return;

  if (type === 'Sprite2D') {
    const rect = $('#canvas-2d').getBoundingClientRect();
    const { x, y, zoom } = Forge.camera2D;
    transform = { position: {
      x: Math.round((event.clientX - rect.left - rect.width / 2) / zoom + x),
      y: Math.round((event.clientY - rect.top - rect.height / 2) / zoom + y),
    } };
  }
  const name = asset.name.replace(/\.[^.]+$/, '');
  Forge.nodes.create(type, { name, components, transform, select: true });
}

/* ========================================================================
 * 5. LIVE VIEWS: textures and models
 * ===================================================================== */
const textureCache = new Map();  // asset id -> THREE.Texture
const modelCache = new Map();    // asset id -> Promise<THREE.Object3D>

function textureFor(id) {
  const asset = assets.get(id);
  if (!asset || asset.type !== 'image') return null;
  if (!textureCache.has(id)) {
    const texture = new THREE.Texture(asset.image);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.needsUpdate = true;
    textureCache.set(id, texture);
  }
  return textureCache.get(id);
}

/** Loader that resolves .gltf companions from the same folder, never the network. */
function loaderFor(asset) {
  const manager = new THREE.LoadingManager();
  manager.setURLModifier((url) => {
    if (url.startsWith('blob:') || url.startsWith('data:')) return url;
    const file = url.split(/[\\/]/).pop();
    let name = file;
    try { name = decodeURIComponent(file); } catch { /* keep the raw name */ }
    const match = [...assets.values()].find((a) => a.folder === asset.folder && a.name === name);
    if (!match) Forge.log(`${asset.name} needs "${name}" in ${asset.folder}`, 'warn', 'assets');
    return match ? match.url : 'data:,';
  });
  return new GLTFLoader(manager);
}

function loadModel(asset) {
  if (!modelCache.has(asset.id)) {
    const promise = (async () => {
      const data = asset.ext === 'gltf' ? await asset.blob.text() : await asset.blob.arrayBuffer();
      const gltf = await loaderFor(asset).parseAsync(data, '');
      gltf.scene.traverse((child) => {
        // File metadata must not collide with the engine's own flags
        for (const key of ['forgeId', 'forgeVisual', 'isCollider', 'editorOnly']) delete child.userData[key];
        if (child.isMesh) child.castShadow = child.receiveShadow = true;
      });
      gltf.scene.animations = gltf.animations;
      return gltf.scene;
    })();
    promise.catch(() => modelCache.delete(asset.id));
    modelCache.set(asset.id, promise);
  }
  return modelCache.get(asset.id);
}

async function applyModel(object, assetId) {
  const asset = assets.get(assetId);
  const wanted = asset?.type === 'model' ? asset.id : null;
  let model = object.children.find((c) => c.userData.forgeModel);
  const placeholder = () => object.children.find((c) => c.userData.forgeVisual && !c.userData.isCollider);

  object.userData.wantedModel = wanted;
  if (model && model.userData.forgeModel !== wanted) {
    object.remove(model);
    model = null;
  }
  if (placeholder()) placeholder().visible = !model;
  if (model || !wanted) return;

  try {
    const source = await loadModel(asset);
    // The node may have changed or been rebuilt while the file was loading
    if (object.userData.wantedModel !== wanted || object.children.some((c) => c.userData.forgeModel)) return;
    const instance = cloneModel(source);
    instance.animations = source.animations;
    instance.userData.forgeModel = wanted;
    object.add(instance);
    if (placeholder()) placeholder().visible = false;
    Forge.refreshOverlays();
  } catch (err) {
    Forge.log(`Could not load ${asset.name}: ${err.message}`, 'error', 'assets');
  }
}

/** Makes one node's view match its asset references. */
function apply(id) {
  const node = Forge.nodes.get(id);
  if (!node) return;
  const textureId = node.components.material?.texture ?? null;

  const record = Forge.nodes2D.get(id);
  if (record) {
    record.image = assets.get(textureId)?.image ?? null;
    return;
  }
  const object = Forge.sceneObjects.get(id);
  if (!object) return;

  const mesh = object.children.find((c) => c.userData.forgeVisual && c.userData.textured);
  if (mesh) {
    const map = textureFor(textureId);
    if (map) map.wrapS = map.wrapT = THREE.RepeatWrapping;
    if (mesh.material.map !== map) {
      mesh.material.map = map;
      mesh.material.needsUpdate = true;
    }
  }
  if (node.components.model) applyModel(object, node.components.model.asset);
}

const applyAll = () => Forge.nodes.getAll().forEach((n) => apply(n.id));

/* ========================================================================
 * 6. AUDIO
 * ===================================================================== */
let preview = null;           // { nodeId, audio }
const playing = new Map();    // nodeId -> HTMLAudioElement (during play mode)

function makeAudio(settings) {
  const asset = assets.get(settings?.clip);
  if (asset?.type !== 'audio') return null;
  const audio = new Audio(asset.url);
  audio.volume = settings.volume;
  audio.loop = settings.loop;
  audio.preservesPitch = false;
  audio.playbackRate = settings.pitch ?? 1;
  return audio;
}

const start = (audio) => audio.play().catch((err) => Forge.log(`Audio: ${err.message}`, 'warn', 'assets'));

function stopPreview() {
  preview?.audio.pause();
  preview = null;
}

function stopAllAudio() {
  stopPreview();
  playing.forEach((audio) => audio.pause());
  playing.clear();
}

function togglePreview() {
  const id = Forge.state.selectedId;
  if (preview?.nodeId === id && !preview.audio.paused) {
    stopPreview();
    return;
  }
  stopPreview();
  const audio = makeAudio(Forge.nodes.get(id)?.components.audio);
  if (!audio) {
    Forge.toast('Choose an audio clip first', 'warn');
    return;
  }
  preview = { nodeId: id, audio };
  start(audio);
}

function updatePreview(id, prop) {
  if (preview?.nodeId !== id || !prop.startsWith('audio.')) return;
  const settings = Forge.nodes.get(id).components.audio;
  if (prop === 'audio.clip') stopPreview();
  else Object.assign(preview.audio, { volume: settings.volume, loop: settings.loop });
}

/* ========================================================================
 * 7. INSPECTOR FIELDS
 * ===================================================================== */

/** index.html has no Model section, so add one. nodes.js binds it like the others. */
function addModelSection() {
  const details = document.createElement('details');
  details.className = 'component';
  details.dataset.component = 'model';
  details.open = true;
  details.hidden = true;
  const summary = document.createElement('summary');
  summary.textContent = 'Model';
  const label = document.createElement('label');
  label.className = 'field';
  const select = document.createElement('select');
  select.dataset.prop = 'model.asset';
  select.dataset.assetType = 'model';
  label.append('GLB / GLTF', select);
  details.append(summary, label);
  $('#inspector-form [data-target="modal-add-component"]').before(details);
}

function fillSelects() {
  const node = Forge.nodes.get(Forge.state.selectedId);
  for (const select of $$('select[data-asset-type]')) {
    const type = select.dataset.assetType;
    if (type === 'script') continue;  // owned by editor.js
    const [group, key] = select.dataset.prop.split('.');
    const value = node?.components[group]?.[key] ?? '';
    const options = [...assets.values()]
      .filter((a) => a.type === type)
      .map((a) => new Option(a.folder.slice(ROOT.length) + a.name, a.id));
    if (value && !options.some((o) => o.value === value)) options.push(new Option('(missing asset)', value));
    select.replaceChildren(new Option('None', ''), ...options);
    select.value = value;
  }
}

/* ========================================================================
 * 8. SAVE / LOAD (used by project.js)
 * ===================================================================== */
const toDataURL = (blob) => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result);
  reader.onerror = () => reject(reader.error);
  reader.readAsDataURL(blob);
});

/** Decodes base64 by hand so a project file can never trigger a fetch. */
function fromDataURL(text) {
  const match = /^data:[^,]*;base64,([A-Za-z0-9+/]*={0,2})$/.exec(text);
  if (!match) throw new Error('bad asset data');
  return new Blob([Uint8Array.from(atob(match[1]), (c) => c.charCodeAt(0))]);
}

async function serialize() {
  const list = [];
  for (const a of assets.values()) {
    list.push({ id: a.id, name: a.name, folder: a.folder, data: await toDataURL(a.blob) });
  }
  return { version: 1, folders: [...folders], assets: list };
}

/** Replaces the library. Nothing changes if any entry is invalid. */
async function deserialize(data) {
  if (data?.version !== 1 || !Array.isArray(data.folders) || !Array.isArray(data.assets)) return false;
  const newFolders = new Set([ROOT, ...data.folders]);
  const loaded = [];
  try {
    for (const f of newFolders) {
      if (f !== ROOT && !(f.startsWith(ROOT) && f.endsWith('/') && newFolders.has(parentOf(f)))) {
        throw new Error(`bad folder ${f}`);
      }
    }
    const ids = new Set();
    for (const raw of data.assets) {
      if (typeof raw.id !== 'string' || ids.has(raw.id) || !newFolders.has(raw.folder)) throw new Error('bad asset entry');
      ids.add(raw.id);
      loaded.push(await makeAsset(fromDataURL(raw.data), String(raw.name), raw.folder, raw.id));
    }
  } catch (err) {
    loaded.forEach((a) => URL.revokeObjectURL(a.url));
    Forge.log(`Asset library not loaded: ${err.message}`, 'error', 'assets');
    return false;
  }
  clear();
  newFolders.forEach((f) => folders.add(f));
  loaded.forEach((a) => assets.set(a.id, a));
  changed();
  applyAll();
  Forge.setDirty(false);
  return true;
}

/* ========================================================================
 * 9. WIRING
 * ===================================================================== */
const hasFiles = (e) => e.dataTransfer.types.includes('Files');
const hasAsset = (e) => e.dataTransfer.types.includes(DRAG_TYPE);

function initGrid() {
  dom.grid.addEventListener('click', (e) => {
    const card = e.target.closest('.asset-card');
    if (e.target.closest('input')) return;
    selectCard(card?.dataset.assetId ?? null);
    card?.focus();
  });
  dom.grid.addEventListener('dblclick', (e) => {
    const card = e.target.closest('.asset-card');
    if (card?.dataset.assetId) activate(card.dataset.assetId);
  });
  dom.grid.addEventListener('keydown', (e) => {
    const card = e.target.closest('.asset-card');
    if (!card || e.target !== card) return;
    const cards = $$('.asset-card', dom.grid);
    const next = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (next) {
      const target = cards[(cards.indexOf(card) + next + cards.length) % cards.length];
      selectCard(target.dataset.assetId);
      target.focus();
    } else if (e.key === 'Enter') {
      activate(card.dataset.assetId);
    } else if (e.key === 'Delete') {
      confirmRemove(card.dataset.assetId);
    } else {
      return;
    }
    e.preventDefault();  // stops engine.js from also deleting the selected node
  });

  dom.grid.addEventListener('dragstart', (e) => {
    const card = e.target.closest('.asset-card');
    if (!card || !assets.has(card.dataset.assetId)) { e.preventDefault(); return; }
    e.dataTransfer.setData(DRAG_TYPE, card.dataset.assetId);
    e.dataTransfer.effectAllowed = 'copyMove';
  });
}

function initDropTargets() {
  /* Files from the computer, anywhere on the asset panel */
  dom.panel.addEventListener('dragover', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dom.zone.classList.add('over');
  });
  dom.panel.addEventListener('dragleave', (e) => {
    if (!dom.panel.contains(e.relatedTarget)) dom.zone.classList.remove('over');
  });
  dom.panel.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dom.zone.classList.remove('over');
    importFiles(e.dataTransfer.files);
  });
  dom.input.addEventListener('change', async () => {
    await importFiles(dom.input.files);
    dom.input.value = '';  // allow choosing the same file again
  });

  /* Asset cards: onto folders/breadcrumbs (move), tree (assign), viewport (create) */
  const folderAt = (e) => {
    const key = e.target.closest('[data-path], .asset-card[data-asset-type="folder"]');
    return key?.dataset.path ?? key?.dataset.assetId ?? null;
  };
  const accept = (element, canDrop, onDrop) => {
    element.addEventListener('dragover', (e) => {
      if (hasAsset(e) && canDrop(e)) e.preventDefault();
    });
    element.addEventListener('drop', (e) => {
      if (!hasAsset(e) || !canDrop(e)) return;
      e.preventDefault();
      onDrop(e.dataTransfer.getData(DRAG_TYPE), e);
    });
  };
  accept(dom.panel, (e) => folderAt(e) !== null, (id, e) => move(id, folderAt(e)));
  accept(dom.tree, (e) => e.target.closest('li[data-node-id]'),
    (id, e) => assign(id, e.target.closest('li[data-node-id]').dataset.nodeId));
  accept(dom.stage, () => Forge.state.playState === 'stopped', createFromAsset);
}

function initEvents() {
  Forge.on('action:asset.cd', ({ data }) => openFolder(data.path));
  Forge.on('action:asset.new-folder', promptFolder);
  Forge.on('action:asset.delete', () => selected && confirmRemove(selected));
  Forge.on('action:audio.preview', togglePreview);

  Forge.on('node:built', ({ id }) => apply(id));
  Forge.on('node:updated', ({ id, prop }) => {
    apply(id);
    updatePreview(id, prop);
  });
  Forge.on('node:removed', ({ id }) => {
    if (preview?.nodeId === id) stopPreview();
  });
  Forge.on('selection:change', () => {
    stopPreview();
    fillSelects();
  });

  Forge.on('play:start', ({ resumed }) => {
    stopPreview();
    if (resumed) {
      playing.forEach((audio) => { if (!audio.ended) start(audio); });
      return;
    }
    for (const node of Forge.nodes.getAll()) {
      if (!node.components.audio?.autoplay) continue;
      const audio = makeAudio(node.components.audio);
      if (audio) {
        playing.set(node.id, audio);
        start(audio);
      }
    }
  });
  Forge.on('play:pause', () => playing.forEach((audio) => audio.pause()));
  Forge.on('play:stop', stopAllAudio);
}

Forge.assets = {
  loadModel: (id) => (assets.get(id)?.type === 'model' ? loadModel(assets.get(id)) : null),
  importFiles, createFolder, move, remove, clear, assign, serialize, deserialize,
  get: (id) => (assets.has(id) ? meta(assets.get(id)) : null),
  getAll: () => [...assets.values()].map(meta),
  getBlob: (id) => assets.get(id)?.blob ?? null,
};

addModelSection();
dom.input.accept += ',.bin';
initGrid();
initDropTargets();
initEvents();
render();
fillSelects();
Forge.setDirty(false);
