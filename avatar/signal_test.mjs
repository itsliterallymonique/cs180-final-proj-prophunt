// Self-check for api/signal.mjs (the mailbox on Vercel), with a Map standing in for Vercel's Runtime Cache. Run: node signal_test.mjs
import assert from 'node:assert/strict';
import { handle, TTL } from '../api/signal.mjs';

const store = new Map(), ttls = [];
const cache = { get: async key => store.get(key) ?? null, set: async (key, value, { ttl }) => { store.set(key, value); ttls.push(ttl); } };
const ask = (key, body) => handle(new Request(`https://x.test/api/signal?key=${encodeURIComponent(key)}`, body === undefined ? {} : { method: 'POST', body }), cache);
assert.equal((await ask('room:AB12')).status, 404, 'nothing there yet');
assert.equal((await ask('room:AB12', '{"invite":"x"}')).status, 200);
assert.equal(await (await ask('room:AB12')).text(), '{"invite":"x"}');
assert.deepEqual(ttls, [TTL], 'and it goes after TTL seconds');
assert.equal((await ask('room/../x', 'y')).status, 400, 'keys are checked');
assert.equal((await ask('room:big', 'y'.repeat(20000))).status, 413, 'values are capped');
assert.equal((await handle(new Request('https://x.test/api/signal?key=k', { method: 'PUT', body: 'y' }), cache)).status, 405);
console.log('signal_test: PASS');
