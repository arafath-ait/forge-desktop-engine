/**
 * Forge Desktop Engine: js/objects.js
 *
 * The node data here is the source of truth. THREE objects and 2D records are
 * views built from it, so delete/undo/load simply rebuild them.
 *
 * PUBLIC API (Forge.nodes)
 *   create(type, {name, parentId, transform, components, select}) -> id | null
 *   remove(id)  duplicate(id)  rename(id, name)  reparent(id, parentId)
 *   setProp(id, 'transform.position.x', value)  addComponent(id, type)
 *   get(id)  getAll()  types  is2D(type)  serialize()  deserialize(data)  clear()
 *   Edits return false/null if invalid or while the game is not stopped.
 *   get/getAll return copies; change nodes only through these methods.
 *
 * EVENTS
 *   nodes:change                  tree structure or names changed
 *   node:built   {id, node}       visuals (re)built: attach textures/models here
 *   node:updated {id, prop}       a property changed
 *   node:removed {id}
 *
 * CONVENTIONS
 *   Rotation is in degrees. Types for which is2D() is true live on the 2D
 *   canvas (+y down, position.z is the draw order); others live in the 3D scene.
 */

import * as THREE from 'three';
import { Forge } from './engine.js';
import { forge, world as openWorld, showTool } from './world-physics.js';

const HISTORY_LIMIT = 200;
const DRAG_TYPE = 'application/x-forge-node';
const AXES = ['x', 'y', 'z'];

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

const dom = {
  tree: $('#scene-tree'),
  treeBody: $('#scene-tree').parentElement,
  search: $('#input-scene-search'),
  menu: $('#context-menu'),
  crumbs: $('#breadcrumbs ol'),
  form: $('#inspector-form'),
  addModal: $('#modal-add-node'),
  addSearch: $('#input-node-search'),
  componentModal: $('#modal-add-component'),
};

/* ========================================================================
 * 0. NODE CATALOG (single source of truth; fills #modal-add-node)
 * Each entry is "TypeName|short description".
 * ===================================================================== */
const list = (...entries) => entries.map((entry) => entry.split('|'));

const CATALOG = [
  { id: '3d', label: '3D', color: 'var(--axis-x)', nodes: list(
    'Node3D|Empty 3D transform', 'Marker3D|Position marker', 'RemoteTransform3D|Drives another transform',
    'MeshInstance3D|Visible 3D mesh', 'Model3D|Imported GLB / GLTF', 'MultiMeshInstance3D|Instanced meshes',
    'Sprite3D|Image in 3D', 'AnimatedSprite3D|Animated image in 3D', 'Label3D|Text in 3D', 'Trail3D|Motion trail', 'Road3D|Spline road', 'Scatter3D|Instanced trees, rocks, houses', 'Foliage3D|Grass around the camera',
    'Weather3D|Rain or snow', 'Water3D|Lake, river or sea', 'Sky3D|Sky and clouds', 'Sun3D|Sun, moon and day/night',
    'Skeleton3D|Bone hierarchy', 'BoneAttachment3D|Follows a bone', 'SpringBoneSimulator3D|Jiggle bones',
    'Path3D|3D curve', 'PathFollow3D|Moves along a path', 'WorldEnvironment|Sky and post effects',
    'FogVolume|Local fog', 'ReflectionProbe|Local reflections', 'Decal|Projected texture',
    'VoxelGI|Real-time global light', 'LightmapGI|Baked global light', 'LightmapProbe|Lightmap sample point',
    'GPUParticles3D|GPU particle effects', 'CPUParticles3D|CPU particle effects',
    'VisibleOnScreenNotifier3D|On-screen detector', 'OccluderInstance3D|Occlusion culling',
    'XROrigin3D|VR / AR origin', 'XRCamera3D|Headset camera', 'XRController3D|VR controller',
    'XRAnchor3D|AR anchor') },
  { id: '3d-physics', label: '3D Physics', color: '#4fd1e0', nodes: list(
    'StaticBody3D|Floors and walls', 'AnimatableBody3D|Moving platforms', 'RigidBody3D|Simulated body',
    'CharacterBody3D|Script-driven body', 'SoftBody3D|Deformable body', 'VehicleBody3D|Car chassis',
    'VehicleWheel3D|Car wheel', 'Area3D|Trigger zone', 'CollisionShape3D|3D collider',
    'CollisionPolygon3D|Polygon collider', 'RayCast3D|Line hit test', 'ShapeCast3D|Shape sweep test',
    'SpringArm3D|Camera boom', 'PhysicalBone3D|Ragdoll bone', 'PinJoint3D|Ball joint',
    'HingeJoint3D|Door hinge', 'SliderJoint3D|Sliding joint', 'ConeTwistJoint3D|Shoulder joint',
    'Generic6DOFJoint3D|Six-axis joint') },
  { id: '3d-nav', label: '3D Nav', color: '#8ee07a', nodes: list(
    'NavigationRegion3D|Walkable area', 'NavigationAgent3D|Pathfinding agent',
    'NavigationObstacle3D|Avoidance obstacle', 'NavigationLink3D|Jump or ladder link') },
  { id: '2d', label: '2D', color: 'var(--axis-z)', flat: true, nodes: list(
    'Node2D|Empty 2D transform', 'Marker2D|Position marker', 'RemoteTransform2D|Drives another transform',
    'CanvasGroup|Draws children as one', 'CanvasModulate|Tints the canvas', 'Sprite2D|Image in 2D',
    'AnimatedSprite2D|Frame animation', 'Label2D|Text and HUD', 'Line2D|Thick line', 'Polygon2D|Filled shape',
    'MeshInstance2D|2D mesh', 'MultiMeshInstance2D|Instanced 2D meshes', 'TileMap2D|Grid-based level',
    'Parallax2D|Scrolling background', 'Skeleton2D|2D rig', 'Bone2D|2D bone', 'Path2D|2D curve',
    'PathFollow2D|Moves along a path', 'PointLight2D|2D lamp', 'DirectionalLight2D|2D sunlight',
    'LightOccluder2D|2D shadow caster', 'GPUParticles2D|GPU particle effects',
    'CPUParticles2D|CPU particle effects', 'VisibleOnScreenNotifier2D|On-screen detector') },
  { id: '2d-physics', label: '2D Physics & Touch', color: '#4fd1e0', flat: true, nodes: list(
    'StaticBody2D|2D platforms', 'AnimatableBody2D|Moving 2D platform', 'RigidBody2D|Simulated 2D body',
    'CharacterBody2D|2D player', 'Area2D|2D trigger', 'CollisionShape2D|2D collider',
    'CollisionPolygon2D|Polygon collider', 'RayCast2D|Line hit test', 'ShapeCast2D|Shape sweep test',
    'PinJoint2D|Pivot joint', 'GrooveJoint2D|Sliding joint', 'DampedSpringJoint2D|Spring joint',
    'TouchScreenButton|On-screen touch button') },
  { id: '2d-nav', label: '2D Nav', color: '#8ee07a', flat: true, nodes: list(
    'NavigationRegion2D|Walkable area', 'NavigationAgent2D|Pathfinding agent',
    'NavigationObstacle2D|Avoidance obstacle', 'NavigationLink2D|Jump link') },
  { id: 'lights-cameras', label: 'Lights & Cameras', color: 'var(--warn)', nodes: list(
    'Camera3D|3D game view', 'Camera2D|2D game view', 'DirectionalLight3D|Sunlight', 'OmniLight3D|Point light',
    'SpotLight3D|Cone light', 'AreaLight3D|Panel light', 'AmbientLight3D|Fill light') },
  { id: 'audio-video', label: 'Audio & Video', color: 'var(--ok)', nodes: list(
    'AudioStreamPlayer|Music and UI sound', 'AudioStreamPlayer2D|Positional 2D',
    'AudioStreamPlayer3D|Positional 3D', 'AudioListener2D|2D ears', 'AudioListener3D|3D ears',
    'VideoStreamPlayer|Video playback') },
  { id: 'animation', label: 'Animation & Timing', color: '#f28fc4', nodes: list(
    'AnimationPlayer|Keyframe animations', 'AnimationTree|Animation blending', 'Tween|Value easing',
    'Timer|Delayed events') },
  { id: 'ui', label: 'UI & Mobile Controls', color: '#6ee7a8', flat: true, nodes: list(
    'Control|Base UI element', 'CanvasLayer|Separate draw layer', 'Panel|Background box',
    'PanelContainer|Padded box', 'ColorRect|Solid rectangle', 'TextureRect|UI image',
    'NinePatchRect|Stretchable frame', 'Label|UI text', 'RichTextLabel|Formatted text', 'Button|Push button',
    'TextureButton|Image button', 'CheckBox|Tick box', 'CheckButton|Toggle switch', 'LinkButton|Text link',
    'OptionButton|Dropdown', 'LineEdit|One-line input', 'TextEdit|Multi-line input', 'CodeEdit|Code input',
    'SpinBox|Number input', 'HSlider|Horizontal slider', 'VSlider|Vertical slider', 'ProgressBar|Progress',
    'TextureProgressBar|Image progress', 'HBoxContainer|Row layout', 'VBoxContainer|Column layout',
    'GridContainer|Grid layout', 'CenterContainer|Centres children', 'MarginContainer|Adds margins',
    'ScrollContainer|Scrolling area', 'TabContainer|Tabbed pages', 'SplitContainer|Resizable split',
    'FlowContainer|Wrapping layout', 'AspectRatioContainer|Keeps proportions', 'Popup|Floating window',
    'PopupPanel|Floating panel', 'PopupMenu|Menu', 'AcceptDialog|OK dialog',
    'ConfirmationDialog|Confirm dialog', 'FileDialog|File picker', 'ColorPicker|Colour picker',
    'ItemList|Selectable list', 'Tree|Hierarchical list', 'GraphEdit|Node graph',
    'VirtualJoystick|Touch joystick') },
  { id: 'network', label: 'Network & Utility', color: '#c9a26b', nodes: list(
    'HTTPRequest|Web requests', 'ResourcePreloader|Preloads resources', 'SubViewport|Offscreen view',
    'SubViewportContainer|Shows a SubViewport', 'Window|Separate window') },
  { id: 'gameplay', label: 'Forge AI & Gameplay', color: '#b48cff', nodes: list(
    'AIController3D|3D AI movement', 'AIController2D|2D AI movement', 'NPCBrain|NPC decisions',
    'DialogueNode|Conversations', 'BehaviorTree|AI behaviour tree', 'VirtualJoystick2D|2D touch joystick',
    'TouchPadArea|Touch look area', 'SwipeDetector|Swipe gestures', 'ActionWheelUI|Radial menu',
    'HealthComponent|Health and damage', 'InventoryNode|Items', 'QuestManager|Quests', 'ScoreTracker|Score',
    'SavePoint|Checkpoint', 'Spawner3D|Spawns 3D objects', 'Spawner2D|Spawns 2D objects',
    'StateMachine|Game states', 'Water3D|Water surface', 'SkySystem|Sky', 'WeatherSystem|Weather',
    'DayNightCycle|Time of day', 'Terrain3D|Landscape', 'WebSocketClient|Live connection',
    'FirebaseConnector|Firebase link', 'LeaderboardNode|High scores') },
];

/** Types that live on the 2D canvas. Everything else belongs to the 3D scene. */
const TYPES_2D = new Set([
  ...CATALOG.filter((c) => c.flat).flatMap((c) => c.nodes.map(([type]) => type)),
  'Camera2D', 'AudioStreamPlayer2D', 'AudioListener2D', 'VideoStreamPlayer', 'SubViewportContainer',
  'AIController2D', 'VirtualJoystick2D', 'TouchPadArea', 'SwipeDetector', 'ActionWheelUI', 'Spawner2D',
]);

/** Logic-only nodes: adding one does not switch the viewport. */
const NO_SPATIAL = new Set([
  'AnimationPlayer', 'AnimationTree', 'Tween', 'Timer', 'HTTPRequest', 'ResourcePreloader', 'SubViewport',
  'Window', 'AudioStreamPlayer', 'NPCBrain', 'DialogueNode', 'BehaviorTree', 'HealthComponent',
  'InventoryNode', 'QuestManager', 'ScoreTracker', 'StateMachine', 'WebSocketClient', 'FirebaseConnector',
  'LeaderboardNode',
]);

const LIGHTS_3D = new Set(['DirectionalLight3D', 'OmniLight3D', 'SpotLight3D', 'AmbientLight3D']);

/** Types with their own visuals. All others get a helper gizmo and type badge. */
const FULL_VISUALS = new Set([
  'Node3D', 'MeshInstance3D', 'Model3D', 'Camera3D', 'Terrain3D', 'Road3D', 'VehicleBody3D', 'Scatter3D', 'Foliage3D', 'Weather3D', 'Water3D', 'Sky3D', 'Sun3D', ...LIGHTS_3D,
  'Node2D', 'Sprite2D', 'AnimatedSprite2D', 'Label2D', 'TileMap2D', 'Camera2D',
]);

const CATEGORY_OF = new Map(CATALOG.flatMap((c) => c.nodes.map(([type]) => [type, c])));

/* ========================================================================
 * 1. SCHEMA
 * ===================================================================== */
