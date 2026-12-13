// fit_room.mjs: finds a splat map's floor and edges, so a splat imported as a map needs no hand-made box.
// A scan's floor is its fullest flat layer of splats (it's big, and every camera sees it), so:
//   - up: of the file's axes and the scan's own flattest direction, the one along which the splats pile up most in
//     one thin layer, levelled to the floor's own plane (so you stand on it, even where the scan's ground slopes:
//     the world tips with it), pointing to the side of it with more splats (little is under a floor but strays).
//   - the edges: where that floor ends (2nd to 98th percentile, so strays past it don't count), turned so the walls
//     line up with them (a scan without walls gets whatever its other splats line up with).
//   - the scale: so the floor covers `area` square metres.
// fitRoom(points: Float32Array of x, y, z (splat centres), area) -> { right, up, back, origin, scale, size }: the
// game's x, y and z axes in the file's coordinates (unit vectors), the middle of the floor there, metres per file
// unit, and the box's size in metres. A file point p goes to scale * [right·(p-origin), up·(p-origin), back·(p-origin)].
// ponytail: one flat floor, at the scan's commonest height, so hills don't count. A scan with more splats on its
// ceiling than its floor (or more strays under its floor than things on it) comes out upside down.
// wallGrid and castGrid (below) make what stands on that floor solid.

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = a => a.map(x => x / Math.hypot(...a));
const quantiles = (values, ...qs) => {
  const sorted = Float64Array.from(values).sort();
  return qs.map(q => sorted[Math.floor(q * (sorted.length - 1))]);
};
function along(points, axis) {
  const out = new Float64Array(points.length / 3);
  for (let i = 0; i < out.length; i++) out[i] = points[3 * i] * axis[0] + points[3 * i + 1] * axis[1] + points[3 * i + 2] * axis[2];
  return out;
}
// The fullest of 100 layers along `axis` (between its 1st and 99th percentile): its share of the points, whether
// more of them are under it than over it, its middle, how thick a layer is, and every point's height.
function layers(points, axis) {
  const h = along(points, axis), [lo, hi] = quantiles(h, 0.01, 0.99), bins = new Uint32Array(100), thick = (hi - lo) / 100 || 1e-9;
  for (const x of h) if (x >= lo && x < hi) bins[Math.floor((x - lo) / thick)]++;
  const peak = bins.indexOf(Math.max(...bins)), floor = lo + (peak + 0.5) * thick;
  let under = 0, over = 0;
  for (const x of h) if (x < floor - 2 * thick) under++; else if (x > floor + 2 * thick) over++;
  return { share: bins[peak] / h.length, upsideDown: under > over, floor, thick, h };
}
// The direction the points (those `keep` lets in) spread least along: power iteration on trace·I - covariance.
function flattest(points, keep = () => true) {
  const mean = [0, 0, 0], c = new Float64Array(9);
  let n = 0;
  for (let i = 0; i < points.length / 3; i++) if (keep(i)) n++, [0, 1, 2].forEach(k => (mean[k] += points[3 * i + k]));
  mean.forEach((m, k) => (mean[k] = m / n));
  for (let i = 0; i < points.length / 3; i++) {
    if (!keep(i)) continue;
    const d = [0, 1, 2].map(k => points[3 * i + k] - mean[k]);
    for (let r = 0; r < 3; r++) for (let k = 0; k < 3; k++) c[3 * r + k] += d[r] * d[k];
  }
  const t = c[0] + c[4] + c[8];
  let v = unit([0.31, 0.53, 0.79]);
  for (let i = 0; i < 300; i++) v = unit([0, 1, 2].map(r => t * v[r] - (c[3 * r] * v[0] + c[3 * r + 1] * v[1] + c[3 * r + 2] * v[2])));
  return v;
}

