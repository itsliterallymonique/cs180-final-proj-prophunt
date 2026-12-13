// physics.mjs: just enough physics for prop hunt. Every body is an upright box that never turns. It falls, lands on
// the map and on other boxes, walks up steps of up to `climb`, slides to a stop, and gets shoved by whatever
// walks into it (heavier things shove harder). The map is whatever cast(origin, direction, far) hits: it returns
// the distance along that ray, or Infinity.
// A body: { pos (its middle), half (half its size), vel, mass, climb, onGround, held, grip, onWall }. held is the
// body carrying it: a held body has no gravity, passes through its carrier, and can't be shoved.
// A body with a grip climbs walls: walking into one takes it up at CLIMB. Let go of the controls and one that grips
// 'stick' stays where it is on the wall, and one that grips 'slide' slides down it at SLIDE. onWall: touching one.
// Bodies are plain data, so the host can send them over the network as they are. Pure JS: node physics_test.mjs.
// ponytail: boxes meet pairwise, O(n²) a step, which is fine for a few dozen (a spatial hash is the upgrade).
// The map is felt with a few rays per box, so a thin pole or a sharp corner can poke into one.

export const GRAVITY = 9.8, CLIMB = 2, SLIDE = 1.5;
export const makeBody = (pos, half, mass, climb = 0.05) => ({ pos: [...pos], half: [...half], vel: [0, 0, 0], mass, climb, onGround: false, held: null, grip: null, onWall: false });

export function step(bodies, cast, dt) {
  for (const b of bodies) {
    const [hx, hy, hz] = b.half;
    // The floor: the highest map under the box's middle or corners, felt from `climb` above its bottom.
    const floor = Math.max(...[[0, 0], [1, 1], [1, -1], [-1, 1], [-1, -1]].map(([i, k]) => {
      const o = [b.pos[0] + 0.9 * i * hx, b.pos[1] - hy + b.climb, b.pos[2] + 0.9 * k * hz];
      return o[1] - cast(o, [0, -1, 0], 1000);
    }));
    if (!b.held && !(b.grip === 'stick' && b.onWall && b.vel[1] <= 0)) b.vel[1] -= GRAVITY * dt;
    for (let k = 0; k < 3; k++) b.pos[k] += b.vel[k] * dt;
    b.onGround = b.pos[1] - hy <= floor + 1e-3 && b.vel[1] <= 0;
    if (b.pos[1] - hy < floor) b.pos[1] = floor + hy, b.vel[1] = Math.max(0, b.vel[1]);
    // Walls: feel out sideways from the middle, at the knees, the waist and the head, a little further than the box
    // reaches, to know it's touching one (and whether it's walking into it).
    let into = false;
    b.onWall = false;
    for (const k of [0, 2]) for (const sign of [1, -1]) {
      const dir = [0, 0, 0];
      dir[k] = sign;
      for (const y of [Math.min(b.pos[1], b.pos[1] - hy + b.climb + 0.01), b.pos[1], Math.max(b.pos[1], b.pos[1] + hy - 0.01)]) {
        const d = cast([b.pos[0], y, b.pos[2]], dir, b.half[k] + 0.05);
        if (d > b.half[k] + 0.05) continue;
        b.onWall = true;
        into ||= sign * b.vel[k] > 0;
        if (d < b.half[k]) b.pos[k] -= sign * (b.half[k] - d), b.vel[k] = sign * b.vel[k] > 0 ? 0 : b.vel[k];
      }
    }
    if (b.grip && b.onWall && !b.held) { // climbing moves it, not its speed, so it stops when you let go
      b.vel[1] = Math.max(b.vel[1], into || b.grip === 'stick' ? 0 : -SLIDE);
      if (into) b.pos[1] += CLIMB * dt;
    }
    const up = cast(b.pos, [0, 1, 0], hy); // ceiling
    if (up < hy) b.pos[1] -= hy - up, b.vel[1] = Math.min(0, b.vel[1]);
  }
  // Boxes that overlap are pushed apart the shortest way, the lighter one further. One on top of another is just
  // lifted. Then they move together along that way (momentum kept, no bounce).
  for (let i = 0; i < bodies.length; i++) for (let j = i + 1; j < bodies.length; j++) {
    const a = bodies[i], c = bodies[j];
    if (a.held === c || c.held === a) continue;
    const over = [0, 1, 2].map(k => a.half[k] + c.half[k] - Math.abs(a.pos[k] - c.pos[k])), k = over.indexOf(Math.min(...over));
    if (over[k] <= 0) continue;
    const s = a.pos[k] >= c.pos[k] ? 1 : -1; // a is on the +s side of c
    let wa = a.held ? 0 : 1 / a.mass, wc = c.held ? 0 : 1 / c.mass;
    if (k === 1 && s > 0 && wa) wc = 0;
    if (k === 1 && s < 0 && wc) wa = 0;
    if (!wa && !wc) continue;
    a.pos[k] += (s * over[k] * wa) / (wa + wc);
    c.pos[k] -= (s * over[k] * wc) / (wa + wc);
    if (s * (a.vel[k] - c.vel[k]) < 0) {
      const v = !wa ? a.vel[k] : !wc ? c.vel[k] : (a.vel[k] / wa + c.vel[k] / wc) / (1 / wa + 1 / wc);
      if (wa) a.vel[k] = v;
      if (wc) c.vel[k] = v;
    }
    if (k === 1) (s > 0 ? a : c).onGround = true;
  }
  for (const b of bodies) if (b.onGround) b.vel[0] *= Math.exp(-6 * dt), b.vel[2] *= Math.exp(-6 * dt); // friction
}

// The distance along a ray to a box given by its middle and half size, or Infinity. 0 if it starts inside.
export function rayBox(o, d, pos, half) {
  let near = 0, far = Infinity;
  for (let k = 0; k < 3; k++) {
    const lo = pos[k] - half[k], hi = pos[k] + half[k];
    if (Math.abs(d[k]) < 1e-12) { if (o[k] < lo || o[k] > hi) return Infinity; continue; }
    const t0 = (lo - o[k]) / d[k], t1 = (hi - o[k]) / d[k];
    near = Math.max(near, Math.min(t0, t1));
    far = Math.min(far, Math.max(t0, t1));
  }
  return near <= far ? near : Infinity;
}