const COMPONENTS = {
  physics: { points: [], body: 'none', shape: 'box', mass: 1, friction: 0.5, restitution: 0, isTrigger: false },
  material: { color: '#cccccc', texture: null, metalness: 0, roughness: 0.8, opacity: 1, emissive: '#000000' },
  audio: { clip: null, volume: 1, pitch: 1, speed: 1, autoplay: false, loop: false, spatial: false, bus: 'sfx', maxDistance: 40 },
  camera: { fov: 60, near: 0.1, far: 1000, current: true },
  light: { intensity: 1, range: 20, angle: 30, castShadow: true, allShadows: false },
  health: { max: 100, current: 100 },
  control: { label: '', action: 'Space', size: 80 },
  terrain: { size: 40, segments: 64, heights: [] },
  road: { points: [], width: 4, smoothness: 12, edges: 'curbs' },
  vehicle: { acceleration: 12, brake: 20, steer: 0.5, controls: true },
  scatter: {
    source: 'tree', model: null, model2: null, count: 200, area: 60, seed: 1, minHeight: -100, maxHeight: 100,
    maxSlope: 35, minSpacing: 2, scaleMin: 0.8, scaleMax: 1.3, randomRotationY: true, avoidRoads: true, margin: 1,
  },
  foliage: { wind: 0.25, model: null, color: '#6fae4e', radius: 30, count: 1500, seed: 1, avoidRoads: true },
  weather: { kind: 'rain', radius: 25, count: 1500 },
  script: { id: null },
  model: { asset: null, animation: '', primitive: 'none', rig: 'none', skeleton: null, boneMap: {} },
  water: { size: 12, color: '#2f8fd0', opacity: 0.72, waveHeight: 0.08, waveSpeed: 1, solid: false },
  sky: { top: '#3f7fd6', horizon: '#bfdcf5', coverage: 0.5, speed: 1, density: 0.85 },
  sun: {
    time: 12, auto: false, speed: 0.5, intensity: 2.5, color: '#fff4df', sunsetColor: '#ff7a30',
    moonColor: '#9db4ff', moonIntensity: 0.35, castShadow: true,
  },
  cut: { holes: [] },
  render: { castShadow: true, receiveShadow: true, detail: 1, wireframe: false },
};
const ENUMS = {
  'audio.bus': ['music', 'sfx', 'voice'],
  'physics.body': ['none', 'static', 'dynamic', 'kinematic', 'character', 'vehicle'],
  'model.primitive': ['none', 'box', 'sphere', 'capsule', 'cylinder', 'tree', 'human', 'quadruped', 'bird', 'fish'],
  'model.rig': ['none', 'human', 'quadruped', 'bird', 'fish'],
  'physics.shape': ['box', 'sphere', 'capsule', 'mesh', 'points'],
  'road.edges': ['none', 'curbs', 'barriers'],
  'scatter.source': ['tree', 'rock', 'house', 'grass', 'box'],
  'weather.kind': ['rain', 'snow'],
};
const UNIT_RANGE = new Set(['material.metalness', 'material.roughness', 'material.opacity', 'audio.volume', 'physics.restitution']);
const LIMITS = {
  'water.size': [1, 500], 'water.waveHeight': [0, 2], 'water.waveSpeed': [0, 5],
  'sky.coverage': [0, 1], 'sky.density': [0, 1], 'sky.speed': [0, 10],
  'sun.time': [0, 24], 'sun.speed': [0, 12], 'sun.intensity': [0, 20], 'sun.moonIntensity': [0, 10],
  'render.detail': [0.25, 3], 'foliage.wind': [0, 2], 'audio.maxDistance': [3, 1000],
  'audio.pitch': [0.25, 3], 'audio.speed': [0.25, 3], 'camera.fov': [10, 150], 'camera.near': [0.01, 100], 'camera.far': [1, 100000],
  'light.angle': [1, 89], 'control.size': [24, 400], 'terrain.size': [4, 1000], 'road.width': [0.5, 100],
  'road.smoothness': [2, 40], 'health.max': [1, 1e9],
  'vehicle.acceleration': [0, 100], 'vehicle.brake': [0, 100], 'vehicle.steer': [0, 1.2],
  'scatter.count': [0, 5000], 'scatter.area': [1, 2000], 'scatter.minHeight': [-1000, 1000],
  'scatter.maxHeight': [-1000, 1000], 'scatter.maxSlope': [0, 89], 'scatter.minSpacing': [0, 100],
  'scatter.scaleMin': [0.01, 100], 'scatter.scaleMax': [0.01, 100], 'foliage.radius': [2, 80],
  'foliage.count': [0, 8000], 'weather.radius': [2, 80], 'weather.count': [0, 6000],
};

const body = (mode, extra) => ({ physics: { body: mode, ...extra } });
const sprite = () => ({ material: { color: '#6c8cff' } });
const lamp = (color, intensity) => ({ material: { color }, light: { intensity } });
const audio = () => ({ audio: {} });

/** Default components. Catalog types not listed here start with none. */
const DEFAULTS = {
  MeshInstance3D: { material: {} }, Model3D: { model: {} },
  Sprite2D: sprite(), AnimatedSprite2D: sprite(),
  Label2D: { material: { color: '#dbe2ee' } }, TileMap2D: sprite(),
  StaticBody3D: body('static'), AnimatableBody3D: body('kinematic'), RigidBody3D: body('dynamic'),
  CharacterBody3D: body('kinematic', { shape: 'capsule', mass: 70 }), SoftBody3D: body('dynamic', { shape: 'mesh' }),
  VehicleBody3D: { ...body('dynamic', { mass: 800 }), vehicle: {} }, PhysicalBone3D: body('dynamic', { shape: 'capsule' }),
  Area3D: body('static', { isTrigger: true }), CollisionShape3D: body('none'),
  CollisionPolygon3D: body('none', { shape: 'mesh' }),
  StaticBody2D: body('static'), AnimatableBody2D: body('kinematic'), RigidBody2D: body('dynamic'),
  CharacterBody2D: body('kinematic'),
  Area2D: body('static', { isTrigger: true }), CollisionShape2D: body('none'),
  CollisionPolygon2D: body('none', { shape: 'mesh' }),
  DirectionalLight3D: lamp('#ffffff', 1.5), OmniLight3D: lamp('#ffe2b0', 20),
  SpotLight3D: lamp('#ffffff', 40), AmbientLight3D: lamp('#8090b0', 0.6),
  AudioStreamPlayer: audio(), AudioStreamPlayer2D: audio(), AudioStreamPlayer3D: audio(),
  Camera3D: { camera: {} },
  Terrain3D: { terrain: {}, material: { color: '#5d8a4a', roughness: 1 } },
  Road3D: { road: {}, material: { color: '#3a3f47' } },
  Water3D: { water: {} }, Sky3D: { sky: {} }, Sun3D: { sun: {} },
  Scatter3D: { scatter: {} }, Foliage3D: { foliage: {} }, Weather3D: { weather: {} },
  HealthComponent: { health: {} },
  VirtualJoystick: { control: { size: 130 } }, VirtualJoystick2D: { control: { size: 130 } },
  TouchScreenButton: { control: { label: 'Jump' } }, Button: { control: { label: 'Button' } },
  TextureButton: { control: { label: 'Button' } }, Label: { control: { label: 'Label' } },
};
const TYPES = Object.fromEntries([...CATEGORY_OF.keys()].map((type) => [type, DEFAULTS[type] ?? {}]));

const DEFAULT_POSES = {
  Camera3D: { position: { x: 0, y: 2, z: 6 } },
  DirectionalLight3D: { position: { x: 0, y: 4, z: 0 }, rotation: { x: -50, y: 30, z: 0 } },
  OmniLight3D: { position: { x: 0, y: 3, z: 0 } },
  SpotLight3D: { position: { x: 0, y: 4, z: 0 }, rotation: { x: -90, y: 0, z: 0 } },
};

