// Self-check for rig.mjs: build a stick-figure point cloud with known joints, hand it to rig() at an odd
// rotation, scale and offset, and check that the facing, the joints and the skin weights come back.
// Run: node rig_test.mjs
import assert from 'node:assert/strict';
import { rig } from './rig.mjs';

let seed = 1;
const rand = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;

// Faces +Z, its left is +X, soles at y=0, 1.79 tall. Arms hang 40 degrees out from the sides.
const truth = {}, parts = [['torso', [0, 0.95, 0], [0, 1.42, 0], 0.1, 1.6], ['neck', [0, 1.5, 0], [0, 1.6, 0], 0.05],
  ['head', [0, 1.68, 0], [0, 1.68, 0], 0.11]];
for (const [s, k] of [['L', 1], ['R', -1]]) {
  const sh = [0.19 * k, 1.45, 0], arm = d => [sh[0] + k * d * Math.sin(0.7), sh[1] - d * Math.cos(0.7), 0];
  Object.assign(truth, { ['shoulder' + s]: sh, ['tip' + s]: arm(0.79), ['hip' + s]: [0.09 * k, 0.9, 0], ['knee' + s]: [0.1 * k, 0.51, 0.01] });
  parts.push(['upperArm' + s, sh, arm(0.33), 0.045], ['lowerArm' + s, arm(0.33), arm(0.59), 0.035], ['hand' + s, arm(0.59), arm(0.79), 0.03],
    ['upperLeg' + s, truth['hip' + s], truth['knee' + s], 0.08], ['lowerLeg' + s, truth['knee' + s], [0.1 * k, 0.08, 0], 0.055],
    ['foot' + s, [0.1 * k, 0.04, -0.05], [0.1 * k, 0.04, 0.17], 0.04]);
}
// Hollow like a real scan: points on the surface of each tube (the head is a sphere), and, like a real scan,
// not evenly spread: the backs of all the parts get half as many vertices as the fronts.
const points = [], labels = [];
for (const [label, a, b, r, sx = 1] of parts) {
  const d = a.map((v, i) => b[i] - v), len = Math.hypot(...d);
  const count = Math.round(20000 * 2 * Math.PI * r * (len + 2 * r));
  for (let i = 0; i < count; i++) {
    const t = rand(), u = 2 * rand() - 1, phi = 2 * Math.PI * rand(), q = Math.sqrt(1 - u * u);
    let off = [q * Math.cos(phi), u, q * Math.sin(phi)];
    if (len) { // drop the part along the tube's axis to land on its side
      const along = off.reduce((sum, v, k) => sum + v * d[k], 0) / len ** 2;
      off = off.map((v, k) => v - along * d[k]);
      off = off.map(v => v / Math.hypot(...off));
    }
    if (off[2] < 0 && rand() < 0.5) continue;
    points.push([a[0] + t * d[0] + r * sx * off[0], a[1] + t * d[1] + r * off[1], a[2] + t * d[2] + r * off[2]]);
    labels.push(t > 0.25 && t < 0.75 ? label : null); // only mid-limb points have an unambiguous owner
  }
}
// rig() is called with triangles: true, so group the points in threes, then add the failure the cut is for:
// a web of triangles joining the legs from shin to crotch, the middle column straddling the midline.
points.length = labels.length = points.length - (points.length % 3);
const web = points.length;
for (let y = 0.2; y < 0.8; y += 0.05) {
  for (const x of [-0.06, -0.02, 0.02]) {
    points.push([x, y, 0], [x + 0.04, y, 0], [x + 0.04, y + 0.05, 0], [x, y, 0], [x + 0.04, y + 0.05, 0], [x, y + 0.05, 0]);
    labels.push(null, null, null, null, null, null);
  }
}
truth.pelvis = [0, 0.53 * 1.79, 0]; // the trunk joints sit on the torso's axis
truth.chest = [0, 0.72 * 1.79, 0];

const turnY = ([x, y, z], a) => [x * Math.cos(a) + z * Math.sin(a), y, -x * Math.sin(a) + z * Math.cos(a)]; // three.js rotateY
const wrap = a => Math.atan2(Math.sin(a), Math.cos(a));

