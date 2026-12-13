// holes.mjs: close the openings in a skinned scan, so nothing shows through. An opening is a ring of edges
// that only one triangle uses. Two copies of a point count as one vertex only if they're skinned alike, so this
// finds two kinds of opening:
//   - holes in the scan, like the soles, which scan.swift cuts off at the floor
//   - each leg's side of the cut rig.mjs makes between the legs, which opens as the legs swing apart. Each leg
//     gets its own cap that moves with it, so nothing stretches between the legs.
// Each opening is capped with a fan from its centre, in one colour: the average of colorOf(t) over the
// triangles around it.
//
// fillHoles({ position, normal, skinIndex, skinWeight }, colorOf) takes an unindexed mesh (three vertices per
// triangle, four skin influences per vertex). It returns the triangles to add, with the same attributes plus
// color. Pure JS, so `node holes_test.mjs` checks it.
// ponytail: a fan from the centre assumes each opening is roughly flat and star-shaped, like a sole or a cut.
// A twisted or C-shaped hole would need a real triangulation, such as ear clipping.

export function fillHoles({ position, normal, skinIndex, skinWeight }, colorOf) {
  const ids = new Map(), weld = []; // copies of a point that are skinned alike share a weld id
  for (let v = 0; v < position.length / 3; v++) {
    const k = [...position.slice(3 * v, 3 * v + 3), ...skinIndex.slice(4 * v, 4 * v + 4), ...skinWeight.slice(4 * v, 4 * v + 4)].join();
    if (!ids.has(k)) ids.set(k, ids.size);
    weld.push(ids.get(k));
  }
  const edges = new Map(); // welded edge -> the [from, to] vertex copies of each triangle that uses it
  for (let a = 0; a < weld.length; a++) {
    const b = a % 3 === 2 ? a - 2 : a + 1, key = Math.min(weld[a], weld[b]) * ids.size + Math.max(weld[a], weld[b]);
    if (!edges.has(key)) edges.set(key, []);
    edges.get(key).push([a, b]);
  }
  const rim = [...edges.values()].filter(uses => uses.length === 1).map(([[a, b]]) => ({ a, b }));

  // Rim edges that touch belong to the same opening.
  const parent = Array.from(ids.values()), find = i => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  for (const { a, b } of rim) parent[find(weld[a])] = find(weld[b]);
  const openings = new Map();
  for (const e of rim) {
    const root = find(weld[e.a]);
    if (!openings.has(root)) openings.set(root, []);
    openings.get(root).push(e);
  }

  const out = { position: [], normal: [], color: [], skinIndex: [], skinWeight: [] };
  for (const edges of openings.values()) {
    const around = edges.map(({ a }) => colorOf(Math.floor(a / 3)));
    const color = [0, 1, 2].map(k => around.reduce((sum, c) => sum + c[k], 0) / around.length);
    // The centre sits in the middle of the rim and follows the bones the rim follows, in proportion.
    const corners = new Map(edges.flatMap(({ a, b }) => [[weld[a], a], [weld[b], b]])), p = [0, 0, 0], pull = new Map();
    for (const v of corners.values()) {
      for (let k = 0; k < 3; k++) p[k] += position[3 * v + k] / corners.size;
      for (let k = 0; k < 4; k++) pull.set(skinIndex[4 * v + k], (pull.get(skinIndex[4 * v + k]) ?? 0) + skinWeight[4 * v + k]);
    }
    const top = [...pull].sort((x, y) => y[1] - x[1]).concat([[0, 0], [0, 0], [0, 0]]).slice(0, 4);
    const total = top.reduce((sum, [, w]) => sum + w, 0);
    // One normal for the whole cap, so it shades flat: the sum of its triangles' (b, a, centre) normals.
    const n = [0, 0, 0];
    for (const { a, b } of edges) {
      const u = [0, 1, 2].map(k => position[3 * a + k] - position[3 * b + k]), w = [0, 1, 2].map(k => p[k] - position[3 * b + k]);
      n[0] += u[1] * w[2] - u[2] * w[1]; n[1] += u[2] * w[0] - u[0] * w[2]; n[2] += u[0] * w[1] - u[1] * w[0];
    }
    const len = Math.hypot(...n) || 1;
    const vertex = (q, i, w) => { out.position.push(...q); out.normal.push(...n.map(x => x / len)); out.color.push(...color); out.skinIndex.push(...i); out.skinWeight.push(...w); };
    const copy = v => vertex(position.slice(3 * v, 3 * v + 3), skinIndex.slice(4 * v, 4 * v + 4), skinWeight.slice(4 * v, 4 * v + 4));
    for (const { a, b } of edges) copy(b), copy(a), vertex(p, top.map(([bone]) => bone), top.map(([, w]) => w / total));
  }
  return { position: Float32Array.from(out.position), normal: Float32Array.from(out.normal), color: Float32Array.from(out.color),
    skinIndex: Uint16Array.from(out.skinIndex), skinWeight: Float32Array.from(out.skinWeight) };
}