const is2D = (type) => TYPES_2D.has(type);
const isLight = (type) => LIGHTS_3D.has(type);
const clone = (value) => structuredClone(value);
const round = (v) => Math.round(v * 1e4) / 1e4;
const stopped = () => Forge.state.playState === 'stopped';
const newId = () => `n${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

const defaultTransform = () => ({
  position: { x: 0, y: 0, z: 0 },
  rotation: { x: 0, y: 0, z: 0 },
  scale: { x: 1, y: 1, z: 1 },
});

/** Returns a clean value for a component prop, or undefined if invalid. */
function coerce(path, value) {
  const [group, key] = path.split('.');
  if (!Object.hasOwn(COMPONENTS, group) || !Object.hasOwn(COMPONENTS[group], key)) return undefined;
  const fallback = COMPONENTS[group][key];

  if (path === 'terrain.segments') return [32, 64, 128].includes(Number(value)) ? Number(value) : undefined;
  if (path === 'terrain.heights') {
    return Array.isArray(value) && value.length <= 129 * 129 && value.every(Number.isFinite) ? [...value] : undefined;
  }
  if (path === 'model.skeleton') {
    if (value === null) return null;
    const ok = openWorld.SKELETONS[value?.type] && Object.values(value.joints ?? {})
      .every((p) => Array.isArray(p) && p.length === 3 && p.every(Number.isFinite));
    return ok ? { type: value.type, bound: Boolean(value.bound), joints: structuredClone(value.joints) } : undefined;
  }
  if (path === 'model.boneMap') {
    return value && typeof value === 'object' && Object.values(value).every((v) => typeof v === 'string') ? { ...value } : undefined;
  }
  const vector = (v) => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite);
  if (path === 'physics.points') return Array.isArray(value) && value.length <= 32 && value.every(vector) ? value.map((p) => [...p]) : undefined;
  if (path === 'cut.holes') {
    const ok = (h) => ['box', 'cylinder', 'sphere', 'arch'].includes(h?.shape) && vector(h.position) && vector(h.size) && h.size.every((v) => v > 0);
    return Array.isArray(value) && value.length <= 24 && value.every(ok) ? structuredClone(value) : undefined;
  }
  if (path === 'road.points') {
    const valid = (p) => Array.isArray(p) && p.length === 3 && p.every(Number.isFinite);
    return Array.isArray(value) && value.length <= 200 && value.every(valid) ? value.map((p) => [...p]) : undefined;
  }
  if (ENUMS[path]) return ENUMS[path].includes(value) ? value : undefined;
  if (typeof fallback === 'string' && fallback.startsWith('#')) return /^#[0-9a-f]{6}$/i.test(value) ? value.toLowerCase() : undefined;
  if (typeof fallback === 'boolean') return typeof value === 'boolean' ? value : undefined;
  if (typeof fallback === 'number') {
    const n = value === '' || value === null ? NaN : Number(value);
    if (!Number.isFinite(n)) return undefined;
    const [low, high] = LIMITS[path] ?? [0, UNIT_RANGE.has(path) ? 1 : Infinity];
    return Math.min(Math.max(n, low), high);
  }
  if (value === null || value === '') return null;  // asset references
  return typeof value === 'string' ? value : undefined;
}

function makeComponent(type, data = {}) {
  const component = structuredClone(COMPONENTS[type]);
  for (const [key, value] of Object.entries(data ?? {})) {
    const clean = coerce(`${type}.${key}`, value);
    if (clean !== undefined) component[key] = clean;
  }
  return component;
}

function mergeTransform(base, patch = {}) {
  for (const group of Object.keys(base)) {
    for (const axis of AXES) {
      const v = patch?.[group]?.[axis];
      if (Number.isFinite(v)) base[group][axis] = v;
    }
  }
  return base;
}

/* ========================================================================
 * 2. STORE
 * ===================================================================== */
const nodes = new Map();
let roots = [];

const siblingsOf = (parentId) => (parentId === null ? roots : nodes.get(parentId).children);

/** Ids of a node and all descendants, parents first. */
function subtree(id, out = []) {
  out.push(id);
  nodes.get(id).children.forEach((child) => subtree(child, out));
  return out;
}

const orderedIds = () => roots.flatMap((id) => subtree(id));

function ancestors(id) {
  const chain = [];
  for (let p = nodes.get(id)?.parentId; p != null; p = nodes.get(p)?.parentId) chain.unshift(p);
  return chain;
}

function uniqueName(base, parentId) {
  const taken = new Set(siblingsOf(parentId).map((id) => nodes.get(id).name));
  if (!taken.has(base)) return base;
  const stem = base.replace(/\d+$/, '') || base;
  const digits = /(2D|3D)$/.test(stem) ? '_' : '';  // "Node3D_2", not "Node3D2"
  const root = /(2D|3D)$/.test(base) ? base : stem;
  let n = 2;
  while (taken.has(`${root}${digits}${n}`)) n++;
  return `${root}${digits}${n}`;
}

/* ========================================================================
 * 3. 3D VIEWS
 * ===================================================================== */
const rad = THREE.MathUtils.degToRad;
const deg = THREE.MathUtils.radToDeg;

/** Nearest ancestor that exists in the 3D scene. */
function parent3D(id) {
  return ancestors(id).reverse().find((a) => !is2D(nodes.get(a).type)) ?? null;
}

function visual(mesh, flags = {}) {
  Object.assign(mesh.userData, { forgeVisual: true }, flags);
  return mesh;
}

const marker = (geometry, color) => visual(
  new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ color, wireframe: true })),
  { editorOnly: true },
);

/** Triangles of the hull around custom collider points. */
function pointWireframe(points) {
  const corners = forge.hull(points).flatMap((face) => face.slice(2).flatMap((c, i) => [face[0], face[i + 1], c]));
  return new THREE.BufferGeometry().setFromPoints(corners.map((i) => new THREE.Vector3(...points[i])));
}

function colliderGeometry(shape) {
  if (shape === 'sphere') return new THREE.SphereGeometry(0.55, 16, 10);
  if (shape === 'capsule') return new THREE.CapsuleGeometry(0.4, 0.8, 4, 12);
  return new THREE.BoxGeometry(1.02, 1.02, 1.02);  // box and mesh
}

/** Which symbol stands for a node in the viewport (instead of a text label). */
function iconKind(type) {
  if (type.includes('Camera')) return 'camera';
  if (type.startsWith('DirectionalLight')) return 'sun';
  if (type.startsWith('SpotLight')) return 'spot';
  if (/^(Omni|Ambient|Point|Area)Light/.test(type)) return 'bulb';
  if (type.startsWith('Audio')) return 'speaker';
  return null;
}

/** Draws an icon centred on (0, 0), about 48 px across. */
function drawIcon(ctx, kind) {
  ctx.fillStyle = 'rgba(16, 20, 29, 0.85)';
  ctx.beginPath();
  ctx.arc(0, 0, 23, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = ctx.fillStyle = kind === 'camera' ? '#7cc4ff' : kind === 'speaker' ? '#8ee07a' : '#ffd166';
  ctx.lineWidth = 3;
  ctx.lineCap = ctx.lineJoin = 'round';
  ctx.beginPath();
  if (kind === 'camera') {
    ctx.rect(-13, -7, 17, 14);
    ctx.moveTo(6, 0); ctx.lineTo(14, -7); ctx.lineTo(14, 7); ctx.closePath();
  } else if (kind === 'sun') {
    ctx.arc(0, 0, 6, 0, Math.PI * 2);
    for (let i = 0; i < 8; i++) {
      const a = (i * Math.PI) / 4;
      ctx.moveTo(Math.cos(a) * 10, Math.sin(a) * 10);
      ctx.lineTo(Math.cos(a) * 15, Math.sin(a) * 15);
    }
  } else if (kind === 'bulb') {
    ctx.arc(0, -4, 9, Math.PI * 0.75, Math.PI * 2.25);
    ctx.lineTo(4, 9); ctx.lineTo(-4, 9); ctx.closePath();
    ctx.moveTo(-4, 14); ctx.lineTo(4, 14);
  } else if (kind === 'spot') {
    ctx.moveTo(-6, -13); ctx.lineTo(6, -13); ctx.lineTo(10, -3); ctx.lineTo(-10, -3); ctx.closePath();
    for (const x of [-9, 0, 9]) { ctx.moveTo(x * 0.6, 3); ctx.lineTo(x * 1.3, 13); }
  } else {
    ctx.moveTo(-13, -5); ctx.lineTo(-7, -5); ctx.lineTo(1, -12); ctx.lineTo(1, 12);
    ctx.lineTo(-7, 5); ctx.lineTo(-13, 5); ctx.closePath();
    ctx.moveTo(6, -6); ctx.quadraticCurveTo(11, 0, 6, 6);
    ctx.moveTo(10, -10); ctx.quadraticCurveTo(19, 0, 10, 10);
  }
  ctx.stroke();
}

function iconSprite(kind) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 96;
  const ctx = canvas.getContext('2d');
  ctx.translate(48, 48);
  ctx.scale(2, 2);
  drawIcon(ctx, kind);
  const map = new THREE.CanvasTexture(canvas);
  map.colorSpace = THREE.SRGBColorSpace;
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map, depthTest: false }));
  sprite.scale.set(0.55, 0.55, 1);
  return visual(sprite, { editorOnly: true, ownsMap: true });
}

/** Floating type label for nodes without their own geometry (editor only). */
function badge(label, color) {
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  const font = '600 28px system-ui';
  ctx.font = font;
  canvas.width = Math.ceil(ctx.measureText(label).width) + 28;
  canvas.height = 44;
  ctx.font = font;  // resizing a canvas resets its state
  ctx.fillStyle = 'rgba(16, 20, 29, 0.85)';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, 6, canvas.height);
  ctx.fillStyle = '#dbe2ee';
  ctx.textBaseline = 'middle';
  ctx.fillText(label, 16, canvas.height / 2);

  const map = new THREE.CanvasTexture(canvas);
  map.colorSpace = THREE.SRGBColorSpace;
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map, depthTest: false }));
  sprite.scale.set((0.24 * canvas.width) / canvas.height, 0.24, 1);
  sprite.position.y = 0.45;
  return visual(sprite, { editorOnly: true, ownsMap: true });
}

/** A category colour as a real value (canvas and three.js cannot read var()). */
function categoryColor(type) {
  const { color } = CATEGORY_OF.get(type);
  const name = /^var\((--[\w-]+)\)$/.exec(color)?.[1];
  return name ? getComputedStyle(document.documentElement).getPropertyValue(name).trim() || '#8d99ae' : color;
}

const SYSTEMS = ['scatter', 'foliage', 'weather', 'water', 'sky', 'sun'];
const chainOfNode = (node) => forge.chainOf(nodes, node);
const terrainColliders = () => forge.colliders(THREE, [...nodes.values()].filter((n) => n.components.terrain));

/** Builds a Scatter3D / Foliage3D / Weather3D group; models load asynchronously. */
function addSystem(node, object) {
  const holder = visual(new THREE.Group());
  holder.userData.pending = node.components;
  object.add(holder);
  buildSystem(node, holder).catch((err) => Forge.log(`${node.name}: ${err.message}`, 'error', 'world'));
}

async function buildSystem(node, holder) {
  const { scatter, foliage, weather } = node.components;
  const colliders = forge.colliders(THREE, [...nodes.values()]);
  const terrains = colliders.filter((c) => c.terrain && !c.water);
  const heightAt = (x, z) => forge.groundHeight(terrains, x, z);
  const [x, y, z] = forge.chainOf(nodes, node).length
    ? Object.values(new THREE.Vector3().copy(node.transform.position)) : [0, 0, 0];
  const origin = { x, y, z };
  const load = async (id) => {
    const model = id && await Forge.assets?.loadModel(id);
    return model ? openWorld.partsFromModel(model) : null;
  };
  let system;
  if (scatter) {
    const variants = (await Promise.all([load(scatter.model), load(scatter.model2)])).filter((p) => p?.length);
    if (!variants.length) variants.push(openWorld.primitive(THREE, scatter.source));
    const points = openWorld.scatterPoints(scatter, origin, colliders, heightAt);
    system = openWorld.createScatter(THREE, points, variants, origin);
  } else if (foliage) {
    const parts = (await load(foliage.model)) ?? openWorld.primitive(THREE, 'grass', foliage.color);
    system = openWorld.createFoliage(THREE, foliage, origin, colliders, heightAt, parts);
  } else if (weather) {
    system = openWorld.createWeather(THREE, weather, origin);
  } else {
    const { water, sky, sun } = node.components;
    system = water ? openWorld.createWater(THREE, water) : sky ? openWorld.createSky(THREE, sky) : openWorld.createSun(THREE, sun);
  }
  // The node may have been rebuilt while a model was loading
  if (holder.userData.disposed) { system.dispose(); return; }
  holder.add(system.group);
  holder.userData.system = system;
}

/** Scatter, foliage and roads follow the ground, so rebuild them when it changes. */
let groundTimer = null;
function groundChanged() {
  clearTimeout(groundTimer);
  groundTimer = setTimeout(() => {
    for (const node of nodes.values()) {
      const object = Forge.sceneObjects.get(node.id);
      if (!object || !(node.components.road || node.components.scatter || node.components.foliage)) continue;
      decorate(node, object);
      Forge.refreshOverlays();
      Forge.emit('node:built', { id: node.id, node: clone(node) });
    }
  }, 60);
}

function disposeVisuals(object) {
  for (const child of [...object.children]) {
    if (!child.userData.forgeVisual) continue;
    if (child.userData.pending) {
      child.userData.disposed = true;
      child.userData.system?.dispose();
    } else if (child.isGroup) {
      child.traverse((o) => { o.geometry?.dispose(); o.material?.dispose(); });
    }
    if (child.userData.ownsMap) child.material.map?.dispose();  // sprite geometry is shared
    else child.geometry?.dispose();
    child.material?.dispose?.();
    child.dispose?.();  // light shadow maps
    object.remove(child);
  }
}

/** (Re)creates the meshes, lights and helpers under a node's group. */
const RENDERABLE = (node) => !is2D(node.type) && !isLight(node.type)
  && Boolean(node.components.model || node.components.material || node.type === 'MeshInstance3D' || node.type === 'VehicleBody3D')
  && !node.components.scatter && !node.components.foliage && !node.components.weather && !node.components.road;

const forcedShadows = () => [...nodes.values()].some((n) => n.components.light?.allShadows && n.visible);

/** Applies shadow switches, detail level and wireframe to one object (or all). */
function applyRendering(id = null) {
  const force = forcedShadows();
  for (const node of nodes.values()) {
    if (id !== null && node.id !== id) continue;
    const object = Forge.sceneObjects.get(node.id);
    if (!object) continue;
    // Terrain is sculpted in place, so its geometry is never replaced
    const settings = node.components.terrain || node.components.road ? null : node.components.render;
    openWorld.applyRender(THREE, object, settings, force, node.components.cut?.holes ?? [],
      [node.transform.scale.x, node.transform.scale.y, node.transform.scale.z]);
    if (node.components.terrain || node.components.road) object.traverse((o) => { if (o.isMesh) o.castShadow = force; });
    if (node.components.light) object.children.forEach((c) => openWorld.applyShadowLight(c, node.components.light));
  }
}

function decorate(node, object) {
  disposeVisuals(object);
  object.userData.hero = !node.parentId && forge.BODY_TYPES.includes(node.type);
  if (RENDERABLE(node)) node.components.render ??= clone(COMPONENTS.render);
  const { type, components } = node;
  const color = components.material?.color ?? '#ffffff';

  if (iconKind(type)) object.add(iconSprite(iconKind(type)));
  const primitive = components.model?.primitive;
  const shaped = primitive && primitive !== 'none' && !components.model.asset;

  if (shaped) {
    const m = components.material ?? COMPONENTS.material;
    object.add(visual(openWorld.createShape(THREE, primitive, new THREE.MeshStandardMaterial({
      color: m.color, metalness: m.metalness, roughness: m.roughness,
      opacity: m.opacity, transparent: m.opacity < 1, emissive: m.emissive,
    }))));
  } else if (type === 'VehicleBody3D' || components.physics?.body === 'vehicle') {
    object.add(visual(openWorld.createCar(THREE, components.material?.color)));
  } else if (SYSTEMS.some((key) => components[key])) {
    addSystem(node, object);
  } else if (type === 'MeshInstance3D') {
    const m = components.material ?? COMPONENTS.material;
    const mesh = visual(new THREE.Mesh(
      new THREE.BoxGeometry(1, 1, 1),
      new THREE.MeshStandardMaterial({
        color: m.color, metalness: m.metalness, roughness: m.roughness,
        opacity: m.opacity, transparent: m.opacity < 1, emissive: m.emissive,
      }),
    ), { textured: true });
    mesh.castShadow = mesh.receiveShadow = true;
    object.add(mesh);
  } else if (type === 'Terrain3D') {
    const m = components.material ?? COMPONENTS.material;
    const mesh = visual(new THREE.Mesh(
      forge.terrainGeometry(THREE, components.terrain),
      new THREE.MeshStandardMaterial({
        color: m.color, metalness: m.metalness, roughness: m.roughness, emissive: m.emissive,
      }),
    ), { isTerrain: true, textured: true });
    mesh.receiveShadow = true;
    mesh.material.side = THREE.DoubleSide;  // no see-through slopes from any angle
    object.add(mesh);
  } else if (type === 'Road3D') {
    const m = components.material ?? COMPONENTS.material;
    const surface = new THREE.MeshStandardMaterial({
      color: m.color, metalness: m.metalness, roughness: m.roughness, emissive: m.emissive,
    });
    forge.roadMeshes(THREE, components.road, surface, terrainColliders(), chainOfNode(node))
      .forEach((mesh, i) => object.add(visual(mesh, { textured: i === 0 })));
    for (const p of components.road.points) {
      const dot = marker(new THREE.SphereGeometry(0.25, 8, 6), 0xffd166);
      dot.position.set(p[0], p[1], p[2]);
      object.add(dot);
    }
    if (components.road.points.length < 2) object.add(marker(new THREE.OctahedronGeometry(0.2), 0xffd166));
  } else if (type === 'Model3D') {
    // Placeholder until assets.js attaches a model on node:built
    object.add(visual(new THREE.Mesh(
      new THREE.IcosahedronGeometry(0.6),
      new THREE.MeshBasicMaterial({ color: 0x8d99ae, wireframe: true }),
    )));
  } else if (type === 'Camera3D') {
    const lens = components.camera ?? COMPONENTS.camera;
    object.add(visual(new THREE.PerspectiveCamera(lens.fov, 16 / 9, lens.near, lens.far)));
    const cone = marker(new THREE.ConeGeometry(0.4, 0.6, 4), 0xb48cff);
    cone.rotation.x = Math.PI / 2;  // wide end faces -Z, the view direction
    object.add(cone);
  } else if (isLight(type)) {
    const { intensity, range, angle } = components.light ?? COMPONENTS.light;
    let lamp;
    if (type === 'DirectionalLight3D') lamp = new THREE.DirectionalLight(color, intensity);
    else if (type === 'OmniLight3D') lamp = new THREE.PointLight(color, intensity, range);
    else if (type === 'SpotLight3D') lamp = new THREE.SpotLight(color, intensity, range, rad(angle), 0.3);
    else lamp = new THREE.AmbientLight(color, intensity);
    openWorld.applyShadowLight(lamp, components.light);
    object.add(visual(lamp));
    if (type === 'SpotLight3D') object.add(visual(openWorld.spotBeam(THREE, color, range, angle)));
    if (lamp.target) {  // aim along the node's -Z so rotating the node aims the light
      lamp.position.set(0, 0, 0);
      lamp.target.position.set(0, 0, -1);
      object.add(visual(lamp.target));
    }
    object.add(marker(new THREE.SphereGeometry(0.2, 8, 6), color));
  } else if (!FULL_VISUALS.has(type) && !iconKind(type)) {
    if (!components.physics) object.add(marker(new THREE.OctahedronGeometry(0.2), categoryColor(type)));
    object.add(badge(type, categoryColor(type)));
  } else if (!components.physics) {
    object.add(marker(new THREE.OctahedronGeometry(0.2), 0x8d99ae));  // empties stay clickable
  }

  if (components.physics) {
    object.add(visual(new THREE.Mesh(
      components.physics.shape === 'points' && components.physics.points.length >= 4
        ? pointWireframe(components.physics.points) : colliderGeometry(components.physics.shape),
      new THREE.MeshBasicMaterial({ color: 0x4fd1e0, wireframe: true }),
    ), { isCollider: true }));
  }
}

function apply3D(node, object) {
  const { position: p, rotation: r, scale: s } = node.transform;
  object.position.set(p.x, p.y, p.z);
  object.rotation.set(rad(r.x), rad(r.y), rad(r.z));
  object.scale.set(s.x, s.y, s.z);
  object.visible = node.visible;
  object.name = node.name;
}

/* ========================================================================
 * 4. 2D VIEWS (records hold world space; node data is relative to the parent)
 * ===================================================================== */
const IDENTITY_2D = { x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1 };

function compose2D(parent, t) {
  const a = rad(parent.rotation);
  const x = t.position.x * parent.scaleX;
  const y = t.position.y * parent.scaleY;
  return {
    x: parent.x + x * Math.cos(a) - y * Math.sin(a),
    y: parent.y + x * Math.sin(a) + y * Math.cos(a),
    rotation: parent.rotation + t.rotation.z,
    scaleX: parent.scaleX * t.scale.x,
    scaleY: parent.scaleY * t.scale.y,
  };
}

/** Combined transform of a node's 2D ancestors. */
function parentWorld2D(id) {
  return ancestors(id)
    .filter((a) => is2D(nodes.get(a).type))
    .reduce((world, a) => compose2D(world, nodes.get(a).transform), IDENTITY_2D);
}

/** World values -> a local transform (keeps the unused 3D axes of `base`). */
function toLocal2D(parent, world, base) {
  const a = -rad(parent.rotation);
  const dx = world.x - parent.x;
  const dy = world.y - parent.y;
  const t = clone(base);
  t.position.x = round((dx * Math.cos(a) - dy * Math.sin(a)) / (parent.scaleX || 1));
  t.position.y = round((dx * Math.sin(a) + dy * Math.cos(a)) / (parent.scaleY || 1));
  t.rotation.z = round(world.rotation - parent.rotation);
  t.scale.x = round(world.scaleX / (parent.scaleX || 1));
  t.scale.y = round(world.scaleY / (parent.scaleY || 1));
  return t;
}

const isShown = (id) => [...ancestors(id), id].every((n) => nodes.get(n).visible);

/** `this` is the 2D record (engine.js calls record.draw(ctx)). */
const DRAWERS = {
  sprite(ctx) {
    const { width: w, height: h } = this;
    ctx.globalAlpha = this.opacity;
    if (this.image?.complete && this.image.naturalWidth) {
      ctx.drawImage(this.image, -w / 2, -h / 2, w, h);
    } else {
      ctx.fillStyle = this.color;
      ctx.fillRect(-w / 2, -h / 2, w, h);
    }
  },
  label(ctx) {
    ctx.globalAlpha = this.opacity;
    ctx.fillStyle = this.color;
    ctx.font = '24px system-ui';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(this.name, 0, 0);
  },
  tilemap(ctx) {
    const { width: w, height: h } = this;
    ctx.globalAlpha = this.opacity;
    ctx.fillStyle = this.color;
    for (let i = 0; i < 4; i++) {
      for (let j = 0; j < 4; j++) ctx.fillRect(-w / 2 + (i * w) / 4 + 1, -h / 2 + (j * h) / 4 + 1, w / 4 - 2, h / 4 - 2);
    }
  },
  badge(ctx) {  // editor-only type label
    if (!stopped()) return;
    if (iconKind(this.badgeText)) { drawIcon(ctx, iconKind(this.badgeText)); return; }
    const { width: w, height: h } = this;
    ctx.fillStyle = 'rgba(16, 20, 29, 0.85)';
    ctx.fillRect(-w / 2, -h / 2, w, h);
    ctx.fillStyle = this.badgeColor;
    ctx.fillRect(-w / 2, -h / 2, 4, h);
    ctx.fillStyle = '#dbe2ee';
    ctx.font = '12px system-ui';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(this.badgeText, 2, 0);
  },
  marker(ctx) {  // editor-only cross for nodes with nothing to render
    if (!stopped()) return;
    ctx.strokeStyle = '#8d99ae';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(-10, 0); ctx.lineTo(10, 0);
    ctx.moveTo(0, -10); ctx.lineTo(0, 10);
    ctx.stroke();
  },
};

function sync2D(id) {
  const node = nodes.get(id);
  const record = Forge.nodes2D.get(id) ?? {};
  const { type, components } = node;
  const physics = components.physics;
  const isBadge = !FULL_VISUALS.has(type) || type === 'Camera2D';
  const size = type === 'Label2D' ? [120, 32] : type === 'TileMap2D' ? [128, 128]
    : iconKind(type) ? [48, 48] : isBadge ? [type.length * 7 + 20, 24] : [64, 64];

  Object.assign(record, compose2D(parentWorld2D(id), node.transform), {
    name: node.name,
    visible: isShown(id),
    zIndex: node.transform.position.z,
    width: size[0],
    height: size[1],
    badgeText: type,
    badgeColor: isBadge ? categoryColor(type) : null,
    color: components.material?.color ?? '#8d99ae',
    opacity: components.material?.opacity ?? 1,
    draw: isBadge ? DRAWERS.badge
      : type.includes('Sprite') ? DRAWERS.sprite
      : type === 'Label2D' ? DRAWERS.label
        : type === 'TileMap2D' ? DRAWERS.tilemap : DRAWERS.marker,
    collider: physics ? { shape: physics.shape === 'sphere' ? 'circle' : 'box', width: 64, height: 64, radius: 32 } : undefined,
  });
  Forge.nodes2D.set(id, record);
}

/* ---------- Build / destroy / refresh ---------- */
function build(id) {
  const node = nodes.get(id);
  if (is2D(node.type)) {
    sync2D(id);
  } else {
    const object = new THREE.Group();
    apply3D(node, object);
    decorate(node, object);
    Forge.addObject(id, object, parent3D(id));
    // Without WebGL there is no scene; register anyway so the node stays selectable
    if (!Forge.sceneObjects.has(id)) {
      object.userData.forgeId = id;
      Forge.sceneObjects.get(parent3D(id))?.add(object);
      Forge.sceneObjects.set(id, object);
    }
  }
  if (node.components.terrain || node.components.road) groundChanged();
  Forge.emit('node:built', { id, node: clone(node) });
}

function destroy(ids) {
  if (ids.includes(Forge.state.selectedId)) Forge.select(null);
  for (const id of [...ids].reverse()) {
    const object = Forge.sceneObjects.get(id);
    if (object) {
      disposeVisuals(object);
      Forge.removeObject(id);
    }
    Forge.nodes2D.delete(id);
  }
}

/** Pushes node data into the existing view. */
function refresh(id, prop = '') {
  const node = nodes.get(id);
  if (is2D(node.type)) {
    subtree(id).filter((n) => is2D(nodes.get(n).type)).forEach(sync2D);
  } else {
    const object = Forge.sceneObjects.get(id);
    if (!object) return;
    apply3D(node, object);
    if (node.components.terrain || node.components.road) groundChanged();
    if (/^(material|physics|components|camera|light|terrain|road|scatter|foliage|weather|water|sky|sun|model|transform)/.test(prop)
      && (!prop.startsWith('transform') || node.components.scatter || node.components.foliage || node.components.road)) {
      decorate(node, object);
      Forge.refreshOverlays();
      Forge.emit('node:built', { id, node: clone(node) });
    }
    // 2D descendants don't inherit from 3D parents, but visibility carries over
    subtree(id).filter((n) => is2D(nodes.get(n).type)).forEach(sync2D);
  }
}

/* ========================================================================
 * 5. UNDO / REDO
 * ===================================================================== */
const undoStack = [];
const redoStack = [];

function updateHistoryButtons() {
  Forge.history.setAvailability(undoStack.length > 0, redoStack.length > 0);
}

/** Commands are recorded after the change has already been made. */
function record(command) {
  undoStack.push(command);
  if (undoStack.length > HISTORY_LIMIT) undoStack.shift();
  redoStack.length = 0;
  updateHistoryButtons();
  Forge.setDirty();
}

function step(from, to, method) {
  if (!stopped()) return;
  commitPending();
  const command = from.pop();
  if (!command) return;
  command[method]();
  to.push(command);
  queueMicrotask(decorateInspector);
  updateHistoryButtons();
  Forge.setDirty();
  populateInspector();
}

/* ========================================================================
 * 6. OPERATIONS
 * ===================================================================== */
function changed() {
  renderTree();
  Forge.emit('nodes:change');
}

/** Inserts a snapshot (node copies, parents first). The first entry is its root. */
function insert(snapshot, index) {
  const copies = clone(snapshot);
  copies.forEach((n) => nodes.set(n.id, n));
  const top = copies[0];
  const siblings = siblingsOf(top.parentId);
  siblings.splice(index ?? siblings.length, 0, top.id);
  copies.forEach((n) => build(n.id));
  changed();
}

/** Removes a subtree and returns what is needed to put it back. */
function extract(id) {
  const ids = subtree(id);
  const snapshot = ids.map((n) => clone(nodes.get(n)));
  const siblings = siblingsOf(nodes.get(id).parentId);
  const index = siblings.indexOf(id);
  destroy(ids);
  siblings.splice(index, 1);
  ids.forEach((n) => nodes.delete(n));
  changed();
  ids.forEach((n) => Forge.emit('node:removed', { id: n }));
  return { snapshot, index };
}

function create(type, options = {}) {
  if (!stopped() || !Object.hasOwn(TYPES, type)) return null;
  const parentId = options.parentId ?? null;
  if (parentId !== null && !nodes.has(parentId)) return null;

  const components = {};
  for (const [name, data] of Object.entries(TYPES[type])) components[name] = makeComponent(name, data);
  for (const [name, data] of Object.entries(options.components ?? {})) {
    if (Object.hasOwn(COMPONENTS, name)) components[name] = makeComponent(name, { ...components[name], ...data });
  }

  const node = {
    id: newId(),
    name: uniqueName(String(options.name || type).slice(0, 80), parentId),
    type,
    parentId,
    children: [],
    visible: true,
    expanded: true,
    transform: mergeTransform(mergeTransform(defaultTransform(), DEFAULT_POSES[type]), options.transform),
    components,
  };

  if (parentId !== null) nodes.get(parentId).expanded = true;
  insert([node]);
  const index = siblingsOf(parentId).indexOf(node.id);
  const snapshot = [clone(node)];
  record({ undo: () => extract(node.id), redo: () => insert(snapshot, index) });
  if (options.select) Forge.select(node.id);
  return node.id;
}

function remove(id) {
  if (!stopped() || !nodes.has(id)) return false;
  commitPending();
  const { snapshot, index } = extract(id);
  record({ undo: () => { insert(snapshot, index); Forge.select(id); }, redo: () => extract(id) });
  return true;
}

function duplicate(id) {
  if (!stopped() || !nodes.has(id)) return null;
  commitPending();
  const source = subtree(id).map((n) => clone(nodes.get(n)));
  const map = new Map(source.map((n) => [n.id, newId()]));
  const parentId = nodes.get(id).parentId;
  const copies = source.map((n, i) => ({
    ...n,
    id: map.get(n.id),
    parentId: i === 0 ? parentId : map.get(n.parentId),
    children: n.children.map((c) => map.get(c)),
  }));
  copies[0].name = uniqueName(copies[0].name, parentId);
  const index = siblingsOf(parentId).indexOf(id) + 1;
  const newRoot = copies[0].id;
  insert(copies, index);
  record({ undo: () => extract(newRoot), redo: () => insert(copies, index) });
  Forge.select(newRoot);
  return newRoot;
}

/** Writes one value and updates the views. Paths are validated by callers. */
function write(id, path, value) {
  const node = nodes.get(id);
  if (!node) return;
  const keys = path.split('.');
  if (keys[0] === 'name' || keys[0] === 'visible') {
    node[keys[0]] = value;
  } else if (keys[0] === 'transform') {
    if (keys.length === 1) node.transform = clone(value);
    else node.transform[keys[1]][keys[2]] = value;
  } else {
    node.components[keys[0]][keys[1]] = value;
  }
  refresh(id, path);
  if (path === 'name') {
    if (Forge.state.selectedId === id) Forge.select(id);  // refresh the status bar
    changed();
  } else if (path === 'visible') {
    changed();
  }
  Forge.emit('node:updated', { id, prop: path });
}

function read(id, path) {
  const node = nodes.get(id);
  const keys = path.split('.');
  let value = keys[0] === 'name' || keys[0] === 'visible' || keys[0] === 'transform' ? node : node.components;
  for (const key of keys) value = value?.[key];
  return value !== null && typeof value === 'object' ? clone(value) : value;
}

function recordChange(id, path, before, after) {
  if (JSON.stringify(before) === JSON.stringify(after)) return;
  record({ undo: () => write(id, path, before), redo: () => write(id, path, after) });
}

/** Validates a prop path/value pair. Returns undefined when not allowed. */
function validate(node, path, value) {
  if (path === 'name') return String(value).trim().slice(0, 80) || undefined;
  if (path === 'visible') return typeof value === 'boolean' ? value : undefined;
  if (/^transform\.(position|rotation|scale)\.[xyz]$/.test(path)) {
    const n = value === '' || value === null ? NaN : Number(value);
    return Number.isFinite(n) ? n : undefined;
  }
  const [group, key, extra] = path.split('.');
  if (extra !== undefined || !Object.hasOwn(node.components, group) || !key) return undefined;
  return coerce(`${group}.${key}`, value);
}

function setProp(id, path, value) {
  const node = nodes.get(id);
  if (!stopped() || !node) return false;
  const clean = validate(node, path, value);
  if (clean === undefined) return false;
  const before = read(id, path);
  write(id, path, clean);
  recordChange(id, path, before, clean);
  if (Forge.state.selectedId === id) populateInspector();
  return true;
}

const rename = (id, name) => setProp(id, 'name', name);

function addComponent(id, type) {
  const node = nodes.get(id);
  if (!stopped() || !node || !Object.hasOwn(COMPONENTS, type) || node.components[type]) return false;
  const data = makeComponent(type);
  const attach = () => { nodes.get(id).components[type] = clone(data); refresh(id, 'components'); };
  const detach = () => { delete nodes.get(id).components[type]; refresh(id, 'components'); };
  attach();
  record({ undo: detach, redo: attach });
  populateInspector();
  Forge.emit('node:updated', { id, prop: `components.${type}` });
  return true;
}

/* ---------- Reparenting (keeps the node where it is on screen) ---------- */
function localAfterMove(id, newParent) {
  const node = nodes.get(id);
  if (is2D(node.type)) {
    const world = compose2D(parentWorld2D(id), node.transform);
    const chain = newParent === null ? [] : [...ancestors(newParent), newParent];
    const target = chain
      .filter((a) => is2D(nodes.get(a).type))
      .reduce((w, a) => compose2D(w, nodes.get(a).transform), IDENTITY_2D);
    return toLocal2D(target, world, node.transform);
  }
  const object = Forge.sceneObjects.get(id);
  const chain = newParent === null ? [] : [newParent, ...ancestors(newParent).reverse()];
  const holder = Forge.sceneObjects.get(chain.find((a) => !is2D(nodes.get(a).type)));
  object.updateWorldMatrix(true, false);
  holder?.updateWorldMatrix(true, false);
  const matrix = new THREE.Matrix4();
  if (holder) matrix.copy(holder.matrixWorld).invert();
  matrix.multiply(object.matrixWorld);

  const p = new THREE.Vector3();
  const q = new THREE.Quaternion();
  const s = new THREE.Vector3();
  matrix.decompose(p, q, s);
  const e = new THREE.Euler().setFromQuaternion(q);
  return {
    position: { x: round(p.x), y: round(p.y), z: round(p.z) },
    rotation: { x: round(deg(e.x)), y: round(deg(e.y)), z: round(deg(e.z)) },
    scale: { x: round(s.x), y: round(s.y), z: round(s.z) },
  };
}

function move(id, parentId, index, transform) {
  const node = nodes.get(id);
  const ids = subtree(id);
  const selected = Forge.state.selectedId;
  destroy(ids);
  const old = siblingsOf(node.parentId);
  old.splice(old.indexOf(id), 1);
  node.parentId = parentId;
  node.transform = clone(transform);
  const target = siblingsOf(parentId);
  target.splice(index ?? target.length, 0, id);
  if (parentId !== null) nodes.get(parentId).expanded = true;
  ids.forEach(build);
  changed();
  Forge.select(selected);
}

function reparent(id, parentId = null) {
  const node = nodes.get(id);
  if (!stopped() || !node || node.parentId === parentId) return false;
  if (parentId !== null && (!nodes.has(parentId) || subtree(id).includes(parentId))) return false;
  commitPending();
  const from = { parentId: node.parentId, index: siblingsOf(node.parentId).indexOf(id), transform: clone(node.transform) };
  const to = localAfterMove(id, parentId);
  node.name = uniqueName(node.name, parentId);
  move(id, parentId, undefined, to);
  record({
    undo: () => move(id, from.parentId, from.index, from.transform),
    redo: () => move(id, parentId, undefined, to),
  });
  return true;
}

/* ---------- Serialization ---------- */
function serialize() {
  commitPending();
  return { version: 1, nodes: orderedIds().map((id) => clone(nodes.get(id))) };
}

function clear() {
  if (!stopped()) return false;
  pending = null;
  const ids = orderedIds();
  destroy(ids);
  nodes.clear();
  roots = [];
  undoStack.length = redoStack.length = 0;
  updateHistoryButtons();
  changed();
  ids.forEach((id) => Forge.emit('node:removed', { id }));
  return true;
}

/** Loads serialize() output. The current scene is untouched if the data is invalid. */
function deserialize(data) {
  if (!stopped() || data?.version !== 1 || !Array.isArray(data.nodes)) return false;
  const incoming = new Map();
  const top = [];

  for (const raw of data.nodes) {
    if (!raw || typeof raw.id !== 'string' || incoming.has(raw.id) || !Object.hasOwn(TYPES, raw.type)) return false;
    const components = {};
    for (const [name, value] of Object.entries(raw.components ?? {})) {
      if (Object.hasOwn(COMPONENTS, name)) components[name] = makeComponent(name, value);
    }
    for (const [name, value] of Object.entries(TYPES[raw.type])) components[name] ??= makeComponent(name, value);
    incoming.set(raw.id, {
      id: raw.id,
      name: String(raw.name || raw.type).slice(0, 80),
      type: raw.type,
      parentId: raw.parentId ?? null,
      children: [],
      visible: raw.visible !== false,
      expanded: raw.expanded !== false,
      transform: mergeTransform(defaultTransform(), raw.transform),
      components,
    });
  }
  for (const node of incoming.values()) {
    if (node.parentId === null) top.push(node.id);
    else if (incoming.has(node.parentId)) incoming.get(node.parentId).children.push(node.id);
    else return false;
  }
  // Nodes in a parent cycle are unreachable from the top level
  const reach = (id) => 1 + incoming.get(id).children.reduce((sum, c) => sum + reach(c), 0);
  if (top.reduce((sum, id) => sum + reach(id), 0) !== incoming.size) return false;

  clear();
  incoming.forEach((node, id) => nodes.set(id, node));
  roots = top;
  orderedIds().forEach(build);
  changed();
  Forge.setDirty(false);
  return true;
}

/* ========================================================================
 * 7. SCENE TREE
 * ===================================================================== */
const itemFor = (id) => (id === null ? null : $(`li[data-node-id="${CSS.escape(id)}"]`, dom.tree));

function renderTree() {
  const template = $('#tpl-tree-node');
  const hadFocus = dom.tree.contains(document.activeElement);
  const selected = Forge.state.selectedId;
  const query = dom.search.value.trim().toLowerCase();

  const make = (id) => {
    const node = nodes.get(id);
    const li = template.content.firstElementChild.cloneNode(true);
    li.dataset.nodeId = id;
    li.dataset.nodeType = node.type;
    li.dataset.nodeDim = is2D(node.type) ? '2d' : '3d';
    li.setAttribute('aria-selected', String(id === selected));
    $('.tree-label', li).textContent = node.name;
    li.title = `${node.name} (${node.type})`;
    $('.tree-visibility', li).setAttribute('aria-pressed', String(node.visible));

    const group = $('ul', li);
    let childMatch = false;
    for (const child of node.children) {
      const item = make(child);
      childMatch ||= !item.hidden;
      group.append(item);
    }
    // While searching, show matches and their ancestors, all expanded
    li.hidden = query !== '' && !childMatch
      && !`${node.name} ${node.type}`.toLowerCase().includes(query);
    li.setAttribute('aria-expanded', String(query ? true : node.expanded));
    return li;
  };

  dom.tree.replaceChildren(...roots.map(make));
  const focusable = itemFor(selected) ?? dom.tree.firstElementChild;
  if (focusable) focusable.tabIndex = 0;
  if (hadFocus) focusable?.focus({ preventScroll: true });

  $('#status-nodes').textContent = nodes.size;
  renderBreadcrumbs();
  updateButtons();
}

function renderSelection() {
  const id = Forge.state.selectedId;
  if (nodes.has(id)) {
    let opened = false;
    for (const a of ancestors(id)) {
      opened ||= !nodes.get(a).expanded;
      nodes.get(a).expanded = true;
    }
    if (opened) renderTree();
  }
  $$('li[data-node-id]', dom.tree).forEach((li) => {
    const active = li.dataset.nodeId === id;
    li.setAttribute('aria-selected', String(active));
    li.tabIndex = active ? 0 : -1;
  });
  if (!itemFor(id) && dom.tree.firstElementChild) dom.tree.firstElementChild.tabIndex = 0;
  itemFor(id)?.firstElementChild.scrollIntoView({ block: 'nearest' });
  renderBreadcrumbs();
  updateButtons();
}

function renderBreadcrumbs() {
  const id = Forge.state.selectedId;
  if (!nodes.has(id)) {
    const li = document.createElement('li');
    li.textContent = 'No selection';
    li.setAttribute('aria-current', 'location');
    dom.crumbs.replaceChildren(li);
    return;
  }
  dom.crumbs.replaceChildren(...[...ancestors(id), id].map((n) => {
    const li = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = nodes.get(n).name;
    button.dataset.nodeId = n;
    if (n === id) button.setAttribute('aria-current', 'location');
    li.append(button);
    return li;
  }));
}

function updateButtons() {
  const disabled = !stopped() || !nodes.has(Forge.state.selectedId);
  $$('[data-action="node.duplicate"], [data-action="node.delete"], [data-action="node.rename"]')
    .forEach((b) => { b.disabled = disabled; });
  $$('[data-target="modal-add-node"]').forEach((b) => { b.disabled = !stopped(); });
}

function startRename(id) {
  if (!stopped()) return;
  const li = itemFor(id);
  const label = li && $(':scope > .tree-row > .tree-label', li);
  if (!label) return;
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'tree-label';
  input.value = nodes.get(id).name;
  input.setAttribute('aria-label', 'Object name');
  li.draggable = false;
  label.replaceWith(input);
  input.focus();
  input.select();

  let done = false;
  const finish = (save) => {
    if (done) return;
    done = true;
    if (save) rename(id, input.value);
    renderTree();
    itemFor(id)?.focus();
  };
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') finish(true);
    if (e.key === 'Escape') finish(false);
  });
  input.addEventListener('blur', () => finish(true));
}

function toggleExpand(id, expanded = !nodes.get(id).expanded) {
  nodes.get(id).expanded = expanded;
  itemFor(id)?.setAttribute('aria-expanded', String(expanded));
}

function initTree() {
  dom.tree.addEventListener('click', (e) => {
    const li = e.target.closest('li[data-node-id]');
    if (li && !e.target.closest('[data-action], input')) {
      Forge.select(li.dataset.nodeId);
      itemFor(li.dataset.nodeId)?.focus();
    }
  });
  dom.tree.addEventListener('dblclick', (e) => {
    const label = e.target.closest('.tree-label');
    if (label) startRename(label.closest('li').dataset.nodeId);
  });

  dom.tree.addEventListener('keydown', (e) => {
    const li = e.target.closest('li[data-node-id]');
    if (!li || e.target !== li) return;
    const id = li.dataset.nodeId;
    const visible = $$('li[data-node-id]', dom.tree).filter((el) => el.offsetParent);
    const at = visible.indexOf(li);
    const go = (el) => {
      if (!el) return;
      Forge.select(el.dataset.nodeId);
      itemFor(el.dataset.nodeId).focus();
    };
    const keys = {
      ArrowUp: () => go(visible[at - 1]),
      ArrowDown: () => go(visible[at + 1]),
      ArrowRight: () => toggleExpand(id, true),
      ArrowLeft: () => (nodes.get(id).expanded && nodes.get(id).children.length
        ? toggleExpand(id, false)
        : go(itemFor(nodes.get(id).parentId))),
      Enter: () => Forge.select(id),
      F2: () => startRename(id),
    };
    if (keys[e.key] && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      keys[e.key]();
    }
  });

  dom.search.addEventListener('input', renderTree);
  $('#breadcrumbs').addEventListener('click', (e) => {
    const button = e.target.closest('button[data-node-id]');
    if (button) Forge.select(button.dataset.nodeId);
  });

  /* Context menu */
  dom.tree.addEventListener('contextmenu', (e) => {
    const li = e.target.closest('li[data-node-id]');
    if (!li || e.target.closest('input')) return;
    e.preventDefault();
    Forge.select(li.dataset.nodeId);
    updateButtons();
    dom.menu.hidden = false;
    const { width, height } = dom.menu.getBoundingClientRect();
    dom.menu.style.setProperty('--x', `${Math.min(e.clientX, window.innerWidth - width - 4)}px`);
    dom.menu.style.setProperty('--y', `${Math.min(e.clientY, window.innerHeight - height - 4)}px`);
    $('button:not(:disabled)', dom.menu)?.focus();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') dom.menu.hidden = true;
  });
  window.addEventListener('blur', () => { dom.menu.hidden = true; });

  /* Drag and drop reparenting */
  let dragged = null;
  const clearHighlight = () => $$('.drop-target', dom.tree).forEach((el) => el.classList.remove('drop-target'));
  const canDrop = (target) => dragged !== null && stopped()
    && (target === null || !subtree(dragged).includes(target))
    && nodes.get(dragged).parentId !== target;
  const targetOf = (e) => e.target.closest('li[data-node-id]')?.dataset.nodeId ?? null;

  dom.tree.addEventListener('dragstart', (e) => {
    const li = e.target.closest('li[data-node-id]');
    if (!li || !stopped()) { e.preventDefault(); return; }
    dragged = li.dataset.nodeId;
    e.dataTransfer.setData(DRAG_TYPE, dragged);
    e.dataTransfer.effectAllowed = 'move';
  });
  dom.treeBody.addEventListener('dragover', (e) => {
    if (!e.dataTransfer.types.includes(DRAG_TYPE)) return;
    clearHighlight();
    const target = targetOf(e);
    if (!canDrop(target)) return;
    e.preventDefault();
    itemFor(target)?.classList.add('drop-target');
  });
  dom.treeBody.addEventListener('dragleave', (e) => {
    if (!dom.treeBody.contains(e.relatedTarget)) clearHighlight();
  });
  dom.treeBody.addEventListener('drop', (e) => {
    if (!e.dataTransfer.types.includes(DRAG_TYPE)) return;
    e.preventDefault();
    clearHighlight();
    const target = targetOf(e);
    if (canDrop(target)) reparent(dragged, target);
    dragged = null;
  });
  dom.tree.addEventListener('dragend', () => { dragged = null; clearHighlight(); });
}

/* ========================================================================
 * 8. INSPECTOR
 * ===================================================================== */
let pending = null;  // a field edit in progress: { id, path, before }

function commitPending() {
  if (!pending) return;
  const { id, path, before } = pending;
  pending = null;
  if (nodes.has(id)) recordChange(id, path, before, read(id, path));
}

function setField(field, value) {
  if (field.type === 'checkbox') {
    field.checked = Boolean(value);
    return;
  }
  const text = value === null || value === undefined ? '' : String(value);
  // Keep asset references that no module has listed as an option yet
  if (field.tagName === 'SELECT' && ![...field.options].some((o) => o.value === text)) {
    field.add(new Option(text, text));
  }
  field.value = text;
}

/** @param {boolean} keepFocused  don't overwrite the field being typed in */
function populateInspector(keepFocused = false) {
  const node = nodes.get(Forge.state.selectedId);
  dom.form.hidden = !node;
  $('#inspector-empty').hidden = Boolean(node);
  if (!node) return;

  $('#inspector-type').textContent = node.type;
  $$('[data-component]', dom.form).forEach((section) => {
    const name = section.dataset.component;
    section.hidden = name !== 'transform' && !node.components[name];
  });

  for (const field of $$('[data-prop]', dom.form)) {
    const path = field.dataset.prop;
    const group = path.split('.')[0];
    if (!['name', 'visible', 'transform'].includes(group) && !node.components[group]) continue;
    if (keepFocused && field === document.activeElement) continue;
    setField(field, read(node.id, path));
  }

  const physics = node.components.physics;
  if (physics) {
    const s = node.transform.scale;
    const size = (...base) => base.map((v, i) => +(v * Math.abs([s.x, s.y, s.z][i])).toFixed(2));
    const [w, h, d] = node.type === 'VehicleBody3D' ? size(2, 0.8, 4) : physics.shape === 'capsule' ? size(0.8, 1.6, 0.8) : size(1, 1, 1);
    $('#shape-hint').textContent = is2D(node.type) ? '2D colliders are for scripts and display only.' : {
      box: `Box ${w} × ${h} × ${d} m`, sphere: `Sphere, radius ${(Math.max(w, h, d) / 2).toFixed(2)} m`,
      capsule: `Capsule, radius ${(Math.max(w, d) / 2).toFixed(2)} m, height ${h} m`,
      mesh: 'Mesh: simulated as its bounding box',
    }[physics.shape] + ' (set by Scale)';
  }

  // Material fields that don't apply to this kind of node
  for (const field of $$('[data-prop^="material."]', dom.form)) {
    const key = field.dataset.prop.split('.')[1];
    const irrelevant = (isLight(node.type) && key !== 'color')
      || (is2D(node.type) && (key === 'metalness' || key === 'roughness'));
    field.closest('label').hidden = irrelevant;
  }

  $$('input, select, button', dom.form).forEach((el) => { el.disabled = !stopped(); });
  decorateInspector();
}

function initInspector() {
  const onEdit = (e) => {
    const field = e.target.closest('[data-prop]');
    const node = nodes.get(Forge.state.selectedId);
    if (!field || !node || !stopped()) return;
    const path = field.dataset.prop;
    const value = validate(node, path, field.type === 'checkbox' ? field.checked : field.value);
    if (value === undefined) return;  // half-typed number or empty name

    if (pending && (pending.id !== node.id || pending.path !== path)) commitPending();
    pending ??= { id: node.id, path, before: read(node.id, path) };
    if (read(node.id, path) !== value) {
      write(node.id, path, value);
      Forge.setDirty();
    }
  };
  dom.form.addEventListener('input', onEdit);
  dom.form.addEventListener('change', (e) => {
    onEdit(e);
    commitPending();
    populateInspector();  // normalise clamped or rejected input
  });
}

/* ========================================================================
 * 9. MODALS AND ACTIONS
 * ===================================================================== */
/** The sculpt and road tools are downloaded only when first used. */
const openTool = (name) => showTool(name);

/** Levels terrain to the road's own height under its width (undoable). */
function flattenUnderRoad() {
  if (!stopped()) return;
  const road = nodes.get(Forge.state.selectedId);
  if (!road?.components.road || road.components.road.points.length < 2) return;
  const edges = forge.roadEdges(THREE, road.components.road);
  const offset = road.transform.position;
  const line = edges.rows.map((row) => {
    const [a, b] = [row[0], row[row.length - 1]];
    return [(a[0] + b[0]) / 2 + offset.x, a[1] - 0.08 + offset.y, (a[2] + b[2]) / 2 + offset.z];
  });
  const reach = road.components.road.width / 2 + 1;
  let changedTerrains = 0;
  for (const node of [...nodes.values()].filter((n) => n.components.terrain)) {
    const { size, segments } = node.components.terrain;
    const { position, scale } = node.transform;
    const heights = forge.terrainHeights(node.components.terrain);
    let touched = false;
    for (let i = 0; i < heights.length; i++) {
      const x = position.x + ((i % (segments + 1)) / segments - 0.5) * size * scale.x;
      const z = position.z + (Math.floor(i / (segments + 1)) / segments - 0.5) * size * scale.z;
      let near = null;
      for (const p of line) {
        const d = Math.hypot(p[0] - x, p[2] - z);
        if (d < reach && (!near || d < near.d)) near = { d, y: p[1] };
      }
      if (!near) continue;
      heights[i] = Math.round(((near.y - position.y) / scale.y) * 1000) / 1000;
      touched = true;
    }
    if (touched && Forge.nodes.setProp(node.id, 'terrain.heights', heights)) changedTerrains++;
  }
  Forge.toast(changedTerrains ? 'Terrain flattened under the road' : 'No terrain under this road', changedTerrains ? 'ok' : 'warn');
}

let activeCategory = 'all';

/** Builds the filter chips and node buttons from CATALOG using index.html templates. */
/* ---------- GameObjects: one object, many components ---------- */
const figure = (primitive, color, animation = '', extra = {}) => ({
  model: { primitive, animation, rig: ['human', 'quadruped', 'bird', 'fish'].includes(primitive) ? primitive : 'none' },
  material: { color }, ...extra,
});
const solid = (bodyType, shape, mass = 1) => ({ physics: { body: bodyType, shape, mass } });

/** [key, icon, label, mode, underlying type, components, position] */
const PRESETS = [
  ['empty', '◇', 'Empty', '3d', 'Node3D', {}],
  ['player', '🧍', 'Player', '3d', 'CharacterBody3D', figure('human', '#4f8cff', 'Idle', solid('character', 'capsule', 70)), [0, 2, 0]],
  ['car', '🚗', 'Car', '3d', 'VehicleBody3D', { material: { color: '#d9483b' } }, [0, 2, 0]],
  ['cube', '⬛', 'Cube', '3d', 'MeshInstance3D', { ...solid('static', 'box'), material: { color: '#cccccc' } }, [0, 0.5, 0]],
  ['ball', '⚪', 'Ball', '3d', 'RigidBody3D', figure('sphere', '#ffb347', '', solid('dynamic', 'sphere')), [0, 4, 0]],
  ['terrain', '⛰️', 'Terrain', '3d', 'Terrain3D', {}],
  ['road', '🛣️', 'Road', '3d', 'Road3D', {}],
  ['tree', '🌲', 'Tree', '3d', 'StaticBody3D', figure('tree', '#3f7d3a', '', solid('static', 'capsule')), [0, 0.5, 0]],
  ['animal', '🐕', 'Animal', '3d', 'CharacterBody3D', figure('quadruped', '#b8864b', 'Idle', solid('character', 'box', 30)), [0, 2, 0]],
  ['bird', '🐦', 'Bird', '3d', 'Node3D', figure('bird', '#5ac8d8', 'Fly'), [0, 3, 0]],
  ['fish', '🐟', 'Fish', '3d', 'Node3D', figure('fish', '#ff8a5c', 'Swim'), [0, 1, 0]],
  ['camera', '🎥', 'Camera', '3d', 'Camera3D', {}],
  ['light', '☀️', 'Light', '3d', 'DirectionalLight3D', {}],
  ['lamp', '💡', 'Lamp', '3d', 'OmniLight3D', {}],
  ['sound', '🔊', 'Sound', '3d', 'AudioStreamPlayer3D', { audio: { spatial: true, autoplay: true } }],
  ['scatter', '🌳', 'Scatter', '3d', 'Scatter3D', {}],
  ['foliage', '🌿', 'Grass', '3d', 'Foliage3D', {}],
  ['water', '🌊', 'Water', '3d', 'Water3D', {}],
  ['sky', '🌤️', 'Sky', '3d', 'Sky3D', {}],
  ['sun', '🌞', 'Sun / Moon', '3d', 'Sun3D', {}],
  ['spot', '🔦', 'Spot Light', '3d', 'SpotLight3D', {}],
  ['weather', '🌧️', 'Weather', '3d', 'Weather3D', {}],
  ['sprite', '🖼️', 'Sprite', '2d', 'Sprite2D', {}],
  ['player2d', '🧍', '2D Player', '2d', 'Sprite2D', solid('character', 'box')],
  ['text2d', '🔤', 'Text', '2d', 'Label2D', {}],
  ['camera2d', '🎥', '2D Camera', '2d', 'Camera2D', {}],
  ['joystick', '🕹️', 'Joystick', 'ui', 'VirtualJoystick', {}],
  ['button', '🔘', 'Touch Button', 'ui', 'TouchScreenButton', {}],
];

/** Creates a ready-to-use GameObject; returns its id. */
function createObject(key, options = {}) {
  const preset = PRESETS.find((p) => p[0] === key);
  if (!preset) return null;
  const [, , label, , type, components, at] = preset;
  const merged = clone(components);
  for (const [name, data] of Object.entries(options.components ?? {})) merged[name] = { ...merged[name], ...data };
  const position = options.position ?? (at && { x: at[0], y: at[1], z: at[2] });
  return create(type, {
    name: options.name || label, components: merged, parentId: options.parentId ?? null,
    transform: position ? { position } : undefined,
  });
}

const presetOf = (node) => PRESETS.find((p) => p[4] === node.type
  && (p[5].model?.primitive ?? 'none') === (node.components.model?.primitive ?? 'none'))
  ?? PRESETS.find((p) => p[4] === node.type);

function removeComponent(id, name) {
  const node = nodes.get(id);
  if (!stopped() || !node?.components[name]) return false;
  commitPending();
  const saved = clone(node.components[name]);
  const apply = (value) => {
    if (value) nodes.get(id).components[name] = clone(value);
    else delete nodes.get(id).components[name];
    destroy([id]);  // rebuild the view from scratch
    build(id);
    Forge.select(id);
    Forge.emit('node:updated', { id, prop: `components.${name}` });
    populateInspector();
  };
  apply(null);
  record({ undo: () => apply(saved), redo: () => apply(null) });
  return true;
}

const MATERIALS = {
  gold: { color: '#ffc94d', metalness: 1, roughness: 0.25, opacity: 1, emissive: '#000000' },
  glass: { color: '#bfe6ff', metalness: 0.1, roughness: 0.05, opacity: 0.35, emissive: '#000000' },
  neon: { color: '#101820', metalness: 0, roughness: 0.4, opacity: 1, emissive: '#22ffd5' },
};

/* ---------- Animation card: preview and GLB download ---------- */
let preview = null;
const chosen = { id: null, clip: '' };  // clip picked in the list, not yet saved

function stopPreview() {
  if (!preview) return;
  cancelAnimationFrame(preview.frame);
  preview.animator.play('');
  preview.animator.dispose();
  preview.reset();
  preview = null;
}

/** Positions and rotations of a model, to put it back after a preview. */
function rememberPose(root) {
  const saved = [];
  root.traverse((o) => saved.push([o, o.position.clone(), o.quaternion.clone()]));
  return () => saved.forEach(([o, p, q]) => { o.position.copy(p); o.quaternion.copy(q); });
}

function playPreview() {
  stopPreview();
  const object = Forge.sceneObjects.get(Forge.state.selectedId);
  const name = $('#anim-clip').value;
  if (!object || !name || !stopped()) return;
  Object.assign(chosen, { id: Forge.state.selectedId, clip: name });
  const reset = rememberPose(object);
  const animator = openWorld.createAnimator(THREE, object);
  if (!animator) return;
  animator.play(name);
  let last = performance.now();
  preview = { animator, reset };
  const tick = (now) => {
    if (!preview) return;
    animator.update(Math.min((now - last) / 1000, 0.05));
    last = now;
    preview.frame = requestAnimationFrame(tick);
  };
  preview.frame = requestAnimationFrame(tick);
}

/** Clip names available on the selected object (waits for models to load). */
function listClips() {
  const select = $('#anim-clip');
  const object = Forge.sceneObjects.get(Forge.state.selectedId);
  const names = [];
  object?.traverse((o) => o.animations?.forEach((c) => names.push(c.name)));
  select.replaceChildren(...(names.length ? names : ['']).map((n) => new Option(n || 'No clips yet', n)));
  const id = Forge.state.selectedId;
  const current = chosen.id === id && names.includes(chosen.clip) ? chosen.clip : nodes.get(id)?.components.model?.animation;
  if (names.includes(current)) select.value = current;
}

async function downloadGLB() {
  stopPreview();
  const node = nodes.get(Forge.state.selectedId);
  const object = node && Forge.sceneObjects.get(node.id);
  let model = null;
  object?.traverse((o) => { if (!model && o.animations?.length) model = o; });
  if (!model) { Forge.toast('This object has no animations to export', 'warn'); return; }
  try {
    const [{ GLTFExporter }, { clone: cloneSkinned }] = await Promise.all([
      import('three/addons/exporters/GLTFExporter.js'), import('three/addons/utils/SkeletonUtils.js'),
    ]);
    const copy = cloneSkinned(model);
    const data = await new GLTFExporter().parseAsync(copy, { binary: true, animations: model.animations });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([data], { type: 'model/gltf-binary' }));
    link.download = `${node.name.replace(/[^\p{L}\p{N} _.-]/gu, '') || 'model'}.glb`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
    Forge.toast(`Saved ${link.download} with ${model.animations.length} clips`);
  } catch (err) {
    Forge.log(`GLB export failed: ${err.message}`, 'error', 'animation');
    Forge.toast('GLB export failed (see Console)', 'error');
  }
}

/** Shows which cards and buttons apply to the selected GameObject. */
function decorateInspector() {
  const node = nodes.get(Forge.state.selectedId);
  if (!node) return;
  $('#inspector-type').textContent = presetOf(node)?.[2] ?? node.type;
  for (const card of document.querySelectorAll('#inspector-form [data-component]')) {
    const name = card.dataset.component;
    if (name === 'transform') continue;
    const has = Boolean(node.components[name]);
    let remove = card.querySelector('.card-remove');
    if (!remove) {
      remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'card-remove';
      remove.textContent = 'Remove';
      remove.addEventListener('click', () => removeComponent(Forge.state.selectedId, name));
      card.append(remove);
    }
    remove.disabled = !has || !stopped();
  }
  $('#anim-card').hidden = !node.components.model;
  $('#rig-card').hidden = !node.components.model?.asset;
  showTriangles();
  listBones();
  if (node.components.model) listClips();
}

/* ---------- Rig studio: skeleton overlay, joint dragging, binding ---------- */
let rig = null;  // { id, type, joints, group, dots, lines }

const modelOf = (id) => Forge.sceneObjects.get(id)?.children.find((c) => c.userData.forgeModel);

function hideRig() {
  if (!rig) return;
  openWorld.disposeTree(rig.group);
  rig.group.removeFromParent();
  if (Forge.three.transform) Forge.three.transform.enabled = true;
  rig = null;
}

function drawRigLines() {
  const points = openWorld.SKELETONS[rig.type].filter((j) => j[1])
    .flatMap(([name, parent]) => [rig.dots[parent].position, rig.dots[name].position]);
  rig.lines.geometry.setFromPoints(points);
}

function showRig() {
  hideRig();
  const id = Forge.state.selectedId;
  const node = nodes.get(id);
  const model = modelOf(id);
  const type = node?.components.model?.rig;
  if (!model) { Forge.toast('Choose an uploaded GLB model first', 'warn'); return; }
  if (!openWorld.SKELETONS[type]) { Forge.toast('Set "Character type" first (Human, Quadruped, Bird or Fish)', 'warn'); return; }
  stopPreview();
  const saved = node.components.model.skeleton;
  const joints = saved?.type === type ? clone(saved.joints) : openWorld.fitSkeleton(THREE, model, type);
  const group = new THREE.Group();
  group.userData = { editorOnly: true, rigOverlay: true };
  const on = (object) => {
    object.userData.rigOverlay = object.userData.editorOnly = true;
    object.renderOrder = 999;
    group.add(object);
    return object;
  };
  const size = new THREE.Box3().setFromObject(model).getSize(new THREE.Vector3());
  const radius = Math.max(size.y, size.z) * 0.018 / Math.max(Math.abs(nodes.get(id).transform.scale.y), 1e-3);
  const dots = {};
  for (const [name] of openWorld.SKELETONS[type]) {
    const color = /L$/.test(name) ? 0x4aa3ff : /R$/.test(name) ? 0xff6b6b : 0xffd166;
    dots[name] = on(new THREE.Mesh(new THREE.SphereGeometry(radius, 12, 8),
      new THREE.MeshBasicMaterial({ color, depthTest: false, transparent: true })));
    dots[name].position.fromArray(joints[name]);
    dots[name].name = name;
  }
  const lines = on(new THREE.LineSegments(new THREE.BufferGeometry(),
    new THREE.LineBasicMaterial({ color: 0xffffff, depthTest: false, transparent: true })));
  lines.frustumCulled = false;
  rig = { id, type, joints, group, dots, lines };
  drawRigLines();
  Forge.sceneObjects.get(id).add(group);
  if (Forge.three.transform) Forge.three.transform.enabled = false;  // arrows must not steal drags
  Forge.toast('Drag the dots onto the joints, then press Attach / Bind Rig');
}

const saveJoints = (bound) => setProp(rig.id, 'model.skeleton', { type: rig.type, joints: rig.joints, bound });

/** Moves a joint (and, when mirroring, its opposite side). */
function moveJoint(name, point) {
  const put = (key, p) => { rig.joints[key] = p; rig.dots[key].position.fromArray(p); };
  put(name, point.toArray());
  const other = name.replace(/([LR])$/, (side) => (side === 'L' ? 'R' : 'L'));
  if ($('#rig-mirror').checked && other !== name && rig.dots[other]) {
    const centre = rig.joints.hips?.[0] ?? rig.joints.body?.[0] ?? 0;
    put(other, [2 * centre - point.x, point.y, point.z]);
  }
  drawRigLines();
}

function initRigDrag() {
  const stage = $('#viewport-stage');
  const ray = new THREE.Raycaster();
  const plane = new THREE.Plane();
  const hit = new THREE.Vector3();
  let drag = null;
  const aim = (e) => {
    const box = $('#canvas-3d').getBoundingClientRect();
    ray.setFromCamera(new THREE.Vector2(((e.clientX - box.left) / box.width) * 2 - 1,
      -((e.clientY - box.top) / box.height) * 2 + 1), Forge.three.camera);
  };
  stage.addEventListener('pointerdown', (e) => {
    if (!rig || e.button !== 0 || e.target.id !== 'canvas-3d') return;
    aim(e);
    const found = ray.intersectObjects(Object.values(rig.dots), false)[0];
    if (!found) return;  // empty space still orbits the camera
    e.stopPropagation();
    e.preventDefault();
    plane.setFromNormalAndCoplanarPoint(Forge.three.camera.getWorldDirection(new THREE.Vector3()), found.point);
    drag = found.object.name;
    stage.setPointerCapture(e.pointerId);
  }, { capture: true });
  stage.addEventListener('pointermove', (e) => {
    if (!drag || !rig) return;
    aim(e);
    if (ray.ray.intersectPlane(plane, hit)) moveJoint(drag, rig.group.worldToLocal(hit.clone()));
  });
  stage.addEventListener('pointerup', () => {
    if (drag && rig) saveJoints(Boolean(nodes.get(rig.id).components.model.skeleton?.bound));
    drag = null;
  });
}

function scaleRig(factor) {
  if (!rig) return;
  const root = new THREE.Vector3().fromArray(rig.joints.hips ?? rig.joints.body);
  for (const name of Object.keys(rig.joints)) {
    const p = new THREE.Vector3().fromArray(rig.joints[name]).sub(root).multiplyScalar(factor).add(root).toArray();
    rig.joints[name] = p;
    rig.dots[name].position.fromArray(p);
  }
  drawRigLines();
  saveJoints(Boolean(nodes.get(rig.id).components.model.skeleton?.bound));
}

function bindRig() {
  if (!rig) showRig();
  if (!rig) return;
  const model = modelOf(rig.id);
  if (openWorld.hasSkin(model) && !nodes.get(rig.id).components.model.skeleton?.bound) {
    Forge.toast('This model already has bones: use the Bone Name Mapping table instead', 'warn');
    return;
  }
  saveJoints(true);
  hideRig();
  Forge.toast('Rig attached. Pick a clip and press Preview');
}

function listBones() {
  const node = nodes.get(Forge.state.selectedId);
  const table = $('#bone-map');
  const type = node?.components.model?.rig;
  const model = node && modelOf(node.id);
  const bones = [];
  model?.traverse((o) => { if (o.isBone && o.name) bones.push(o.name); });
  table.replaceChildren();
  if (!bones.length || !openWorld.SKELETONS[type]) {
    table.textContent = 'Needs a character type and a model that has bones.';
    return;
  }
  const map = node.components.model.boneMap ?? {};
  for (const [name] of openWorld.SKELETONS[type]) {
    if (/Tip|Tip[LR]$|^hand|^foot/.test(name)) continue;  // end points are not animated
    const row = document.createElement('label');
    row.className = 'field';
    const select = document.createElement('select');
    select.append(new Option('Auto', ''), ...bones.map((b) => new Option(b, b)));
    select.value = map[name] ?? '';
    select.addEventListener('change', () => {
      const next = { ...nodes.get(node.id).components.model.boneMap };
      if (select.value) next[name] = select.value; else delete next[name];
      setProp(node.id, 'model.boneMap', next);
    });
    row.append(name, select);
    table.append(row);
  }
}

/** Reuses one mapping on every character of the same type. */
function shareBoneMap() {
  const source = nodes.get(Forge.state.selectedId)?.components.model;
  if (!source) return;
  let count = 0;
  for (const node of nodes.values()) {
    if (node.components.model?.rig !== source.rig || !node.components.model.asset) continue;
    if (setProp(node.id, 'model.boneMap', source.boneMap)) count++;
  }
  Forge.toast(`Mapping applied to ${count} character${count === 1 ? '' : 's'}`);
}

function showTriangles() {
  const object = Forge.sceneObjects.get(Forge.state.selectedId);
  if (object) $('#tri-count').textContent = openWorld.countTriangles(object).toLocaleString('en');
}

/** Rebuilds the terrain and road collision data and reports it. */
function bakeColliders() {
  const colliders = forge.colliders(THREE, Forge.nodes.getAll());
  const terrain = colliders.filter((c) => c.terrain).length;
  Forge.toast(`Colliders baked: ${terrain} terrain, ${colliders.length - terrain} road`);
  Forge.log(`Colliders baked (${terrain} terrain, ${colliders.length - terrain} road). They are also rebuilt on every Play.`, 'info', 'physics');
}

function initStudio() {
  initRigDrag();
  Forge.on('action:rig.show', () => (rig ? hideRig() : showRig()));
  Forge.on('action:rig.bind', bindRig);
  Forge.on('action:rig.bigger', () => scaleRig(1.05));
  Forge.on('action:rig.smaller', () => scaleRig(1 / 1.05));
  Forge.on('action:rig.reset', () => {
    if (!rig) return;
    for (const [name, p] of Object.entries(openWorld.fitSkeleton(THREE, modelOf(rig.id), rig.type))) {
      rig.joints[name] = p;
      rig.dots[name].position.fromArray(p);
    }
    drawRigLines();
    saveJoints(false);
  });
  Forge.on('action:rig.unbind', () => {
    const id = Forge.state.selectedId;
    const skeleton = nodes.get(id)?.components.model?.skeleton;
    if (skeleton) setProp(id, 'model.skeleton', { ...skeleton, bound: false });
  });
  Forge.on('action:rig.share', shareBoneMap);
  Forge.on('action:physics.bake', bakeColliders);
  Forge.on('selection:change', () => { if (rig && rig.id !== Forge.state.selectedId) hideRig(); showTriangles(); listBones(); });
  Forge.on('play:start', hideRig);
  Forge.on('node:built', ({ id }) => { if (rig?.id === id) hideRig(); queueMicrotask(() => { applyRendering(id); showTriangles(); }); });
  Forge.on('node:updated', ({ id, prop }) => {
    if (/^(render|light|cut)\.|^visible$|^transform/.test(prop)) applyRendering(/^(render|cut|transform)/.test(prop) ? id : null);
    if (id === Forge.state.selectedId) showTriangles();
  });
  Forge.on('model:ready', () => queueMicrotask(() => { applyRendering(); showTriangles(); listBones(); }));
}

/* ========================================================================
 * EDITOR TOOLS: add child, group, hole cutter, point collider
 * ===================================================================== */
const multi = new Set();  // Shift+click selection
let shiftDown = false;

const is3D = (id) => nodes.has(id) && !is2D(nodes.get(id).type);
const worldOf = (id) => {
  const object = Forge.sceneObjects.get(id);
  object.updateWorldMatrix(true, false);
  return object;
};

function markMulti() {
  $$('li[data-node-id]', dom.tree).forEach((li) => li.classList.toggle('multi', multi.has(li.dataset.nodeId)));
}

/* ---------- Add child ---------- */
const CHILD_POSES = { Camera3D: { position: { x: 0, y: 2.5, z: -6 }, rotation: { x: 15, y: 180, z: 0 } } };

function fillChildList() {
  const select = $('#child-source');
  const chosenValue = select.value;
  const library = document.createElement('optgroup');
  library.label = 'Library';
  library.append(...PRESETS.filter((p) => p[3] === '3d').map(([key, icon, label]) => new Option(`${icon} ${label}`, `preset:${key}`)));
  const files = document.createElement('optgroup');
  files.label = 'Uploaded files';
  files.append(...(Forge.assets?.getAll() ?? []).filter((a) => ['model', 'image', 'audio'].includes(a.type))
    .map((a) => new Option(a.name, `asset:${a.id}`)));
  select.replaceChildren(library, files);
  if (chosenValue) select.value = chosenValue;
}

function addChild() {
  const parentId = Forge.state.selectedId;
  if (!stopped() || !is3D(parentId)) return null;
  const [kind, key] = $('#child-source').value.split(':');
  let id = null;
  if (kind === 'preset') {
    const preset = PRESETS.find((p) => p[0] === key);
    const pose = CHILD_POSES[preset[4]];
    id = createObject(key, { parentId, position: pose?.position ?? { x: 0, y: preset[4] === 'Sky3D' ? 0 : 1.5, z: 0 } });
    if (id && pose) setProp(id, 'transform.rotation.x', pose.rotation.x);
    if (id && pose) setProp(id, 'transform.rotation.y', pose.rotation.y);
  } else {
    const asset = Forge.assets.get(key);
    if (!asset) return null;
    const name = asset.name.replace(/\.\w+$/, '');
    const [type, components] = asset.type === 'model' ? ['Node3D', { model: { asset: key } }]
      : asset.type === 'image' ? ['MeshInstance3D', { material: { texture: key, color: '#ffffff' } }]
        : ['AudioStreamPlayer3D', { audio: { clip: key, spatial: true, autoplay: true } }];
    id = create(type, { name, parentId, components, transform: asset.type === 'image' ? { scale: { x: 1, y: 1, z: 0.02 } } : undefined });
  }
  if (id) {
    Forge.select(parentId);
    Forge.toast(`Attached "${nodes.get(id).name}" to "${nodes.get(parentId).name}"`);
  }
  return id;
}

/* ---------- Group / Ungroup ---------- */
function groupSelected() {
  if (!stopped()) return null;
  const ids = [...multi].filter(is3D);
  // A child of another selected object already moves with it
  const roots = ids.filter((id) => !ids.some((other) => other !== id && subtree(other).includes(id)));
  if (roots.length < 2) { Forge.toast('Shift+click at least two 3D objects first', 'warn'); return null; }
  const centre = new THREE.Vector3();
  roots.forEach((id) => centre.add(worldOf(id).getWorldPosition(new THREE.Vector3())));
  centre.divideScalar(roots.length);
  const parents = new Set(roots.map((id) => nodes.get(id).parentId));
  const parentId = parents.size === 1 ? [...parents][0] : null;
  if (parentId !== null) worldOf(parentId).worldToLocal(centre);
  const group = create('Node3D', {
    name: 'Group', parentId, transform: { position: { x: round(centre.x), y: round(centre.y), z: round(centre.z) } },
  });
  if (!group) return null;
  roots.forEach((id) => reparent(id, group));
  multi.clear();
  Forge.select(group);
  return group;
}

function ungroup() {
  const id = Forge.state.selectedId;
  const node = nodes.get(id);
  if (!stopped() || !node?.children.length) { Forge.toast('Select a group first', 'warn'); return false; }
  const { parentId } = node;
  [...node.children].forEach((child) => reparent(child, parentId));
  if (node.type === 'Node3D' && !node.components.model) remove(id);
  return true;
}

/* ---------- Hole cutter ---------- */
let ghost = null;

const cutFields = () => {
  const number = (name) => Number($(`#cut-${name}`).value) || 0;
  return {
    shape: $('#cut-shape').value,
    position: [number('x'), number('y'), number('z')],
    rotation: [0, number('turn'), 0],
    size: [Math.max(number('w'), 0.05), Math.max(number('h'), 0.05), Math.max(number('d'), 0.05)],
  };
};

