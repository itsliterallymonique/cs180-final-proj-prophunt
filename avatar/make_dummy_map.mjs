// make_dummy_map.mjs: writes a small stand-in map in the same layout as the team's exports (map/exports/<name>/),
// so the game can be built before the real map is ready. Run: node make_dummy_map.mjs  (writes map/exports/dummy/)
//   manifest.json                    scale, and for each prop: id, num_gaussians, ply, collider, min_bound,
//                                    max_bound, center, extents (the full size of its box)
//   room_mesh/mesh.obj               the map: textured triangles (with material_0.mtl and material_0.png)
//   props/prop_NN.ply                each prop as 3D Gaussians (binary PLY, the 3DGS layout with degree-3 SH),
//                                    stored where it stands in the map
//   colliders/prop_NN_collider.glb   each prop's convex hull (here, its box)
// Units are metres with y up, so the scale is 1. The map is a walled yard with three buildings and a low platform.
import fs from 'node:fs';
import zlib from 'node:zlib';

const out = new URL('../map/exports/dummy/', import.meta.url);
for (const dir of ['room_mesh', 'props', 'colliders']) fs.mkdirSync(new URL(dir, out), { recursive: true });
const write = (path, data) => fs.writeFileSync(new URL(path, out), data);

// Each face of a box as 4 corners, wound counter-clockwise seen from outside, with its outward axis and side.
function faces(lo, hi) {
  const list = [];
  for (let a = 0; a < 3; a++) for (const s of [0, 1]) {
    const b = (a + 1) % 3, c = (a + 2) % 3, quad = [[0, 0], [1, 0], [1, 1], [0, 1]];
    const corners = (s ? quad : quad.reverse()).map(([i, j]) => { const p = []; p[a] = (s ? hi : lo)[a]; p[b] = (i ? hi : lo)[b]; p[c] = (j ? hi : lo)[c]; return p; });
    list.push({ a, s, corners });
  }
  return list;
}

// --- The map's texture, 512 px square: the floor's checkerboard on the top half, wall planks bottom left,
// building bricks bottom right. Everything is painted with bands that run along v, so stretching along u is fine.
const W = 512, img = Buffer.alloc(3 * W * W);
const paint = (x0, y0, w, h, f) => { for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) img.set(f(x / w, y / h), 3 * ((y0 + y) * W + x0 + x)); };
paint(0, 0, 512, 256, (u, v) => ((Math.floor(u * 20) + Math.floor(v * 20)) % 2 ? [158, 166, 142] : [124, 134, 112]));
paint(0, 256, 256, 256, (u, v) => (Math.floor(v * 24) % 4 ? [150, 112, 78] : [104, 76, 52]));
paint(256, 256, 256, 256, (u, v) => (Math.floor(v * 40) % 2 ? [176, 92, 70] : [196, 182, 164]));
const chunk = (type, data) => {
  const b = Buffer.alloc(12 + data.length);
  b.writeUInt32BE(data.length);
  b.write(type, 4);
  data.copy(b, 8);
  b.writeUInt32BE(zlib.crc32(b.subarray(4, 8 + data.length)), 8 + data.length);
  return b;
};
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(W, 0);
ihdr.writeUInt32BE(W, 4);
ihdr.set([8, 2, 0, 0, 0], 8); // 8-bit RGB
const rows = Buffer.concat(Array.from({ length: W }, (_, y) => Buffer.concat([Buffer.from([0]), img.subarray(3 * W * y, 3 * W * (y + 1))])));
write('room_mesh/material_0.png', Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]));
write('room_mesh/material_0.mtl', '# Dummy map material (make_dummy_map.mjs)\nnewmtl material_0\nKa 1.000 1.000 1.000\nKd 1.000 1.000 1.000\n' +
  'Ks 0.000 0.000 0.000\nd 1.0\nillum 2\nNs 1.00000000\nmap_Kd material_0.png\n');