export function fitRoom(points, area) {
  const axes = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  const best = [...axes, flattest(points)].map(axis => ({ axis, ...layers(points, axis) })).reduce((a, b) => (b.share > a.share ? b : a));
  let up = best.axis;
  // Level it on the splats near the floor (a few times: each pass finds more of a floor that was tilted). Only then
  // which way is up: the floor's layer is sharpest once it's level.
  for (let pass = 0; pass < 3; pass++) {
    const { floor, thick, h } = layers(points, up), level = flattest(points, i => Math.abs(h[i] - floor) < 2 * thick);
    up = dot(level, up) < 0 ? level.map(x => -x) : level;
  }
  if (layers(points, up).upsideDown) up = up.map(x => -x);
  // Splats on the floor and above it, flattened onto the floor's plane (x0, z0).
  const { floor: peak, thick, h } = layers(points, up), [top] = quantiles(h, 0.98), ground = [], heights = [], above = [];
  const e = axes.reduce((a, b) => (Math.abs(dot(b, up)) < Math.abs(dot(a, up)) ? b : a)), x0 = unit(e.map((v, k) => v - dot(e, up) * up[k])), z0 = cross(x0, up);
  for (let i = 0; i < h.length; i++) {
    const p = [points[3 * i], points[3 * i + 1], points[3 * i + 2]], flat = [dot(p, x0), dot(p, z0)];
    if (Math.abs(h[i] - peak) < 2 * thick) ground.push(flat), heights.push(h[i]);
    else if (h[i] > peak && h[i] < top) above.push(flat);
  }
  const [floor] = quantiles(heights, 0.5);
  // Turned so the walls line up with the box's sides: the way the splats above the floor (walls, mostly) pile up
  // most sharply along both sides, a quarter degree at a time, on at most 20k of them.
  const some = above.filter((_, i) => i % Math.ceil(above.length / 20000) === 0), [ma] = quantiles(some.map(p => p[0]), 0.5), [mb] = quantiles(some.map(p => p[1]), 0.5);
  const [reach] = quantiles(some.map(([a, b]) => Math.hypot(a - ma, b - mb)), 0.99), bins = new Uint32Array(2 * 256);
  let turn = 0, sharpest = -1;
  for (let q = 0; q < 360 && some.length; q++) {
    const c = Math.cos((q * Math.PI) / 720), s = Math.sin((q * Math.PI) / 720);
    bins.fill(0);
    for (const [a, b] of some) {
      const u = Math.floor(((c * (a - ma) + s * (b - mb)) / reach + 1) * 128), v = Math.floor(((c * (b - mb) - s * (a - ma)) / reach + 1) * 128);
      if (u >= 0 && u < 256) bins[u]++;
      if (v >= 0 && v < 256) bins[256 + v]++;
    }
    const sharp = bins.reduce((sum, n) => sum + n * n, 0);
    if (sharp > sharpest) (sharpest = sharp), (turn = (q * Math.PI) / 720);
  }
  // The edges: where the floor ends, along those sides.
  const c = Math.cos(turn), s = Math.sin(turn), right = x0.map((v, k) => c * v + s * z0[k]), back = cross(right, up);
  const [x1, x2] = quantiles(ground.map(([a, b]) => c * a + s * b), 0.02, 0.98), [z1, z2] = quantiles(ground.map(([a, b]) => c * b - s * a), 0.02, 0.98);
  const scale = Math.sqrt(area / ((x2 - x1) * (z2 - z1)));
  const origin = [0, 1, 2].map(k => (right[k] * (x1 + x2)) / 2 + up[k] * floor + (back[k] * (z1 + z2)) / 2);
  return { right, up, back, origin, scale, size: [(x2 - x1) * scale, Math.max(3, (top - floor) * scale), (z2 - z1) * scale] };
}