function hideGhost() {
  if (!ghost) return;
  openWorld.disposeTree(ghost);
  ghost.removeFromParent();
  ghost = null;
}

/** Wireframe of the hole about to be cut. */
function showGhost() {
  hideGhost();
  const id = Forge.state.selectedId;
  const object = Forge.sceneObjects.get(id);
  const shape = $('#cut-shape').value;
  if (!object || shape === 'object' || !stopped()) return;
  const hole = cutFields();
  ghost = new THREE.Group();
  ghost.userData.editorOnly = true;
  for (const geometry of openWorld.cutterParts(THREE, hole)) {
    const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ color: 0xffb347, wireframe: true, depthTest: false }));
    mesh.userData.editorOnly = true;
    mesh.raycast = () => {};
    ghost.add(mesh);
  }
  const s = object.scale;  // the hole is in metres, the parent may be scaled
  const holder = new THREE.Group();
  holder.userData.editorOnly = true;
  holder.scale.set(1 / (s.x || 1), 1 / (s.y || 1), 1 / (s.z || 1));
  ghost.position.set(...hole.position);
  ghost.rotation.set(0, rad(hole.rotation[1]), 0);
  holder.add(ghost);
  object.add(holder);
  ghost = holder;
}

/** Describes another object as a hole in the target's space. */
function holeFromObject(targetId, cutterId) {
  const target = worldOf(targetId);
  const cutter = worldOf(cutterId);
  const at = new THREE.Vector3();
  const turn = new THREE.Quaternion();
  const size = new THREE.Vector3();
  cutter.matrixWorld.decompose(at, turn, size);
  const origin = new THREE.Vector3();
  const facing = new THREE.Quaternion();
  target.matrixWorld.decompose(origin, facing, new THREE.Vector3());
  const back = facing.clone().invert();
  at.sub(origin).applyQuaternion(back);
  const euler = new THREE.Euler().setFromQuaternion(back.multiply(turn));
  const kind = nodes.get(cutterId).components.model?.primitive ?? 'box';
  const base = kind === 'capsule' ? [0.8, 1.6, 0.8] : [1, 1, 1];
  return {
    shape: kind === 'sphere' ? 'sphere' : 'box',
    position: [at.x, at.y, at.z].map(round),
    rotation: [deg(euler.x), deg(euler.y), deg(euler.z)].map(round),
    size: [size.x, size.y, size.z].map((v, i) => round(Math.abs(v) * base[i])),
  };
}