// --- The map's mesh. Tiles are [u0, v0, u1, v1] in the texture (v up, as OBJ has it), inset a texel.
const TILE = { floor: [0, 0.5, 1, 1], wall: [0, 0, 0.5, 0.5], building: [0.5, 0, 1, 0.5] };
const boxes = [
  [[-10, -0.2, -10], [10, 0, 10], 'floor'],
  [[-10.3, 0, -10.3], [10.3, 3, -10], 'wall'], [[-10.3, 0, 10], [10.3, 3, 10.3], 'wall'],
  [[-10.3, 0, -10], [-10, 3, 10], 'wall'], [[10, 0, -10], [10.3, 3, 10], 'wall'],
  [[-7, 0, -7], [-3, 3.5, -4], 'building'], [[4, 0, -8], [7, 2.5, -3], 'building'], [[3, 0, 4], [8, 4, 7], 'building'],
  [[-8, 0, 3], [-3, 0.25, 8], 'building'], // low enough to step onto
];
const obj = ['# Dummy map (make_dummy_map.mjs), laid out like a nerfstudio mesh export', 'mtllib material_0.mtl', 'usemtl material_0'];
const tris = [];
let nv = 0, nn = 0;
for (const [lo, hi, tile] of boxes) {
  const [u0, v0, u1, v1] = TILE[tile], e = 1 / W;
  for (const { a, s, corners } of faces(lo, hi)) {
    const n = [0, 0, 0];
    n[a] = s ? 1 : -1;
    obj.push(`vn ${n.join(' ')}`);
    nn++;
    for (const p of corners) {
      const t = k => (p[k] - lo[k]) / (hi[k] - lo[k]), [u, v] = a === 1 ? [t(0), t(2)] : [t(a === 0 ? 2 : 0), t(1)];
      obj.push(`v ${p.join(' ')}`, `vt ${u0 + e + u * (u1 - u0 - 2 * e)} ${v0 + e + v * (v1 - v0 - 2 * e)}`);
    }
    const i = k => `${nv + k}/${nv + k}/${nn}`;
    tris.push(`f ${i(1)} ${i(2)} ${i(3)}`, `f ${i(1)} ${i(3)} ${i(4)}`);
    nv += 4;
  }
}
write('room_mesh/mesh.obj', [...obj, ...tris, ''].join('\n'));

