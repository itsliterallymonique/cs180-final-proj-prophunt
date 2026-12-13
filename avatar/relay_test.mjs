// Self-check for server.py: the relay at /ws, and that the public port (8021 here, 8001 normally) serves the game and nothing else.
// It starts its own server, on 8020 and 8021. Run: node relay_test.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';

const server = spawn('python3', ['server.py', '8020'], { cwd: import.meta.dirname, stdio: ['ignore', 'pipe', 'ignore'] });
await new Promise((ok, fail) => (server.stdout.once('data', ok), server.once('exit', () => fail(new Error('server.py did not start: is port 8020 or 8021 taken?')))));
try {
  const open = port => new Promise((ok, fail) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`), inbox = [];
    ws.onmessage = e => inbox.push(JSON.parse(e.data));
    ws.onopen = () => ok({ ws, inbox });
    ws.onerror = fail;
  });
  const next = async (c, type) => {
    for (let i = 0; i < 100; i++, await new Promise(r => setTimeout(r, 20))) {
      const k = c.inbox.findIndex(m => m.type === type);
      if (k >= 0) return c.inbox.splice(k, 1)[0];
    }
    throw new Error(`no ${type} message`);
  };
  // The first one there hosts. Messages reach the others stamped with who really sent them, short or long.
  const a = await open(8020), b = await open(8021);
  const wa = await next(a, 'welcome'), wb = await next(b, 'welcome');
  assert.equal(wa.host, wa.id);
  assert.equal(wb.host, wa.id, 'the first one there hosts');
  for (const n of [10, 200, 70000]) {
    b.ws.send(JSON.stringify({ type: 'me', from: wa.id, text: 'é'.repeat(n) }));
    const got = await next(a, 'me');
    assert.equal(got.from, wb.id, 'no speaking for someone else');
    assert.equal(got.text.length, n);
  }
  assert.equal(b.inbox.length, 0, 'nothing comes back to the sender');
  // A message to one player (to) reaches only them.
  const c = await open(8020);
  await next(c, 'welcome');
  a.ws.send(JSON.stringify({ type: 'piece', to: wb.id }));
  assert.equal((await next(b, 'piece')).from, wa.id);
  await new Promise(r => setTimeout(r, 100));
  assert.equal(c.inbox.length, 0, 'and no one else');
  // When the host goes, everyone is told, and the next oldest hosts.
  a.ws.close();
  const left = await next(b, 'leave');
  assert.equal(left.from, wa.id);
  assert.equal(left.host, wb.id);
  b.ws.close();
  c.ws.close();

  // The public port: the game, its characters and maps, but not scanning, the recordings or anything else.
  const status = async (path, init) => (await fetch(`http://127.0.0.1:8021${path}`, init)).status;
  const raw = (path, port = 8021) => new Promise(ok => { // fetch() would tidy the '..' away first
    let reply = '';
    const s = net.connect(port, '127.0.0.1', () => s.write(`GET ${path} HTTP/1.0\r\n\r\n`));
    s.on('data', d => (reply += d)).on('end', () => ok(+reply.split(' ')[1]));
  });
  const [character] = await (await fetch('http://127.0.0.1:8021/characters.json')).json();
  for (const path of ['/', '/?room=AB12', '/viewer.html', '/game.mjs', '/anims/walk.fbx', `/${character.obj}`, '/map/exports/dummy/manifest.json', '/props.json']) assert.equal(await status(path), 200, path);
  for (const path of ['/server.py', '/scan', `/${character.obj.split('/').slice(0, 2).join('/')}/input.mov`, '/people_videos/']) assert.equal(await status(path), 404, path);
  assert.equal(await status('/scan?ext=mov&name=x', { method: 'POST', body: 'x' }), 404, 'no scanning');
  assert.equal(await status('/prop?ext=ply&name=x', { method: 'POST', body: 'x' }), 404, 'no importing props');
  assert.equal(await status('/api/signal?key=room:T'), 404, 'no mailbox');

  // The mailbox (local port): what's left under a key can be read back, keys are checked, values capped.
  const box = (key, body) => fetch(`http://127.0.0.1:8020/api/signal?key=${encodeURIComponent(key)}`, body === undefined ? {} : { method: 'POST', body });
  assert.equal((await box('room:T')).status, 404);
  assert.equal((await box('room:T', '{"invite":"x","sdp":"y"}')).status, 200);
  assert.deepEqual(await (await box('room:T')).json(), { invite: 'x', sdp: 'y' });
  assert.equal((await box('../x', '{}')).status, 400);
  assert.equal((await box('room:T', 'not json')).status, 400);
  assert.equal((await box('room:T', JSON.stringify('y'.repeat(20000)))).status, 413);
  assert.equal(await raw('/map/exports/../../avatar/server.py'), 404, 'out of map/ with ..');
  assert.equal(await raw('/anims/%2e%2e/server.py'), 404, 'out of anims/ with an encoded ..');
  // And the local port still maps /map/ to the project's map/ folder, without the same way out.
  assert.equal((await fetch('http://127.0.0.1:8020/map/exports/dummy/manifest.json')).status, 200);
  assert.equal(await raw('/map/../avatar/server.py', 8020), 404, 'local: /map/.. is not a way into the parent folder');

  // Importing a prop (locally): it's listed, its file is served (publicly too), and its settings change; a name
  // can't climb out of props/, and only splat files go in.
  const post = (query, body) => fetch(`http://127.0.0.1:8020/prop?${query}`, { method: 'POST', body });
  const fs = await import('node:fs'), lists = new URL('props.json', import.meta.url), before = fs.readFileSync(lists);
  const made = await (await post('name=../Te$st%20prop&ext=PLY', 'ply bytes')).json();
  try {
    assert.deepEqual(made, { file: 'splat.ply', up: 0, height: 0, name: 'Test prop' });
    assert.ok((await (await fetch('http://127.0.0.1:8021/props.json')).json()).some(p => p.name === 'Test prop'));
    assert.equal(await (await fetch('http://127.0.0.1:8021/props/Test%20prop/splat.ply')).text(), 'ply bytes');
    assert.deepEqual(await (await post('name=Test%20prop&up=5&height=nan')).json(), { file: 'splat.ply', up: 1, height: 0, name: 'Test prop' });
    assert.equal((await post('name=Test%20prop&height=0.7')).status, 200);
    assert.equal((await (await fetch('http://127.0.0.1:8020/props.json')).json()).find(p => p.name === 'Test prop').height, 0.7);
    assert.equal((await post('name=x&ext=exe', 'x')).status, 400, 'splats only');
    assert.equal((await post('name=nobody&up=1')).status, 404);
  } finally {
    fs.rmSync(new URL(`props/${made.name}`, import.meta.url), { recursive: true, force: true });
    fs.writeFileSync(lists, before);
  }
  // Importing a map: into map/exports/splats/, medium (9 test rooms) unless asked, listed in maps.json, its size kept
  // in range; and not on the public port.
  const mapPost = query => fetch(`http://127.0.0.1:8020/map?${query}`, { method: 'POST', body: 'spz bytes' });
  const mapList = new URL('maps.json', import.meta.url), mapsBefore = fs.existsSync(mapList) && fs.readFileSync(mapList);
  const map = await (await mapPost('name=../Test%20map&ext=spz')).json();
  try {
    assert.deepEqual(map, { file: 'splat.spz', size: 9, name: 'Test map' });
    assert.ok((await (await fetch('http://127.0.0.1:8021/maps.json')).json()).some(m => m.name === 'Test map' && m.size === 9));
    assert.equal(await (await fetch('http://127.0.0.1:8021/map/exports/splats/Test%20map/splat.spz')).text(), 'spz bytes');
    assert.equal((await (await fetch('http://127.0.0.1:8020/map?name=Test%20map&size=99', { method: 'POST' })).json()).size, 30);
    assert.equal((await (await fetch('http://127.0.0.1:8020/map?name=Test%20map&size=6', { method: 'POST' })).json()).size, 6);
    assert.equal(await status('/map?ext=spz&name=y', { method: 'POST', body: 'x' }), 404, 'no importing maps publicly');
  } finally {
    fs.rmSync(new URL(`../map/exports/splats/${map.name}`, import.meta.url), { recursive: true, force: true });
    if (mapsBefore) fs.writeFileSync(mapList, mapsBefore);
  }
} finally {
  server.kill();
}
console.log('relay_test: PASS');