function cutHole() {
  const id = Forge.state.selectedId;
  const node = nodes.get(id);
  if (!stopped() || !node?.components.render) return false;
  let tris = 0;
  Forge.sceneObjects.get(id)?.traverse((o) => { if (o.isSkinnedMesh) tris = Infinity; });
  if (tris || openWorld.countTriangles(Forge.sceneObjects.get(id)) > 6000) {
    Forge.toast('Hole cutting works on boxes, walls and simple meshes (under 6000 triangles, no skeleton)', 'warn');
    return false;
  }
  let hole = cutFields();
  let cutterId = null;
  if (hole.shape === 'object') {
    cutterId = $('#cut-object').value;
    if (!is3D(cutterId) || cutterId === id) { Forge.toast('Choose the cutter object', 'warn'); return false; }
    hole = holeFromObject(id, cutterId);
  }
  if (!node.components.cut) addComponent(id, 'cut');
  hideGhost();
  if (!setProp(id, 'cut.holes', [...(nodes.get(id).components.cut?.holes ?? []), hole])) return false;
  if (cutterId) setProp(cutterId, 'visible', false);
  Forge.toast('Hole cut (Ctrl+Z to undo)');
  return true;
}

function editHoles(change) {
  const id = Forge.state.selectedId;
  const holes = nodes.get(id)?.components.cut?.holes;
  if (holes) setProp(id, 'cut.holes', change(holes.slice()));
}

