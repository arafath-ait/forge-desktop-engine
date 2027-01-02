/**
 * Forge Desktop Engine: js/world-physics.js
 *
 * Terrain, roads, colliders, cannon-es physics, scatter, foliage, weather,
 * animation rigs and audio. The three forge*() factories are stringified into
 * exported games, so each must stay self-contained.
 */
import * as THREE from 'three';
/**
 * Forge Desktop Engine: js/runtime.js
 *
 * Code shared by the editor, the script worker and exported games: graphics
 * presets, terrain, roads, ground collision and on-screen controls.
 *
 * forgeRuntime() is stringified into the worker and into exported .html files,
 * so it must not use anything from outside its own body. THREE is passed in.
 */
export function forgeRuntime() {
  const QUALITY = {
    low: { dpr: 1, shadows: false, shadowMap: 512, far: 200, fog: [90, 200] },
    medium: { dpr: 1.5, shadows: true, shadowMap: 1024, far: 600, fog: [250, 600] },
    high: { dpr: 2, shadows: true, shadowMap: 2048, far: 2000, fog: null },
  };

  const HUD_TYPES = ['VirtualJoystick', 'VirtualJoystick2D', 'TouchScreenButton', 'Button', 'TextureButton', 'Label'];
  const BODY_TYPES = ['CharacterBody3D', 'VehicleBody3D'];
  const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);

  function applyQuality(THREE, name, { renderer, scene, camera, sun, background = 0x10141d }) {
    const q = QUALITY[name] ?? QUALITY.high;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, q.dpr));
    if (renderer.shadowMap.enabled !== q.shadows) {
      renderer.shadowMap.enabled = q.shadows;
      scene.traverse((o) => { if (o.material) [].concat(o.material).forEach((m) => { m.needsUpdate = true; }); });
    }
    if (sun && sun.shadow.mapSize.width !== q.shadowMap) {
      sun.shadow.mapSize.set(q.shadowMap, q.shadowMap);
      sun.shadow.map?.dispose();
      sun.shadow.map = null;
    }
    scene.fog = q.fog ? new THREE.Fog(background, q.fog[0], q.fog[1]) : null;
    if (camera) {
      camera.far = q.far;
      camera.updateProjectionMatrix();
    }
  }

  /* ---------- Terrain: (segments + 1)² heights, row = z, column = x ---------- */
  function terrainHeights(terrain) {
    const count = (terrain.segments + 1) ** 2;
    return terrain.heights.length === count ? terrain.heights.slice() : new Array(count).fill(0);
  }

  /** Raise/lower/smooth/flatten around local (x, z). Edits `heights` in place. */
  function brush(heights, terrain, x, z, { mode, radius, strength, target }, dt) {
    const n = terrain.segments + 1;
    const cell = terrain.size / terrain.segments;
    const half = terrain.size / 2;
    const source = mode === 'smooth' ? heights.slice() : heights;
    for (let row = 0; row < n; row++) {
      for (let col = 0; col < n; col++) {
        const distance = Math.hypot(col * cell - half - x, row * cell - half - z);
        if (distance >= radius) continue;
        const falloff = (1 - (distance / radius) ** 2) ** 2;
        const i = row * n + col;
        const amount = clamp(strength * falloff * dt * 4, 0, 1);
        if (mode === 'raise') heights[i] += strength * falloff * dt * 6;
        else if (mode === 'lower') heights[i] -= strength * falloff * dt * 6;
        else if (mode === 'flatten') heights[i] += (target - heights[i]) * amount;
        else {
          const at = (r, c) => source[clamp(r, 0, n - 1) * n + clamp(c, 0, n - 1)];
          const average = (at(row - 1, col) + at(row + 1, col) + at(row, col - 1) + at(row, col + 1)) / 4;
          heights[i] += (average - heights[i]) * amount;
        }
        heights[i] = Math.round(clamp(heights[i], -100, 100) * 1000) / 1000;
      }
    }
  }

  /** Local-space height, matching the triangles of THREE.PlaneGeometry. */
  function terrainHeightAt(terrain, x, z) {
    const s = terrain.segments;
    const gx = (x / terrain.size + 0.5) * s;
    const gz = (z / terrain.size + 0.5) * s;
    if (gx < 0 || gz < 0 || gx > s || gz > s) return null;
    const col = Math.min(Math.floor(gx), s - 1);
    const row = Math.min(Math.floor(gz), s - 1);
    const u = gx - col;
    const v = gz - row;
    const h = (r, c) => terrain.heights[r * (s + 1) + c] ?? 0;
    const a = h(row, col);
    const b = h(row + 1, col);
    const c = h(row + 1, col + 1);
    const d = h(row, col + 1);
    return u + v <= 1 ? a + (d - a) * u + (b - a) * v : c + (b - c) * (1 - u) + (d - c) * (1 - v);
  }

  function updateTerrain(geometry, heights) {
    const position = geometry.attributes.position;
    for (let i = 0; i < position.count; i++) position.setY(i, heights[i]);
    position.needsUpdate = true;
    geometry.computeVertexNormals();
    geometry.computeBoundingSphere();
    geometry.computeBoundingBox();
  }

  function terrainGeometry(THREE, terrain) {
    const geometry = new THREE.PlaneGeometry(terrain.size, terrain.size, terrain.segments, terrain.segments);
    geometry.rotateX(-Math.PI / 2);
    updateTerrain(geometry, terrainHeights(terrain));
    return geometry;
  }

  /* ---------- Roads ---------- */
  /**
   * Point rows across a Catmull-Rom spline, in the road's local space. With
   * terrain colliders the rows drape 8 cm above the ground, so hills never
   * poke through.
   */
  function roadEdges(THREE, road, ground = [], chain = []) {
    if (road.points.length < 2) return null;
    const curve = new THREE.CatmullRomCurve3(road.points.map((p) => new THREE.Vector3(...p)), false, 'catmullrom', 0.5);
    let length = 0;
    for (let i = 1; i < road.points.length; i++) {
      length += Math.hypot(...road.points[i].map((v, k) => v - road.points[i - 1][k]));
    }
    const steps = Math.min(Math.max((road.points.length - 1) * road.smoothness, Math.ceil(length / 0.6)), 2000);
    const columns = Math.min(Math.max(Math.ceil(road.width / 0.8), 2), 12);
    const lift = chain.reduce((s, t) => s * (t.scale.y || 1), 1);
    const rows = [];
    for (let i = 0; i <= steps; i++) {
      const p = curve.getPoint(i / steps);
      const t = curve.getTangent(i / steps);
      const flat = Math.hypot(t.x, t.z) || 1;
      const sx = (-t.z / flat) * road.width;
      const sz = (t.x / flat) * road.width;
      const row = [];
      for (let c = 0; c <= columns; c++) {
        const k = c / columns - 0.5;
        const point = [p.x + sx * k, p.y, p.z + sz * k];
        const world = toWorld(chain, point);
        const floor = ground.length ? groundHeight(ground, world[0], world[2]) : null;
        if (floor !== null) point[1] += Math.max(floor - world[1], 0) / lift;
        point[1] += 0.08;
        row.push(point);
      }
      rows.push(row);
    }
    return { rows, left: rows.map((r) => r[0]), right: rows.map((r) => r[r.length - 1]) };
  }

  /** A strip of quads between two point rows. */
  function ribbon(THREE, a, b, material) {
    const positions = [];
    const uvs = [];
    const indices = [];
    let run = 0;
    a.forEach((p, i) => {
      if (i) run += Math.hypot(p[0] - a[i - 1][0], p[2] - a[i - 1][2]);
      positions.push(...p, ...b[i]);
      uvs.push(0, run / 4, 1, run / 4);
      if (i) {
        const k = i * 2;
        indices.push(k - 2, k - 1, k, k - 1, k + 1, k);
      }
    });
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
    geometry.setIndex(indices);
    geometry.computeVertexNormals();
    const mesh = new THREE.Mesh(geometry, material);
    mesh.receiveShadow = true;
    return mesh;
  }

  /** Meshes for a road: the surface first, then optional curbs or barriers. */
  function roadMeshes(THREE, road, surface, ground, chain) {
    const edges = roadEdges(THREE, road, ground, chain);
    if (!edges) return [];
    surface.side = THREE.DoubleSide;
    // One strip per column, merged by sharing the material
    const meshes = [];
    for (let c = 1; c < edges.rows[0].length; c++) {
      meshes.push(ribbon(THREE, edges.rows.map((r) => r[c - 1]), edges.rows.map((r) => r[c]), surface));
    }
    if (road.edges !== 'none') {
      const height = road.edges === 'barriers' ? 0.9 : 0.18;
      for (const side of [edges.left, edges.right]) {
        const top = side.map((p) => [p[0], p[1] + height, p[2]]);
        meshes.push(ribbon(THREE, side, top, new THREE.MeshStandardMaterial({
          color: road.edges === 'barriers' ? '#b8bec9' : '#d9d9d9', side: THREE.DoubleSide,
        })));
      }
    }
    return meshes;
  }

  /* ---------- Ground collision ---------- */
  /** Position, Y rotation and scale through the parent chain. */
  function toWorld(chain, point) {
    let [x, y, z] = point;
    for (const { position, rotation, scale } of chain) {
      const a = (rotation.y * Math.PI) / 180;
      const sx = x * scale.x;
      const sz = z * scale.z;
      x = position.x + sx * Math.cos(a) + sz * Math.sin(a);
      z = position.z - sx * Math.sin(a) + sz * Math.cos(a);
      y = position.y + y * scale.y;
    }
    return [x, y, z];
  }

  /** Parent chain of transforms, nearest first. */
  function chainOf(byId, node) {
    const chain = [];
    for (let n = node; n; n = byId.get(n.parentId)) chain.push(n.transform);
    return chain;
  }

  /** Plain-data colliders for every visible terrain and road (safe to post). */
  function colliders(THREE, nodes) {
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const out = [];
    for (const node of nodes) {
      const { terrain } = node.components;
      if (terrain && node.visible) {
        out.push({ terrain: { ...terrain, heights: terrainHeights(terrain) }, chain: chainOf(byId, node) });
      }
    }
    const hills = out.slice();
    for (const node of nodes) {
      const { road } = node.components;
      if (!road || !node.visible) continue;
      const chain = chainOf(byId, node);
      const edges = roadEdges(THREE, road, hills, chain);
      if (!edges) continue;
      const rows = edges.rows.map((row) => row.map((p) => toWorld(chain, p)));
      const triangles = [];
      const segments = [];
      const height = road.edges === 'barriers' ? 0.9 : road.edges === 'curbs' ? 0.18 : 0;
      for (let i = 1; i < rows.length; i++) {
        const [a, b] = [rows[i - 1], rows[i]];
        for (let c = 1; c < a.length; c++) triangles.push([a[c - 1], a[c], b[c - 1]], [a[c], b[c], b[c - 1]]);
        const last = a.length - 1;
        segments.push([a[0], a[last], b[0], b[last], height]);
      }
      const line = rows.map((row) => [(row[0][0] + row[row.length - 1][0]) / 2, (row[0][2] + row[row.length - 1][2]) / 2]);
      out.push({ triangles, segments, line, width: road.width });
    }
    // Solid water is a flat floor; "water" lets planting and roads ignore it
    for (const node of nodes) {
      const { water } = node.components;
      if (!water?.solid || !node.visible) continue;
      out.push({ terrain: { size: water.size, segments: 4, heights: new Array(25).fill(0) }, chain: chainOf(byId, node), water: true });
    }
    return out;
  }

  /** Faces of the convex hull around a few points, wound counter-clockwise from outside. */
  function hull(points) {
    const sub3 = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
    const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    const faces = new Map();
    for (let i = 0; i < points.length; i++) {
      for (let j = 0; j < points.length; j++) {
        for (let k = 0; k < points.length; k++) {
          if (i === j || j === k || i === k) continue;
          let n = cross(sub3(points[j], points[i]), sub3(points[k], points[i]));
          const length = Math.hypot(...n);
          if (length < 1e-8) continue;
          n = n.map((v) => v / length);
          const on = [];
          if (!points.every((p, at) => {
            const d = dot(n, sub3(p, points[i]));
            if (Math.abs(d) < 1e-5) on.push(at);
            return d < 1e-5;
          })) continue;
          const key = on.join();
          if (faces.has(key)) continue;
          const mid = on.reduce((s, at) => s.map((v, x) => v + points[at][x] / on.length), [0, 0, 0]);
          const u = sub3(points[on[0]], mid);
          const v = cross(n, u);
          const angle = (at) => Math.atan2(dot(sub3(points[at], mid), v), dot(sub3(points[at], mid), u));
          faces.set(key, on.slice().sort((a, b) => angle(a) - angle(b)));
        }
      }
    }
    return [...faces.values()];
  }

  /** A box minus axis-aligned holes, as smaller boxes, so doorways can be walked through. */
  function holeBoxes(size, holes) {
    const limits = holes.map((h) => [0, 1, 2].map((a) => [h.position[a] - h.size[a] / 2, h.position[a] + h.size[a] / 2]));
    const cuts = [0, 1, 2].map((a) => {
      const half = size[a] / 2;
      const marks = [-half, half, ...limits.flatMap((l) => l[a])].map((v) => Math.min(Math.max(v, -half), half));
      return [...new Set(marks.map((v) => Math.round(v * 1000) / 1000))].sort((x, y) => x - y);
    });
    const boxes = [];
    for (let i = 1; i < cuts[0].length; i++) {
      for (let j = 1; j < cuts[1].length; j++) {
        for (let k = 1; k < cuts[2].length; k++) {
          const span = [[cuts[0][i - 1], cuts[0][i]], [cuts[1][j - 1], cuts[1][j]], [cuts[2][k - 1], cuts[2][k]]];
          const centre = span.map(([a, b]) => (a + b) / 2);
          // A hole that reaches through the wall may be deeper than it; that is fine
          if (limits.some((l) => l.every(([a, b], x) => centre[x] > a && centre[x] < b))) continue;
          boxes.push({ shape: 'box', size: span.map(([a, b]) => b - a), offset: centre });
        }
      }
    }
    return boxes;
  }

  /** What the simulation needs to know about each node that has physics. */
  function bodySpecs(nodes) {
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const specs = new Map();
    const sizeOf = (type, shape, s) => {
      const base = type === 'vehicle' ? [2, 0.8, 4] : shape === 'capsule' ? [0.8, 1.6, 0.8] : [1, 1, 1];
      return [Math.abs(s.x) * base[0], Math.abs(s.y) * base[1], Math.abs(s.z) * base[2]];
    };
    for (const node of nodes) {
      const { physics } = node.components;
      const isCar = physics?.body === 'vehicle' || Boolean(node.components.vehicle);
      const vehicle = isCar ? { acceleration: 12, brake: 20, steer: 0.5, controls: true, ...node.components.vehicle } : null;
      if (!physics || physics.body === 'none' || physics.isTrigger || node.type.endsWith('2D') || !node.visible) continue;
      // Moving bodies must be top level; static geometry may be nested
      if (physics.body !== 'static' && node.parentId) continue;
      const chain = chainOf(byId, node);
      const origin = toWorld(chain, [0, 0, 0]);
      const scale = ['x', 'y', 'z'].reduce((o, k) => ({ ...o, [k]: chain.reduce((v, t) => v * t.scale[k], 1) }), {});
      const shapes = [];
      for (const child of nodes) {
        const c = child.components.physics;
        if (child.parentId !== node.id || !child.type.startsWith('CollisionShape') || !c) continue;
        const { position: p, scale: s } = child.transform;
        shapes.push({
          shape: c.shape,
          size: sizeOf(vehicle ? '' : child.type, c.shape, { x: s.x * scale.x, y: s.y * scale.y, z: s.z * scale.z }),
          offset: [p.x * scale.x, p.y * scale.y, p.z * scale.z],
        });
      }
      // A car's first shape is its chassis, which the wheels are placed around
      if (!shapes.length || vehicle) {
        shapes.unshift({ shape: physics.shape, size: sizeOf(vehicle ? 'vehicle' : '', physics.shape, scale), offset: [0, 0, 0] });
      }
      const character = !vehicle && (physics.body === 'character' || (node.type === 'CharacterBody3D' && physics.body !== 'static'));
      const main = shapes[0];
      if (physics.shape === 'points' && physics.points?.length >= 4 && !vehicle) {
        const points = physics.points.map((p) => [p[0] * scale.x, p[1] * scale.y, p[2] * scale.z]);
        const span = [0, 1, 2].map((a) => [Math.min(...points.map((p) => p[a])), Math.max(...points.map((p) => p[a]))]);
        Object.assign(main, { shape: 'points', points, faces: hull(points), size: span.map(([a, b]) => b - a), offset: [0, 0, 0] });
      } else if (node.components.cut?.holes.length && main.shape === 'box' && !vehicle) {
        shapes.splice(0, 1, ...holeBoxes(main.size, node.components.cut.holes));
      }
      specs.set(node.id, {
        type: character || vehicle ? 'dynamic' : physics.body === 'character' ? 'dynamic' : physics.body,
        mass: physics.mass, friction: physics.friction, restitution: physics.restitution,
        shapes, character, vehicle,
        world: node.parentId ? {
          position: { x: origin[0], y: origin[1], z: origin[2] },
          rotation: { x: node.transform.rotation.x, y: chain.reduce((a, t) => a + t.rotation.y, 0), z: node.transform.rotation.z },
        } : null,
      });
    }
    return specs;
  }

  /** Highest ground under world (x, z), or null when there is none. */
  function groundHeight(list, x, z) {
    let best = null;
    const keep = (y) => { if (y !== null && (best === null || y > best)) best = y; };
    for (const item of list) {
      if (item.terrain) {
        let px = x;
        let pz = z;
        for (let i = item.chain.length - 1; i >= 0; i--) {  // world -> local
          const { position, rotation, scale } = item.chain[i];
          const a = (rotation.y * Math.PI) / 180;
          const dx = px - position.x;
          const dz = pz - position.z;
          px = (dx * Math.cos(a) - dz * Math.sin(a)) / (scale.x || 1);
          pz = (dx * Math.sin(a) + dz * Math.cos(a)) / (scale.z || 1);
        }
        const local = terrainHeightAt(item.terrain, px, pz);
        if (local !== null) keep(toWorld(item.chain, [px, local, pz])[1]);
        continue;
      }
      for (const [a, b, c] of item.triangles) {
        const det = (b[2] - c[2]) * (a[0] - c[0]) + (c[0] - b[0]) * (a[2] - c[2]);
        if (!det) continue;
        const u = ((b[2] - c[2]) * (x - c[0]) + (c[0] - b[0]) * (z - c[2])) / det;
        const v = ((c[2] - a[2]) * (x - c[0]) + (a[0] - c[0]) * (z - c[2])) / det;
        if (u >= -1e-6 && v >= -1e-6 && u + v <= 1 + 1e-6) keep(u * a[1] + v * b[1] + (1 - u - v) * c[1]);
      }
    }
    return best;
  }

  /* ---------- On-screen controls (touch, pen and mouse) ---------- */
  /**
   * Draws HUD nodes on `canvas` and turns presses into key codes and a joystick
   * vector. Positions use a 960x540 layout: the sign of x/y picks the screen
   * edge the control sticks to.
   */
  function createHud(canvas, getNodes) {
    const pointers = new Map();  // pointerId -> { id, dx, dy }
    const tapped = new Set();
    const ctx = canvas.getContext('2d');
    let items = [];

    function layout() {
      const width = canvas.clientWidth;
      const height = canvas.clientHeight;
      const s = clamp(Math.min(width / 960, height / 540), 0.6, 1.5);
      items = getNodes().filter((n) => HUD_TYPES.includes(n.type) && n.visible !== false).map((node) => {
        const { x, y } = node.transform.position;
        const control = node.components.control ?? {};
        const size = (control.size ?? 80) * s;
        return {
          node,
          control,
          size,
          x: clamp(x < 0 ? (480 + x) * s : x > 0 ? width - (480 - x) * s : width / 2, size / 2, Math.max(width - size / 2, size / 2)),
          y: clamp(y < 0 ? (270 + y) * s : y > 0 ? height - (270 - y) * s : height / 2, size / 2, Math.max(height - size / 2, size / 2)),
        };
      });
      return { width, height };
    }

    const isStick = (item) => item.node.type.startsWith('VirtualJoystick');

    function input() {
      const held = new Set();
      let x = 0;
      let y = 0;
      for (const press of pointers.values()) {
        const item = items.find((i) => i.node.id === press.id);
        if (!item) continue;
        if (!isStick(item)) {
          if (item.node.type !== 'Label') held.add(item.control.action || 'Space');
          continue;
        }
        const length = Math.hypot(press.dx, press.dy) / (item.size / 2);
        const scale = 1 / Math.max(length, 1) / (item.size / 2);
        x = press.dx * scale;
        y = press.dy * scale;
      }
      if (x < -0.35) held.add('ArrowLeft');
      if (x > 0.35) held.add('ArrowRight');
      if (y < -0.35) held.add('ArrowUp');
      if (y > 0.35) held.add('ArrowDown');
      tapped.forEach((code) => held.add(code));
      return { held: [...held], joystick: { x, y } };
    }

    const point = (e) => {
      const rect = canvas.getBoundingClientRect();
      return [e.clientX - rect.left, e.clientY - rect.top];
    };

    canvas.style.touchAction = 'none';
    canvas.addEventListener('pointerdown', (e) => {
      const [px, py] = point(e);
      const item = items.findLast((i) => i.node.type !== 'Label' && Math.hypot(px - i.x, py - i.y) <= i.size / 2);
      if (!item) return;
      e.preventDefault();
      canvas.setPointerCapture(e.pointerId);
      pointers.set(e.pointerId, { id: item.node.id, dx: px - item.x, dy: py - item.y });
      if (!isStick(item)) tapped.add(item.control.action || 'Space');
    });
    canvas.addEventListener('pointermove', (e) => {
      const press = pointers.get(e.pointerId);
      const item = press && items.find((i) => i.node.id === press.id);
      if (!item) return;
      const [px, py] = point(e);
      press.dx = px - item.x;
      press.dy = py - item.y;
    });
    const release = (e) => pointers.delete(e.pointerId);
    canvas.addEventListener('pointerup', release);
    canvas.addEventListener('pointercancel', release);
    canvas.addEventListener('lostpointercapture', release);

    return {
      input,
      /** Call once a press has been delivered to the scripts. */
      consume: () => tapped.clear(),
      draw() {
        const dpr = Math.min(window.devicePixelRatio, 2);
        const { width, height } = layout();
        if (canvas.width !== Math.round(width * dpr)) canvas.width = Math.round(width * dpr);
        if (canvas.height !== Math.round(height * dpr)) canvas.height = Math.round(height * dpr);
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, width, height);
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        for (const item of items) {
          const { node, control, size, x, y } = item;
          const press = [...pointers.values()].find((p) => p.id === node.id);
          ctx.font = `600 ${Math.max(size / 4, 13)}px system-ui`;
          if (node.type === 'Label') {
            ctx.fillStyle = '#ffffff';
            ctx.fillText(control.label || node.name, x, y);
            continue;
          }
          ctx.fillStyle = press && !isStick(item) ? 'rgba(108,140,255,.85)' : 'rgba(255,255,255,.22)';
          ctx.beginPath();
          ctx.arc(x, y, size / 2, 0, Math.PI * 2);
          ctx.fill();
          if (isStick(item)) {
            const length = press ? Math.max(Math.hypot(press.dx, press.dy) / (size / 2), 1) : 1;
            ctx.fillStyle = 'rgba(255,255,255,.7)';
            ctx.beginPath();
            ctx.arc(x + (press?.dx ?? 0) / length, y + (press?.dy ?? 0) / length, size / 5, 0, Math.PI * 2);
            ctx.fill();
          } else {
            ctx.fillStyle = '#ffffff';
            ctx.fillText(control.label || node.name, x, y, size * 0.9);
          }
        }
      },
    };
  }

  return {
    hull, QUALITY, HUD_TYPES, BODY_TYPES, applyQuality, terrainHeights, brush, terrainHeightAt,
    terrainGeometry, updateTerrain, roadEdges, roadMeshes, colliders, bodySpecs, chainOf, groundHeight, createHud,
  };
}

