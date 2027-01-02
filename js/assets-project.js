/**
 * Forge Desktop Engine: js/assets-project.js
 *
 * Asset manager, .forge save/load, HTML and ZIP export.
 */
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { clone as cloneModel } from 'three/addons/utils/SkeletonUtils.js';
import { forge, forgeRuntime, forgeWorld, world as openWorld } from './world-physics.js';
import { Forge } from './engine.js';
import './objects.js';

/* ===================== ASSETS ===================== */
{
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
  Forge.emit('asset:released', { url: asset.url });
  modelCache.get(asset.id)?.then((scene) => openWorld.disposeTree(scene), () => {});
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
    if (e.code !== 'KeyF' || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
    if (document.fullscreenElement) document.exitFullscreen();
    else document.documentElement.requestFullscreen?.().catch(() => {});
  });
  addEventListener('keydown', (e) => {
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
    Forge.toast('Select an object first, or drag the asset into the viewport', 'warn');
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

/** The file's own clips plus generated ones for the chosen character type. */
async function withClips(instance, asset, rig, boneMap) {
  const source = await loadModel(asset);  // never posed, so it holds the rest pose
  const own = source.animations;
  const extra = rig && rig !== 'none' ? openWorld.rigClips(THREE, source, rig, boneMap) : [];
  instance.animations = [...own, ...extra.filter((c) => !own.some((o) => o.name === c.name))];
  Forge.emit('model:ready', { object: instance });
}

async function applyModel(object, assetId) {
  const asset = assets.get(assetId);
  const wanted = asset?.type === 'model' ? asset.id : null;
  let model = object.children.find((c) => c.userData.forgeModel);
  const placeholder = () => object.children.find((c) => c.userData.forgeVisual && !c.userData.isCollider);

  object.userData.wantedModel = wanted;
  const settings = Forge.nodes.get(object.userData.forgeId)?.components.model;
  const rigKey = JSON.stringify([settings?.rig, settings?.skeleton?.bound ? settings.skeleton : null, settings?.boneMap]);
  if (model && (model.userData.forgeModel !== wanted || model.userData.rigKey !== rigKey)) {
    // Geometry is shared with the cached file, except what binding or detail created
    model.traverse((o) => {
      if (o.userData.ownsGeometry) { o.geometry.dispose(); o.skeleton?.dispose(); }
      if (o.userData.baseGeometry && o.geometry !== o.userData.baseGeometry) o.geometry.dispose();
    });
    object.remove(model);
    model = null;
  }
  if (placeholder()) placeholder().visible = !model;
  const rig = Forge.nodes.get(object.userData.forgeId)?.components.model?.rig;
  if (model && wanted && !settings?.skeleton?.bound) await withClips(model, asset, rig, settings?.boneMap);
  if (model || !wanted) return;

  try {
    const source = await loadModel(asset);
    // The node may have changed or been rebuilt while the file was loading
    if (object.userData.wantedModel !== wanted || object.children.some((c) => c.userData.forgeModel)) return;
    const instance = cloneModel(source);
    const latest = Forge.nodes.get(object.userData.forgeId)?.components.model;
    const bound = latest?.skeleton?.bound && openWorld.bindSkeleton(THREE, instance, latest.skeleton);
    if (bound) {
      instance.animations = [...source.animations, ...openWorld.rigClips(THREE, instance, latest.skeleton.type)];
    } else {
      await withClips(instance, asset, rig, latest?.boneMap);
    }
    instance.userData.forgeModel = wanted;
    instance.userData.rigKey = rigKey;
    object.add(instance);
    Forge.emit('model:ready', { object: instance });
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

/** Dropping pictures (from disk or the asset panel) into the 2D window makes sprites. */
function initWindowDrop() {
  const canvas = document.querySelector('#canvas-2d');
  const place = (assetId, e) => {
    if (assets.get(assetId)?.type !== 'image') return;
    const at = Forge.screenToWorld2D(e);
    const id = Forge.nodes.createObject('sprite', {
      name: assets.get(assetId).name.replace(/\.[^.]+$/, ''), position: { x: Math.round(at.x), y: Math.round(at.y), z: 0 },
    });
    if (!id) return;
    assign(assetId, id);
    Forge.select(id);
  };
  canvas.addEventListener('dragover', (e) => {
    if (hasFiles(e) || e.dataTransfer.types.includes(DRAG_TYPE)) e.preventDefault();
  });
  canvas.addEventListener('drop', async (e) => {
    e.preventDefault();
    const dragged = e.dataTransfer.getData(DRAG_TYPE);
    if (dragged) { place(dragged, e); return; }
    const ids = await importFiles(e.dataTransfer.files);
    (ids ?? []).forEach((id) => place(id, e));
  });
}

function initDropTargets() {
  initWindowDrop();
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
}

/* ===================== PROJECT AND EXPORT ===================== */
{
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


const FORMAT = 'forge-project';
const ENGINE_FILES = [
  'index.html', 'style.css', 'favicon.svg', 'logo-full.svg', 'js/engine.js', 'js/objects.js', 'js/world-physics.js',
  'js/assets-project.js', 'js/editor-ai.js',
];
/** Files the zip checklist can leave out. */
/* Optional features are marked sections inside a file, cut out of the ZIP */
const OPTIONAL = { tools: ['js/world-physics.js', 'TOOLS'], ai: ['js/editor-ai.js', 'AI'] };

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
 * GODOT PROJECT IMPORT (.zip): assets, .tscn scenes, .gd scripts
 * ===================================================================== */
const GODOT_ASSETS = /\.(glb|gltf|bin|png|jpe?g|webp|mp3|wav|ogg)$/i;
const GODOT_TYPES = {
  Node3D: 'Node3D', MeshInstance3D: 'MeshInstance3D', Camera3D: 'Camera3D', DirectionalLight3D: 'DirectionalLight3D',
  OmniLight3D: 'OmniLight3D', SpotLight3D: 'SpotLight3D', StaticBody3D: 'StaticBody3D', RigidBody3D: 'RigidBody3D',
  CharacterBody3D: 'CharacterBody3D', VehicleBody3D: 'VehicleBody3D', Area3D: 'Area3D', CollisionShape3D: 'CollisionShape3D',
  AudioStreamPlayer: 'AudioStreamPlayer', AudioStreamPlayer2D: 'AudioStreamPlayer2D', AudioStreamPlayer3D: 'AudioStreamPlayer3D',
  Node2D: 'Node2D', Sprite2D: 'Sprite2D', Camera2D: 'Camera2D', Label: 'Label2D', Label3D: 'Label3D',
  CharacterBody2D: 'CharacterBody2D', RigidBody2D: 'RigidBody2D', StaticBody2D: 'StaticBody2D', Area2D: 'Area2D',
};

/** "[kind key=value ...]" sections, each followed by "key = value" lines. */
function parseTscn(text) {
  const sections = [];
  let current = null;
  for (const line of text.split(/\r?\n/)) {
    const head = /^\[(\w+)(.*)\]\s*$/.exec(line);
    if (head) {
      const attrs = {};
      for (const m of head[2].matchAll(/(\w+)=("(?:[^"\\]|\\.)*"|\w+\("[^"]*"\)|[^\s\]]+)/g)) {
        attrs[m[1]] = m[2].startsWith('"') ? m[2].slice(1, -1) : m[2];
      }
      current = { kind: head[1], attrs, props: {} };
      sections.push(current);
      continue;
    }
    const prop = /^([\w/]+) = (.*)$/.exec(line);
    if (prop && current) current.props[prop[1]] = prop[2];
  }
  return sections;
}

const numbers = (value) => String(value ?? '').replace(/^\w+\(|\)\s*$/g, '').split(',')
  .filter((v) => v.trim()).map(Number).filter(Number.isFinite);
const refId = (value) => /Resource\(\s*"?([^")]+)"?\s*\)/.exec(value ?? '')?.[1] ?? null;
const degrees = (r) => (r * 180) / Math.PI;