/* ---------- Point collider ---------- */
let editor = null;  // { id, points, group, dots, lines, current }

function hidePoints() {
  if (!editor) return;
  openWorld.disposeTree(editor.group);
  editor.group.removeFromParent();
  if (Forge.three.transform) Forge.three.transform.enabled = true;
  editor = null;
}

function hullLines(points) {
  const ends = forge.hull(points).flatMap((face) => face.flatMap((a, i) => [points[a], points[face[(i + 1) % face.length]]]));
  return new THREE.BufferGeometry().setFromPoints(ends.map((p) => new THREE.Vector3(...p)));
}

function showPoints() {
  const id = Forge.state.selectedId;
  const object = Forge.sceneObjects.get(id);
  if (!object || !stopped()) return;
  hidePoints();
  if (!nodes.get(id).components.physics?.points.length && !autoCollision()) return;
  const points = clone(nodes.get(id).components.physics.points);
  const group = new THREE.Group();
  group.userData.editorOnly = true;
  const lines = new THREE.LineSegments(hullLines(points), new THREE.LineBasicMaterial({ color: 0x4fd1e0, depthTest: false }));
  lines.userData.editorOnly = true;
  lines.raycast = () => {};
  group.add(lines);
  editor = { id, points, group, lines, dots: [], current: 0 };
  points.forEach((_, i) => addDot(i));
  object.add(group);
  if (Forge.three.transform) Forge.three.transform.enabled = false;
}