export const forge = forgeRuntime();

/**
 * Forge Desktop Engine: js/physics.js
 *
 * cannon-es simulation. Runs inside the script worker, in the editor and in
 * exported games. forgePhysics() is stringified, so it must not use anything
 * from outside its own body. CANNON is passed in.
 *
 * NODE FIELDS used here: position, rotation (degrees), body (spec from
 * runtime.bodySpecs), velocity, throttle / steering / brake (vehicles).
 */
export function forgePhysics() {
  const GRAVITY = 9.82;
  const RAD = Math.PI / 180;

  /** Quaternion -> XYZ Euler degrees (the order three.js uses). */
  function toDegrees({ x, y, z, w }) {
    const m13 = Math.min(Math.max(2 * (x * z + w * y), -1), 1);
    const flat = Math.abs(m13) < 0.9999999;
    return {
      x: (flat ? Math.atan2(2 * (w * x - y * z), 1 - 2 * (x * x + y * y)) : Math.atan2(2 * (y * z + w * x), 1 - 2 * (x * x + z * z))) / RAD,
      y: Math.asin(m13) / RAD,
      z: (flat ? Math.atan2(2 * (w * z - x * y), 1 - 2 * (y * y + z * z)) : 0) / RAD,
    };
  }

  function createSim(CANNON, nodes, colliders, groundAt = null) {
    const vec = (x = 0, y = 0, z = 0) => new CANNON.Vec3(x, y, z);
    const world = new CANNON.World({ gravity: vec(0, -GRAVITY, 0) });
    world.allowSleep = false;
    // Contact values multiply, so level geometry is neutral and bodies decide
    const level = new CANNON.Material({ friction: 1, restitution: 1 });
    const staticBody = () => new CANNON.Body({ mass: 0, material: level });

    /* ---------- Terrain and roads ---------- */
    for (const item of colliders) {
      if (item.terrain) {
        const { size, segments, heights } = item.terrain;
        const n = segments + 1;
        // Only the node's own position, Y rotation and scale are used
        const { position: p, rotation: r, scale: s } = item.chain[0];
        const data = [];
        for (let i = 0; i < n; i++) {
          data.push([]);
          for (let j = 0; j < n; j++) data[i].push(heights[(segments - j) * n + i] * s.y);
        }
        const body = staticBody();
        body.addShape(new CANNON.Heightfield(data, { elementSize: (size / segments) * s.x }));
        const turn = new CANNON.Quaternion().setFromEuler(0, r.y * RAD, 0);
        const tip = new CANNON.Quaternion().setFromEuler(-Math.PI / 2, 0, 0);
        body.quaternion.copy(turn.mult(tip));
        const corner = new CANNON.Quaternion().setFromEuler(0, r.y * RAD, 0)
          .vmult(vec((-size / 2) * s.x, 0, (size / 2) * s.x));
        body.position.set(p.x + corner.x, p.y, p.z + corner.z);
        world.addBody(body);
        continue;
      }
      for (const [a, b, c, d, height] of item.segments ?? []) {
        // a-b start edge, c-d end edge (left, right)
        const from = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2];
        const to = [(c[0] + d[0]) / 2, (c[1] + d[1]) / 2, (c[2] + d[2]) / 2];
        const dx = to[0] - from[0];
        const dy = to[1] - from[1];
        const dz = to[2] - from[2];
        const length = Math.hypot(dx, dy, dz);
        if (length < 0.01) continue;
        const rotation = new CANNON.Quaternion().setFromEuler(
          -Math.atan2(dy, Math.hypot(dx, dz)), Math.atan2(dx, dz), 0, 'YXZ');
        const slab = (ax, ay, az, hx, hy) => {
          const body = staticBody();
          body.addShape(new CANNON.Box(vec(hx, hy, length / 2 + 0.05)));
          body.quaternion.copy(rotation);
          body.position.set(ax, ay, az);
          world.addBody(body);
        };
        const width = Math.hypot(b[0] - a[0], b[2] - a[2]);
        slab((from[0] + to[0]) / 2, (from[1] + to[1]) / 2 - 0.1, (from[2] + to[2]) / 2, width / 2, 0.1);
        if (height) {
          slab((a[0] + c[0]) / 2, (a[1] + c[1]) / 2 + height / 2, (a[2] + c[2]) / 2, 0.08, height / 2);
          slab((b[0] + d[0]) / 2, (b[1] + d[1]) / 2 + height / 2, (b[2] + d[2]) / 2, 0.08, height / 2);
        }
      }
    }

    /* ---------- Node bodies ---------- */
    function addShape(body, { shape, size: [x, y, z], offset: [ox, oy, oz], points, faces }) {
      const at = vec(ox, oy, oz);
      if (shape === 'points' && faces.length >= 4) {
        body.addShape(new CANNON.ConvexPolyhedron({ vertices: points.map((p) => vec(...p)), faces }), at);
        return;
      }
      if (shape === 'sphere') body.addShape(new CANNON.Sphere(Math.max(x, y, z) / 2), at);
      else if (shape === 'capsule') {  // two spheres joined by a cylinder
        const radius = Math.max(x, z) / 2;
        const half = Math.max(y / 2 - radius, 0);
        body.addShape(new CANNON.Sphere(radius), vec(ox, oy + half, oz));
        body.addShape(new CANNON.Sphere(radius), vec(ox, oy - half, oz));
        if (half) body.addShape(new CANNON.Cylinder(radius, radius, half * 2, 10), at);
      } else body.addShape(new CANNON.Box(vec(x / 2, y / 2, z / 2)), at);
    }

    const items = [];
    for (const node of nodes) {
      const spec = node.body;
      if (!spec) continue;
      const body = new CANNON.Body({
        mass: spec.type === 'dynamic' ? Math.max(spec.mass, 0.01) : 0,
        type: spec.type === 'dynamic' ? CANNON.Body.DYNAMIC : spec.type === 'kinematic' ? CANNON.Body.KINEMATIC : CANNON.Body.STATIC,
        material: new CANNON.Material({ friction: spec.character ? 0 : spec.friction, restitution: spec.restitution }),
      });
      spec.shapes.forEach((shape) => addShape(body, shape));
      const start = spec.world ?? node;
      body.position.set(start.position.x, start.position.y, start.position.z);
      body.quaternion.setFromEuler(start.rotation.x * RAD, start.rotation.y * RAD, start.rotation.z * RAD);
      if (spec.character) {
        body.fixedRotation = true;
        body.updateMassProperties();
      }
      if (spec.vehicle) {
        body.collisionFilterGroup = 2;  // wheel rays ignore their own chassis
        body.angularDamping = 0.4;
      }
      world.addBody(body);
      node.velocity = { x: 0, y: 0, z: 0 };
      items.push({ node, spec, body, last: { ...node.position }, spin: JSON.stringify(node.rotation), sent: '0,0,0', grounded: false });
    }

    /** Four ray-cast springs with tyre grip, engine and brakes. */
    function drive(item, held, joystick) {
      const { node, spec, body } = item;
      const car = spec.vehicle;
      const [sx, sy, sz] = spec.shapes[0].size;
      const key = (...codes) => codes.some((c) => held.has(c));
      const manual = car.controls;
      const throttle = node.throttle ?? (manual ? -joystick.y || (key('ArrowUp', 'KeyW') ? 1 : 0) - (key('ArrowDown', 'KeyS') ? 1 : 0) : 0);
      const steering = node.steering ?? (manual ? -joystick.x || (key('ArrowLeft', 'KeyA') ? 1 : 0) - (key('ArrowRight', 'KeyD') ? 1 : 0) : 0);
      const braking = node.brake ?? (manual && key('Space') ? 1 : 0);

      const up = body.quaternion.vmult(vec(0, 1, 0));
      const travel = sy / 2 + 0.55;
      const stiffness = (body.mass * GRAVITY) / 4 / 0.2;
      const damping = body.mass * 1.1;
      let touching = 0;
      for (const [wx, wz] of [[-1, 1], [1, 1], [-1, -1], [1, -1]]) {
        const from = body.pointToWorldFrame(vec(wx * sx * 0.48, 0, wz * sz * 0.36));
        const to = vec(from.x - up.x * travel, from.y - up.y * travel, from.z - up.z * travel);
        const hit = new CANNON.RaycastResult();
        world.raycastClosest(from, to, { collisionFilterMask: 1, skipBackfaces: false }, hit);
        if (!hit.hasHit) continue;
        touching++;
        const arm = from.vsub(body.position);
        const speed = body.velocity.vadd(body.angularVelocity.cross(arm));
        const force = Math.max(stiffness * (travel - hit.distance) - damping * speed.dot(up), 0);
        body.applyForce(up.scale(force), arm);

        const angle = wz > 0 ? Math.min(Math.max(steering, -1), 1) * car.steer : 0;
        const forward = body.quaternion.vmult(vec(Math.sin(angle), 0, Math.cos(angle)));
        const side = body.quaternion.vmult(vec(Math.cos(angle), 0, -Math.sin(angle)));
        const rolling = speed.dot(forward);
        const share = body.mass / 4;
        const level_ = vec(arm.x, 0, arm.z);  // at axle height: less body roll
        body.applyForce(side.scale(-speed.dot(side) * share * 7), level_);
        let push = -rolling * share * 0.25;
        const reversing = throttle < 0 && rolling > 1;
        if (braking || reversing) push -= Math.sign(rolling) * Math.min(Math.abs(rolling) * 8, car.brake) * share;
        else push += throttle * car.acceleration * share;
        body.applyForce(forward.scale(push), level_);
      }
      item.grounded = touching > 0;
    }

    return {
      /** Applies script changes, advances the world, writes results to nodes. */
      step(dt, held, joystick) {
        for (const item of items) {
          const { node, spec, body, last } = item;
          const p = node.position;
          if (node.visible === false) {
            body.collisionResponse = false;
            body.velocity.set(0, 0, 0);
            body.position.set(p.x, p.y, p.z);
            item.last = { ...p };
            continue;
          }
          body.collisionResponse = true;
          if (spec.type === 'static') continue;
          const moved = { x: p.x - last.x, y: p.y - last.y, z: p.z - last.z };
          const set = `${node.velocity.x},${node.velocity.y},${node.velocity.z}`;
          if (set !== item.sent) body.velocity.set(+node.velocity.x || 0, +node.velocity.y || 0, +node.velocity.z || 0);
          if (spec.character) {
            // Script movement becomes velocity, so walls and slopes still apply
            if (set === item.sent && dt > 0) {
              body.velocity.x = moved.x / dt;
              body.velocity.z = moved.z / dt;
            }
            body.position.y += moved.y;
            if (node.jumpSpeed && item.grounded) body.velocity.y = node.jumpSpeed;
            node.jumpSpeed = 0;
          } else {
            if (moved.x || moved.y || moved.z) body.position.set(p.x, p.y, p.z);
            if (JSON.stringify(node.rotation) !== item.spin) {
              body.quaternion.setFromEuler(node.rotation.x * RAD, node.rotation.y * RAD, node.rotation.z * RAD);
            }
          }
          if (spec.vehicle) drive(item, held, joystick);
        }

        world.step(1 / 60, dt, 5);

        for (const item of items) {
          const { node, spec, body } = item;
          if (spec.type === 'static' || node.visible === false) continue;
          // Safety net: a body that tunnelled under the terrain or road is put back on top
          const floor = groundAt?.(body.position.x, body.position.z);
          if (floor !== null && floor !== undefined && body.position.y < floor - 0.3) {
            body.position.y = floor + 1;
            body.velocity.y = 0;
          }
          Object.assign(node.position, { x: body.position.x, y: body.position.y, z: body.position.z });
          if (!spec.character) Object.assign(node.rotation, toDegrees(body.quaternion));
          else item.grounded = world.contacts.some((c) => (c.bi === body && c.ni.y < -0.5) || (c.bj === body && c.ni.y > 0.5));
          Object.assign(node.velocity, { x: body.velocity.x, y: body.velocity.y, z: body.velocity.z });
          item.sent = `${node.velocity.x},${node.velocity.y},${node.velocity.z}`;
          item.last = { ...node.position };
          item.spin = JSON.stringify(node.rotation);
          node.grounded = item.grounded;
        }
      },
    };
  }

  return { createSim, toDegrees };
}