/** Godot stores a 3D basis row by row, then the origin. */
function transformOf(props, flat) {
  const out = { position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0 }, scale: { x: 1, y: 1, z: 1 } };
  if (flat) {
    const p = numbers(props.position);
    const s = numbers(props.scale);
    if (p.length === 2) Object.assign(out.position, { x: p[0], y: p[1] });
    if (s.length === 2) Object.assign(out.scale, { x: s[0], y: s[1] });
    out.rotation.z = degrees(Number(props.rotation) || 0);
    return out;
  }
  const t = numbers(props.transform);
  if (t.length === 12) {
    const matrix = new THREE.Matrix4().set(t[0], t[1], t[2], t[9], t[3], t[4], t[5], t[10], t[6], t[7], t[8], t[11], 0, 0, 0, 1);
    const p = new THREE.Vector3();
    const q = new THREE.Quaternion();
    const s = new THREE.Vector3();
    matrix.decompose(p, q, s);
    const e = new THREE.Euler().setFromQuaternion(q);
    return {
      position: { x: p.x, y: p.y, z: p.z }, rotation: { x: degrees(e.x), y: degrees(e.y), z: degrees(e.z) },
      scale: { x: s.x, y: s.y, z: s.z },
    };
  }
  for (const [key, factor] of [['position', 1], ['rotation', 180 / Math.PI], ['scale', 1]]) {
    const v = numbers(props[key]);
    if (v.length === 3) out[key] = { x: v[0] * factor, y: v[1] * factor, z: v[2] * factor };
  }
  return out;
}

