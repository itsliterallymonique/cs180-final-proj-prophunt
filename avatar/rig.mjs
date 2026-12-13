// rig.mjs: auto-rig a standing A-pose body scan so it can walk. Plain JS with no dependencies, so the
// viewer and the Node self-check (rig_test.mjs) run the same code.
//
// rig(positions, { turnAround, triangles, colors }) takes a flat [x, y, z, ...] array (Y up, any facing, any size)
//   turnAround  flip the facing it guessed (see below)
//   colors      optional flat [r, g, b, ...] sRGB 0..1 per vertex (the scan's texture). The face decides which
//               way is front: see below.
//   triangles   positions is a triangle soup, every 3 vertices one triangle (what OBJLoader gives). Then each
//               triangle below the crotch goes wholly to one leg, so a scan whose legs fused together is cut
//               apart along the midline instead of stretching a web between the legs as they swing.
// and returns
//   angle       Y rotation (three.js rotateY convention) that turns the body to face +Z. Apply it to
//               the geometry; bones and weights are already in that rotated frame.
//   bones       [{ name, parent, head: [x,y,z], tail: [x,y,z] }], parents before children
//   skinIndex   Uint16Array, 4 bone indices per vertex
//   skinWeight  Float32Array, 4 weights per vertex, summing to 1
//
// Assumes the capture scan.swift asks for: one person upright in an A-pose (arms out and down, clear of
// the body), legs slightly apart, face uncovered (with colors, the face decides which way is front;
// otherwise, or when the head can't tell, the toes do).
//
// ponytail: joints come from standard body proportions plus a few horizontal slices of the mesh, and
// weights from distance to each bone scaled by typical limb thickness (no heat diffusion), so armpits
// and webbing between the legs stretch. Upgrade path: Pinocchio-style bone-heat weights, or a learned
// rigger such as UniRig on a CUDA machine.

const SIDES = [['L', 1], ['R', -1]]; // the body's left is +X once it faces +Z

// Typical limb radius as a fraction of height. Dividing distances by these keeps the side of the chest
// on the chest (thick bone, far away) instead of the upper arm (thin bone, nearer).
const RADIUS = { hips: 0.09, spine: 0.09, chest: 0.1, neck: 0.04, head: 0.06, upperArm: 0.035,
  lowerArm: 0.028, hand: 0.03, upperLeg: 0.055, lowerLeg: 0.04, foot: 0.035 };

function rotate(p, a) {
  const c = Math.cos(a), s = Math.sin(a), out = new Float32Array(p.length);
  for (let i = 0; i < p.length; i += 3) {
    out[i] = p[i] * c + p[i + 2] * s;
    out[i + 1] = p[i + 1];
    out[i + 2] = -p[i] * s + p[i + 2] * c;
  }
  return out;
}

const sorted = a => Float64Array.from(a).sort();
const median = (a, fallback) => (a.length ? sorted(a)[a.length >> 1] : fallback);
const quantile = (a, q, fallback) => (a.length ? sorted(a)[Math.min(a.length - 1, Math.floor(q * a.length))] : fallback);
const lerp = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);
// Centre of a slice. Not the median: a scan is a hollow surface, so a slice through a limb or the torso is a
// ring, and the median lands on whichever side of the ring happens to have more vertices.
const mid = (a, fallback) => (a.length ? (quantile(a, 0.05) + quantile(a, 0.95)) / 2 : fallback);

function segmentDistance(x, y, z, a, b) {
  const abx = b[0] - a[0], aby = b[1] - a[1], abz = b[2] - a[2];
  const t = Math.max(0, Math.min(1, ((x - a[0]) * abx + (y - a[1]) * aby + (z - a[2]) * abz) /
    (abx * abx + aby * aby + abz * abz || 1)));
  return Math.hypot(x - a[0] - t * abx, y - a[1] - t * aby, z - a[2] - t * abz);
}