// --- Props, as Gaussians laid over each shape's surface. Each Gaussian is a flat disc along the surface, or a
// small ball. SH: only the base colour (f_dc), the 45 higher terms are 0. Spacing g is about 4.5 cm.
const g = 0.045, C0 = 0.28209479177387814, logit = p => Math.log(p / (1 - p));
let seed = 7;
const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
const jitter = rgb => rgb.map(c => Math.min(1, Math.max(0, c + (rand() - 0.5) * 0.08)));
const spots = (n, f) => Array.from({ length: Math.max(1, Math.round(n)) }, (_, i) => f((i + 0.5) / Math.max(1, Math.round(n))));
const disc = (p, scale, q = [1, 0, 0, 0]) => ({ p, scale, q });
const SHAPES = {
  box: ([w, h, d]) => faces([-w / 2, 0, -d / 2], [w / 2, h, d / 2]).flatMap(({ a, corners: [c0, c1, , c3] }) => {
    const du = c1.map((x, k) => x - c0[k]), dv = c3.map((x, k) => x - c0[k]), scale = [g * 0.6, g * 0.6, g * 0.6];
    scale[a] = g * 0.12;
    return spots(Math.hypot(...du) / g, i => spots(Math.hypot(...dv) / g, j => disc(c0.map((x, k) => x + i * du[k] + j * dv[k]), scale))).flat();
  }),
  cylinder: ([r, h]) => [
    ...spots((2 * Math.PI * r) / g, i => spots(h / g, j => {
      const t = 2 * Math.PI * i; // turn each disc about y, so its thin axis (x) points out from the middle
      return disc([r * Math.cos(t), j * h, r * Math.sin(t)], [g * 0.12, g * 0.6, g * 0.6], [Math.cos(-t / 2), 0, Math.sin(-t / 2), 0]);
    })).flat(),
    ...[0, h].flatMap(y => spots(r / g, i => spots((2 * Math.PI * r * i) / g, j => {
      const t = 2 * Math.PI * j;
      return disc([r * i * Math.cos(t), y, r * i * Math.sin(t)], [g * 0.6, g * 0.12, g * 0.6]);
    })).flat()),
  ],
  sphere: ([r]) => spots((4 * Math.PI * r * r) / (g * g), i => { // Fibonacci points
    const y = 1 - 2 * i, t = Math.PI * (3 - Math.sqrt(5)) * i * (4 * Math.PI * r * r) / (g * g), s = Math.sqrt(1 - y * y);
    return disc([r * s * Math.cos(t), r + r * y, r * s * Math.sin(t)], [g * 0.5, g * 0.5, g * 0.5]);
  }),
  cone: ([r, h]) => [
    ...spots(h / g, j => spots((2 * Math.PI * r * (1 - j)) / g, i => {
      const t = 2 * Math.PI * i, rr = r * (1 - j);
      return disc([rr * Math.cos(t), j * h, rr * Math.sin(t)], [g * 0.45, g * 0.45, g * 0.45]);
    })).flat(),
    ...spots(r / g, i => spots((2 * Math.PI * r * i) / g, j => disc([r * i * Math.cos(2 * Math.PI * j), 0, r * i * Math.sin(2 * Math.PI * j)], [g * 0.6, g * 0.12, g * 0.6]))).flat(),
  ],
};
// [shape, size, where its base sits, colour (sRGB 0..1), or a function of the point's height for stripes]
const PROPS = [
  ['box', [0.6, 0.6, 0.6], [0, 0, -3], [0.62, 0.45, 0.25]], // crates, one stacked on another
  ['box', [0.6, 0.6, 0.6], [0.05, 0.62, -3], [0.58, 0.42, 0.22]],
  ['box', [0.45, 0.45, 0.45], [2.5, 0, 1.5], [0.66, 0.5, 0.3]],
  ['cylinder', [0.3, 0.9], [-2, 0, 2], [0.75, 0.15, 0.12]], // barrels
  ['cylinder', [0.3, 0.9], [6, 0, 0], [0.15, 0.3, 0.7]],
  ['sphere', [0.25], [1, 0, 3], [0.95, 0.8, 0.15]], // ball
  ['cone', [0.2, 0.6], [-1.5, 0, -1.5], y => (y > 0.25 && y < 0.38 ? [0.95, 0.95, 0.95] : [1, 0.45, 0.05])], // traffic cones
  ['cone', [0.2, 0.6], [-5, 0.25, 6], y => (y > 0.25 && y < 0.38 ? [0.95, 0.95, 0.95] : [1, 0.45, 0.05])],
  ['box', [0.3, 0.08, 0.22], [-6, 0.25, 5], [0.2, 0.55, 0.3]], // book
  ['cylinder', [0.15, 0.3], [5.5, 0, 2], [0.6, 0.62, 0.65]], // bucket
  ['cylinder', [0.05, 0.3], [-4, 0.25, 4], [0.1, 0.45, 0.2]], // bottle
  ['box', [1.2, 0.5, 0.5], [-1, 0, 6], [0.35, 0.35, 0.55]], // bench
];