for (const { beta, scale, offset } of [{ beta: 2.0, scale: 1, offset: [0, 0, 0] }, { beta: -0.7, scale: 0.6, offset: [3, 0.5, -2] }]) {
  const place = p => turnY(p.map(v => v * scale), beta).map((v, i) => v + offset[i]);
  const r = rig(Float32Array.from(points.flatMap(place)), { triangles: true });
  const where = `beta=${beta} scale=${scale}`;

  assert.ok(Math.abs(wrap(r.angle + beta)) < 0.1, `${where}: faces the wrong way (angle ${r.angle.toFixed(2)})`);
  assert.ok(Math.abs(wrap(rig(Float32Array.from(points.flatMap(place)), { triangles: true, turnAround: true }).angle - r.angle - Math.PI)) < 1e-6, `${where}: turnAround`);

  // The face decides front over the toes: skin on the head's front half keeps the facing, skin on its back half
  // (feet still pointing forward) turns him round. Hair is dark; skin is reddish.
  const tint = faceAt => Float32Array.from(points.flatMap(p => (p[1] > 1.5 && Math.sign(p[2]) === faceAt ? [0.8, 0.6, 0.5] : [0.15, 0.12, 0.11])));
  const angleWith = colors => rig(Float32Array.from(points.flatMap(place)), { triangles: true, colors }).angle;
  assert.ok(Math.abs(wrap(angleWith(tint(1)) - r.angle)) < 1e-6, `${where}: a face on the front should keep the facing`);
  assert.ok(Math.abs(wrap(angleWith(tint(-1)) - r.angle - Math.PI)) < 1e-6, `${where}: a face on the back should turn him round`);

  const bone = Object.fromEntries(r.bones.map((b, i) => [b.name, { ...b, i }]));
  r.bones.forEach((b, i) => assert.ok(!b.parent || bone[b.parent].i < i, `${where}: ${b.name} comes before its parent`));
  const tol = 0.035 * 1.79 * scale;
  for (const s of ['L', 'R']) {
    for (const [got, want] of [[bone['upperLeg' + s].head, 'hip'], [bone['lowerLeg' + s].head, 'knee'],
      [bone['upperArm' + s].head, 'shoulder'], [bone['hand' + s].tail, 'tip'], [bone.hips.head, 'pelvis'], [bone.chest.head, 'chest']]) {
      const expect = turnY(place(truth[want] ?? truth[want + s]), r.angle), err = Math.hypot(...got.map((v, i) => v - expect[i]));
      assert.ok(err < tol, `${where}: ${want in truth ? want : want + s} is ${err.toFixed(3)} off (tolerance ${tol.toFixed(3)})`);
    }
  }

  let total = 0, bleed = 0;
  const trunk = { hips: 1, spine: 1, chest: 1, neck: 1, head: 1 };
  const hits = {};
  labels.forEach((label, v) => {
    const w = r.skinWeight.subarray(4 * v, 4 * v + 4);
    total = Math.max(total, Math.abs(w[0] + w[1] + w[2] + w[3] - 1));
    // Trunk points can follow any of several bones, and the heel sits under the ankle (it rightly follows the shin).
    if (!label || /^(torso|neck|head|foot)/.test(label)) return;
    const owner = r.bones[r.skinIndex[4 * v + w.indexOf(Math.max(...w))]].name;
    (hits[label] ??= [0, 0])[owner === label ? 0 : 1]++;
    // A limb point clear of the midline never pulls on the other side: otherwise each step drags the other leg
    // along. (At the crotch the rig blends both sides on purpose.)
    for (let k = 0; k < 4; k++) if (Math.abs(points[v][0]) > 0.04 && w[k] > 0 && r.bones[r.skinIndex[4 * v + k]].name.slice(-1) !== label.slice(-1) && !(r.bones[r.skinIndex[4 * v + k]].name in trunk)) bleed++;
  });
  assert.equal(bleed, 0, `${where}: ${bleed} limb points pull on the other side's bones`);
  assert.ok(total < 1e-5, `${where}: weights do not sum to 1`);
  let webbed = 0; // web triangles that hang on both legs, i.e. would stretch as the legs swing apart
  for (let v = web; v < points.length; v += 3) {
    const sides = new Set();
    for (let k = 0; k < 12; k++) {
      const name = r.bones[r.skinIndex[4 * v + k]].name;
      if (r.skinWeight[4 * v + k] > 0 && /Leg|foot/.test(name)) sides.add(name.slice(-1));
    }
    webbed += sides.size > 1;
  }
  assert.equal(webbed, 0, `${where}: ${webbed} triangles between the legs still join them`);
  for (const [label, [right, wrong]] of Object.entries(hits)) {
    assert.ok(right / (right + wrong) > 0.9, `${where}: only ${right}/${right + wrong} mid-${label} points follow ${label}`);
  }
}
console.log('rig_test: PASS');
