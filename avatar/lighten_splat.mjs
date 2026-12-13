// lighten_splat.mjs: turns a splat map's splat.ply (as nerfstudio exports it, about 250 bytes a splat) into splat.spz
// (about 20), which is what the game loads, so friends download about a twelfth as much. Nothing is dropped, the
// colour detail included: SPZ just stores each number in fewer bits. Run it again whenever splat.ply changes.
// Run: node lighten_splat.mjs ../map/exports/splats/<map>/splat.ply  (writes splat.spz beside it; then set "file" in
// its map.json). The Maps screen does this itself when it imports a .ply.
// It uses Spark's own encoder, the version viewer.html loads, fetched once into a temporary folder.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { gunzipSync } from 'node:zlib';

const input = process.argv[2];
assert(input?.endsWith('.ply'), 'usage: node lighten_splat.mjs <folder>/splat.ply');
const lib = `${tmpdir()}/spark-2.4.0-three-0.180.0`;
mkdirSync(lib, { recursive: true });
for (const [name, path] of Object.entries({
  'spark.mjs': '@sparkjsdev/spark@2.4.0/dist/spark.module.js', 'Pass.js': 'three@0.180.0/examples/jsm/postprocessing/Pass.js',
  'three.module.js': 'three@0.180.0/build/three.module.js', 'three.core.js': 'three@0.180.0/build/three.core.js' })) {
  if (existsSync(`${lib}/${name}`)) continue;
  const res = await fetch(`https://cdn.jsdelivr.net/npm/${path}`);
  assert(res.ok, `could not fetch ${path}`);
  // Node has no import map, so point the imports at the files here.
  writeFileSync(`${lib}/${name}`, (await res.text()).replace(/from ["']three["']/g, 'from "./three.module.js"').replace('from "three/addons/postprocessing/Pass.js"', 'from "./Pass.js"'));
}
const { transcodeSpz } = await import(`${lib}/spark.mjs`);

const ply = readFileSync(input), count = +ply.subarray(0, 4096).toString('latin1').match(/element vertex (\d+)/)[1];
const { fileBytes } = await transcodeSpz({ inputs: [{ fileBytes: new Uint8Array(ply), pathOrUrl: input }], maxSh: 3 });
// Check what came out: an SPZ (gzipped) with every splat in it.
const unzipped = gunzipSync(fileBytes), head = new DataView(unzipped.buffer, unzipped.byteOffset, 16);
assert.equal(head.getUint32(0, true), 0x5053474e, 'not an SPZ');
assert.equal(head.getUint32(8, true), count, 'splats went missing');
const output = input.replace(/\.ply$/, '.spz');
writeFileSync(output, fileBytes);
console.log(`wrote ${output}: ${count} splats, ${(fileBytes.length / 1e6).toFixed(1)} MB (was ${(ply.length / 1e6).toFixed(1)} MB)`);