export function rig(positions, { turnAround = false, triangles = false, colors = null } = {}) {
  const n = positions.length / 3;
  let y0 = Infinity, y1 = -Infinity;
  for (let i = 1; i < positions.length; i += 3) { y0 = Math.min(y0, positions[i]); y1 = Math.max(y1, positions[i]); }
  const H = y1 - y0, at = f => y0 + f * H;

  // Side-to-side axis: in an A-pose the chest-to-hips band is widest across the arms.
  let mx = 0, mz = 0, c = 0;
  for (let i = 0; i < n; i++) {
    const y = positions[3 * i + 1];
    if (y > at(0.5) && y < at(0.8)) { mx += positions[3 * i]; mz += positions[3 * i + 2]; c++; }
  }
  mx /= c; mz /= c;
  let sxx = 0, sxz = 0, szz = 0;
  for (let i = 0; i < n; i++) {
    const y = positions[3 * i + 1];
    if (y <= at(0.5) || y >= at(0.8)) continue;
    const dx = positions[3 * i] - mx, dz = positions[3 * i + 2] - mz;
    sxx += dx * dx; sxz += dx * dz; szz += dz * dz;
  }
  let angle = 0.5 * Math.atan2(2 * sxz, sxx - szz); // rotates that axis onto X
  let P, cx; // rotated positions, and the body midline's x in them
  const slice = (lo, hi, keep = () => true) => { // keep() and the result see x relative to the midline
    const xs = [], zs = [];
    for (let i = 0; i < n; i++) {
      const x = P[3 * i] - cx, y = P[3 * i + 1], z = P[3 * i + 2];
      if (y >= at(lo) && y < at(hi) && keep(x, z)) { xs.push(x); zs.push(z); }
    }
    return { xs, zs };
  };
  const turn = a => { P = rotate(positions, a); cx = 0; cx = median(slice(0.55, 0.75).xs, 0); };
  turn(angle);

  // Front: where the face is. The front half of the head is mostly skin, the back half hair or a cap. Measured
  // on 7 scans: front minus back skin share was 0.26 to 0.69 the right way round, every time, while the toes
  // test below picked the wrong way on two (feet turned out; a scan whose torso twisted against its legs).
  // When the head can't tell (no colours, bald and hooded alike), the shoes decide: they reach further
  // forward than the shins. turnAround is the manual override for when both are wrong.
  const skin = i => colors[3 * i] > colors[3 * i + 1] && colors[3 * i + 1] > colors[3 * i + 2] && colors[3 * i] - colors[3 * i + 2] > 0.08;
  const head = [];
  for (let i = 0; colors && i < n; i++) if (P[3 * i + 1] > at(0.86)) head.push(i);
  const zc = median(head.map(i => P[3 * i + 2]), 0);
  const share = front => { const half = head.filter(i => P[3 * i + 2] > zc === front); return half.filter(skin).length / (half.length || 1); };
  const face = share(true) - share(false), legs = x => Math.abs(x) < 0.2 * H;
  const backwards = Math.abs(face) > 0.1 ? face < 0 : median(slice(0, 0.05, legs).zs, 0) < median(slice(0.08, 0.15, legs).zs, 0);
  if (backwards !== turnAround) turn(angle += Math.PI);
  const X = i => P[3 * i] - cx;

  const j = {};
  const torsoZ = (lo, hi) => mid(slice(lo, hi, x => Math.abs(x) < 0.08 * H).zs, mid(slice(0.55, 0.75).zs, 0));
  const chestZ = torsoZ(0.68, 0.76);
  j.pelvis = [0, at(0.53), torsoZ(0.48, 0.56)];
  j.spine = [0, at(0.62), torsoZ(0.58, 0.66)];
  j.chest = [0, at(0.72), chestZ];
  j.neck = [0, at(0.85), torsoZ(0.83, 0.87)];
  j.head = [0, at(0.89), torsoZ(0.88, 0.96)];
  j.headTop = [0, y1, j.head[2]];

  for (const [s, k] of SIDES) {
    const leg = (lo, hi, w) => slice(lo, hi, x => x * k > 0.01 * H && x * k < w * H);
    const thigh = leg(0.38, 0.45, 0.16), knee = leg(0.25, 0.32, 0.2), calf = leg(0.08, 0.15, 0.2), foot = leg(0, 0.05, 0.2);
    const legX = mid(knee.xs, k * 0.06 * H);
    j['hip' + s] = [mid(thigh.xs, legX), at(0.5), mid(thigh.zs, j.pelvis[2])];
    j['knee' + s] = [legX, at(0.285), mid(knee.zs, j.pelvis[2])];
    j['ankle' + s] = [mid(calf.xs, legX), at(0.045), mid(calf.zs, j.pelvis[2])];
    j['toe' + s] = [mid(foot.xs, legX), at(0.01), quantile(foot.zs, 0.98, j['ankle' + s][2] + 0.1 * H)];

    // Shoulder joint sits just inside the outer edge of the shoulder tops.
    const tops = slice(0.81, 0.85, x => x * k > 0).xs.map(Math.abs);
    const shoulderX = k * Math.min(0.14 * H, Math.max(0.07 * H, 0.85 * quantile(tops, 0.95, 0.12 * H)));
    j['shoulder' + s] = [shoulderX, at(0.8), chestZ];

    // Fingertip: the points furthest out on this side below the shoulders (A-pose).
    const out = [];
    for (let i = 0; i < n; i++) {
      const y = P[3 * i + 1];
      if (y > at(0.2) && y < at(0.8) && X(i) * k > 0) out.push(i);
    }
    out.sort((a, b) => X(b) * k - X(a) * k);
    const tipIdx = out.slice(0, Math.max(5, Math.floor(out.length * 0.002)));
    const tip = [0, 1, 2].map(d => tipIdx.reduce((sum, i) => sum + (d ? P[3 * i + d] : X(i)), 0) / (tipIdx.length || 1));
    j['fingertip' + s] = tip;
    j['elbow' + s] = lerp(j['shoulder' + s], tip, 0.42); // upper arm : forearm : hand = 0.42 : 0.33 : 0.25
    j['wrist' + s] = lerp(j['shoulder' + s], tip, 0.75);
  }

  const bones = [
    ['hips', null, 'pelvis', 'spine'], ['spine', 'hips', 'spine', 'chest'], ['chest', 'spine', 'chest', 'neck'],
    ['neck', 'chest', 'neck', 'head'], ['head', 'neck', 'head', 'headTop'],
  ];
  for (const [s] of SIDES) {
    bones.push(
      ['upperArm' + s, 'chest', 'shoulder' + s, 'elbow' + s], ['lowerArm' + s, 'upperArm' + s, 'elbow' + s, 'wrist' + s],
      ['hand' + s, 'lowerArm' + s, 'wrist' + s, 'fingertip' + s],
      ['upperLeg' + s, 'hips', 'hip' + s, 'knee' + s], ['lowerLeg' + s, 'upperLeg' + s, 'knee' + s, 'ankle' + s],
      ['foot' + s, 'lowerLeg' + s, 'ankle' + s, 'toe' + s]);
  }

  // Skin weights: 4 nearest bones by thickness-scaled distance, falling off as distance^-4. A vertex
  // clearly on one side never binds to the other side's limbs, so legs and arms don't drag each other.
  const segs = bones.map(([name, , head, tail]) => ({
    side: name.endsWith('L') ? 1 : name.endsWith('R') ? -1 : 0,
    r: RADIUS[name.replace(/[LR]$/, '')] * H, a: j[head], b: j[tail],
  }));
  const skinIndex = new Uint16Array(n * 4), skinWeight = new Float32Array(n * 4);
  const w4 = new Float64Array(4), b4 = new Int32Array(4);
  for (let i = 0; i < n; i++) {
    const x = X(i), y = P[3 * i + 1], z = P[3 * i + 2];
    // Near the midline, trunk points may blend both sides; below the crotch the legs split cleanly at it.
    let side = Math.abs(x) < (y > at(0.47) ? 0.02 * H : 0) ? 0 : Math.sign(x);
    if (triangles) { // the cut: this vertex goes with the side its triangle's centre is on
      const t = i - (i % 3);
      if (P[3 * t + 1] + P[3 * t + 4] + P[3 * t + 7] < 3 * at(0.47)) side = Math.sign(X(t) + X(t + 1) + X(t + 2));
    }
    w4.fill(0); b4.fill(0);
    for (let b = 0; b < segs.length; b++) {
      const sg = segs[b];
      if (sg.side && side && sg.side !== side) continue;
      const w = (segmentDistance(x, y, z, sg.a, sg.b) / sg.r + 0.05) ** -4;
      if (w <= w4[3]) continue;
      let k = 3;
      while (k > 0 && w4[k - 1] < w) { w4[k] = w4[k - 1]; b4[k] = b4[k - 1]; k--; }
      w4[k] = w; b4[k] = b;
    }
    const sum = w4[0] + w4[1] + w4[2] + w4[3];
    for (let k = 0; k < 4; k++) { skinIndex[4 * i + k] = b4[k]; skinWeight[4 * i + k] = w4[k] / sum; }
  }

  const shift = p => [p[0] + cx, p[1], p[2]];
  return {
    angle,
    bones: bones.map(([name, parent, head, tail]) => ({ name, parent, head: shift(j[head]), tail: shift(j[tail]) })),
    skinIndex, skinWeight,
  };
}