async function importGodot(file) {
  if (Forge.state.playState !== 'stopped') return;
  const { default: JSZip } = await import('jszip');
  const zip = await JSZip.loadAsync(file);
  const entries = Object.values(zip.files).filter((f) => !f.dir && !/(^|\/)(\.|__MACOSX)/.test(f.name));
  const total = entries.reduce((sum, f) => sum + (f._data?.uncompressedSize ?? 0), 0);
  if (total > 300 * 1024 * 1024) { Forge.toast('Project is larger than 300 MB unzipped', 'error'); return; }
  const base = (path) => path.split('/').pop();

  const media = entries.filter((f) => GODOT_ASSETS.test(f.name));
  const files = await Promise.all(media.map(async (f) => new File([await f.async('blob')], base(f.name))));
  await Forge.assets.importFiles(files);
  const assetNamed = (path) => Forge.assets.getAll().find((a) => a.name === base(path ?? ''))?.id ?? null;

  const scripts = new Map();  // res:// file name -> { source, id }
  for (const f of entries.filter((e) => e.name.endsWith('.gd'))) {
    const source = await f.async('string');
    const name = base(f.name);
    const commented = source.split(/\r?\n/).map((l) => `// ${l}`).join('\n');
    const id = Forge.scripts.create(name.replace(/\.gd$/, ''), `// Imported GDScript (not converted yet)\n${commented}\n`);
    scripts.set(name, { source, id, nodes: [] });
  }

  let made = 0;
  const skipped = new Set();
  for (const scene of entries.filter((e) => e.name.endsWith('.tscn')).slice(0, 20)) {
    const sections = parseTscn(await scene.async('string'));
    const external = new Map(sections.filter((s) => s.kind === 'ext_resource').map((s) => [s.attrs.id, s.attrs.path]));
    const internal = new Map(sections.filter((s) => s.kind === 'sub_resource').map((s) => [s.attrs.id, s]));
    const byPath = new Map();  // scene path -> Forge id
    let rootId = null;
    for (const section of sections.filter((s) => s.kind === 'node')) {
      if (made >= 500) break;
      const { attrs, props } = section;
      const instance = external.get(refId(attrs.instance));
      let type = GODOT_TYPES[attrs.type] ?? null;
      const components = {};
      if (instance && /\.(glb|gltf)$/i.test(instance) && assetNamed(instance)) {
        type ??= 'Node3D';
        components.model = { asset: assetNamed(instance) };
      }
      if (!type) { skipped.add(attrs.type ?? 'instanced scene'); type = 'Node3D'; }
      const texture = external.get(refId(props.texture));
      if (texture && assetNamed(texture)) components.material = { texture: assetNamed(texture) };
      const stream = external.get(refId(props.stream));
      if (stream && assetNamed(stream)) components.audio = { clip: assetNamed(stream), autoplay: props.autoplay === 'true' };
      const shape = internal.get(refId(props.mesh) ?? refId(props.shape));
      const transform = transformOf(props, /2D$|^Label$/.test(attrs.type ?? ''));
      if (shape && type === 'MeshInstance3D') {
        const size = numbers(shape.props.size);
        if (size.length === 3) ['x', 'y', 'z'].forEach((axis, i) => { transform.scale[axis] *= size[i]; });
      }
      const parentId = attrs.parent === undefined ? null : byPath.get(attrs.parent) ?? rootId;
      const id = Forge.nodes.create(type, { name: attrs.name, parentId, components, transform });
      if (!id) continue;
      made++;
      if (attrs.parent === undefined) { rootId = id; byPath.set('.', id); } else {
        byPath.set(attrs.parent === '.' ? attrs.name : `${attrs.parent}/${attrs.name}`, id);
      }
      const script = scripts.get(base(external.get(refId(props.script)) ?? ''));
      if (script) {
        Forge.nodes.addComponent(id, 'script');
        Forge.nodes.setProp(id, 'script.id', script.id);
        script.nodes.push(attrs.name);
      }
    }
  }
  Forge.toast(`Godot import: ${made} objects, ${files.length} files, ${scripts.size} scripts`);
  if (skipped.size) Forge.log(`Imported as empty objects: ${[...skipped].join(', ')}`, 'warn', 'godot');
  if (scripts.size) Forge.emit('godot:scripts', [...scripts.entries()].map(([name, s]) => ({ name, ...s })));
}