// The walls, for the physics: the floor box seen from above, in squares `cell` metres wide, each with its splats
// counted in 0.25 m layers. A square's ground is its fullest layer in the bottom 1.5 m (so the ground can rise and
// fall a little); it's a wall if, from 0.5 to 2 m over that ground (a body, over a step), it has at least 3/4 of the
// points a typical square has in its floor layer, and some of them at the bottom of that (it stands on the ground;
// a stray clump floats). Its top is where its splats stop (a gap of 0.75 m); one still going 20 m up has none.
// Then a one-square gap with wall on both sides of it is filled, and so is a corner a diagonal wall would leave
// between two of its squares (a body could slip through there), each as tall as the tallest wall beside it, and lone
// squares are dropped.
// wallGrid(points, fit) -> { cell, nx, nz, x0, z0, top }: top[z * nx + x] is how high the wall in that square goes
// (metres; 0: no wall, Infinity: no top), and that square spans x0 + x * cell to x0 + (x + 1) * cell in the game's x,
// and the same from z0 in z.
// ponytail: a wall is solid from the floor to its top, so whatever hangs over 0.5 m (a branch, a sign) is a wall all
// the way down if it reaches that low, and an overhang can't be walked under. The thresholds were tuned on one scan,
// where halving or doubling them changed the walls by 15%.
export function wallGrid(points, { right, up, back, origin, scale, size }, cell = 0.5) {
  const L = 80, nx = Math.ceil(size[0] / cell), nz = Math.ceil(size[2] / cell), x0 = -size[0] / 2, z0 = -size[2] / 2;
  const counts = new Uint32Array(nx * nz * L), p = [0, 0, 0];
  for (let i = 0; i < points.length; i += 3) {
    for (let k = 0; k < 3; k++) p[k] = points[i + k] - origin[k];
    const x = Math.floor((scale * dot(right, p) - x0) / cell), z = Math.floor((scale * dot(back, p) - z0) / cell), l = Math.floor((scale * dot(up, p)) / 0.25);
    if (x >= 0 && z >= 0 && x < nx && z < nz && l >= 0 && l < L) counts[(z * nx + x) * L + l]++;
  }
  const floors = [];
  for (let c = 0; c < nx * nz; c++) if (counts[c * L]) floors.push(counts[c * L]);
  const [typical] = floors.length ? quantiles(floors, 0.5) : [Infinity], wall = new Float32Array(nx * nz);
  for (let c = 0; c < nx * nz; c++) {
    const at = l => counts[c * L + l];
    let g = 0, sum = 0;
    for (let l = 1; l < 6; l++) if (at(l) > at(g)) g = l;
    for (let l = g + 2; l < g + 8; l++) sum += at(l);
    if (sum < Math.max(4, 0.75 * typical) || !at(g + 2)) continue;
    let l = g + 2, last = l;
    for (let gap = 0; l < L && gap < 3; l++) if (at(l)) (last = l), (gap = 0); else gap++;
    wall[c] = l === L ? Infinity : (last + 1) * 0.25;
  }
  const height = (grid, x, z) => (x >= 0 && z >= 0 && x < nx && z < nz ? grid[z * nx + x] : 0);
  const sides = [[1, 0], [0, 1], [1, 1], [1, -1]], all = [...sides, ...sides.map(([a, b]) => [-a, -b])];
  const closed = wall.map((w, c) => {
    const x = c % nx, z = Math.floor(c / nx);
    const gap = sides.some(([a, b]) => height(wall, x + a, z + b) && height(wall, x - a, z - b)) || [[1, 1], [1, -1], [-1, 1], [-1, -1]].some(([a, b]) => height(wall, x + a, z) && height(wall, x, z + b));
    return w || (gap ? Math.max(...all.map(([a, b]) => height(wall, x + a, z + b))) : 0);
  });
  const top = closed.map((w, c) => (all.some(([a, b]) => height(closed, (c % nx) + a, Math.floor(c / nx) + b)) ? w : 0));
  return { cell, nx, nz, x0, z0, top };
}
export const wallAt = ({ cell, nx, nz, x0, z0, top }, x, z) => {
  const i = Math.floor((x - x0) / cell), k = Math.floor((z - z0) / cell);
  return i >= 0 && k >= 0 && i < nx && k < nz && top[k * nx + i] > 0;
};
// How far along the ray from o (d: a unit vector) the first wall is, up to far, or Infinity: where it goes into a
// square under that square's top. A ray that starts in a square doesn't meet the wall there (so a body caught in a
// wall can walk out), except one straight down from over it, which lands on its top. Square by square along the ray
// (Amanatides & Woo).
export function castGrid({ cell, nx, nz, x0, z0, top }, o, d, far) {
  let x = Math.floor((o[0] - x0) / cell), z = Math.floor((o[2] - z0) / cell);
  if (Math.hypot(d[0], d[2]) < 1e-6) {
    const h = x >= 0 && z >= 0 && x < nx && z < nz ? top[z * nx + x] : 0;
    return d[1] < 0 && h > 0 && o[1] >= h && o[1] - h <= far ? o[1] - h : Infinity;
  }
  const sx = Math.sign(d[0]), sz = Math.sign(d[2]), stepX = Math.abs(cell / d[0]), stepZ = Math.abs(cell / d[2]);
  let tx = sx ? ((x + (sx > 0)) * cell + x0 - o[0]) / d[0] : Infinity, tz = sz ? ((z + (sz > 0)) * cell + z0 - o[2]) / d[2] : Infinity, t = 0;
  for (;;) {
    const out = Math.min(tx, tz), h = t > 0 && x >= 0 && z >= 0 && x < nx && z < nz ? top[z * nx + x] : 0;
    if (h > 0 && o[1] + d[1] * t < h) return t;
    if (h > 0 && o[1] + d[1] * Math.min(out, far) < h) return (h - o[1]) / d[1];
    if (out > far) return Infinity;
    t = out;
    if (tx < tz) (x += sx), (tx += stepX);
    else (z += sz), (tz += stepZ);
    if ((x < 0 && sx <= 0) || (x >= nx && sx >= 0) || (z < 0 && sz <= 0) || (z >= nz && sz >= 0)) return Infinity;
  }
}
