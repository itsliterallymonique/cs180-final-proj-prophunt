// retarget.mjs: play Mixamo animations on the skeleton rig.mjs builds, so every scan gets the same clips
// without placing joints in Mixamo. Browser module: it imports 'three' through the page's import map.
//
// retarget(fbx, bones, { oneShot }) takes a Mixamo FBX as FBXLoader returns it (any character, any rest
// pose, In Place or not) and rig()'s bones, and returns
//   clip   THREE.AnimationClip driving `<bone>.quaternion` and `hips.position`, for an AnimationMixer whose
//          root holds bones named as rig() names them
//   speed  looping clips: how fast the clip's character travels (rig units per second, 0 if In Place).
//          The travel itself is taken out; the controller moves the player at this speed so feet don't slide.
//   root   one-shot clips: a track of the clip's [x, z] travel, to move the player along with it
//
// How: each rig bone copies how its Mixamo counterpart has turned, in world space, since the Mixamo rest
// pose, after first being turned from its own rest direction onto the Mixamo one. So a scan rigged with its
// arms in an A-pose still puts its arms where a T-pose character's arms go.
// ponytail: the rig has 17 bones, so collarbones, fingers and toes don't animate. Upgrade: add those bones to
// rig.mjs and to MAP.

import * as THREE from 'three';

// rig bone -> [Mixamo bone it copies, then the Mixamo child that bone points at (first one present)]
export const MAP = {
  hips: ['Hips', 'Spine'], spine: ['Spine1', 'Spine2'], chest: ['Spine2', 'Neck'], neck: ['Neck', 'Head'],
  head: ['Head', 'HeadTop_End'],
};
for (const [s, side] of [['L', 'Left'], ['R', 'Right']]) {
  Object.assign(MAP, {
    ['upperArm' + s]: [side + 'Arm', side + 'ForeArm'], ['lowerArm' + s]: [side + 'ForeArm', side + 'Hand'],
    ['hand' + s]: [side + 'Hand', side + 'HandMiddle1', side + 'HandIndex1'],
    ['upperLeg' + s]: [side + 'UpLeg', side + 'Leg'], ['lowerLeg' + s]: [side + 'Leg', side + 'Foot'],
    ['foot' + s]: [side + 'Foot', side + 'ToeBase'],
  });
}
export const mixamoBones = fbx => { // 'mixamorig:Hips', 'mixamorig5Hips', ... -> 'Hips'
  const bones = {};
  fbx.traverse(o => { if (o.isBone) bones[o.name.replace(/^mixamorig\d*:?/, '')] = o; });
  return bones;
};

const FPS = 30;

export function retarget(fbx, bones, { oneShot = false } = {}) {
  const src = mixamoBones(fbx), clip = fbx.animations[0], v = new THREE.Vector3(), w = new THREE.Vector3();
  const joint = Object.fromEntries(bones.map(b => [b.name, b]));
  fbx.updateMatrixWorld(true); // still the rest pose: no frame of the clip has been applied

  const used = [], restInverse = {}, onto = {};
  for (const b of bones) {
    const [from, ...tips] = MAP[b.name] ?? [];
    const bone = src[from], tip = tips.map(n => src[n]).find(Boolean);
    if (!bone || !tip) continue; // no counterpart: the bone stays in its rest pose
    const mixamoDir = tip.getWorldPosition(v).sub(bone.getWorldPosition(w)).normalize();
    const rigDir = new THREE.Vector3().fromArray(b.tail).sub(new THREE.Vector3().fromArray(b.head)).normalize();
    onto[b.name] = new THREE.Quaternion().setFromUnitVectors(rigDir, mixamoDir);
    restInverse[b.name] = bone.getWorldQuaternion(new THREE.Quaternion()).invert();
    used.push(b);
  }
  // Hips travel is scaled by leg length, so feet that touch the ground in the clip touch it on the scan.
  const legLength = (hip, foot) => hip.getWorldPosition(v).y - foot.getWorldPosition(w).y;
  const scale = (joint.upperLegL.head[1] - joint.footL.head[1]) / legLength(src.LeftUpLeg, src.LeftFoot);
  const hipsRest = src.Hips.getWorldPosition(new THREE.Vector3());

  // Sample the clip on its own skeleton and turn every frame into rig-bone rotations.
  const mixer = new THREE.AnimationMixer(fbx);
  const sampler = mixer.clipAction(clip).setLoop(THREE.LoopOnce); // so the last frame isn't read as the first
  sampler.clampWhenFinished = true;
  sampler.play();
  const n = Math.round(clip.duration * FPS) + 1, local = Object.fromEntries(used.map(b => [b.name, []])), hips = [];
  for (let i = 0; i < n; i++) {
    mixer.setTime(Math.min(i / FPS, clip.duration));
    fbx.updateMatrixWorld(true);
    const world = {};
    for (const b of used) { // parents come first
      world[b.name] = src[MAP[b.name][0]].getWorldQuaternion(new THREE.Quaternion())
        .multiply(restInverse[b.name]).multiply(onto[b.name]);
      const q = world[b.parent] ? world[b.parent].clone().invert().multiply(world[b.name]) : world[b.name].clone();
      const prev = local[b.name][i - 1];
      if (prev && prev.dot(q) < 0) q.set(-q.x, -q.y, -q.z, -q.w); // same hemisphere, so keys blend the short way
      local[b.name].push(q);
    }
    hips.push(src.Hips.getWorldPosition(new THREE.Vector3()));
  }
  mixer.stopAllAction(); // puts the FBX back in its rest pose for the next scan
  mixer.uncacheRoot(fbx);

  const times = [], hipsValues = [], rootValues = [], head = joint.hips.head;
  const travel = hips[n - 1].clone().sub(hips[0]), duration = (n - 1) / FPS;
  for (let i = 0; i < n; i++) {
    const t = i / FPS, sofar = hips[i].clone().sub(hips[0]);
    // Looping clips keep their side-to-side sway but lose their travel; one-shots hand all travel to the player.
    const sway = oneShot ? [0, 0] : [sofar.x - (travel.x * t) / duration, sofar.z - (travel.z * t) / duration];
    times.push(t);
    hipsValues.push(head[0] + sway[0] * scale, head[1] + (hips[i].y - hipsRest.y) * scale, head[2] + sway[1] * scale);
    rootValues.push(sofar.x * scale, sofar.z * scale);
  }
  const tracks = used.map(b => new THREE.QuaternionKeyframeTrack(`${b.name}.quaternion`, times,
    local[b.name].flatMap(q => q.toArray())));
  tracks.push(new THREE.VectorKeyframeTrack('hips.position', times, hipsValues));
  return {
    clip: new THREE.AnimationClip(clip.name, duration, tracks),
    speed: oneShot ? 0 : (Math.hypot(travel.x, travel.z) * scale) / duration,
    root: oneShot ? new THREE.VectorKeyframeTrack('root', times, rootValues) : null,
  };
}
