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
    return out;
  }

  /** What the simulation needs to know about each node that has physics. */
  function bodySpecs(nodes) {
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const specs = new Map();
    const sizeOf = (type, shape, s) => {
      const base = type === 'VehicleBody3D' ? [2, 0.8, 4] : shape === 'capsule' ? [0.8, 1.6, 0.8] : [1, 1, 1];
      return [Math.abs(s.x) * base[0], Math.abs(s.y) * base[1], Math.abs(s.z) * base[2]];
    };
    for (const node of nodes) {
      const { physics, vehicle } = node.components;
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
          size: sizeOf(child.type, c.shape, { x: s.x * scale.x, y: s.y * scale.y, z: s.z * scale.z }),
          offset: [p.x * scale.x, p.y * scale.y, p.z * scale.z],
        });
      }
      // A car's first shape is its chassis, which the wheels are placed around
      if (!shapes.length || vehicle) {
        shapes.unshift({ shape: physics.shape, size: sizeOf(node.type, physics.shape, scale), offset: [0, 0, 0] });
      }
      const character = node.type === 'CharacterBody3D';
      specs.set(node.id, {
        type: character || vehicle ? 'dynamic' : physics.body,
        mass: physics.mass, friction: physics.friction, restitution: physics.restitution,
        shapes, character, vehicle: vehicle ? { ...vehicle } : null,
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
    QUALITY, HUD_TYPES, BODY_TYPES, applyQuality, terrainHeights, brush, terrainHeightAt,
    terrainGeometry, updateTerrain, roadEdges, roadMeshes, colliders, bodySpecs, chainOf, groundHeight, createHud,
  };
}

export const forge = forgeRuntime();