function initGodotImport() {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.zip';
  input.hidden = true;
  document.body.append(input);
  input.addEventListener('change', () => {
    const [file] = input.files;
    input.value = '';
    if (file) importGodot(file).catch((err) => { Forge.log(`Godot import: ${err.message}`, 'error', 'godot'); Forge.toast('Godot import failed (see Console)', 'error'); });
  });
  Forge.on('action:godot.import', () => input.click());
}
initGodotImport();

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
    'VehicleBody3D', 'Scatter3D', 'Foliage3D', 'Weather3D', 'Water3D', 'Sky3D', 'Sun3D'];
  const objects = new Map();
  let renderer = null;
  let scene = null;
  let camera = null;
  let sun = null;
  let THREE = null;
  let ground = [];
  const systems = [];
  const sound = openWorld.createAudio();
  for (const [bus, level] of Object.entries(DATA.mixer ?? {})) sound.setBus(bus, level, 0);
  const forceShadows = DATA.nodes.some((n) => n.components.light?.allShadows);
  const animators = new Map();
  const world = {};

  async function build3D() {
    THREE = await import('three');
    renderer = new THREE.WebGLRenderer({ canvas: canvas3d, antialias: true });
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    scene = new THREE.Scene();
    scene.background = new THREE.Color(0x10141d);
    let Loader = null;
    if (nodes.some((n) => n.components.model?.asset || n.components.scatter?.model || n.components.foliage?.model)) {
      Loader = (await import('three/addons/loaders/GLTFLoader.js')).GLTFLoader;
    }

    async function addModel(group, asset, rig, extra = {}) {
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
      const bound = extra.skeleton?.bound && openWorld.bindSkeleton(THREE, gltf.scene, extra.skeleton);
      const clips = openWorld.rigClips(THREE, gltf.scene, bound ? extra.skeleton.type : rig, extra.boneMap);
      gltf.scene.animations = [...gltf.animations, ...clips];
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
      const terrains = ground.filter((c) => c.terrain && !c.water);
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
      } else if (weather) {
        system = openWorld.createWeather(THREE, weather, origin);
      } else {
        const { water, sky, sun } = node.components;
        system = water ? openWorld.createWater(THREE, water) : sky ? openWorld.createSky(THREE, sky) : openWorld.createSun(THREE, sun);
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
      const shape = node.components.model?.primitive;
      if (shape && shape !== 'none' && !node.components.model.asset) {
        const figure = openWorld.createShape(THREE, shape, new THREE.MeshStandardMaterial({
          color: m?.color ?? '#cccccc', metalness: m?.metalness ?? 0, roughness: m?.roughness ?? 0.8,
          opacity: m?.opacity ?? 1, transparent: (m?.opacity ?? 1) < 1, emissive: m?.emissive ?? '#000000',
        }));
        group.add(figure);
        const animator = openWorld.createAnimator(THREE, figure);
        if (animator) {
          animator.play(node.components.model.animation ?? '');
          animators.set(node.id, animator);
        }
      } else if (node.type === 'VehicleBody3D' || node.components.physics?.body === 'vehicle') {
        group.add(openWorld.createCar(THREE, m?.color));
      } else if (['scatter', 'foliage', 'weather', 'water', 'sky', 'sun'].some((k) => node.components[k])) {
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
          surface.side = THREE.DoubleSide;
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
        openWorld.applyShadowLight(lamp, l);
        group.add(lamp);
        if (node.type === 'SpotLight3D') group.add(openWorld.spotBeam(THREE, color, l?.range ?? 30, l?.angle ?? 30));
        if (lamp.target) {
          lamp.position.set(0, 0, 0);
          lamp.target.position.set(0, 0, -1);
          group.add(lamp.target);
        }
      }
      const asset = assets[node.components.model?.asset];
      if (asset) {
        loading.push(addModel(group, asset, node.components.model.rig, node.components.model).then((model) => {
          openWorld.applyRender(THREE, model, node.components.render, forceShadows);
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
    // Own meshes of each node (models above already applied their own settings)
    for (const node of nodes) {
      const object = objects.get(node.id);
      if (object && !node.components.terrain && !node.components.model?.asset) {
        const { x, y, z } = node.transform.scale;
        openWorld.applyRender(THREE, object, node.components.render, forceShadows, node.components.cut?.holes ?? [], [x, y, z]);
      }
    }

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
  let view2D = DATA.frame ? { x: 0, y: 0, zoom: 1 } : DATA.view.camera2D;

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
    const k = dpr * (DATA.frame ? Math.min(canvas2d.width / dpr / DATA.frame[0], canvas2d.height / dpr / DATA.frame[1]) * view2D.zoom : view2D.zoom);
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
      forge.applyQuality(THREE, quality, { renderer, scene, camera });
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
      if (Number.isFinite(change.time)) systems.find((s) => s.node === node)?.system.setTime?.(change.time);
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
      type: 'init', game: DATA.game,
      scripts: DATA.scripts,
      colliders: ground,
      cannon: moving ? DATA.cannon : null,
      nodes: nodes.map((n) => ({
        id: n.id, scriptId: scriptOf(n),
        body: specs.get(n.id) ?? null,
        animation: n.components.model?.animation ?? '',
        half: isBody(n) ? (n.components.physics?.shape === 'capsule' ? 0.8 : 0.5) : 0,
        time: n.components.sun?.time, health: n.components.health && { ...n.components.health }, name: n.name, visible: n.visible, ...structuredClone(n.transform),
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
  addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'mouse' || !overlay.hidden) return;
    held.add(`Mouse${e.button}`);
    pressed.add(`Mouse${e.button}`);
  });
  addEventListener('pointerup', (e) => held.delete(`Mouse${e.button}`));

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
      // Grass, rain and sun follow the player, or else the game camera
      const hero = nodes.find((n) => n.visible && !n.parentId && forge.BODY_TYPES.includes(n.type));
      const focus = hero ? objects.get(hero.id)?.position.clone() : camera.getWorldPosition(new THREE.Vector3());
      openWorld.nextFrame(world);
      Object.assign(world, { focus, playing: true });
      for (const { system, node } of systems) if (node.visible) system.update(camera, dt, quality, world);
      renderer.render(scene, camera);
      sound.listen(camera);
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
      sound.play(asset.url, settings, node.transform.position).catch((e) => fail(`Audio ${asset.name}: ${e.message}`));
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
  const data = { mixer: Forge.state.mixer, game: Forge.state.game, frame: Forge.frameSize(), view: captureView(), cannon: await physicsURL(nodes), quality: Forge.quality, types2D, nodes, scripts, assets: await gameAssets(nodes) };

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

    for (const path of ENGINE_FILES) {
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
      if (path === 'index.html' && !ai) text = text.replace('<body ', '<body data-no-ai ');
      for (const [file, marker] of skipped) {
        if (file === path) text = text.replace(new RegExp(`/\\* ${marker}:START \\*/[\\s\\S]*?/\\* ${marker}:END \\*/`), '');
      }
      folder.file(path, text);
    }
    const required = missing;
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
}
