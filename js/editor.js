/**
 * Forge Desktop Engine: js/editor.js
 *
 * Script library, code editor, live syntax checking and the Play-mode runtime.
 *
 * SCRIPT FORMAT (one instance per node that has the script attached)
 *   function ready() {}       // once, when Play starts
 *   function update(dt) {}    // every frame
 *   this                      // the node: name, position, rotation (degrees),
 *                             // scale, visible
 *   input.isDown('KeyW')      input.justPressed('Space')
 *   find('Enemy')             // another node by name, or null
 *   log('text', value)        // prints to the Output Console
 *
 * SAFETY
 *   Scripts run in a Web Worker: no DOM, no page variables, no API key, and a
 *   watchdog stops endless loops. This is isolation, not a hardened sandbox
 *   (a script can still use import()), so read scripts you did not write.
 *
 * PUBLIC API (Forge.scripts)
 *   create(name?, code?) -> id   get(id)  getAll()  update(id, {name, code})
 *   remove(id)  open(id)  check(code) -> {ok, line?, column?, message?}
 *   serialize()  deserialize(data) -> boolean  clear()
 *
 * EVENTS  scripts:change
 */

import * as THREE from 'three';
import { forge, forgeRuntime } from './runtime.js';
import { forgePhysics } from './physics.js';
import { world as openWorld } from './world.js';
import { Forge } from './engine.js';
import './nodes.js';

const PARSER_URL = 'https://cdn.jsdelivr.net/npm/acorn@8.14.0/dist/acorn.mjs';
const WATCHDOG_MS = 1500;
const MAX_CODE = 200_000;

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

const dom = {
  select: $('#select-script'),
  input: $('#code-input'),
  gutter: $('#code-gutter'),
  highlight: $('#code-highlight'),
  mirror: $('#code-highlight code'),
  marks: $('#error-marks'),
  bar: $('#error-bar'),
  message: $('#error-message'),
  goto: $('#btn-goto-error'),
  cursor: $('#editor-cursor'),
  fontSize: $('#setting-font-size'),
};

/** id -> { id, name, code } */
const scripts = new Map();
let currentId = null;
let error = null;  // { scriptId, line, column, message, kind }

