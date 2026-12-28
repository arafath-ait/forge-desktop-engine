/**
 * Forge Desktop Engine: js/command.js
 *
 * Quick Command box (Ctrl+K). Short English commands are parsed on this device
 * and run through Forge.nodes. Nothing is sent anywhere.
 *
 * PUBLIC API (Forge.command)   run(text) -> { ok, message }
 */
import { Forge } from './engine.js';
import './nodes.js';

const $ = (selector) => document.querySelector(selector);
const dialog = $('#modal-command');
const input = $('#input-command');
const list = $('#command-list');

const EXAMPLES = [
  'add player', 'add CharacterBody3D and attach player as child', 'add light', 'add camera', 'add terrain',
  'add car', 'move selected to 0 5 0', 'delete selected', 'switch to 2d', 'switch to 3d', 'play', 'undo',
];

const fail = (message) => { throw new Error(message); };
const is2DMode = () => Forge.state.mode === '2d';
const requireStopped = () => Forge.state.playState === 'stopped' || fail('Stop the game first');

function findNode(reference) {
  const wanted = reference.trim().replace(/^(the|a|an)\s+/i, '').toLowerCase();
  if (/^(selected|it|this|selection|selected node)$/.test(wanted)) {
    return Forge.nodes.get(Forge.state.selectedId) ?? fail('Nothing is selected');
  }
  const all = Forge.nodes.getAll();
  return all.find((n) => n.name.toLowerCase() === wanted) ?? all.find((n) => n.type.toLowerCase() === wanted)
    ?? fail(`No node called "${reference.trim()}"`);
}

function make(type, options) {
  return Forge.nodes.create(type, options) ?? fail(`Could not create ${type}`);
}

/** Friendly words that build more than one node, or pick a type by view mode. */
const RECIPES = {
  player(name = 'Player', parentId) {
    if (is2DMode()) {
      const id = make('CharacterBody2D', { name, parentId });
      make('Sprite2D', { name: `${name}Sprite`, parentId: id });
      return id;
    }
    const id = make('CharacterBody3D', { name, parentId, transform: { position: { y: 2 } }, components: { physics: { mass: 70 } } });
    make('MeshInstance3D', { name: `${name}Mesh`, parentId: id, transform: { scale: { x: 0.8, y: 1.6, z: 0.8 } } });
    return id;
  },
  car: (name = 'Car', parentId) => make('VehicleBody3D', { name, parentId, transform: { position: { y: 2 } } }),
  light: (name, parentId) => (is2DMode()
    ? make('PointLight2D', { name, parentId })
    : make('DirectionalLight3D', { name, parentId, transform: { position: { y: 8 }, rotation: { x: -50, y: 30 } } })),
  camera: (name, parentId) => (is2DMode()
    ? make('Camera2D', { name, parentId })
    : make('Camera3D', { name, parentId, transform: { position: { y: 5, z: 10 }, rotation: { x: -20 } } })),
  cube: (name = 'Cube', parentId) => make('MeshInstance3D', { name, parentId }),
  box: (name = 'Box', parentId) => RECIPES.cube(name, parentId),
  terrain: (name, parentId) => make('Terrain3D', { name, parentId }),
  ground: (name, parentId) => make('Terrain3D', { name, parentId }),
  road: (name, parentId) => make('Road3D', { name, parentId }),
  sprite: (name, parentId) => make('Sprite2D', { name, parentId }),
  trees: (name = 'Trees') => make('Scatter3D', { name }),
  grass: (name = 'Grass') => make('Foliage3D', { name }),
  rain: (name = 'Rain') => make('Weather3D', { name }),
  joystick: (name) => make('VirtualJoystick', { name }),
};