function addDot(i) {
  const s = Forge.sceneObjects.get(editor.id).scale;
  const dot = new THREE.Mesh(new THREE.SphereGeometry(0.08, 10, 8), new THREE.MeshBasicMaterial({ color: 0x4fd1e0, depthTest: false }));
  dot.userData = { editorOnly: true, index: i };
  dot.renderOrder = 999;
  dot.position.set(...editor.points[i]);
  dot.scale.set(1 / (Math.abs(s.x) || 1), 1 / (Math.abs(s.y) || 1), 1 / (Math.abs(s.z) || 1));
  editor.dots.push(dot);
  editor.group.add(dot);
}

function redrawPoints() {
  editor.lines.geometry.dispose();
  editor.lines.geometry = hullLines(editor.points);
  editor.dots.forEach((dot, i) => {
    dot.position.set(...editor.points[i]);
    dot.material.color.set(i === editor.current ? 0xffd166 : 0x4fd1e0);
  });
}

const savePoints = () => setProp(editor.id, 'physics.points', editor.points.map((p) => p.map(round)));

/** Fits the collider to the visible mesh's bounds. */
function autoCollision() {
  const id = Forge.state.selectedId;
  const node = nodes.get(id);
  const object = Forge.sceneObjects.get(id);
  if (!stopped() || !node || !object) return false;
  object.updateWorldMatrix(true, true);
  const inverse = object.matrixWorld.clone().invert();
  const box = new THREE.Box3();
  object.traverse((o) => {
    if (!o.isMesh || o.userData.editorOnly || o.userData.isCollider || o.userData.effect) return;
    o.geometry.computeBoundingBox();
    box.union(o.geometry.boundingBox.clone().applyMatrix4(inverse.clone().multiply(o.matrixWorld)));
  });
  if (box.isEmpty()) { Forge.toast('This object has no mesh to fit', 'warn'); return false; }
  const { min, max } = box;
  const corners = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => [i & 1 ? max.x : min.x, i & 2 ? max.y : min.y, i & 4 ? max.z : min.z].map(round));
  if (!node.components.physics) addComponent(id, 'physics');
  if (nodes.get(id).components.physics.body === 'none') setProp(id, 'physics.body', 'static');
  setProp(id, 'physics.shape', 'points');
  setProp(id, 'physics.points', corners);
  if (editor) { hidePoints(); showPoints(); }
  return true;
}