const newId = () => `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
const stopped = () => Forge.state.playState === 'stopped';

/* ========================================================================
 * 1. SYNTAX CHECKING
 * ===================================================================== */
let parser = null;

/* Loaded on demand so an offline editor still works, with less precise errors */
import(PARSER_URL)
  .then((module) => { parser = module; validate(); })
  .catch(() => Forge.log('Parser unavailable: syntax errors will have no line numbers', 'warn', 'editor'));

/** Checks syntax without executing anything. */
function check(code) {
  try {
    if (parser) parser.parse(code, { ecmaVersion: 'latest', sourceType: 'script' });
    else new Function(code);  // compiles only
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      line: err.loc?.line ?? null,
      column: err.loc ? err.loc.column + 1 : null,
      message: err.message.replace(/\s*\(\d+:\d+\)$/, ''),
    };
  }
}

/* ========================================================================
 * 2. EDITOR VIEW
 * ===================================================================== */
function syncScroll() {
  const { scrollTop, scrollLeft } = dom.input;
  dom.gutter.scrollTop = scrollTop;
  dom.highlight.scrollTop = scrollTop;
  dom.highlight.scrollLeft = scrollLeft;
}

const span = (className, ...children) => {
  const el = document.createElement('span');
  el.className = className;
  el.append(...children);
  return el;
};

/** Redraws line numbers, the mirror layer and the error marks. */
function renderCode() {
  const lines = dom.input.value.split('\n');
  const marked = error?.scriptId === currentId && error.line
    ? Math.min(error.line, lines.length) - 1 : -1;

  const numbers = [];
  const mirror = [];
  lines.forEach((text, i) => {
    const gap = i < lines.length - 1 ? '\n' : '';
    if (i === marked) {
      const start = Math.min(Math.max((error.column ?? 1) - 1, 0), text.length);
      const length = /^[\w$]+|^\S/.exec(text.slice(start))?.[0].length ?? 0;
      const content = length
        ? [text.slice(0, start), span('err-token', text.slice(start, start + length)), text.slice(start + length)]
        : [text];
      numbers.push(span('err-num', String(i + 1)), gap);
      mirror.push(span('err-line', ...content), gap);
    } else {
      numbers.push(`${i + 1}${gap}`);
      mirror.push(text + gap);
    }
  });
  dom.gutter.replaceChildren(...numbers);
  dom.mirror.replaceChildren(...mirror, '\n ');  // keeps a trailing empty line

  dom.marks.replaceChildren();
  if (marked >= 0) {
    const mark = document.createElement('i');
    mark.className = 'error-mark';
    mark.style.setProperty('--at', String(marked / lines.length));
    dom.marks.append(mark);
  }
  syncScroll();
}

function renderStatus() {
  const mine = error?.scriptId === currentId ? error : null;
  dom.goto.hidden = !mine?.line;
  if (!scripts.has(currentId)) {
    dom.bar.dataset.state = 'idle';
    dom.message.textContent = 'No script open';
  } else if (mine) {
    dom.bar.dataset.state = 'error';
    dom.message.textContent = `${mine.line ? `Line ${mine.line}: ` : ''}${mine.message}`;
  } else {
    dom.bar.dataset.state = 'ok';
    dom.message.textContent = 'No syntax errors';
  }
}

function setError(next) {
  error = next;
  renderCode();
  renderStatus();
}

/** Checks the open script. Runtime errors stay until the code is edited. */
function validate({ force = false } = {}) {
  const script = scripts.get(currentId);
  if (!script) { setError(null); return true; }
  const result = check(script.code);
  if (!result.ok) setError({ scriptId: currentId, kind: 'syntax', ...result });
  else if (force || error?.kind !== 'runtime' || error.scriptId !== currentId) setError(null);
  return result.ok;
}

function updateCursor() {
  const before = dom.input.value.slice(0, dom.input.selectionStart).split('\n');
  dom.cursor.textContent = `Ln ${before.length}, Col ${before.at(-1).length + 1}`;
}

function goToError() {
  if (!error?.line) return;
  const lines = dom.input.value.split('\n');
  const line = Math.min(error.line, lines.length) - 1;
  const offset = lines.slice(0, line).reduce((sum, l) => sum + l.length + 1, 0)
    + Math.min((error.column ?? 1) - 1, lines[line].length);
  dom.input.focus();
  dom.input.setSelectionRange(offset, offset);
  const lineHeight = Number.parseFloat(getComputedStyle(dom.input).lineHeight) || 20;
  dom.input.scrollTop = Math.max(line * lineHeight - dom.input.clientHeight / 2, 0);
  syncScroll();
  updateCursor();
}

/* ========================================================================
 * 3. SCRIPT LIBRARY
 * ===================================================================== */
function fillSelects() {
  const options = () => [...scripts.values()].map((s) => new Option(s.name, s.id));

  dom.select.replaceChildren(...(scripts.size ? options() : [new Option('No script attached', '')]));
  dom.select.value = currentId ?? '';

  const inspector = $('select[data-prop="script.id"]');
  const value = Forge.nodes.get(Forge.state.selectedId)?.components.script?.id ?? '';
  const list = options();
  if (value && !scripts.has(value)) list.push(new Option('(missing script)', value));
  inspector.replaceChildren(new Option('None', ''), ...list);
  inspector.value = value;
}

function open(id) {
  currentId = scripts.has(id) ? id : null;
  const script = scripts.get(currentId);
  dom.input.value = script?.code ?? '';
  dom.input.disabled = !script;
  dom.input.placeholder = script ? '' : 'Press “New Script” to start writing.';
  dom.input.scrollTop = dom.input.scrollLeft = 0;
  dom.select.value = currentId ?? '';
  validate();
  updateCursor();
}

const showEditor = () => $('#tab-code').click();

function uniqueName(name, ownId) {
  const base = String(name).replace(/\.js$/i, '').replace(/[^\p{L}\p{N}\p{M}_ -]/gu, '').trim().slice(0, 60) || 'script';
  const taken = new Set([...scripts.values()].filter((s) => s.id !== ownId).map((s) => s.name));
  let result = `${base}.js`;
  for (let n = 2; taken.has(result); n++) result = `${base}_${n}.js`;
  return result;
}

function template(is2D) {
  return `// "this" is the node this script is attached to
