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

  function createSim(CANNON, nodes, colliders) {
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
    function addShape(body, { shape, size: [x, y, z], offset: [ox, oy, oz] }) {
      const at = vec(ox, oy, oz);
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
          if (spec.type === 'static') continue;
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