function changePoints(edit) {
  if (!editor) { showPoints(); if (!editor) return; }
  const { points, current } = editor;
  const middle = [0, 1, 2].map((a) => points.reduce((s, p) => s + p[a], 0) / points.length);
  const away = (p, k) => p.map((v, a) => middle[a] + (v - middle[a]) * k);
  if (edit === 'add' && points.length < 32) {
    points.push(away(points[current], 1.25));
    editor.current = points.length - 1;
    addDot(points.length - 1);
  } else if (edit === 'delete' && points.length > 4) {
    points.splice(current, 1);
    editor.current = 0;
    const dot = editor.dots.pop();
    openWorld.disposeTree(dot);
    dot.removeFromParent();
  } else if (edit === 'bigger' || edit === 'smaller') {
    const k = edit === 'bigger' ? 1.05 : 1 / 1.05;
    points.forEach((p, i) => { points[i] = away(p, k); });
  }
  redrawPoints();
  savePoints();
}

function initPointDrag() {
  const stage = $('#viewport-stage');
  const ray = new THREE.Raycaster();
  const plane = new THREE.Plane();
  const hit = new THREE.Vector3();
  let dragging = false;
  const aim = (e) => {
    const box = $('#canvas-3d').getBoundingClientRect();
    ray.setFromCamera(new THREE.Vector2(((e.clientX - box.left) / box.width) * 2 - 1,
      -((e.clientY - box.top) / box.height) * 2 + 1), Forge.three.camera);
  };
  stage.addEventListener('pointerdown', (e) => {
    if (!editor || e.button !== 0 || e.target.id !== 'canvas-3d') return;
    aim(e);
    const found = ray.intersectObjects(editor.dots, false)[0];
    if (!found) return;
    e.stopPropagation();
    e.preventDefault();
    editor.current = found.object.userData.index = editor.dots.indexOf(found.object);
    plane.setFromNormalAndCoplanarPoint(Forge.three.camera.getWorldDirection(new THREE.Vector3()), found.point);
    dragging = true;
    stage.setPointerCapture(e.pointerId);
    redrawPoints();
  }, { capture: true });
  stage.addEventListener('pointermove', (e) => {
    if (!dragging || !editor) return;
    aim(e);
    if (!ray.ray.intersectPlane(plane, hit)) return;
    editor.points[editor.current] = editor.group.worldToLocal(hit.clone()).toArray();
    redrawPoints();
  });
  stage.addEventListener('pointerup', () => {
    if (dragging && editor) savePoints();
    dragging = false;
  });
}

function refreshToolCards() {
  const id = Forge.state.selectedId;
  const node = nodes.get(id);
  $('#child-card').hidden = !node || is2D(node.type);
  $('#cut-card').hidden = !node?.components.render;
  if (!node) return;
  fillChildList();
  const select = $('#cut-object');
  const value = select.value;
  select.replaceChildren(...[...nodes.values()].filter((n) => n.id !== id && n.components.render).map((n) => new Option(n.name, n.id)));
  if (value) select.value = value;
  $('#cut-count').textContent = node.components.cut?.holes.length ?? 0;
}

function initEditorTools() {
  for (const type of ['keydown', 'keyup', 'pointerdown', 'pointerup']) {
    window.addEventListener(type, (e) => { shiftDown = e.shiftKey; }, true);
  }
  let previous = null;
  Forge.on('selection:change', () => {
    const id = Forge.state.selectedId;
    if (shiftDown && id) {
      if (previous) multi.add(previous);
      multi.add(id);
    } else multi.clear();
    previous = id;
    if (editor && editor.id !== id) hidePoints();
    hideGhost();
    queueMicrotask(() => { markMulti(); refreshToolCards(); });
  });
  new MutationObserver(markMulti).observe(dom.tree, { childList: true });
  Forge.on('node:updated', ({ prop }) => { if (prop.startsWith('cut.')) refreshToolCards(); });
  Forge.on('play:start', () => { hidePoints(); hideGhost(); });
  $('#child-source').addEventListener('focus', fillChildList);
  for (const field of $$('#cut-card input, #cut-card select')) {
    field.addEventListener('input', (e) => { e.stopPropagation(); showGhost(); });
    field.addEventListener('change', (e) => e.stopPropagation());
  }
  Forge.on('action:child.add', addChild);
  Forge.on('action:node.group', groupSelected);
  Forge.on('action:node.ungroup', ungroup);
  Forge.on('action:cut.apply', cutHole);
  Forge.on('action:cut.undo', () => editHoles((holes) => holes.slice(0, -1)));
  Forge.on('action:cut.clear', () => editHoles(() => []));
  Forge.on('action:collider.auto', autoCollision);
  Forge.on('action:collider.edit', () => (editor ? hidePoints() : showPoints()));
  for (const edit of ['add', 'delete', 'bigger', 'smaller']) Forge.on(`action:collider.${edit}`, () => changePoints(edit));
  initPointDrag();
}

function initGameObjects() {
  queueMicrotask(initEditorTools);
  queueMicrotask(initStudio);
  Forge.on('action:object.create', ({ data }) => {
    const id = createObject(data.preset);
    if (!id) return;
    $('#modal-add-node').close();
    const preset = PRESETS.find((p) => p[0] === data.preset);
    if (preset[3] !== 'ui') Forge.setMode(preset[3]);
    Forge.select(id);
    Forge.toast(`Added ${preset[2]} (Ctrl+Z to undo)`);
  });
  Forge.on('action:material.preset', ({ data }) => {
    const id = Forge.state.selectedId;
    for (const [key, value] of Object.entries(MATERIALS[data.preset] ?? {})) setProp(id, `material.${key}`, value);
  });
  $('#anim-clip').addEventListener('change', (e) => {
    e.stopPropagation();  // the form's own handler would reset the list to the old clip
    const clip = e.target.value;
    const id = Forge.state.selectedId;
    Object.assign(chosen, { id, clip });
    if (nodes.get(id)?.components.model) setProp(id, 'model.animation', clip);
    playPreview();
  });
  Forge.on('action:anim.preview', playPreview);
  Forge.on('action:anim.stop', stopPreview);
  Forge.on('action:anim.download', downloadGLB);
  Forge.on('selection:change', () => { stopPreview(); decorateInspector(); });
  Forge.on('node:built', ({ id }) => {
    if (id !== Forge.state.selectedId) return;
    stopPreview();
    setTimeout(listClips, 300);  // uploaded models attach a moment later
  });
  Forge.on('node:updated', decorateInspector);
  Forge.on('model:ready', ({ object }) => {
    if (object.parent === Forge.sceneObjects.get(Forge.state.selectedId)) listClips();
  });
  Forge.on('play:start', () => { stopPreview(); decorateInspector(); });
  Forge.on('play:stop', decorateInspector);
}

function renderCatalog() {
  const groups = { '3d': '3D', '2d': '2D', ui: 'Mobile controls' };
  $('#node-catalog').replaceChildren(...Object.entries(groups).map(([mode, title]) => {
    const section = document.createElement('section');
    const heading = document.createElement('h3');
    heading.textContent = title;
    const grid = document.createElement('div');
    grid.className = 'preset-grid';
    grid.append(...PRESETS.filter((p) => p[3] === mode).map(([key, icon, label]) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.action = 'object.create';
      button.dataset.preset = key;
      button.textContent = `${icon} ${label}`;
      return button;
    }));
    section.append(heading, grid);
    return section;
  }));
}

function initActions() {
  renderCatalog();
  dom.addSearch.addEventListener('input', () => {
    const typed = dom.addSearch.value.trim().toLowerCase();
    dom.addModal.querySelectorAll('[data-preset]').forEach((b) => { b.hidden = !b.textContent.toLowerCase().includes(typed); });
  });
  dom.addModal.addEventListener('close', () => {
    dom.addSearch.value = '';
    dom.addModal.querySelectorAll('[data-preset]').forEach((b) => { b.hidden = false; });
  });

  Forge.on('action:node.delete', () => remove(Forge.state.selectedId));
  Forge.on('action:node.duplicate', () => duplicate(Forge.state.selectedId));
  Forge.on('action:node.rename', () => startRename(Forge.state.selectedId));
  Forge.on('action:node.expand', ({ el }) => toggleExpand(el.closest('li').dataset.nodeId));
  Forge.on('action:node.visibility', ({ el }) => {
    const id = el.closest('li').dataset.nodeId;
    setProp(id, 'visible', !nodes.get(id).visible);
  });

  Forge.on('action:component.add', ({ data }) => {
    dom.componentModal.close();
    if (!addComponent(Forge.state.selectedId, data.componentType)) {
      Forge.toast('This object already has that component', 'warn');
    }
  });
  Forge.on('action:tool.terrain', () => openTool('terrain'));
  Forge.on('action:terrain.mode', async ({ data }) => {
    await openTool('terrain');
    const select = $('.tool-panel [name="mode"]');
    if (select) select.value = data.brush;
    Forge.toast(`Brush: ${data.brush}. Drag on the terrain`);
  });
  Forge.on('terrain:sculpted', () => {
    const count = forge.colliders(THREE, Forge.nodes.getAll()).filter((c) => c.terrain && !c.water).length;
    Forge.log(`Terrain collider refreshed (${count})`, 'info', 'physics');
  });
  Forge.on('action:object.create', () => queueMicrotask(() => {
    if (![...nodes.values()].some((n) => n.components.light || n.components.sun)) {
      Forge.toast('No light in the scene yet: add Sun / Moon or Light from the Library', 'warn');
    }
  }));
  Forge.on('action:tool.road', () => openTool('road'));
  initGameObjects();
  Forge.on('action:road.flatten', flattenUnderRoad);
  Forge.on('action:script.detach', () => setProp(Forge.state.selectedId, 'script.id', null));
}

/* ========================================================================
 * 10. ENGINE EVENTS AND BOOT
 * ===================================================================== */
/** Reads the live view back into node data (gizmo or 2D drag). */
function pullTransform(id) {
  const node = nodes.get(id);
  if (!node) return;
  if (is2D(node.type)) {
    const view = Forge.nodes2D.get(id);
    node.transform = toLocal2D(parentWorld2D(id), view, node.transform);
    subtree(id).slice(1).filter((n) => is2D(nodes.get(n).type)).forEach(sync2D);
  } else {
    const o = Forge.sceneObjects.get(id);
    for (const axis of AXES) {
      node.transform.position[axis] = round(o.position[axis]);
      node.transform.rotation[axis] = round(deg(o.rotation[axis]));
      node.transform.scale[axis] = round(o.scale[axis]);
    }
  }
}

/** Converts engine.js's "before" transform into node-data form. */
function beforeToData(id, mode, before) {
  const node = nodes.get(id);
  if (mode === '2d') return toLocal2D(parentWorld2D(id), before, node.transform);
  const t = defaultTransform();
  for (const axis of AXES) {
    t.position[axis] = round(before.position[axis]);
    t.rotation[axis] = round(deg(before.rotation[axis]));
    t.scale[axis] = round(before.scale[axis]);
  }
  return t;
}

let editorCamera2D = null;

function initEngineEvents() {
  Forge.on('selection:change', () => {
    commitPending();
    renderSelection();
    populateInspector();
  });

  Forge.on('transform:change', ({ id }) => {
    pullTransform(id);
    if (id === Forge.state.selectedId) populateInspector(true);
  });
  Forge.on('transform:commit', ({ id, mode, before }) => {
    if (!nodes.has(id)) return;
    pullTransform(id);
    recordChange(id, 'transform', beforeToData(id, mode, before), clone(nodes.get(id).transform));
    populateInspector(true);
  });

  Forge.on('history:undo', () => step(undoStack, redoStack, 'undo'));
  Forge.on('history:redo', () => step(redoStack, undoStack, 'redo'));

  Forge.on('play:start', ({ resumed }) => {
    commitPending();
    updateButtons();
    populateInspector();
    if (resumed) return;
    const first = (type) => orderedIds().find((id) => nodes.get(id).type === type && isShown(id)
      && nodes.get(id).components.camera?.current !== false);
    const camera3D = Forge.sceneObjects.get(first('Camera3D'));
    Forge.three.gameCamera = camera3D?.children.find((c) => c.isPerspectiveCamera) ?? null;
    const camera2D = Forge.nodes2D.get(first('Camera2D'));
    if (camera2D) {
      editorCamera2D = { ...Forge.camera2D };
      Object.assign(Forge.camera2D, { x: camera2D.x, y: camera2D.y, zoom: 1 });
    }
  });
  Forge.on('play:pause', () => { updateButtons(); populateInspector(); });
  Forge.on('play:stop', () => {
    Forge.three.gameCamera = null;
    if (editorCamera2D) Object.assign(Forge.camera2D, editorCamera2D);
    editorCamera2D = null;
    // engine.js restores transforms after this event; re-enable the UI once it has
    queueMicrotask(() => { updateButtons(); populateInspector(); });
  });
}

Forge.nodes = {
  createObject, removeComponent,
  presets: PRESETS.map((p) => p[0]),
  create, remove, duplicate, rename, reparent, setProp, addComponent,
  serialize, deserialize, clear,
  types: Object.freeze(Object.keys(TYPES)),
  is2D,
  get: (id) => (nodes.has(id) ? clone(nodes.get(id)) : null),
  getAll: () => orderedIds().map((id) => clone(nodes.get(id))),
};

initTree();
initInspector();
initActions();
initEngineEvents();
renderTree();
updateHistoryButtons();