function ready() {
  log('Ready:', this.name);
}

function update(dt) {
  if (input.isDown('ArrowRight')) this.position.x += ${is2D ? 200 : 4} * dt;
  if (input.isDown('ArrowLeft')) this.position.x -= ${is2D ? 200 : 4} * dt;
  this.rotation.${is2D ? 'z' : 'y'} += 45 * dt;
}
`;
}

function changed() {
  fillSelects();
  Forge.setDirty();
  Forge.emit('scripts:change');
}

function create(name = 'script', code = template(false)) {
  const id = newId();
  scripts.set(id, { id, name: uniqueName(name, id), code: String(code).slice(0, MAX_CODE) });
  changed();
  return id;
}

function update(id, patch = {}) {
  const script = scripts.get(id);
  if (!script) return false;
  if (typeof patch.code === 'string') script.code = patch.code.slice(0, MAX_CODE);
  if (patch.name !== undefined) script.name = uniqueName(patch.name, id);
  changed();
  if (id === currentId) open(id);
  return true;
}

function remove(id) {
  if (!scripts.delete(id)) return false;
  if (error?.scriptId === id) error = null;
  if (currentId === id) open(scripts.keys().next().value);
  changed();
  return true;
}

/** Makes sure a node has a script component pointing at `scriptId`. */
function attach(nodeId, scriptId) {
  if (!Forge.nodes.get(nodeId)?.components.script) Forge.nodes.addComponent(nodeId, 'script');
  return Forge.nodes.setProp(nodeId, 'script.id', scriptId);
}

/** New script; attached to the selected node if it has none yet. */
function newScript() {
  const node = Forge.nodes.get(Forge.state.selectedId);
  const id = create(node?.name ?? 'script', template(node ? Forge.nodes.is2D(node.type) : Forge.state.mode === '2d'));
  if (node && stopped() && !scripts.has(node.components.script?.id)) {
    attach(node.id, id);
    Forge.toast(`Script attached to ${node.name}`);
  }
  fillSelects();
  open(id);
  showEditor();
  dom.input.focus();
}

function editAttached() {
  const id = Forge.nodes.get(Forge.state.selectedId)?.components.script?.id;
  if (!scripts.has(id)) { newScript(); return; }
  open(id);
  showEditor();
  dom.input.focus();
}

/* ========================================================================
 * 4. WORKER (stringified into a Blob: it cannot use anything outside itself)
 * ===================================================================== */
function workerMain() {
  const send = self.postMessage.bind(self);
  const AsyncError = self.Error;

  // Remove network, storage and messaging globals before any user code runs
  const blocked = ['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'importScripts',
    'indexedDB', 'caches', 'BroadcastChannel', 'Worker', 'postMessage', 'close'];
  for (const name of blocked) {
    for (let o = self; o; o = Object.getPrototypeOf(o)) {
      if (Object.prototype.hasOwnProperty.call(o, name)) {
        try { delete o[name]; } catch { /* not configurable */ }
      }
    }
    try { Object.defineProperty(self, name, { value: undefined }); } catch { /* ignore */ }
  }

  const POSITION = /(?:<anonymous>|Function):(\d+):(\d+)/;
  // new Function adds header lines; measure how many so reported lines match
  let offset = 2;
  try { new Function('throw new Error()')(); } catch (e) { offset = Number(POSITION.exec(e.stack)?.[1] ?? 3) - 1; }

  const nodes = new Map();
  const sent = new Map();
  let instances = [];
  let held = new Set();
  let pressed = new Set();
  let logs = [];
  let errors = [];
  let joystick = { x: 0, y: 0 };
  let ground = [];
  let bodies = [];
  let sim = null;
  const runtime = self.forgeRuntime();
  const groundHeight = (x, z) => runtime.groundHeight(ground, x, z);
  const axis = (name) => joystick[name]
    || (held.has(name === 'x' ? 'ArrowRight' : 'ArrowDown') ? 1 : 0) - (held.has(name === 'x' ? 'ArrowLeft' : 'ArrowUp') ? 1 : 0);

  /** Simple gravity: character and vehicle bodies rest on terrain and roads. */
  function fall(dt) {
    for (const body of bodies) {
      const { position, scale } = body.node;
      const floor = groundHeight(position.x, position.z);
      if (floor === null) continue;
      body.speed -= 20 * dt;
      position.y += body.speed * dt;
      const rest = floor + body.half * Math.abs(scale.y);
      if (position.y <= rest || position.y - rest < 0.25 && body.speed > -2) {  // stick on downhill slopes
        position.y = rest;
        body.speed = 0;
      }
    }
  }

  const text = (v) => {
    if (typeof v !== 'object' || v === null) return String(v);
    try { return JSON.stringify(v); } catch { return String(v); }
  };
  const log = (...args) => { if (logs.length < 20) logs.push(args.map(text).join(' ').slice(0, 500)); };
  const console_ = { log, info: log, warn: log, error: log };
  const input = {
    isDown: (code) => held.has(code), justPressed: (code) => pressed.has(code), axis,
    get joystick() { return { ...joystick }; },
  };
  const find = (name) => [...nodes.values()].find((n) => n.name === name) ?? null;

  function fail(instance, err) {
    instance.dead = true;
    const at = POSITION.exec(err?.stack ?? '');
    errors.push({
      scriptId: instance.scriptId,
      node: instance.node.name,
      line: at ? Math.max(Number(at[1]) - offset, 1) : null,
      column: at ? Number(at[2]) : null,
      message: err instanceof AsyncError ? `${err.name}: ${err.message}` : text(err),
    });
  }

  function call(instance, fn, ...args) {
    if (instance.dead || !instance[fn]) return;
    try { instance[fn].apply(instance.node, args); } catch (err) { fail(instance, err); }
  }

  const state = (n) => JSON.stringify([n.position, n.rotation, n.scale, n.visible, n.animation]);

  function reply() {
    const changes = [];
    for (const [id, node] of nodes) {
      try {
        const now = state(node);
        if (sent.get(id) === now) continue;
        sent.set(id, now);
        changes.push({
          id, position: { ...node.position }, rotation: { ...node.rotation }, scale: { ...node.scale },
          visible: Boolean(node.visible), animation: String(node.animation ?? ''),
        });
      } catch { /* a script replaced a property with something unreadable */ }
    }
    send({ changes, logs, errors });
    logs = [];
    errors = [];
  }

  self.onmessage = async ({ data }) => {
    if (data.type === 'init') {
      ground = data.colliders;
      let CANNON = null;
      if (data.cannon) {
        try { CANNON = await import(data.cannon); } catch { log('Physics library not loaded: using simple gravity'); }
      }
      for (const { id, scriptId, half, ...node } of data.nodes) {
        node.playAnimation = (name) => { node.animation = String(name); };
        node.stopAnimation = () => { node.animation = ''; };
        node.jump = (speed = 5) => { node.jumpSpeed = Number(speed) || 0; };(id, node);
        sent.set(id, state(node));
        if (scriptId) instances.push({ scriptId, node });
        if (half) bodies.push({ node, half, speed: 0 });
      }
      for (const instance of instances) {
        try {
          const factory = new Function('input', 'log', 'find', 'console', 'groundHeight', `${data.scripts[instance.scriptId]}
