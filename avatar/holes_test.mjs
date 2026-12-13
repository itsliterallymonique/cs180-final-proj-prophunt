// Self-check for holes.mjs. The test mesh is a tube open at both ends, like a leg with a missing sole. The tube
// is cut in two across its middle: the top half is skinned to another bone, like the cut between the legs. The
// test pulls that bone away, then checks two things. The ends and both sides of the cut are closed, with no
// gaps. Each cap is the average colour of the triangles around it.
// Run: node holes_test.mjs
import assert from 'node:assert/strict';
import { fillHoles } from './holes.mjs';

const N = 8, M = 5, ring = (i, j) => [Math.cos((2 * Math.PI * (i % N)) / N), j / M, Math.sin((2 * Math.PI * (i % N)) / N)];
const pos = [], skin = [];
for (let j = 0; j < M; j++) {
  for (let i = 0; i < N; i++) {
    for (const tri of [[ring(i, j), ring(i, j + 1), ring(i + 1, j + 1)], [ring(i, j), ring(i + 1, j + 1), ring(i + 1, j)]]) {
      const bone = tri.reduce((s, p) => s + p[1], 0) / 3 > 0.5 ? 1 : 0; // the middle band (j = 2) splits on its diagonals
      for (const p of tri) pos.push(...p), skin.push(bone);
    }
  }
}
const mesh = { position: Float32Array.from(pos), normal: Float32Array.from(pos.map((v, k) => (k % 3 === 1 ? 0 : v))),
  skinIndex: Uint16Array.from(skin.flatMap(b => [b, 0, 0, 0])), skinWeight: Float32Array.from(skin.flatMap(() => [1, 0, 0, 0])) };
const colorOf = t => [(t % 7) / 6, (t % 3) / 2, 0.25];
const fill = fillHoles(mesh, colorOf);

// Pose: bone 1 slides away, bone 0 stays. Count the posed edges that only one triangle uses.
const gaps = ({ position, skinIndex, skinWeight }) => {
  const move = [0.3, 0.2, -0.4], key = v => [0, 1, 2].map(k => position[3 * v + k] +
    move[k] * [0, 1, 2, 3].reduce((s, q) => s + (skinIndex[4 * v + q] === 1 ? skinWeight[4 * v + q] : 0), 0)).join();
  const count = new Map();
  for (let a = 0; a < position.length / 3; a++) {
    const b = a % 3 === 2 ? a - 2 : a + 1, e = [key(a), key(b)].sort().join('|');
    if (key(a) !== key(b)) count.set(e, (count.get(e) ?? 0) + 1); // a strip's sides have no length at rest
  }
  return [...count.values()].filter(c => c === 1).length;
};
const join = (x, y) => Object.fromEntries(Object.keys(x).map(k => [k, [...x[k], ...y[k]]]));
assert.ok(gaps(mesh) > 2 * N, 'the test mesh should be open at both ends and torn when posed');
assert.equal(gaps(join(mesh, fill)), 0, 'openings left after filling');

const mean = ts => [0, 1, 2].map(k => ts.reduce((s, t) => s + colorOf(t)[k], 0) / ts.length);
const near = (x, y) => x.every((v, k) => Math.abs(v - y[k]) < 1e-6);
const tris = pred => [...Array(pos.length / 9).keys()].filter(t => pred([0, 1, 2].map(k => pos[9 * t + 3 * k + 1]), skin[3 * t]));
for (const [end, y] of [['bottom', 0], ['top', 1]]) { // around an end: the triangles with two corners on its rim
  const want = mean(tris(ys => ys.filter(v => Math.abs(v - y) < 1e-6).length === 2));
  const got = [...Array(fill.position.length / 3).keys()].filter(v => Math.abs(fill.position[3 * v + 1] - y) < 1e-6);
  assert.equal(got.length, 3 * N, `${end} cap should be one fan of ${N} triangles`);
  for (const v of got) assert.ok(near([...fill.color.slice(3 * v, 3 * v + 3)], want), `${end} cap is not the average of its rim`);
}
// Each side of the cut gets its own lid that moves with that side, in the average colour of that side's middle
// band (each of those triangles has two edges on the cut).
const lid = [0, 1].map(bone => mean(tris((ys, b) => b === bone && ys.every(v => v > 0.39 && v < 0.61))));
for (let v = 0; v < fill.position.length / 3; v++) {
  const y = fill.position[3 * v + 1], bone = fill.skinIndex[4 * v];
  if (y > 0.01 && y < 0.99) assert.ok(near([...fill.color.slice(3 * v, 3 * v + 3)], lid[bone]), `the bone ${bone} side of the cut is not the average of its border`);
  assert.ok(Math.abs(Math.hypot(...fill.normal.slice(3 * v, 3 * v + 3)) - 1) < 1e-5, 'normals should be unit length');
  assert.ok(Math.abs(fill.skinWeight.slice(4 * v, 4 * v + 4).reduce((s, w) => s + w, 0) - 1) < 1e-6, 'weights should sum to 1');
}
console.log(`holes_test: PASS (${fill.position.length / 9} triangles added)`);