function add(phrase) {
  requireStopped();
  // "<thing> [named X] [under Y | and attach Y as child]"
  const attach = /\s+and\s+attach\s+(.+?)\s+(?:as\s+(?:a\s+)?child|to it|under it)$/i.exec(phrase);
  const under = !attach && /\s+(?:under|inside|to)\s+(.+)$/i.exec(phrase);
  let rest = phrase.slice(0, (attach || under)?.index ?? phrase.length).trim();
  const named = /\s+(?:named|called)\s+["']?(.+?)["']?$/i.exec(rest);
  const name = named?.[1];
  rest = rest.slice(0, named?.index ?? rest.length).replace(/^(a|an|the|new)\s+/i, '').trim();

  const child = attach ? findNode(attach[1]) : null;  // fail before creating anything
  const parentId = under ? findNode(under[1]).id : undefined;
  const word = rest.toLowerCase();
  let id;
  if (Object.hasOwn(RECIPES, word)) {
    id = RECIPES[word](name, parentId);
  } else {
    const type = Forge.nodes.types.find((t) => t.toLowerCase() === word.replace(/\s+/g, ''))
      ?? fail(`I don't know "${rest}". Try a node type such as Node3D.`);
    id = make(type, { name, parentId });
  }
  if (child && !Forge.nodes.reparent(child.id, id)) fail(`Added, but ${child.name} could not be moved under it`);
  Forge.select(id);
  return `Added ${Forge.nodes.get(id).name}${child ? ` with ${child.name} as child` : ''}`;
}

const COMMANDS = [
  [/^(?:add|create|new|spawn|insert)\s+(.+)$/i, (m) => add(m[1])],
  [/^(move|rotate|scale)\s+(.+?)\s+(?:to\s+)?(-?[\d.]+)[,\s]+(-?[\d.]+)(?:[,\s]+(-?[\d.]+))?$/i, ([, verb, who, ...values]) => {
    requireStopped();
    const node = findNode(who);
    const group = { move: 'position', rotate: 'rotation', scale: 'scale' }[verb.toLowerCase()];
    ['x', 'y', 'z'].forEach((axis, i) => {
      if (values[i] === undefined) return;
      if (!Number.isFinite(Number(values[i]))) fail(`"${values[i]}" is not a number`);
      Forge.nodes.setProp(node.id, `transform.${group}.${axis}`, Number(values[i]));
    });
    return `${node.name}: ${group} ${values.filter((v) => v !== undefined).join(', ')}`;
  }],
  [/^(?:delete|remove)\s+(.+)$/i, (m) => {
    requireStopped();
    const node = findNode(m[1]);
    Forge.nodes.remove(node.id);
    return `Deleted ${node.name} (Ctrl+Z to undo)`;
  }],
  [/^rename\s+(.+?)\s+to\s+(.+)$/i, (m) => {
    requireStopped();
    Forge.nodes.rename(findNode(m[1]).id, m[2]);
    return `Renamed to ${m[2]}`;
  }],
  [/^(?:select|focus)\s+(.+)$/i, (m) => {
    const node = findNode(m[1]);
    Forge.select(node.id);
    return `Selected ${node.name}`;
  }],
  [/^(?:switch\s+to\s+|go\s+)?([23])d(?:\s+mode|\s+view)?$/i, (m) => {
    Forge.setMode(`${m[1]}d`);
    if (Forge.state.mode !== `${m[1]}d`) fail(`${m[1]}D view is not available here`);
    return `${m[1]}D view`;
  }],
  [/^(play|pause|stop)$/i, (m) => {
    Forge[m[1].toLowerCase()]();
    return `${m[1]}`;
  }],
  [/^(undo|redo)$/i, (m) => {
    Forge.history[m[1].toLowerCase()]();
    return `${m[1]} done`;
  }],
];

function run(text) {
  const command = String(text).trim().replace(/\s+/g, ' ').replace(/[.!]$/, '');
  try {
    for (const [pattern, action] of COMMANDS) {
      const match = pattern.exec(command);
      if (match) return { ok: true, message: action(match) };
    }
    fail('Not a command I know. Pick an example below.');
  } catch (err) {
    return { ok: false, message: err.message };
  }
}

function submit(text) {
  if (!text.trim()) return;
  const { ok, message } = run(text);
  if (ok) dialog.close();
  Forge.toast(message, ok ? 'ok' : 'warn');
}

function render() {
  const typed = input.value.trim().toLowerCase();
  const matches = EXAMPLES.filter((e) => e.toLowerCase().includes(typed));
  list.replaceChildren(...(matches.length ? matches : EXAMPLES).map((example) => {
    const item = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = example;
    button.addEventListener('click', () => submit(example));
    item.append(button);
    return item;
  }));
}

input.placeholder = 'Type a command, then Enter (works offline)';
input.addEventListener('input', render);
input.addEventListener('keydown', (e) => {
  // A search field would otherwise swallow the first Escape to clear itself
  if (e.key === 'Escape') { e.preventDefault(); dialog.close(); return; }
  if (e.key !== 'Enter') return;
  e.preventDefault();
  submit(input.value);
});
// Reset each time the box is opened
new MutationObserver(() => {
  if (!dialog.open) return;
  input.value = '';
  render();
  input.focus();
}).observe(dialog, { attributes: true, attributeFilter: ['open'] });
render();

Forge.command = { run };
