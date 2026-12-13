// fit_room_test.mjs: fitRoom finds the floor and edges of made-up scans, however they're turned, tipped and scaled,
// and wallGrid finds what stands on that floor (castGrid: how far a ray gets).
// Run: node fit_room_test.mjs
import assert from 'node:assert/strict';
import { fitRoom, wallGrid, wallAt, castGrid } from './fit_room.mjs';

let seed = 7;
const random = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646; // the same scans every run
const between = (a, b) => a + (b - a) * random();
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
// Rotations as functions of a point: about x, y or z by degrees.
const about = (k, deg) => p => {
  const t = (deg * Math.PI) / 180, [i, j] = [[1, 2], [2, 0], [0, 1]][k], q = [...p];
  q[i] = Math.cos(t) * p[i] - Math.sin(t) * p[j];
  q[j] = Math.sin(t) * p[i] + Math.cos(t) * p[j];
  return q;
};

// A room w by d metres and 3 high (y up): a busy floor, walls, a thinner ceiling, a crate and stray splats far out.
function room(w, d) {
  const out = [], add = (n, at) => { for (let i = 0; i < n; i++) out.push(at()); };
  add(30000, () => [between(-w / 2, w / 2), between(-0.01, 0.01), between(-d / 2, d / 2)]);
  for (const s of [-1, 1]) {
    add(3000, () => [(s * w) / 2, between(0, 3), between(-d / 2, d / 2)]);
    add(3000, () => [between(-w / 2, w / 2), between(0, 3), (s * d) / 2]);
  }
  add(8000, () => [between(-w / 2, w / 2), 3, between(-d / 2, d / 2)]);
  add(3000, () => [between(1, 2), between(0, 1), between(1, 2)]);
  add(1000, () => [between(-25, 25), between(-25, 25), between(-25, 25)]);
  return out;
}

// A scan of it as an exporter might write it: turned, its up some other axis, tipped a little, scaled and moved.
function check(name, w, d, turn) {
  const real = room(w, d), points = Float32Array.from(real.flatMap(p => turn(p).map((x, k) => 0.37 * x + [5, -2, 7][k])));
  const fit = fitRoom(points, 3600), file = p => turn(p).map((x, k) => 0.37 * x + [5, -2, 7][k]);
  const game = p => { const q = file(p).map((x, k) => x - fit.origin[k]); return [fit.right, fit.up, fit.back].map(a => fit.scale * dot(a, q)); };
  const m = Math.sqrt(3600 / (0.96 * w * 0.96 * d)); // metres in the game per metre of the room (its floor, trimmed)
  assert(dot(fit.up, turn([0, 1, 0])) > 0.999, `${name}: up`);
  assert(Math.abs(dot(cross(fit.right, fit.up), fit.back) - 1) < 1e-6, `${name}: not mirrored`);
  assert(Math.abs(game([0, 0, 0])[1]) < 0.05, `${name}: the floor is at 0`);
  assert(Math.hypot(...game([0, 0, 0])) < 0.5, `${name}: the floor's middle is the middle`);
  assert(Math.abs(game([0, 3, 0])[1] / (3 * m) - 1) < 0.02, `${name}: the ceiling is ${3 * m} m up`);
  assert(Math.abs((fit.size[0] * fit.size[2]) / 3600 - 1) < 1e-6, `${name}: the floor is 3600 m²`);
  assert(Math.abs(Math.max(fit.size[0], fit.size[2]) / Math.min(fit.size[0], fit.size[2]) - Math.max(w, d) / Math.min(w, d)) < 0.05, `${name}: its shape`);
  const wall = [1, 0, 0].map((_, k) => turn([1, 0, 0])[k]);
  assert(Math.max(Math.abs(dot(fit.right, wall)), Math.abs(dot(fit.back, wall))) > 0.999, `${name}: lined up with the walls`);
}
const turns = (...steps) => p => steps.reduce((q, s) => s(q), p);
check('y down (3DGS), turned and tipped', 12, 8, turns(about(1, 25), about(0, 3), about(0, 180)));
check('z up (nerfstudio), square', 10, 10, turns(about(1, 40), about(0, 90)));
check('y up, a long hall', 30, 6, turns(about(1, -60), about(2, 2)));

