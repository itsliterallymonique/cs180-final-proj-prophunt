// Self-check for physics.mjs, on a map of boxes: a floor, a wall at x = 2, and two steps (0.2 m high from x = -2, then 0.6 m from x = -5). Run: node physics_test.mjs
import assert from 'node:assert/strict';
import { makeBody, step, rayBox } from './physics.mjs';

const map = [[[-50, -1, -50], [50, 0, 50]], [[2, 0, -50], [3, 3, 50]], [[-5, 0, -50], [-2, 0.2, 50]], [[-6, 0, -50], [-5, 0.6, 50]]]
  .map(([lo, hi]) => ({ pos: lo.map((x, k) => (x + hi[k]) / 2), half: lo.map((x, k) => (hi[k] - x) / 2) }));
// Like a mesh, a box is only hit from outside: a ray that starts inside one goes on to whatever is beyond it.
const inside = (o, b) => o.every((x, k) => Math.abs(x - b.pos[k]) < b.half[k]);
const cast = (o, d, far) => Math.min(...map.filter(b => !inside(o, b)).map(b => rayBox(o, d, b.pos, b.half)).filter(t => t <= far), Infinity);
const run = (bodies, seconds, each = () => {}) => { for (let t = 0; t < seconds; t += 1 / 60) each(), step(bodies, cast, 1 / 60); };
const near = (x, y, tol, what) => assert.ok(Math.abs(x - y) < tol, `${what}: ${x} is not ${y}`);

// A crate dropped on the floor lands on it, and one dropped on top of it lands on that.
const crate = makeBody([0, 3, 0], [0.3, 0.3, 0.3], 30), top = makeBody([0.1, 5, 0], [0.3, 0.3, 0.3], 30);
run([crate, top], 3);
near(crate.pos[1], 0.3, 0.01, 'crate on the floor');
near(top.pos[1], 0.9, 0.02, 'crate on the crate');
assert.ok(crate.onGround && top.onGround);
// Someone heavy standing on something light stays on top of it.
const bottle = makeBody([5, 0.3, 0], [0.3, 0.3, 0.3], 1), rider = makeBody([5, 2, 0], [0.25, 0.9, 0.25], 70, 0.3);
run([bottle, rider], 3);
near(rider.pos[1] - 0.9, 0.6, 0.02, 'standing on the light box');

// Walking into the wall stops at it.
const slider = makeBody([0, 0.3, 5], [0.3, 0.3, 0.3], 30);
run([slider], 2, () => (slider.vel[0] = 3));
assert.ok(slider.pos[0] + 0.3 <= 2.001 && slider.pos[0] > 1.5, `stopped at the wall: ${slider.pos[0]}`);
near(slider.pos[1], 0.3, 0.01, 'and did not climb it (no grip)');

// Climbing: walking into the wall (x = 2 to 3, 3 m high) goes up it and onto its top. Let go on the way up, and
// one that sticks stays put, while one that slides goes down, slower than falling, to the floor.
const feet = b => b.pos[1] - b.half[1], climber = (grip, z) => Object.assign(makeBody([1.5, 0.9, z], [0.25, 0.9, 0.25], 70, 0.3), { grip });
const up = climber('stick', -20);
run([up], 1.9, () => (up.vel[0] = 2));
near(feet(up), 3, 0.02, 'climbed onto the wall');
assert.ok(up.pos[0] > 2 && up.pos[0] < 3, `on top of it: ${up.pos[0]}`);
const stick = climber('stick', -23), slide = climber('slide', -26);
run([stick, slide], 0.8, () => (stick.vel[0] = slide.vel[0] = 2));
const [h1, h2] = [feet(stick), feet(slide)];
assert.ok(h1 > 1 && stick.onWall && !stick.onGround, `up the wall: ${h1}`);
run([stick, slide], 0.5, () => (stick.vel[0] = slide.vel[0] = 0));
near(feet(stick), h1, 0.01, 'sticks without input');
assert.ok(h2 - feet(slide) > 0.3 && h2 - feet(slide) < 0.9, `slides down slower than falling: ${h2 - feet(slide)} m in 0.5 s`);
run([stick, slide], 3);
near(feet(slide), 0, 0.01, 'slid to the floor');
near(feet(stick), h1, 0.01, 'still stuck');

// Walking into a crate shoves it along.
const player = makeBody([0, 0.9, 10], [0.25, 0.9, 0.25], 70, 0.3), box = makeBody([0, 0.3, 11], [0.3, 0.3, 0.3], 30);
run([player, box], 2, () => (player.vel[2] = 2));
assert.ok(box.pos[2] > 12, `the crate was shoved to ${box.pos[2]}`);
assert.ok(box.pos[2] - player.pos[2] > 0.5, 'and they do not overlap');

// A player walks up a 0.2 m step, but not a 0.6 m one.
const walker = makeBody([-1, 0.9, -10], [0.25, 0.9, 0.25], 70, 0.3);
run([walker], 1.5, () => (walker.vel[0] = -2));
near(walker.pos[1] - 0.9, 0.2, 0.01, 'on the low step');
run([walker], 3, () => (walker.vel[0] = -2));
assert.ok(walker.pos[0] - 0.25 >= -5.001, `the high step stops it: ${walker.pos[0]}`);
console.log('physics_test: PASS');