const SH = 45, props = [];
PROPS.forEach(([shape, size, at, color], i) => {
  const id = `prop_${String(i + 1).padStart(2, '0')}`;
  const splats = SHAPES[shape](size).map(s => ({ ...s, p: s.p.map((x, k) => x + at[k]) }));
  const lo = [0, 1, 2].map(k => Math.min(...splats.map(s => s.p[k]))), hi = [0, 1, 2].map(k => Math.max(...splats.map(s => s.p[k])));
  const names = ['x', 'y', 'z', 'nx', 'ny', 'nz', 'f_dc_0', 'f_dc_1', 'f_dc_2', ...Array.from({ length: SH }, (_, k) => `f_rest_${k}`),
    'opacity', 'scale_0', 'scale_1', 'scale_2', 'rot_0', 'rot_1', 'rot_2', 'rot_3'];
  const header = ['ply', 'format binary_little_endian 1.0', `element vertex ${splats.length}`, ...names.map(n => `property float ${n}`), 'end_header', ''].join('\n');
  const data = new Float32Array(splats.length * names.length);
  splats.forEach(({ p, scale, q }, j) => {
    const rgb = jitter(typeof color === 'function' ? color(p[1] - at[1]) : color);
    data.set([...p, 0, 0, 0, ...rgb.map(c => (c - 0.5) / C0), ...new Array(SH).fill(0), logit(0.95), ...scale.map(Math.log), ...q], j * names.length);
  });
  write(`props/${id}.ply`, Buffer.concat([Buffer.from(header), Buffer.from(data.buffer)]));
  write(`colliders/${id}_collider.glb`, glb(lo, hi));
  props.push({ id, num_gaussians: splats.length, ply: `props/${id}.ply`, collider: `colliders/${id}_collider.glb`,
    min_bound: lo, max_bound: hi, center: lo.map((x, k) => (x + hi[k]) / 2), extents: hi.map((x, k) => x - lo[k]) });
});
write('manifest.json', JSON.stringify({ scale: 1.0, props }, null, 2));
console.log(`wrote map/exports/dummy: ${boxes.length} map boxes, ${props.length} props (${props.reduce((n, p) => n + p.num_gaussians, 0)} Gaussians)`);

// A box as a glTF binary: 24 corners (4 per face) and 12 triangles, like the hulls trimesh exports.
function glb(lo, hi) {
  const pos = new Float32Array(faces(lo, hi).flatMap(f => f.corners.flat()));
  const idx = new Uint32Array(Array.from({ length: 6 }, (_, f) => [0, 1, 2, 0, 2, 3].map(k => 4 * f + k)).flat());
  const bin = Buffer.concat([Buffer.from(idx.buffer), Buffer.from(pos.buffer)]);
  const json = {
    scene: 0, scenes: [{ nodes: [0] }], asset: { version: '2.0', generator: 'make_dummy_map.mjs' },
    accessors: [{ componentType: 5125, type: 'SCALAR', bufferView: 0, count: idx.length, max: [23], min: [0] },
      { componentType: 5126, type: 'VEC3', bufferView: 1, count: 24, max: hi, min: lo }],
    meshes: [{ name: 'geometry_0', primitives: [{ attributes: { POSITION: 1 }, indices: 0, mode: 4 }] }],
    nodes: [{ name: 'world', children: [1] }, { name: 'geometry_0', mesh: 0 }],
    buffers: [{ byteLength: bin.length }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: idx.byteLength }, { buffer: 0, byteOffset: idx.byteLength, byteLength: pos.byteLength }],
  };
  let text = Buffer.from(JSON.stringify(json));
  text = Buffer.concat([text, Buffer.alloc((4 - (text.length % 4)) % 4, 0x20)]);
  const head = Buffer.alloc(12), part = (type, data) => { const h = Buffer.alloc(8); h.writeUInt32LE(data.length); h.writeUInt32LE(type, 4); return Buffer.concat([h, data]); };
  const body = Buffer.concat([part(0x4e4f534a, text), part(0x004e4942, bin)]);
  head.write('glTF');
  head.writeUInt32LE(2, 4);
  head.writeUInt32LE(12 + body.length, 8);
  return Buffer.concat([head, body]);
}
