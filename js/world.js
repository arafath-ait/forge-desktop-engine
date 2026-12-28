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

  /** Grass that only exists around the camera; cells are reused as it moves. */
  function createFoliage(THREE, rules, origin, colliders, heightAt, parts) {
    const group = new THREE.Group();
    const step = Math.sqrt((Math.PI * rules.radius ** 2) / Math.max(rules.count, 1));
    const reach = Math.ceil(rules.radius / step);
    const capacity = (reach * 2 + 1) ** 2;
    const meshes = parts.map((source) => {
      const mesh = instanced(THREE, source, capacity);
      mesh.frustumCulled = false;
      group.add(mesh);
      return mesh;
    });
    const matrix = new THREE.Matrix4();
    let last = '';
    return {
      group,
      update(camera, dt, quality) {
        const eye = camera.getWorldPosition(new THREE.Vector3());
        const density = (LOD[quality] ?? LOD.high).density;
        const cx = Math.round(eye.x / step);
        const cz = Math.round(eye.z / step);
        const key = `${cx},${cz},${quality}`;
        if (key === last) return;
        last = key;
        let used = 0;
        for (let i = cx - reach; i <= cx + reach; i++) {
          for (let j = cz - reach; j <= cz + reach; j++) {
            const next = random(rules.seed ^ Math.imul(i, 73856093) ^ Math.imul(j, 19349663));
            const x = (i + next() - 0.5) * step;
            const z = (j + next() - 0.5) * step;
            if (next() > density || Math.hypot(x - eye.x, z - eye.z) > rules.radius) continue;
            if (rules.avoidRoads && onRoad(colliders, x, z, 0.4)) continue;
            const size = 0.7 + next() * 0.7;
            matrix.makeRotationY(next() * Math.PI * 2).scale(new THREE.Vector3(size, size, size));
            matrix.setPosition(x - origin.x, (heightAt(x, z) ?? origin.y) - origin.y, z - origin.z);
            meshes.forEach((mesh, m) => mesh.setMatrixAt(used, matrix.clone().multiply(parts[m].matrix)));
            used++;
          }
        }
        meshes.forEach((mesh) => {
          mesh.count = used;
          mesh.instanceMatrix.needsUpdate = true;
        });
      },
      dispose: () => disposeParts([parts]),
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
      update(camera, dt, quality) {
        const eye = camera.getWorldPosition(new THREE.Vector3());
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

  return { LOD, createAnimator, primitive, partsFromModel, scatterPoints, createScatter, createFoliage, createWeather, createCar, onRoad };
}

export const world = forgeWorld();