/**
 * Forge Desktop Engine: js/world.js
 *
 * Open-world visuals shared by the editor and exported games: GLB animation,
 * default car mesh, Scatter3D, Foliage3D and Weather3D.
 *
 * forgeWorld() is stringified into exported .html files, so it must not use
 * anything from outside its own body. THREE is passed in.
 */
export function forgeWorld() {
  const LOD = {
    low: { cull: 90, shadow: 0, density: 0.4 },
    medium: { cull: 180, shadow: 40, density: 0.7 },
    high: { cull: 360, shadow: 90, density: 1 },
  };
  const CHUNK = 40;

  /** Small seeded generator, so a seed always gives the same world. */
  function random(seed) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /* ---------- Animation ---------- */
  function createAnimator(THREE, root) {
    let model = null;
    root.traverse((o) => { if (!model && o.animations?.length) model = o; });
    if (!model) return null;
    const mixer = new THREE.AnimationMixer(model);
    let current = null;
    let name = '';
    return {
      names: model.animations.map((c) => c.name),
      /** Cross-fades to a clip; matches "Walk" against "Armature|walk" too. */
      play(next) {
        if (next === name) return;
        name = next;
        const wanted = String(next ?? '').toLowerCase();
        const clip = wanted && (model.animations.find((c) => c.name.toLowerCase() === wanted)
          ?? model.animations.find((c) => c.name.toLowerCase().includes(wanted)));
        const action = clip ? mixer.clipAction(clip) : null;
        if (action === current) return;
        current?.fadeOut(0.2);
        action?.reset().fadeIn(0.2).play();
        current = action;
      },
      update: (dt) => mixer.update(dt),
      dispose() {
        mixer.stopAllAction();
        mixer.uncacheRoot(model);
      },
    };
  }

  /* ---------- Parts: what gets instanced ---------- */
  function part(THREE, geometry, color, y = 0) {
    geometry.translate(0, y, 0);
    return { geometry, material: new THREE.MeshStandardMaterial({ color, roughness: 0.9 }), matrix: new THREE.Matrix4(), owned: true };
  }

  function primitive(THREE, kind, color) {
    if (kind === 'tree') {
      return [part(THREE, new THREE.CylinderGeometry(0.15, 0.22, 1.2, 6), '#7a5232', 0.6),
        part(THREE, new THREE.ConeGeometry(0.9, 2.2, 8), '#3f7d3a', 2.2)];
    }
    if (kind === 'rock') return [part(THREE, new THREE.DodecahedronGeometry(0.6), '#8b8f96', 0.3)];
    if (kind === 'house') {
      const roof = new THREE.ConeGeometry(1.75, 1.1, 4);
      roof.rotateY(Math.PI / 4);
      return [part(THREE, new THREE.BoxGeometry(2.2, 1.6, 2.2), '#d8c7a8', 0.8), part(THREE, roof, '#a4443c', 2.15)];
    }
    if (kind === 'grass') return [part(THREE, new THREE.ConeGeometry(0.07, 0.45, 3), color ?? '#6fae4e', 0.22)];
    return [part(THREE, new THREE.BoxGeometry(1, 1, 1), color ?? '#9aa4b5', 0.5)];
  }

  /** Every mesh of a loaded model, with its placement inside the model. */
  function partsFromModel(model) {
    const parts = [];
    model.updateMatrixWorld(true);
    model.traverse((o) => {
      if (o.isMesh) parts.push({ geometry: o.geometry, material: o.material, matrix: o.matrixWorld.clone() });
    });
    return parts;
  }

  /** Releases only what primitive() created, never a model's shared data. */
  function disposeParts(sets) {
    sets.flat().forEach((p) => {
      if (!p.owned) return;
      p.geometry.dispose();
      p.material.dispose();
    });
  }

  /* ---------- Placement rules ---------- */
  function onRoad(colliders, x, z, margin) {
    return colliders.some((c) => c.line?.some((b, i) => {
      if (!i) return false;
      const a = c.line[i - 1];
      const dx = b[0] - a[0];
      const dz = b[1] - a[1];
      const t = Math.min(Math.max(((x - a[0]) * dx + (z - a[1]) * dz) / (dx * dx + dz * dz || 1), 0), 1);
      return Math.hypot(x - a[0] - dx * t, z - a[1] - dz * t) < c.width / 2 + margin;
    }));
  }

  /** World positions for a Scatter3D node. heightAt(x, z) returns terrain height. */
  function scatterPoints(rules, origin, colliders, heightAt) {
    const next = random(rules.seed);
    const points = [];
    const spacing = Math.max(rules.minSpacing, 0.01);
    const grid = new Map();
    const maxSlope = Math.tan((Math.min(rules.maxSlope, 89) * Math.PI) / 180);

    const crowded = (x, z) => {
      const gx = Math.floor(x / spacing);
      const gz = Math.floor(z / spacing);
      for (let i = gx - 1; i <= gx + 1; i++) {
        for (let j = gz - 1; j <= gz + 1; j++) {
          if (grid.get(`${i},${j}`)?.some((p) => Math.hypot(p.x - x, p.z - z) < spacing)) return true;
        }
      }
      return false;
    };

    for (let attempt = 0; attempt < rules.count * 12 && points.length < rules.count; attempt++) {
      const x = origin.x + (next() - 0.5) * rules.area;
      const z = origin.z + (next() - 0.5) * rules.area;
      // Draw every value up front so one rejection doesn't shift the rest
      const scale = rules.scaleMin + next() * Math.max(rules.scaleMax - rules.scaleMin, 0);
      const turn = next() * Math.PI * 2;
      const variant = next();
      const ground = heightAt(x, z);
      const y = ground ?? origin.y;
      if (y < rules.minHeight || y > rules.maxHeight) continue;
      if (ground !== null) {
        const slope = Math.hypot(
          (heightAt(x + 0.5, z) ?? y) - (heightAt(x - 0.5, z) ?? y),
          (heightAt(x, z + 0.5) ?? y) - (heightAt(x, z - 0.5) ?? y),
        );
        if (slope > maxSlope) continue;
      }
      if (rules.avoidRoads && onRoad(colliders, x, z, rules.margin)) continue;
      if (crowded(x, z)) continue;
      const point = { x, y, z, scale, turn: rules.randomRotationY ? turn : 0, variant };
      const key = `${Math.floor(x / spacing)},${Math.floor(z / spacing)}`;
      if (!grid.has(key)) grid.set(key, []);
      grid.get(key).push(point);
      points.push(point);
    }
    return points;
  }

  function instanced(THREE, source, capacity) {
    const mesh = new THREE.InstancedMesh(source.geometry, source.material, capacity);
    mesh.receiveShadow = true;
    return mesh;
  }

  /** Scatter as InstancedMesh chunks so far chunks can be thinned or hidden. */
  function createScatter(THREE, points, variants, origin) {
    const group = new THREE.Group();
    const cells = new Map();
    for (const p of points) {
      const v = Math.floor(p.variant * variants.length);
      const key = `${v},${Math.floor(p.x / CHUNK)},${Math.floor(p.z / CHUNK)}`;
      if (!cells.has(key)) cells.set(key, { v, list: [] });
      cells.get(key).list.push(p);
    }
    const chunks = [];
    const matrix = new THREE.Matrix4();
    const rotation = new THREE.Quaternion();
    const up = new THREE.Vector3(0, 1, 0);
    for (const { v, list } of cells.values()) {
      const meshes = variants[v].map((source) => {
        const mesh = instanced(THREE, source, list.length);
        list.forEach((p, i) => {
          rotation.setFromAxisAngle(up, p.turn);
          matrix.compose(
            new THREE.Vector3(p.x - origin.x, p.y - origin.y, p.z - origin.z),
            rotation, new THREE.Vector3(p.scale, p.scale, p.scale),
          ).multiply(source.matrix);
          mesh.setMatrixAt(i, matrix);
        });
        mesh.computeBoundingSphere();
        group.add(mesh);
        return mesh;
      });
      const average = (axis) => list.reduce((sum, p) => sum + p[axis], 0) / list.length;
      chunks.push({ meshes, total: list.length, center: new THREE.Vector3(average('x'), average('y'), average('z')) });
    }
    return {
      group,
      update(camera, dt, quality) {
        const lod = LOD[quality] ?? LOD.high;
        const eye = camera.getWorldPosition(new THREE.Vector3());
        for (const { meshes, total, center } of chunks) {
          const distance = Math.max(eye.distanceTo(center) - CHUNK / 2, 0);
          for (const mesh of meshes) {
            mesh.visible = distance < lod.cull;
            mesh.castShadow = distance < lod.shadow;
            mesh.count = distance < lod.cull / 2 ? total : Math.ceil(total * lod.density * 0.6);
          }
        }
      },
      dispose: () => disposeParts(variants),
    };
  }

  /** Vertex-shader sway: blade tips move, roots stay put. */
  function windy(material, uniforms) {
    const copy = material.clone();
    copy.onBeforeCompile = (shader) => {
      Object.assign(shader.uniforms, uniforms);
      shader.vertexShader = `uniform float uTime;\nuniform float uWindStrength;\n${shader.vertexShader}`.replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
  float phase = instanceMatrix[3].x * 0.6 + instanceMatrix[3].z * 0.4;
  float bend = max(position.y, 0.0) * uWindStrength;
  transformed.x += sin(uTime * 1.8 + phase) * bend;
  transformed.z += cos(uTime * 1.3 + phase) * bend * 0.6;`,
      );
    };
    copy.customProgramCacheKey = () => 'forge-wind';
    return copy;
  }

  /** Grass that only exists around the camera. Near: swaying blades. Far: one flat triangle. */
  function createFoliage(THREE, rules, origin, colliders, heightAt, parts) {
    const group = new THREE.Group();
    const step = Math.sqrt((Math.PI * rules.radius ** 2) / Math.max(rules.count, 1));
    const reach = Math.ceil(rules.radius / step);
    const capacity = (reach * 2 + 1) ** 2;
    const uniforms = { uTime: { value: 0 }, uWindStrength: { value: rules.wind ?? 0.25 } };
    const make = (source, material) => {
      const mesh = instanced(THREE, { geometry: source, material }, capacity);
      mesh.frustumCulled = false;
      group.add(mesh);
      return mesh;
    };
    const materials = parts.map((p) => (Array.isArray(p.material) ? p.material : windy(p.material, uniforms)));
    const near = parts.map((p, i) => make(p.geometry, materials[i]));
    const card = rules.model ? null : new THREE.BufferGeometry().setFromPoints(
      [new THREE.Vector3(-0.07, 0, 0), new THREE.Vector3(0.07, 0, 0), new THREE.Vector3(0, 0.45, 0)]);
    card?.computeVertexNormals();
    const cardMaterial = card && new THREE.MeshStandardMaterial({ color: rules.color ?? '#6fae4e', side: THREE.DoubleSide, roughness: 1 });
    const far = card && make(card, cardMaterial);
    const matrix = new THREE.Matrix4();
    let last = '';
    return {
      group,
      update(camera, dt, quality, context) {
        uniforms.uTime.value += dt || 0;
        const eye = context?.focus ?? camera.getWorldPosition(new THREE.Vector3());
        const density = (LOD[quality] ?? LOD.high).density;
        const cx = Math.round(eye.x / step);
        const cz = Math.round(eye.z / step);
        const key = `${cx},${cz},${quality}`;
        if (key === last) return;
        last = key;
        let close = 0;
        let distant = 0;
        for (let i = cx - reach; i <= cx + reach; i++) {
          for (let j = cz - reach; j <= cz + reach; j++) {
            const next = random(rules.seed ^ Math.imul(i, 73856093) ^ Math.imul(j, 19349663));
            const x = (i + next() - 0.5) * step;
            const z = (j + next() - 0.5) * step;
            const away = Math.hypot(x - eye.x, z - eye.z);
            if (next() > density || away > rules.radius) continue;
            if (rules.avoidRoads && onRoad(colliders, x, z, 0.4)) continue;
            const size = 0.7 + next() * 0.7;
            matrix.makeRotationY(next() * Math.PI * 2).scale(new THREE.Vector3(size, size, size));
            matrix.setPosition(x - origin.x, (heightAt(x, z) ?? origin.y) - origin.y, z - origin.z);
            if (far && away > rules.radius * 0.5) {
              far.setMatrixAt(distant++, matrix);
            } else {
              near.forEach((mesh, m) => mesh.setMatrixAt(close, matrix.clone().multiply(parts[m].matrix)));
              close++;
            }
          }
        }
        for (const [mesh, used] of [...near.map((m) => [m, close]), ...(far ? [[far, distant]] : [])]) {
          mesh.count = used;
          mesh.instanceMatrix.needsUpdate = true;
        }
      },
      dispose() {
        materials.forEach((m, i) => { if (m !== parts[i].material) m.dispose(); });
        card?.dispose();
        cardMaterial?.dispose();
        near.forEach((m) => m.dispose());
        far?.dispose();
        disposeParts([parts]);
      },
    };
  }

  /** Rain or snow in a box that follows the camera. */
  function createWeather(THREE, rules, origin) {
    const next = random(7);
    const { radius, count } = rules;
    const snow = rules.kind === 'snow';
    const height = 20;
    const positions = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      positions.set([(next() - 0.5) * radius * 2, next() * height, (next() - 0.5) * radius * 2], i * 3);
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    const material = new THREE.PointsMaterial({
      color: snow ? 0xffffff : 0x9fc4ff, size: snow ? 0.14 : 0.07, transparent: true, opacity: 0.85,
    });
    const points = new THREE.Points(geometry, material);
    points.frustumCulled = false;
    const group = new THREE.Group();
    group.add(points);
    const wrap = (v, centre, half) => ((((v - centre + half) % (half * 2)) + half * 2) % (half * 2)) + centre - half;
    return {
      group,
      update(camera, dt, quality, context) {
        const eye = context?.focus ?? camera.getWorldPosition(new THREE.Vector3());
        const drawn = Math.floor(count * (LOD[quality] ?? LOD.high).density);
        geometry.setDrawRange(0, drawn);
        for (let i = 0; i < drawn; i++) {
          const k = i * 3;
          // Stored relative to the node, wrapped around the camera
          positions[k] = wrap(positions[k] + origin.x, eye.x, radius) - origin.x;
          positions[k + 2] = wrap(positions[k + 2] + origin.z, eye.z, radius) - origin.z;
          positions[k + 1] = wrap(positions[k + 1] + origin.y - (snow ? 1.6 : 14) * dt, eye.y, height / 2) - origin.y;
        }
        geometry.attributes.position.needsUpdate = true;
      },
      dispose() {
        geometry.dispose();
        material.dispose();
      },
    };
  }

  /** Simple car shown for VehicleBody3D (2 x 4 metres at scale 1, forward is +z). */
  function createCar(THREE, color = '#d9483b') {
    const group = new THREE.Group();
    const add = (geometry, tint, x, y, z) => {
      const mesh = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ color: tint, roughness: 0.5 }));
      mesh.position.set(x, y, z);
      mesh.castShadow = true;
      group.add(mesh);
    };
    add(new THREE.BoxGeometry(2, 0.6, 4), color, 0, 0, 0);
    add(new THREE.BoxGeometry(1.7, 0.6, 1.8), '#bcd4ee', 0, 0.6, -0.3);
    for (const x of [-1.05, 1.05]) {
      for (const z of [-1.35, 1.35]) {
        const wheel = new THREE.CylinderGeometry(0.42, 0.42, 0.32, 14);
        wheel.rotateZ(Math.PI / 2);
        add(wheel, '#22262e', x, -0.35, z);
      }
    }
    return group;
  }

  /* ---------- Primitive shapes, procedural rigs and their clips ---------- */
  const RIGS = {
    human: ['Idle', 'Walk', 'Run', 'Jump', 'Wave', 'Sit', 'Punch', 'Kick', 'Dance', 'Crouch', 'Climb', 'Swim'],
    quadruped: ['Idle', 'Walk', 'Run', 'Jump'],
    bird: ['Idle', 'Fly', 'Glide'],
    fish: ['Idle', 'Swim'],
  };

  /** Low-poly shapes. Rigged ones are trees of named pivots, centred like their collider. */
  function createShape(THREE, kind, material) {
    const root = new THREE.Group();
    const dark = new THREE.MeshStandardMaterial({ color: '#2a2f3a', roughness: 0.8 });
    const mesh = (parent, geometry, x = 0, y = 0, z = 0, mat = material) => {
      const m = new THREE.Mesh(geometry, mat);
      m.position.set(x, y, z);
      m.castShadow = m.receiveShadow = true;
      parent.add(m);
      return m;
    };
    const box = (parent, w, h, d, x, y, z, mat) => mesh(parent, new THREE.BoxGeometry(w, h, d), x, y, z, mat);
    const joint = (parent, name, x = 0, y = 0, z = 0) => {
      const g = new THREE.Group();
      g.name = `rig_${name}`;
      g.position.set(x, y, z);
      parent.add(g);
      return g;
    };

    if (kind === 'box') box(root, 1, 1, 1);
    else if (kind === 'sphere') mesh(root, new THREE.SphereGeometry(0.5, 24, 16));
    else if (kind === 'capsule') mesh(root, new THREE.CapsuleGeometry(0.4, 0.8, 6, 16));
    else if (kind === 'cylinder') mesh(root, new THREE.CylinderGeometry(0.5, 0.5, 1, 20));
    else if (kind === 'tree') {
      mesh(root, new THREE.CylinderGeometry(0.15, 0.22, 1.2, 8), 0, 0.1, 0, dark);
      mesh(root, new THREE.ConeGeometry(0.9, 2.2, 10), 0, 1.7);
    } else if (kind === 'human') {
      const hips = joint(root, 'hips');
      box(hips, 0.34, 0.14, 0.2);
      const spine = joint(hips, 'spine', 0, 0.07, 0);
      box(spine, 0.4, 0.46, 0.22, 0, 0.23, 0);
      const head = joint(spine, 'head', 0, 0.48, 0);
      mesh(head, new THREE.SphereGeometry(0.15, 16, 12), 0, 0.14, 0);
      box(head, 0.16, 0.04, 0.02, 0, 0.16, 0.14, dark);
      for (const [side, x] of [['L', 1], ['R', -1]]) {
        const arm = joint(spine, `arm${side}`, x * 0.27, 0.42, 0);
        box(arm, 0.1, 0.3, 0.12, 0, -0.14, 0);
        const fore = joint(arm, `fore${side}`, 0, -0.3, 0);
        box(fore, 0.09, 0.3, 0.1, 0, -0.14, 0);
        const leg = joint(hips, `leg${side}`, x * 0.11, -0.05, 0);
        box(leg, 0.14, 0.38, 0.16, 0, -0.18, 0);
        const shin = joint(leg, `shin${side}`, 0, -0.37, 0);
        box(shin, 0.12, 0.38, 0.13, 0, -0.18, 0);
        box(shin, 0.13, 0.07, 0.24, 0, -0.35, 0.05, dark);
      }
    } else if (kind === 'quadruped') {
      const body = joint(root, 'body');
      box(body, 0.55, 0.45, 1.1);
      const neck = joint(body, 'neck', 0, 0.15, 0.5);
      box(neck, 0.22, 0.42, 0.22, 0, 0.17, 0.05);
      const head = joint(neck, 'head', 0, 0.38, 0.1);
      box(head, 0.32, 0.3, 0.4, 0, 0, 0.1);
      box(head, 0.2, 0.05, 0.02, 0, 0.05, 0.31, dark);
      const tail = joint(body, 'tail', 0, 0.15, -0.55);
      box(tail, 0.09, 0.09, 0.45, 0, 0, -0.22);
      for (const [name, x, z] of [['FL', 0.2, 0.42], ['FR', -0.2, 0.42], ['BL', 0.2, -0.42], ['BR', -0.2, -0.42]]) {
        const leg = joint(body, `leg${name}`, x, -0.15, z);
        box(leg, 0.15, 0.65, 0.16, 0, -0.3, 0);
      }
    } else if (kind === 'bird') {
      const body = joint(root, 'body');
      box(body, 0.24, 0.22, 0.55);
      const head = joint(body, 'head', 0, 0.1, 0.3);
      mesh(head, new THREE.SphereGeometry(0.13, 14, 10), 0, 0.04, 0.02);
      box(head, 0.06, 0.05, 0.14, 0, 0.02, 0.18, dark);
      for (const [side, x] of [['L', 1], ['R', -1]]) {
        box(joint(body, `wing${side}`, x * 0.12, 0.05, 0), 0.65, 0.04, 0.32, x * 0.32, 0, 0);
      }
      box(joint(body, 'tail', 0, 0, -0.27), 0.28, 0.03, 0.26, 0, 0, -0.12);
    } else if (kind === 'fish') {
      const body = joint(root, 'body');
      box(body, 0.22, 0.38, 0.6);
      const head = joint(body, 'head', 0, 0, 0.3);
      box(head, 0.18, 0.3, 0.24, 0, 0, 0.11);
      box(head, 0.19, 0.05, 0.05, 0, 0.06, 0.18, dark);
      const tail = joint(body, 'tail', 0, 0, -0.3);
      box(tail, 0.04, 0.36, 0.26, 0, 0, -0.14);
      box(body, 0.03, 0.14, 0.26, 0, 0.26, 0);
    }
    if (RIGS[kind]) root.animations = rigClips(THREE, root, kind);
    return root;
  }

  /*
   * A pose is { joint: [x, y, z] degrees about the model's own axes, move: [y, z] }.
   * The model faces +Z and +Y is up; negative X swings a hanging limb forwards.
   */
  function pose(rig, clip, p) {
    const s = Math.sin(p * Math.PI * 2);
    const c = Math.cos(p * Math.PI * 2);
    const up = Math.max(s, 0);
    const down = Math.max(-s, 0);
    const hop = Math.sin(p * Math.PI);
    if (rig === 'human') {
      const gait = (leg, knee, arm, lean, bob) => ({
        legL: [-leg * s, 0, 0], legR: [leg * s, 0, 0], shinL: [knee * Math.max(c, 0), 0, 0], shinR: [knee * Math.max(-c, 0), 0, 0],
        armL: [arm * s, 0, 4], armR: [-arm * s, 0, -4], foreL: [-arm * 0.6, 0, 0], foreR: [-arm * 0.6, 0, 0],
        spine: [lean, 0, 0], move: [bob * Math.abs(c), 0],
      });
      return {
        Idle: () => ({ spine: [1.5 * s, 0, 0], head: [-s, 0, 0], armL: [0, 0, 4 + s * 2], armR: [0, 0, -4 - s * 2], move: [0.006 * s, 0] }),
        Walk: () => gait(30, 40, 28, 4, 0.02),
        Run: () => gait(52, 90, 65, 14, 0.05),
        Jump: () => ({ legL: [-35 * hop, 0, 0], legR: [-15 * hop, 0, 0], shinL: [65 * hop, 0, 0], shinR: [45 * hop, 0, 0],
          armL: [-150 * hop, 0, 8], armR: [-150 * hop, 0, -8], move: [0.3 * hop, 0] }),
        Wave: () => ({ armR: [0, 0, -155], foreR: [0, 0, 30 * Math.sin(p * Math.PI * 4)], armL: [0, 0, 4], head: [0, 0, 5] }),
        Sit: () => ({ legL: [-90, 0, 0], legR: [-90, 0, 0], shinL: [90, 0, 0], shinR: [90, 0, 0],
          armL: [-35, 0, 4], armR: [-35, 0, -4], spine: [s, 0, 0], move: [-0.22, 0] }),
        Punch: () => ({ armR: [-90 * up, 0, -4], foreR: [-110 * (1 - up), 0, 0], armL: [-45, 0, 4], foreL: [-100, 0, 0],
          spine: [4, 22 * up, 0], legL: [-15, 0, 0], legR: [12, 0, 0] }),
        Kick: () => ({ legR: [-95 * up, 0, 0], shinR: [55 * up * (1 - up), 0, 0], spine: [-10 * up, 0, 0],
          armL: [-30 * up, 0, 25], armR: [30 * up, 0, -25] }),
        Dance: () => ({ hips: [0, 25 * s, 8 * s], spine: [0, -20 * s, -6 * s], armL: [0, 0, 100 + 40 * s], armR: [0, 0, -100 + 40 * s],
          legL: [-25 * up, 0, 0], shinL: [50 * up, 0, 0], legR: [-25 * down, 0, 0], shinR: [50 * down, 0, 0], move: [0.06 * Math.abs(c), 0] }),
        Crouch: () => ({ legL: [-70, 0, 0], legR: [-70, 0, 0], shinL: [115, 0, 0], shinR: [115, 0, 0],
          spine: [25 + 2 * s, 0, 0], armL: [-30, 0, 8], armR: [-30, 0, -8], move: [-0.27, 0] }),
        Climb: () => ({ armL: [-135 - 35 * s, 0, 6], armR: [-135 + 35 * s, 0, -6], foreL: [-30 - 30 * down, 0, 0], foreR: [-30 - 30 * up, 0, 0],
          legL: [-30 + 35 * s, 0, 0], legR: [-30 - 35 * s, 0, 0], shinL: [60, 0, 0], shinR: [60, 0, 0] }),
        Swim: () => ({ hips: [75, 0, 0], head: [-55, 0, 0], armL: [-180 * p, 0, 10], armR: [-180 * ((p + 0.5) % 1), 0, -10],
          legL: [20 * Math.sin(p * Math.PI * 4), 0, 0], legR: [-20 * Math.sin(p * Math.PI * 4), 0, 0], move: [0.02 * s, 0] }),
      }[clip]();
    }
    if (rig === 'quadruped') {
      const legs = (a, b, amp) => ({ legFL: [-amp * a, 0, 0], legBR: [-amp * a, 0, 0], legFR: [-amp * b, 0, 0], legBL: [-amp * b, 0, 0] });
      return {
        Idle: () => ({ neck: [2 * s, 0, 0], tail: [0, 18 * s, 0], move: [0.008 * s, 0] }),
        Walk: () => ({ ...legs(s, -s, 26), neck: [4 * c, 0, 0], tail: [0, 14 * s, 0], move: [0.02 * Math.abs(c), 0] }),
        Run: () => ({ legFL: [-50 * s, 0, 0], legFR: [-50 * s, 0, 0], legBL: [50 * s, 0, 0], legBR: [50 * s, 0, 0],
          body: [6 * c, 0, 0], tail: [15 * s, 0, 0], move: [0.12 * up, 0] }),
        Jump: () => ({ legFL: [-60 * hop, 0, 0], legFR: [-60 * hop, 0, 0], legBL: [55 * hop, 0, 0], legBR: [55 * hop, 0, 0],
          body: [-14 * s, 0, 0], move: [0.55 * hop, 0] }),
      }[clip]();
    }
    if (rig === 'bird') {
      const wings = (a) => ({ wingL: [0, 0, a], wingR: [0, 0, -a] });
      return {
        Idle: () => ({ ...wings(-75), head: [6 * s, 14 * c, 0] }),
        Fly: () => ({ ...wings(48 * s), tail: [8 * c, 0, 0], move: [-0.06 * s, 0] }),
        Glide: () => ({ ...wings(8 + 4 * s), body: [3 * s, 0, 3 * c], move: [0.04 * s, 0] }),
      }[clip]();
    }
    const amp = clip === 'Swim' ? 1 : 0.35;
    return { body: [0, 6 * amp * s, 0], head: [0, -4 * amp * s, 0], tail: [0, -32 * amp * c, 0] };
  }

  /* Bone names used by common rigs, after removing punctuation and prefixes */
  const BONES = {
    hips: /^(rig)?(hips?|pelvis)$/, spine: /^(rig)?(spine(1|01|001)?|chest)$/, head: /^(rig)?head$/,
    neck: /^(rig)?neck(1|01)?$/, body: /^(rig)?(body|spine(1|01|001)?|root|hips?)$/, tail: /^(rig)?tail(1|01|fin)?$/,
    armL: /^(rig)?(leftarm|upperarml|lupperarm|leftupperarm|upperarmleft|arml|larm)$/,
    armR: /^(rig)?(rightarm|upperarmr|rupperarm|rightupperarm|upperarmright|armr|rarm)$/,
    foreL: /^(rig)?(leftforearm|lowerarml|forearml|lforearm|leftlowerarm|forearmleft|forel)$/,
    foreR: /^(rig)?(rightforearm|lowerarmr|forearmr|rforearm|rightlowerarm|forearmright|forer)$/,
    legL: /^(rig)?(leftupleg|thighl|upperlegl|leftupperleg|lthigh|leftthigh|upperlegleft|legl)$/,
    legR: /^(rig)?(rightupleg|thighr|upperlegr|rightupperleg|rthigh|rightthigh|upperlegright|legr)$/,
    shinL: /^(rig)?(leftleg|shinl|calfl|lowerlegl|leftlowerleg|lcalf|leftshin)$/,
    shinR: /^(rig)?(rightleg|shinr|calfr|lowerlegr|rightlowerleg|rcalf|rightshin)$/,
    legFL: /^(rig)?(legfl|frontlegl|frontleftleg|flleg|leftfrontleg)$/, legFR: /^(rig)?(legfr|frontlegr|frontrightleg|frleg|rightfrontleg)$/,
    legBL: /^(rig)?(legbl|backlegl|backleftleg|blleg|leftbackleg)$/, legBR: /^(rig)?(legbr|backlegr|backrightleg|brleg|rightbackleg)$/,
    wingL: /^(rig)?(wingl|leftwing|lwing|wing1l)$/, wingR: /^(rig)?(wingr|rightwing|rwing|wing1r)$/,
  };

  /** Logical joint name -> object, for procedural rigs and most humanoid GLBs. */
  function findJoints(root, names) {
    const joints = {};
    root.traverse((o) => {
      if (!o.name) return;
      const plain = o.name.toLowerCase().replace(/mixamorig\d*|[^a-z0-9]/g, '');
      for (const name of names) if (!joints[name] && BONES[name].test(plain)) joints[name] = o;
    });
    return joints;
  }

  /** AnimationClips for every clip of a character type that this model has bones for. */
  function rigClips(THREE, root, rig, map = null) {
    if (!RIGS[rig]) return [];
    root.updateMatrixWorld(true);
    const wanted = Object.keys(pose(rig, RIGS[rig][0], 0.25)).concat(
      ...RIGS[rig].map((clip) => Object.keys(pose(rig, clip, 0.25))));
    const joints = findJoints(root, [...new Set(wanted.filter((n) => n !== 'move'))]);
    // Manual bone-name mapping (retargeting) wins over automatic matching
    for (const [name, bone] of Object.entries(map ?? {})) {
      const found = bone && root.getObjectByName(bone);
      if (found) joints[name] = found;
    }
    if (!Object.keys(joints).length) return [];

    const position = (o) => new THREE.Vector3().setFromMatrixPosition(o.matrixWorld);
    const rootSpace = root.getWorldQuaternion(new THREE.Quaternion()).invert();
    const bases = {};
    for (const [name, joint] of Object.entries(joints)) {
      const parent = rootSpace.clone().multiply(joint.parent.getWorldQuaternion(new THREE.Quaternion()));
      // T-pose and A-pose arms are first brought down to hang at the sides
      let align = new THREE.Quaternion();
      const elbow = name === 'armL' ? joints.foreL : name === 'armR' ? joints.foreR : null;
      if (elbow) {
        const along = position(elbow).sub(position(joint)).normalize().applyQuaternion(rootSpace);
        if (along.lengthSq() > 0.5) align = new THREE.Quaternion().setFromUnitVectors(along, new THREE.Vector3(0, -1, 0));
      }
      bases[name] = { parent, align, rest: joint.quaternion.clone() };
    }

    const mover = joints.hips ?? joints.body;
    const height = new THREE.Box3().setFromObject(root).getSize(new THREE.Vector3()).y || 1.6;
    const unit = height / ({ human: 1.6, quadruped: 1.4, bird: 0.4, fish: 0.5 }[rig]);
    const DEG = Math.PI / 180;

    return RIGS[rig].map((clip) => {
      const length = { Idle: 3, Walk: 1.1, Run: 0.65, Jump: 0.9, Glide: 3, Fly: 0.6, Sit: 3, Crouch: 3, Dance: 1.4, Swim: 1.6 }[clip] ?? 1;
      const frames = 25;
      const times = Array.from({ length: frames }, (_, i) => (i / (frames - 1)) * length);
      const poses = times.map((_, i) => pose(rig, clip, i / (frames - 1)));
      const tracks = Object.entries(joints).map(([name, joint]) => {
        const { parent, align, rest } = bases[name];
        const values = poses.flatMap((frame) => {
          const [x, y, z] = frame[name] ?? [0, 0, 0];
          const turn = new THREE.Quaternion().setFromEuler(new THREE.Euler(x * DEG, y * DEG, z * DEG)).multiply(align);
          // Rotate in model space, whatever way the bone's own axes point
          return parent.clone().invert().multiply(turn).multiply(parent).multiply(rest).toArray();
        });
        return new THREE.QuaternionKeyframeTrack(`${joint.name}.quaternion`, times, values);
      });
      if (mover) {
        const scale = mover.parent.getWorldScale(new THREE.Vector3()).y / (root.getWorldScale(new THREE.Vector3()).y || 1);
        const { parent } = bases[joints.hips ? 'hips' : 'body'];
        const values = poses.flatMap((frame) => {
          const [y, z] = frame.move ?? [0, 0];
          const shift = new THREE.Vector3(0, y * unit, z * unit).applyQuaternion(parent.clone().invert()).divideScalar(scale || 1);
          return shift.add(mover.position).toArray();
        });
        tracks.push(new THREE.VectorKeyframeTrack(`${mover.name}.position`, times, values));
      }
      return new THREE.AnimationClip(clip, length, tracks);
    });
  }

  /* ---------- Audio (Web Audio API) ---------- */
  function createAudio() {
    let context = null;
    let bus = null;
    const levels = { master: 1, music: 1, sfx: 1, voice: 1 };
    const buffers = new Map();
    const playing = new Set();
    const ready = () => {
      if (!context) {
        context = new (window.AudioContext || window.webkitAudioContext)();
        bus = {};
        for (const name of Object.keys(levels)) {
          bus[name] = context.createGain();
          bus[name].gain.value = levels[name];
          bus[name].connect(name === 'master' ? context.destination : bus.master);
        }
      }
      if (context.state === 'suspended') context.resume();
      return context;
    };
    async function load(url) {
      if (!buffers.has(url)) {
        buffers.set(url, fetch(url).then((r) => r.arrayBuffer()).then((bytes) => ready().decodeAudioData(bytes)));
        buffers.get(url).catch(() => buffers.delete(url));
      }
      return buffers.get(url);
    }
    const ramp = (gain, value, seconds) => {
      const now = context.currentTime;
      gain.cancelScheduledValues(now);
      gain.setValueAtTime(gain.value, now);
      gain.linearRampToValueAtTime(value, now + Math.max(seconds, 0.01));
    };
    let generation = 0;
    return {
      /** settings: { volume, pitch, speed, loop, spatial, bus, maxDistance, fade }; position: {x, y, z}. */
      async play(url, settings = {}, position = null) {
        const asked = generation;
        const ctx = ready();
        const buffer = await load(url);
        if (asked !== generation) return null;  // stopped while loading
        const source = ctx.createBufferSource();
        source.buffer = buffer;
        source.loop = Boolean(settings.loop);
        source.playbackRate.value = Math.min(Math.max((settings.pitch ?? 1) * (settings.speed ?? 1), 0.25), 4);
        const gain = ctx.createGain();
        gain.gain.value = 0;
        let out = source.connect(gain);
        if (settings.spatial && position) {
          const panner = ctx.createPanner();
          panner.panningModel = 'HRTF';
          panner.distanceModel = 'linear';  // silent at maxDistance
          panner.refDistance = 2;
          panner.maxDistance = Math.max(settings.maxDistance ?? 40, 3);
          panner.positionX.value = position.x;
          panner.positionY.value = position.y;
          panner.positionZ.value = position.z;
          out = out.connect(panner);
        }
        out.connect(bus[settings.bus] ?? bus.sfx);
        const entry = { source, gain };
        source.onended = () => { playing.delete(entry); out.disconnect(); };
        playing.add(entry);
        source.start();
        ramp(gain.gain, settings.volume ?? 1, settings.fade ?? 0.02);
        return source;
      },
      /** Smoothly changes a bus: master, music, sfx or voice. */
      setBus(name, value, seconds = 0.15) {
        if (!(name in levels)) return;
        levels[name] = Math.min(Math.max(Number(value) || 0, 0), 1);
        if (bus) ramp(bus[name].gain, levels[name], seconds);
      },
      levels: () => ({ ...levels }),
      /** Drops a decoded buffer when its file is removed. */
      forget: (url) => buffers.delete(url),
      /** Keeps spatial sound relative to the camera. */
      listen(camera) {
        if (!context) return;
        const e = camera.matrixWorld.elements;
        const l = context.listener;
        if (!l.positionX) return;
        l.positionX.value = e[12]; l.positionY.value = e[13]; l.positionZ.value = e[14];
        l.forwardX.value = -e[8]; l.forwardY.value = -e[9]; l.forwardZ.value = -e[10];
        l.upX.value = e[4]; l.upY.value = e[5]; l.upZ.value = e[6];
      },
      pause: (paused) => (paused ? context?.suspend() : context?.resume()),
      stop(fade = 0.15) {
        generation++;
        context?.resume();
        playing.forEach(({ source, gain }) => {
          ramp(gain.gain, 0, fade);
          source.stop(context.currentTime + fade);
        });
        playing.clear();
      },
    };
  }

  /* ---------- Rendering: shadows, level of detail, wireframe ---------- */
  const drawable = (o) => o.isMesh && !o.isInstancedMesh && !o.userData.isCollider && !o.userData.editorOnly && !o.userData.rigOverlay && !o.userData.effect;

  /** Meshes of one node, without those belonging to child nodes. */
  function ownMeshes(root) {
    const found = [];
    const walk = (o) => {
      if (o !== root && o.userData.forgeId !== undefined) return;
      if (drawable(o)) found.push(o);
      o.children.forEach(walk);
    };
    walk(root);
    return found;
  }

  const triangles = (g) => Math.floor((g.index ? g.index.count : g.attributes?.position?.count ?? 0) / 3);
  const countTriangles = (root) => ownMeshes(root).reduce((sum, m) => sum + triangles(m.geometry), 0);

  function rebuild(THREE, source, arrays, index, groups) {
    const out = new THREE.BufferGeometry();
    for (const [name, data] of Object.entries(arrays)) {
      const a = source.attributes[name];
      const Type = a.isInterleavedBufferAttribute ? Float32Array : a.array.constructor;
      out.setAttribute(name, new THREE.BufferAttribute(new Type(data), a.itemSize, a.normalized));
    }
    out.setIndex(index);
    groups.forEach((g) => out.addGroup(g.start, g.count, g.materialIndex));
    return out;
  }

  const copyAttributes = (geometry) => {
    const arrays = {};
    for (const [name, a] of Object.entries(geometry.attributes)) {
      arrays[name] = [];
      for (let i = 0; i < a.count; i++) {
        for (let k = 0; k < a.itemSize; k++) arrays[name].push(a.array[a.isInterleavedBufferAttribute ? i * a.data.stride + a.offset + k : i * a.itemSize + k]);
      }
    }
    return arrays;
  };
  const indexOf = (g) => (g.index ? Array.from(g.index.array) : Array.from({ length: g.attributes.position.count }, (_, i) => i));
  const groupsOf = (g, length) => (g.groups.length ? g.groups : [{ start: 0, count: length, materialIndex: 0 }]);

  /** Fewer triangles: vertices that share a grid cell are merged. */
  function decimate(THREE, geometry, ratio) {
    geometry.computeBoundingBox();
    const size = geometry.boundingBox.getSize(new THREE.Vector3());
    const cell = Math.max(size.x, size.y, size.z) / Math.max(Math.round(48 * ratio), 3) || 1;
    const position = geometry.attributes.position;
    const first = new Map();
    const remap = Array.from({ length: position.count }, (_, i) => {
      const key = `${Math.round(position.getX(i) / cell)},${Math.round(position.getY(i) / cell)},${Math.round(position.getZ(i) / cell)}`;
      if (!first.has(key)) first.set(key, i);
      return first.get(key);
    });
    const index = indexOf(geometry);
    const next = [];
    const groups = [];
    for (const group of groupsOf(geometry, index.length)) {
      const start = next.length;
      for (let i = group.start; i < Math.min(group.start + group.count, index.length); i += 3) {
        const a = remap[index[i]];
        const b = remap[index[i + 1]];
        const c = remap[index[i + 2]];
        if (a !== b && b !== c && a !== c) next.push(a, b, c);
      }
      groups.push({ start, count: next.length - start, materialIndex: group.materialIndex });
    }
    const out = rebuild(THREE, geometry, copyAttributes(geometry), next, groups);
    out.computeVertexNormals();
    return out;
  }

  /** One split into four triangles; rounded where the surface is already smooth. */
  function subdivide(THREE, geometry) {
    if (!geometry.attributes.normal) geometry.computeVertexNormals();
    const arrays = copyAttributes(geometry);
    const { position, normal } = geometry.attributes;
    const where = (i) => `${position.getX(i).toFixed(4)},${position.getY(i).toFixed(4)},${position.getZ(i).toFixed(4)}`;
    const seen = new Map();
    const hard = new Set();  // positions with split normals must not move apart
    for (let i = 0; i < position.count; i++) {
      const n = `${normal.getX(i).toFixed(2)},${normal.getY(i).toFixed(2)},${normal.getZ(i).toFixed(2)}`;
      const key = where(i);
      if (seen.has(key) && seen.get(key) !== n) hard.add(key);
      seen.set(key, n);
    }
    const middles = new Map();
    let total = position.count;
    const vec = (attribute, i) => new THREE.Vector3(attribute.getX(i), attribute.getY(i), attribute.getZ(i));
    const middle = (a, b) => {
      const key = a < b ? `${a}_${b}` : `${b}_${a}`;
      if (middles.has(key)) return middles.get(key);
      for (const [name, data] of Object.entries(arrays)) {
        const size = geometry.attributes[name].itemSize;
        const skin = name === 'skinIndex' || name === 'skinWeight';
        for (let k = 0; k < size; k++) data.push(skin ? data[a * size + k] : (data[a * size + k] + data[b * size + k]) / 2);
      }
      if (!(hard.has(where(a)) && hard.has(where(b)))) {
        const mid = vec(position, a).add(vec(position, b)).multiplyScalar(0.5);
        const bend = new THREE.Vector3();
        for (const end of [a, b]) {
          const n = vec(normal, end).normalize();
          bend.addScaledVector(n, mid.clone().sub(vec(position, end)).dot(n) / 2);
        }
        mid.addScaledVector(bend, -0.75);
        arrays.position.splice(total * 3, 3, mid.x, mid.y, mid.z);
      }
      middles.set(key, total);
      return total++;
    };
    const index = indexOf(geometry);
    const next = [];
    const groups = [];
    for (const group of groupsOf(geometry, index.length)) {
      const start = next.length;
      for (let i = group.start; i < Math.min(group.start + group.count, index.length); i += 3) {
        const [a, b, c] = [index[i], index[i + 1], index[i + 2]];
        const ab = middle(a, b);
        const bc = middle(b, c);
        const ca = middle(c, a);
        next.push(a, ab, ca, ab, b, bc, ca, bc, c, ab, bc, ca);
      }
      groups.push({ start, count: next.length - start, materialIndex: group.materialIndex });
    }
    return rebuild(THREE, geometry, arrays, next, groups);
  }

  /* ---------- CSG hole cutting (BSP) ---------- */
  function bsp(THREE) {
    const EPS = 1e-5;
    const mix = (a, b, t) => ({ p: a.p.clone().lerp(b.p, t), n: a.n.clone().lerp(b.n, t).normalize(), u: a.u.clone().lerp(b.u, t) });
    const polygon = (v) => {
      const n = v[1].p.clone().sub(v[0].p).cross(v[2].p.clone().sub(v[0].p)).normalize();
      return { v, n, w: n.dot(v[0].p) };
    };
    const flip = (poly) => ({ v: poly.v.slice().reverse().map((x) => ({ ...x, n: x.n.clone().negate() })), n: poly.n.clone().negate(), w: -poly.w });
    function split(plane, poly, coFront, coBack, front, back) {
      const types = poly.v.map((x) => { const t = plane.n.dot(x.p) - plane.w; return t < -EPS ? 2 : t > EPS ? 1 : 0; });
      const type = types.reduce((a, t) => a | t, 0);
      if (type === 0) (plane.n.dot(poly.n) > 0 ? coFront : coBack).push(poly);
      else if (type === 1) front.push(poly);
      else if (type === 2) back.push(poly);
      else {
        const f = [];
        const k = [];
        poly.v.forEach((vi, i) => {
          const j = (i + 1) % poly.v.length;
          const vj = poly.v[j];
          if (types[i] !== 2) f.push(vi);
          if (types[i] !== 1) k.push(vi);
          if ((types[i] | types[j]) === 3) {
            const mid = mix(vi, vj, (plane.w - plane.n.dot(vi.p)) / plane.n.dot(vj.p.clone().sub(vi.p)));
            f.push(mid);
            k.push(mid);
          }
        });
        if (f.length >= 3) front.push({ v: f, n: poly.n, w: poly.w });
        if (k.length >= 3) back.push({ v: k, n: poly.n, w: poly.w });
      }
    }
    class Node {
      constructor(list) { this.plane = null; this.front = null; this.back = null; this.list = []; if (list) this.build(list); }
      build(list) {
        if (!list.length) return;
        this.plane ??= { n: list[0].n.clone(), w: list[0].w };
        const front = [];
        const back = [];
        for (const p of list) split(this.plane, p, this.list, this.list, front, back);
        if (front.length) (this.front ??= new Node()).build(front);
        if (back.length) (this.back ??= new Node()).build(back);
      }
      invert() {
        this.list = this.list.map(flip);
        if (this.plane) this.plane = { n: this.plane.n.clone().negate(), w: -this.plane.w };
        this.front?.invert();
        this.back?.invert();
        [this.front, this.back] = [this.back, this.front];
      }
      clip(list) {
        if (!this.plane) return list.slice();
        let front = [];
        let back = [];
        for (const p of list) split(this.plane, p, front, back, front, back);
        if (this.front) front = this.front.clip(front);
        back = this.back ? this.back.clip(back) : [];
        return front.concat(back);
      }
      clipTo(other) { this.list = other.clip(this.list); this.front?.clipTo(other); this.back?.clipTo(other); }
      all() { return this.list.concat(this.front?.all() ?? [], this.back?.all() ?? []); }
    }
    const polygons = (geometry) => {
      const g = geometry.index ? geometry.toNonIndexed() : geometry;
      if (!g.attributes.normal) g.computeVertexNormals();
      const { position, normal, uv } = g.attributes;
      const out = [];
      for (let i = 0; i + 2 < position.count; i += 3) {
        const v = [0, 1, 2].map((k) => ({
          p: new THREE.Vector3().fromBufferAttribute(position, i + k),
          n: new THREE.Vector3().fromBufferAttribute(normal, i + k),
          u: uv ? new THREE.Vector2().fromBufferAttribute(uv, i + k) : new THREE.Vector2(),
        }));
        const poly = polygon(v);
        if (poly.n.lengthSq() > 0.5) out.push(poly);
      }
      return out;
    };
    const build = (list) => {
      const position = [];
      const normal = [];
      const uv = [];
      for (const { v } of list) {
        for (let i = 2; i < v.length; i++) {
          for (const x of [v[0], v[i - 1], v[i]]) {
            position.push(x.p.x, x.p.y, x.p.z);
            normal.push(x.n.x, x.n.y, x.n.z);
            uv.push(x.u.x, x.u.y);
          }
        }
      }
      const out = new THREE.BufferGeometry();
      out.setAttribute('position', new THREE.Float32BufferAttribute(position, 3));
      out.setAttribute('normal', new THREE.Float32BufferAttribute(normal, 3));
      out.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
      return out;
    };
    function subtract(listA, listB) {
      const a = new Node(listA);
      const b = new Node(listB);
      a.invert();
      a.clipTo(b);
      b.clipTo(a);
      b.invert();
      b.clipTo(a);
      b.invert();
      a.build(b.all());
      a.invert();
      return a.all();
    }
    return { polygons, build, subtract };
  }

  /** Solids that make up one hole. size = [width, height, depth] in metres. */
  function cutterParts(THREE, { shape, size: [w, h, d] }) {
    const tube = (y, height) => {
      const g = new THREE.CylinderGeometry(0.5, 0.5, 1, 24);
      g.rotateX(Math.PI / 2);  // axis along Z, so it goes through a wall
      g.scale(w, height, d);
      g.translate(0, y, 0);
      return g;
    };
    if (shape === 'cylinder') return [tube(0, h)];
    if (shape === 'sphere') { const g = new THREE.SphereGeometry(0.5, 20, 14); g.scale(w, h, d); return [g]; }
    if (shape === 'arch') {
      const straight = Math.max(h - w / 2, 0.05);
      const g = new THREE.BoxGeometry(w, straight, d * 1.001);
      g.translate(0, -h / 2 + straight / 2, 0);
      return [g, tube(-h / 2 + straight, w)];
    }
    return [new THREE.BoxGeometry(w, h, d)];
  }

  /** Cuts holes through a geometry. toNode maps mesh space to scaled node space (metres). */
  function cutHoles(THREE, geometry, holes, toNode) {
    const csg = bsp(THREE);
    const working = geometry.clone().applyMatrix4(toNode);
    let list = csg.polygons(working);
    const turn = new THREE.Euler();
    for (const hole of holes) {
      turn.set(...(hole.rotation ?? [0, 0, 0]).map((v) => (v * Math.PI) / 180));
      const place = new THREE.Matrix4().compose(new THREE.Vector3(...hole.position),
        new THREE.Quaternion().setFromEuler(turn), new THREE.Vector3(1, 1, 1));
      for (const part of cutterParts(THREE, hole)) {
        part.applyMatrix4(place);
        list = csg.subtract(list, csg.polygons(part));
        part.dispose();
      }
    }
    working.dispose();
    const out = csg.build(list);
    out.applyMatrix4(toNode.clone().invert());
    return out;
  }

  /**
   * Detail below 1 decimates, 2 and 3 subdivide; holes are cut first. The
   * original geometry is kept, so every change can be undone.
   */
  function setGeometry(THREE, root, mesh, detail, holes, scale) {
    const data = mesh.userData;
    const key = JSON.stringify([detail, holes, holes.length ? scale : 0]);
    if ((data.shapeKey ?? '[1,[],0]') === key) return;
    const base = data.baseGeometry ?? mesh.geometry;
    if (Object.keys(base.morphAttributes ?? {}).length || (holes.length && mesh.isSkinnedMesh)) return;
    if (mesh.geometry !== base) mesh.geometry.dispose();
    data.baseGeometry = base;
    data.shapeKey = key;
    let shaped = base;
    const step = (next) => { if (shaped !== base) shaped.dispose(); shaped = next; };
    if (holes.length && triangles(base) <= 6000) {
      root.updateMatrixWorld(true);
      const toNode = new THREE.Matrix4().makeScale(...scale)
        .multiply(root.matrixWorld.clone().invert()).multiply(mesh.matrixWorld);
      step(cutHoles(THREE, base, holes, toNode));
    }
    if (detail < 1) step(decimate(THREE, shaped, detail));
    for (let level = 1; level < detail && triangles(shaped) * 4 <= 300000; level++) step(subdivide(THREE, shaped));
    mesh.geometry = shaped;
  }

  /** settings: the node's "render" component. forceShadows: some light has All Shadows on. */
  function applyRender(THREE, root, settings, forceShadows = false, holes = [], scale = [1, 1, 1]) {
    for (const mesh of ownMeshes(root)) {
      mesh.castShadow = forceShadows || (settings?.castShadow ?? true);
      mesh.receiveShadow = forceShadows || (settings?.receiveShadow ?? true);
      if (!settings) continue;
      setGeometry(THREE, root, mesh, settings.detail ?? 1, holes, scale);
      // Materials are shared between copies of a model, so take a private one first
      if (settings.wireframe && !mesh.userData.solid) {
        mesh.userData.solid = mesh.material;
        const wire = [].concat(mesh.material).map((m) => Object.assign(m.clone(), { wireframe: true }));
        mesh.material = Array.isArray(mesh.material) ? wire : wire[0];
      } else if (!settings.wireframe && mesh.userData.solid) {
        [].concat(mesh.material).forEach((m) => m.dispose());
        mesh.material = mesh.userData.solid;
        delete mesh.userData.solid;
      }
    }
  }

  function applyShadowLight(lamp, settings) {
    if (!lamp.shadow) return;
    const on = (settings?.castShadow ?? true) || Boolean(settings?.allShadows);
    lamp.castShadow = on;
    if (!on) return;
    lamp.shadow.mapSize.set(1024, 1024);
    lamp.shadow.bias = -0.0005;
    lamp.shadow.normalBias = 0.03;
    if (lamp.isDirectionalLight) {
      Object.assign(lamp.shadow.camera, { left: -30, right: 30, top: 30, bottom: -30, near: 0.5, far: 150 });
      lamp.shadow.camera.updateProjectionMatrix();
    }
  }

  /** Frees GPU memory of a whole subtree, including textures. */
  function disposeTree(root) {
    root.traverse((o) => {
      o.geometry?.dispose();
      o.userData.baseGeometry?.dispose();
      o.skeleton?.dispose();
      for (const material of [].concat(o.material ?? [], o.userData.solid ?? [])) {
        Object.values(material).forEach((value) => value?.isTexture && value.dispose());
        material.dispose();
      }
    });
  }

  /* ---------- Skeleton: templates, binding ---------- */
  /* [name, parent, x, y, z] as fractions of the model's width, height, depth. Facing +Z, left is +X. */
  const SKELETONS = {
    human: [['hips', null, 0, .52, 0], ['spine', 'hips', 0, .6, 0], ['head', 'spine', 0, .84, 0], ['headTip', 'head', 0, .98, 0],
      ...[['L', 1], ['R', -1]].flatMap(([s, x]) => [
        [`arm${s}`, 'spine', x * .13, .79, 0], [`fore${s}`, `arm${s}`, x * .3, .79, 0], [`hand${s}`, `fore${s}`, x * .47, .79, 0],
        [`leg${s}`, 'hips', x * .08, .5, 0], [`shin${s}`, `leg${s}`, x * .09, .27, 0], [`foot${s}`, `shin${s}`, x * .09, .03, .05]])],
    quadruped: [['body', null, 0, .6, 0], ['neck', 'body', 0, .68, .25], ['head', 'neck', 0, .86, .36], ['headTip', 'head', 0, .84, .5],
      ['tail', 'body', 0, .66, -.3], ['tailTip', 'tail', 0, .6, -.5],
      ...[['FL', .25, .25], ['FR', -.25, .25], ['BL', .25, -.25], ['BR', -.25, -.25]].flatMap(([s, x, z]) => [
        [`leg${s}`, 'body', x, .5, z], [`foot${s}`, `leg${s}`, x, .03, z]])],
    bird: [['body', null, 0, .45, 0], ['head', 'body', 0, .75, .28], ['headTip', 'head', 0, .78, .5],
      ['tail', 'body', 0, .45, -.28], ['tailTip', 'tail', 0, .42, -.5],
      ['wingL', 'body', .1, .55, 0], ['wingTipL', 'wingL', .5, .55, 0], ['wingR', 'body', -.1, .55, 0], ['wingTipR', 'wingR', -.5, .55, 0]],
    fish: [['body', null, 0, .5, 0], ['head', 'body', 0, .5, .25], ['headTip', 'head', 0, .5, .5],
      ['tail', 'body', 0, .5, -.25], ['tailTip', 'tail', 0, .5, -.5]],
  };

  /** Default joint positions (model space) fitted to the mesh's bounding box. */
  function fitSkeleton(THREE, model, type) {
    model.updateMatrixWorld(true);
    const inverse = model.matrixWorld.clone().invert();
    const box = new THREE.Box3();
    model.traverse((o) => {
      if (!drawable(o)) return;
      o.geometry.computeBoundingBox();
      box.union(o.geometry.boundingBox.clone().applyMatrix4(inverse.clone().multiply(o.matrixWorld)));
    });
    const size = box.getSize(new THREE.Vector3());
    const mid = box.getCenter(new THREE.Vector3());
    return Object.fromEntries(SKELETONS[type].map(([name, , x, y, z]) => [
      name, [mid.x + x * size.x, box.min.y + y * size.y, mid.z + z * size.z].map((v) => +v.toFixed(4))]));
  }

  const hasSkin = (model) => { let found = false; model.traverse((o) => { found ||= Boolean(o.isSkinnedMesh); }); return found; };

  /** Turns plain meshes into skinned meshes weighted to the placed joints. */
  function bindSkeleton(THREE, model, { type, joints }) {
    if (!SKELETONS[type] || hasSkin(model)) return false;
    model.updateMatrixWorld(true);
    const bones = [];
    const byName = {};
    const at = {};
    for (const [name, parent] of SKELETONS[type]) {
      const bone = new THREE.Bone();
      bone.name = `rig_${name}`;
      at[name] = new THREE.Vector3().fromArray(joints[name] ?? [0, 0, 0]);
      bone.position.copy(at[name]);
      if (parent) bone.position.sub(at[parent]);
      (byName[parent] ?? model).add(bone);
      byName[name] = bone;
      bones.push(bone);
    }
    // Each bone owns the segments to its children; end bones own a point
    const segments = SKELETONS[type].flatMap(([name], i) => {
      const children = SKELETONS[type].filter((j) => j[1] === name);
      return (children.length ? children.map((c) => at[c[0]]) : [at[name]]).map((end) => ({
        bone: i, side: /L$/.test(name) ? 1 : /R$/.test(name) ? -1 : 0, line: new THREE.Line3(at[name], end),
      }));
    });
    const meshes = [];
    model.traverse((o) => { if (drawable(o)) meshes.push(o); });
    model.updateMatrixWorld(true);
    const inverse = model.matrixWorld.clone().invert();
    const skeleton = new THREE.Skeleton(bones);
    const point = new THREE.Vector3();
    const near = new THREE.Vector3();
    const centre = at.hips?.x ?? at.body?.x ?? 0;
    for (const mesh of meshes) {
      const geometry = (mesh.userData.baseGeometry ?? mesh.geometry).clone();
      geometry.applyMatrix4(inverse.clone().multiply(mesh.matrixWorld));  // bake into model space
      const position = geometry.attributes.position;
      const indices = new Uint16Array(position.count * 4);
      const weights = new Float32Array(position.count * 4);
      for (let v = 0; v < position.count; v++) {
        point.set(position.getX(v), position.getY(v), position.getZ(v));
        const best = new Map();
        for (const { bone, side, line } of segments) {
          let d = line.start.equals(line.end) ? point.distanceTo(line.start)
            : point.distanceTo(line.closestPointToPoint(point, true, near));
          if (side && (point.x - centre) * side < 0) d *= 3;  // keep left and right apart
          if (!best.has(bone) || d < best.get(bone)) best.set(bone, d);
        }
        const chosen = [...best].sort((a, b) => a[1] - b[1]).slice(0, 3).map(([bone, d]) => [bone, 1 / (d ** 6 + 1e-9)]);
        const total = chosen.reduce((sum, c) => sum + c[1], 0);
        chosen.forEach(([bone, w], k) => { indices[v * 4 + k] = bone; weights[v * 4 + k] = w / total; });
      }
      geometry.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(indices, 4));
      geometry.setAttribute('skinWeight', new THREE.Float32BufferAttribute(weights, 4));
      const skinned = new THREE.SkinnedMesh(geometry, mesh.userData.solid ?? mesh.material);
      skinned.name = mesh.name;
      skinned.castShadow = mesh.castShadow;
      skinned.receiveShadow = mesh.receiveShadow;
      skinned.frustumCulled = false;
      skinned.userData.ownsGeometry = true;
      model.add(skinned);
      // Children of the old mesh (if any) keep their place
      [...mesh.children].forEach((child) => skinned.attach(child));
      mesh.removeFromParent();
      skinned.updateMatrixWorld(true);
      skinned.bind(skeleton);
    }
    return true;
  }

  /* ---------- Water, sky, sun and moon ---------- */
  const noPick = () => {};

  function createWater(THREE, rules) {
    const group = new THREE.Group();
    const geometry = new THREE.PlaneGeometry(rules.size, rules.size, 96, 96);
    geometry.rotateX(-Math.PI / 2);
    const material = new THREE.MeshStandardMaterial({
      color: rules.color, transparent: true, opacity: rules.opacity, roughness: 0.12, metalness: 0.1,
      side: THREE.DoubleSide, depthWrite: false,
    });
    const uniforms = { uTime: { value: 0 }, uWave: { value: rules.waveHeight } };
    material.onBeforeCompile = (shader) => {
      Object.assign(shader.uniforms, uniforms);
      shader.vertexShader = `uniform float uTime;\nuniform float uWave;\n${shader.vertexShader}`
        .replace('#include <beginnormal_vertex>', `#include <beginnormal_vertex>
  objectNormal = normalize(vec3(-cos(position.x * 1.3 + uTime * 1.6) * uWave * 1.3, 1.0,
    sin(position.z * 1.7 + uTime) * uWave * 1.2));`)
        .replace('#include <begin_vertex>', `#include <begin_vertex>
  transformed.y += (sin(position.x * 1.3 + uTime * 1.6) + cos(position.z * 1.7 + uTime) * 0.7) * uWave;`);
    };
    material.customProgramCacheKey = () => 'forge-water';
    const mesh = new THREE.Mesh(geometry, material);
    mesh.receiveShadow = true;
    mesh.userData.effect = true;
    group.add(mesh);
    return {
      group,
      update(camera, dt) { uniforms.uTime.value += (dt || 0) * rules.waveSpeed; },
      dispose() { geometry.dispose(); material.dispose(); },
    };
  }

  function createSky(THREE, rules) {
    const group = new THREE.Group();
    const uniforms = {
      uTop: { value: new THREE.Color(rules.top) }, uHorizon: { value: new THREE.Color(rules.horizon) },
      uCoverage: { value: rules.coverage }, uDensity: { value: rules.density }, uTime: { value: 0 },
      uDay: { value: 1 }, uDusk: { value: 0 },
    };
    const material = new THREE.ShaderMaterial({
      uniforms, side: THREE.BackSide, depthWrite: false, depthTest: false, fog: false,
      vertexShader: `varying vec3 vDir;
        void main() { vDir = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
      fragmentShader: `uniform vec3 uTop, uHorizon; uniform float uCoverage, uDensity, uTime, uDay, uDusk;
        varying vec3 vDir;
        float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
        float noise(vec2 p) {
          vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
          return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y);
        }
        void main() {
          vec3 d = normalize(vDir);
          float h = clamp(d.y, 0.0, 1.0);
          vec3 sky = mix(uHorizon, uTop, pow(h, 0.55));
          sky = mix(sky, vec3(1.0, 0.45, 0.2), uDusk * (1.0 - h) * 0.75);
          vec2 p = d.xz / (h + 0.18) * 1.4 + vec2(uTime, uTime * 0.4);
          float v = 0.0, a = 0.5;
          for (int i = 0; i < 5; i++) { v += a * noise(p); p *= 2.03; a *= 0.5; }
          float cloud = smoothstep(1.0 - uCoverage, 1.25 - uCoverage, v) * uDensity * smoothstep(0.0, 0.12, d.y);
          vec3 color = mix(sky, vec3(1.0) - uDusk * vec3(0.0, 0.25, 0.4), cloud);
          gl_FragColor = vec4(color * mix(0.06, 1.0, uDay), 1.0);
          #include <colorspace_fragment>
        }`,
    });
    const dome = new THREE.Mesh(new THREE.SphereGeometry(100, 32, 16), material);
    dome.renderOrder = -1000;
    dome.frustumCulled = false;
    dome.raycast = noPick;
    dome.userData.effect = true;
    group.add(dome);
    return {
      group,
      update(camera, dt, quality, context) {
        uniforms.uTime.value += (dt || 0) * rules.speed * 0.02;
        uniforms.uDay.value = context?.daylight ?? 1;
        uniforms.uDusk.value = context?.dusk ?? 0;
        dome.position.copy(group.worldToLocal(camera.getWorldPosition(new THREE.Vector3())));
      },
      dispose() { dome.geometry.dispose(); material.dispose(); },
    };
  }

  /** Sun by day, moon by night. Time is in hours: 6 sunrise, 12 noon, 18 sunset. */
  function createSun(THREE, rules) {
    const group = new THREE.Group();
    const lamp = new THREE.DirectionalLight(0xffffff, 0);
    const fill = new THREE.HemisphereLight(0xbcd4ff, 0x3a3026, 0);
    applyShadowLight(lamp, { castShadow: rules.castShadow });
    const disc = (color, radius) => {
      const m = new THREE.Mesh(new THREE.SphereGeometry(radius, 20, 12), new THREE.MeshBasicMaterial({ color, fog: false }));
      m.raycast = noPick;
      m.userData.effect = true;
      return m;
    };
    const sunDisc = disc(rules.color, 3);
    const moonDisc = disc(rules.moonColor, 2);
    group.add(lamp, lamp.target, fill, sunDisc, moonDisc);
    let time = rules.time;
    const smooth = (a, b, v) => { const t = Math.min(Math.max((v - a) / (b - a), 0), 1); return t * t * (3 - 2 * t); };
    const daytime = new THREE.Color(rules.color);
    const sunset = new THREE.Color(rules.sunsetColor);
    const moonlight = new THREE.Color(rules.moonColor);
    return {
      group,
      setTime(hours) { if (Number.isFinite(hours)) time = ((hours % 24) + 24) % 24; },
      getTime: () => time,
      update(camera, dt, quality, context) {
        if (rules.auto && context?.playing) time = (time + (dt || 0) * rules.speed) % 24;
        const angle = ((time - 6) / 24) * Math.PI * 2;
        const dir = new THREE.Vector3(Math.cos(angle), Math.sin(angle), 0.35).normalize();
        const day = smooth(-0.08, 0.2, dir.y);
        const dusk = 1 - smooth(0.02, 0.5, Math.abs(dir.y));
        const isDay = dir.y > -0.04;
        const from = isDay ? dir.clone() : dir.clone().negate();
        if (isDay) {
          lamp.color.copy(daytime).lerp(sunset, dusk);
          lamp.intensity = rules.intensity * day;
        } else {
          lamp.color.copy(moonlight);
          lamp.intensity = rules.moonIntensity * (1 - day);
        }
        fill.intensity = 0.12 + 0.6 * day;
        const eye = camera.getWorldPosition(new THREE.Vector3());
        const centre = context?.focus ?? eye.clone().setY(0);
        group.updateWorldMatrix(true, false);
        lamp.position.copy(group.worldToLocal(centre.clone().addScaledVector(from, 40)));
        lamp.target.position.copy(group.worldToLocal(centre.clone()));
        sunDisc.position.copy(group.worldToLocal(eye.clone().addScaledVector(dir, 90)));
        moonDisc.position.copy(group.worldToLocal(eye.clone().addScaledVector(dir, -90)));
        sunDisc.material.color.copy(daytime).lerp(sunset, dusk);
        sunDisc.visible = dir.y > -0.05;
        moonDisc.visible = dir.y < 0.05;
        if (context) { context.nextDaylight = day; context.nextDusk = dusk; }
      },
      dispose() {
        lamp.dispose?.();
        for (const m of [sunDisc, moonDisc]) { m.geometry.dispose(); m.material.dispose(); }
      },
    };
  }

  /** Call once per frame before updating systems. */
  function nextFrame(context) {
    context.daylight = context.nextDaylight ?? 1;
    context.dusk = context.nextDusk ?? 0;
    context.nextDaylight = context.nextDusk = undefined;
  }

  /** Faint visible cone for a spot light, pointing along -Z. */
  function spotBeam(THREE, color, range, angle) {
    const length = Math.min(range || 8, 8);
    const geometry = new THREE.ConeGeometry(Math.tan((angle * Math.PI) / 180) * length, length, 32, 1, true);
    geometry.translate(0, -length / 2, 0);
    geometry.rotateX(Math.PI / 2);
    const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({
      color, transparent: true, opacity: 0.07, depthWrite: false, side: THREE.DoubleSide, blending: THREE.AdditiveBlending,
    }));
    mesh.raycast = noPick;
    mesh.userData.effect = true;
    return mesh;
  }

  return { createWater, createSky, createSun, nextFrame, spotBeam, cutterParts, SKELETONS, fitSkeleton, bindSkeleton, hasSkin, applyRender, applyShadowLight, countTriangles, disposeTree,
    RIGS, createShape, rigClips, createAudio, LOD, createAnimator, primitive, partsFromModel, scatterPoints, createScatter, createFoliage, createWeather, createCar, onRoad };
}

export const world = forgeWorld();

/** Terrain sculpt and road builder panel, created on first use. */
let openTool = null;
let createTools = null;
/* TOOLS:START */
createTools = (Forge) => {
/**
 * Forge Desktop Engine: js/tools.js
 *
 * Terrain sculpting and road building. Loaded on first use. Every stroke and
 * every road point is one undoable Forge.nodes.setProp call.
 */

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
  Forge.emit('terrain:sculpted', { id });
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

openTool = show;
};
/* TOOLS:END */
export function showTool(kind) {
  if (!openTool) createTools?.(window.Forge);
  openTool?.(kind);
}