;return {
  ready: typeof ready === 'function' ? ready : null,
  update: typeof update === 'function' ? update : null,
};`);
          Object.assign(instance, factory.call(instance.node, input, log, find, console_, groundHeight));
        } catch (err) {
          fail(instance, err);
        }
      }
      instances.forEach((i) => call(i, 'ready'));
      if (CANNON) {
        try {
          sim = self.forgePhysics().createSim(CANNON, [...nodes.values()], ground);
          bodies = [];
        } catch (err) {
          log(`Physics failed to start: ${err.message}`);
        }
      }
    } else {
      held = new Set(data.held);
      pressed = new Set(data.pressed);
      joystick = data.joystick;
      instances.forEach((i) => call(i, 'update', data.dt));
      if (sim) sim.step(data.dt, held, joystick);
      else fall(data.dt);
    }
    reply();
  };
}

/** The worker gets the shared runtime (for ground collision) plus its own code. */
function workerSource() {
  return `self.forgeRuntime = ${forgeRuntime};\nself.forgePhysics = ${forgePhysics};\n(${workerMain})();`;
}

/* ========================================================================
 * 5. PLAY-MODE RUNTIME (main thread side)
 * ===================================================================== */
let worker = null;
let watchdog = null;
let busy = false;
let pendingDt = 0;
let run = [];                 // node copies, parents first, holding live values
let hud = null;               // on-screen controls while playing
const held = new Set();
const pressed = new Set();

function post(message, timeout = WATCHDOG_MS) {
  busy = true;
  worker.postMessage(message);
  watchdog = setTimeout(() => {
    Forge.log(`A script ran for more than ${WATCHDOG_MS / 1000}s (endless loop?). Game stopped.`, 'error', 'script');
    Forge.toast('Script stopped: it was not responding', 'error');
    Forge.stop();
  }, timeout);
}

function shutdown() {
  clearTimeout(watchdog);
  worker?.terminate();
  worker = null;
  busy = false;
  pendingDt = 0;
  held.clear();
  pressed.clear();
}

function removeHud() {
  hud?.canvas.remove();
  hud = null;
}

function startHud() {
  removeHud();
  if (!run.some((n) => forge.HUD_TYPES.includes(n.type))) return;
  const canvas = document.createElement('canvas');
  canvas.className = 'play-hud';
  document.getElementById('viewport-stage').append(canvas);
  hud = { canvas, ...forge.createHud(canvas, () => run) };
  hud.draw();
}

/** Recomputes all 2D records from local values (same maths as nodes.js). */
function place2D() {
  const worlds = new Map();
  const shown = new Map();
  for (const node of run) {
    const { id, parentId, type, transform: t } = node;
    const parent = worlds.get(parentId) ?? { x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1 };
    const visible = (shown.get(parentId) ?? true) && node.visible;
    shown.set(id, visible);
    if (!Forge.nodes.is2D(type)) { worlds.set(id, parent); continue; }

    const a = (parent.rotation * Math.PI) / 180;
    const x = t.position.x * parent.scaleX;
    const y = t.position.y * parent.scaleY;
    const world = {
      x: parent.x + x * Math.cos(a) - y * Math.sin(a),
      y: parent.y + x * Math.sin(a) + y * Math.cos(a),
      rotation: parent.rotation + t.rotation.z,
      scaleX: parent.scaleX * t.scale.x,
      scaleY: parent.scaleY * t.scale.y,
    };
    worlds.set(id, world);
    const record = Forge.nodes2D.get(id);
    if (record) Object.assign(record, world, { visible, zIndex: t.position.z });
  }
  const camera = run.find((n) => n.type === 'Camera2D' && shown.get(n.id));
  if (camera) Object.assign(Forge.camera2D, { x: worlds.get(camera.id).x, y: worlds.get(camera.id).y });
}

/** Applies what the worker sent. Values are checked: script data is untrusted. */
function receive({ data }) {
  clearTimeout(watchdog);
  busy = false;
  const byId = new Map(run.map((n) => [n.id, n]));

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
      animate(node.id, change.animation);
    }

    const object = !Forge.nodes.is2D(node.type) && Forge.sceneObjects.get(node.id);
    if (object) {
      const { position: p, rotation: r, scale: s } = node.transform;
      object.position.set(p.x, p.y, p.z);
      object.rotation.set((r.x * Math.PI) / 180, (r.y * Math.PI) / 180, (r.z * Math.PI) / 180);
      object.scale.set(s.x, s.y, s.z);
      object.visible = node.visible;
    }
  }
  if (data.changes.length) place2D();

  for (const line of data.logs) Forge.log(line, 'log', 'script');
  for (const e of data.errors) reportRuntime(e);
}

function reportRuntime({ scriptId, node, line, column, message }) {
  const name = scripts.get(scriptId)?.name ?? 'script';
  Forge.log(`${name}${line ? `:${line}` : ''} on ${node}: ${message}`, 'error', 'script');
  Forge.toast(`Error in ${name}`, 'error');
  Forge.pause();
  open(scriptId);
  setError({ scriptId, line, column, message, kind: 'runtime' });
  showEditor();
}

function startRuntime() {
  shutdown();
  document.activeElement?.blur();  // keys now belong to the game
  run = Forge.nodes.getAll();
  startHud();
  const attached = run.map((n) => n.components.script?.id).filter((id) => scripts.has(id));
  startAnimators();
  const colliders = forge.colliders(THREE, run);
  const specs = forge.bodySpecs(run);
  const isBody = (n) => !n.parentId && forge.BODY_TYPES.includes(n.type);
  const moving = [...specs.values()].some((s) => s.type === 'dynamic');
  if (!attached.length && !moving) return;

  const broken = attached.find((id) => !check(scripts.get(id).code).ok);
  if (broken) {
    queueMicrotask(() => {  // after every play:start listener has run
      Forge.stop();
      open(broken);
      showEditor();
      Forge.toast(`Fix the syntax error in ${scripts.get(broken).name}`, 'error');
    });
    return;
  }

  try {
    const url = URL.createObjectURL(new Blob([workerSource()], { type: 'text/javascript' }));
    worker = new Worker(url);
    URL.revokeObjectURL(url);
  } catch (err) {
    Forge.log(`Scripts cannot run: ${err.message}`, 'error', 'script');
    return;
  }
  worker.onmessage = receive;
  worker.onerror = (e) => {
    e.preventDefault();
    Forge.log(e.message, 'error', 'script');
  };
  post({
    type: 'init',
    scripts: Object.fromEntries(attached.map((id) => [id, scripts.get(id).code])),
    colliders,
    cannon: moving ? cannonURL() : null,
    nodes: run.map((n) => ({
      id: n.id,
      body: specs.get(n.id) ?? null,
      animation: n.components.model?.animation ?? '',
      half: isBody(n) ? (n.components.physics?.shape === 'capsule' ? 0.8 : 0.5) : 0,
      health: n.components.health && { ...n.components.health },
      scriptId: scripts.has(n.components.script?.id) ? n.components.script.id : null,
      name: n.name,
      visible: n.visible,
      ...structuredClone(n.transform),
    })),
  }, 15_000);  // the first run may need to download the physics library
}

const cannonURL = () => JSON.parse(document.querySelector('script[type="importmap"]').textContent).imports['cannon-es'];

/* GLB animations play on the main thread; scripts only name the clip */
const animators = new Map();

function startAnimators() {
  for (const node of run) {
    const object = node.components.model && Forge.sceneObjects.get(node.id);
    const animator = object && openWorld.createAnimator(THREE, object);
    if (!animator) continue;
    animator.play(node.components.model.animation ?? '');
    animators.set(node.id, animator);
  }
}

function stopAnimators() {
  animators.forEach((a) => a.dispose());
  animators.clear();
}

/** The clip named by a node, or by its parent body. */
function animate(id, name) {
  const own = animators.get(id);
  if (own) { own.play(name); return; }
  run.filter((n) => n.parentId === id).forEach((n) => animators.get(n.id)?.play(name));
}

function tick(dt) {
  hud?.draw();
  animators.forEach((a) => a.update(dt));
  if (!worker) return;
  pendingDt = Math.min(pendingDt + dt, 0.25);
  if (busy) return;  // still working on the previous frame
  const touch = hud?.input() ?? { held: [], joystick: { x: 0, y: 0 } };
  const down = new Set([...held, ...touch.held]);
  for (const code of touch.held) if (!hud.was?.has(code)) pressed.add(code);
  if (hud) { hud.was = new Set(touch.held); hud.consume(); }
  post({ type: 'tick', dt: pendingDt, held: [...down], pressed: [...pressed], joystick: touch.joystick });
  pendingDt = 0;
  pressed.clear();
}

/** engine.js restores transforms on Stop; visibility and draw order are ours. */
function stopRuntime() {
  shutdown();
  stopAnimators();
  removeHud();
  const shown = new Map();
  for (const node of Forge.nodes.getAll()) {
    const visible = (shown.get(node.parentId) ?? true) && node.visible;
    shown.set(node.id, visible);
    const record = Forge.nodes2D.get(node.id);
    if (record) Object.assign(record, { visible, zIndex: node.transform.position.z });
    const object = Forge.sceneObjects.get(node.id);
    if (object) object.visible = node.visible;
  }
  run = [];
}

/** While playing, plain keys go to scripts instead of editor shortcuts. */
function initGameInput() {
  window.addEventListener('keydown', (e) => {
    if (Forge.state.playState !== 'playing' || e.ctrlKey || e.metaKey || e.altKey) return;
    if (/^(F\d+|Escape|Tab)$/.test(e.key)) return;
    if (e.target.closest?.('input, textarea, select, dialog, button')) return;
    e.preventDefault();
    held.add(e.code);
    if (!e.repeat) pressed.add(e.code);
  }, { capture: true });
  window.addEventListener('keyup', (e) => held.delete(e.code));
  window.addEventListener('blur', () => held.clear());
}

/* ========================================================================
 * 6. SAVE / LOAD (used by project.js)
 * ===================================================================== */
const serialize = () => ({ version: 1, scripts: [...scripts.values()].map((s) => ({ ...s })) });

function clear() {
  scripts.clear();
  error = null;
  changed();
  open(null);
}

/** Replaces the library. Nothing changes if any entry is invalid. Never runs code. */
function deserialize(data) {
  if (data?.version !== 1 || !Array.isArray(data.scripts)) return false;
  const ids = new Set();
  for (const s of data.scripts) {
    if (typeof s?.id !== 'string' || !s.id || ids.has(s.id) || typeof s.code !== 'string' || s.code.length > MAX_CODE) return false;
    ids.add(s.id);
  }
  scripts.clear();
  error = null;
  for (const { id, name, code } of data.scripts) scripts.set(id, { id, name: uniqueName(name, id), code });
  changed();
  open(Forge.nodes.get(Forge.state.selectedId)?.components.script?.id ?? scripts.keys().next().value);
  Forge.setDirty(false);
  return true;
}

/* ========================================================================
 * 7. WIRING
 * ===================================================================== */
/** insertText keeps the textarea's native undo history. */
const insert = (value) => document.execCommand('insertText', false, value);

function initEditor() {
  let timer = null;
  let escaped = false;  // Esc then Tab leaves the editor (keyboard accessibility)

  dom.input.addEventListener('input', () => {
    const script = scripts.get(currentId);
    if (!script) return;
    script.code = dom.input.value;
    Forge.setDirty();
    if (error?.scriptId === currentId) error = null;  // positions are now stale
    renderCode();
    updateCursor();
    dom.bar.dataset.state = 'idle';
    dom.message.textContent = 'Checking…';
    dom.goto.hidden = true;
    clearTimeout(timer);
    timer = setTimeout(validate, 350);
  });

  dom.input.addEventListener('keydown', (e) => {
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key === 'Enter') {
      e.preventDefault();
      runScript();
    } else if (mod && e.shiftKey && e.code === 'KeyB') {
      e.preventDefault();
      validate({ force: true });
    } else if (e.key === 'Tab' && !e.shiftKey && !mod && !escaped) {
      e.preventDefault();
      insert('  ');
    } else if (e.key === 'Enter' && !mod && !e.isComposing) {
      e.preventDefault();
      const before = dom.input.value.slice(0, dom.input.selectionStart);
      const line = before.slice(before.lastIndexOf('\n') + 1);
      insert(`\n${/^[ \t]*/.exec(line)[0]}${/[{[(]\s*$/.test(line) ? '  ' : ''}`);
    }
    escaped = e.key === 'Escape';
  });

  dom.input.addEventListener('scroll', syncScroll);
  for (const type of ['keyup', 'click', 'focus']) dom.input.addEventListener(type, updateCursor);
  dom.select.addEventListener('change', () => open(dom.select.value));

  dom.fontSize.addEventListener('change', () => {
    const size = Math.min(Math.max(Number(dom.fontSize.value) || 13, 10), 24);
    dom.fontSize.value = size;
    document.documentElement.style.setProperty('--code-size', `${size}px`);
    document.documentElement.style.setProperty('--code-line', `${Math.round(size * 1.5)}px`);
    syncScroll();
  });
}

function runScript() {
  if (!validate({ force: true })) {
    Forge.toast('Fix the syntax error first', 'error');
    return;
  }
  if (currentId && !Forge.nodes.getAll().some((n) => n.components.script?.id === currentId)) {
    Forge.toast('This script is not attached to any node yet', 'warn');
  }
  Forge.play();
}

function initEvents() {
  Forge.on('action:script.new', newScript);
  Forge.on('action:script.edit', editAttached);
  Forge.on('action:script.validate', () => validate({ force: true }));
  Forge.on('action:script.run', runScript);
  Forge.on('action:script.goto-error', goToError);

  Forge.on('selection:change', ({ id }) => {
    fillSelects();
    const scriptId = Forge.nodes.get(id)?.components.script?.id;
    if (scripts.has(scriptId) && Forge.state.playState !== 'playing') open(scriptId);
  });
  Forge.on('node:updated', ({ id, prop }) => {
    if (prop !== 'script.id' || id !== Forge.state.selectedId) return;
    fillSelects();
    const scriptId = Forge.nodes.get(id).components.script?.id;
    if (scripts.has(scriptId)) open(scriptId);
  });

  Forge.on('play:start', ({ resumed }) => {
    if (!resumed) startRuntime();
    else document.activeElement?.blur();
  });
  Forge.on('engine:tick', tick);
  Forge.on('play:pause', () => held.clear());
  Forge.on('play:stop', stopRuntime);
}

Forge.scripts = {
  create, update, remove, open, check, serialize, deserialize, clear,
  workerSource: workerSource(),  // project.js embeds this in exported games
  get: (id) => (scripts.has(id) ? { ...scripts.get(id) } : null),
  getAll: () => [...scripts.values()].map((s) => ({ ...s })),
};

initEditor();
initGameInput();
initEvents();
fillSelects();
open(null);