// The walls: the 12 by 8 room again, with a pillar, a wall across part of it and a clump floating at head height
// (and the crate), scaled so a metre of it is about a metre in the game.
{
  const real = room(12, 8), add = (n, at) => { for (let i = 0; i < n; i++) real.push(at()); };
  add(3000, () => { const a = between(0, 2 * Math.PI); return [-3 + 0.4 * Math.cos(a), between(0, 3), 2 + 0.4 * Math.sin(a)]; });
  add(3000, () => [-1, between(0, 3), between(-4, 1)]);
  add(300, () => [3 + between(-0.1, 0.1), 1.6 + between(-0.1, 0.1), -2 + between(-0.1, 0.1)]);
  const turn = turns(about(1, 25), about(0, 3), about(0, 180)), file = p => turn(p).map((x, k) => 0.37 * x + [5, -2, 7][k]);
  const points = Float32Array.from(real.flatMap(file)), fit = fitRoom(points, 0.96 * 12 * 0.96 * 8), grid = wallGrid(points, fit);
  const game = p => { const q = file(p).map((x, k) => x - fit.origin[k]); return [fit.right, fit.up, fit.back].map(a => fit.scale * dot(a, q)); };
  const wall = (x, z) => { const [gx, , gz] = game([x, 0, z]); return wallAt(grid, gx, gz); };
  for (let a = 0; a < 360; a += 45) assert(wall(-3 + 0.4 * Math.cos((a * Math.PI) / 180), 2 + 0.4 * Math.sin((a * Math.PI) / 180)), `the pillar, at ${a}°`);
  for (let z = -3.5; z <= 0.5; z += 0.5) assert(wall(-1, z), `the wall, at z ${z}`);
  assert(wall(1.5, 1.5), 'the crate');
  assert(!wall(3, -2), 'not the floating clump');
  for (const [x, z] of [[4, 2], [0, -3], [-4, -2], [2, -3], [-1, 2.5], [0, 0]]) assert(!wall(x, z), `open floor at ${x}, ${z}`);
  const ray = (from, to) => { const o = game(from), d = game(to).map((v, k) => v - o[k]), n = Math.hypot(...d); return castGrid(grid, o, d.map(v => v / n), Infinity); };
  const d = ray([-3, 1, -2], [0, 1, -2]);
  assert(d > 1.4 && d <= 2.05, `a ray meets the wall 2 m off (${d})`);
  assert(ray([-3, 1, -2], [-4, 1, -2]) > 2.5, 'the other way, nothing till the room\'s own wall (6 m out)');
  assert(ray([-1, 1, -2], [-4, 1, -2]) > 4.5, 'a ray from inside the wall gets out');
  assert.equal(castGrid(grid, game([-1, 1, -2]), [0, -1, 0], Infinity), Infinity, 'walls are no floor');
  const slant = ray([-3, 1, -3], [-1, 1, -1]);
  assert(slant > 2.1 && slant <= 2.9, `a slanted ray meets the wall 2.83 m off (${slant})`);
  assert.equal(ray([-3, 4, -2], [0, 4, -2]), Infinity, 'over the 3 m wall, nothing');
  const dive = ray([-3, 4, -2], [-1, 2, -2]);
  assert(dive > 2.2 && dive < 2.9, `a ray coming down meets the wall's side (${dive})`);
  const [cx, cy, cz] = game([1.5, 2, 1.5]), onCrate = castGrid(grid, [cx, cy, cz], [0, -1, 0], Infinity);
  assert(Math.abs(onCrate - 1) < 0.3, `straight down onto the 1 m crate's top (${onCrate})`);
}
console.log('fit_room_test: PASS');
