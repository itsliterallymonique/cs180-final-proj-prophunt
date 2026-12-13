// api/signal.mjs: on Vercel, the mailbox players meet through to start a game browser to browser (avatar/p2p.mjs).
// GET ?key= reads what was left under a key (404 if nothing); POST ?key= leaves the body there for TTL seconds.
// Locally, server.py has the same at /api/signal. Values live in Vercel's own Runtime Cache, which is per region:
// vercel.json keeps the function in one, so every player meets in the same cache.
// ponytail: anyone may read or write any key, which is fine for invitations that last half a minute. Keys are
// checked and values capped, so it can't be used as storage; the cache drops the least used when it's full.
export const TTL = 30, KEY = /^[\w:-]{1,64}$/, MAX = 16384;

export async function handle(request, cache) {
  const key = new URL(request.url).searchParams.get('key') ?? '';
  if (!KEY.test(key)) return new Response('bad key', { status: 400 });
  if (request.method === 'GET') {
    const value = await cache.get(key);
    return value == null ? new Response('nothing there', { status: 404 }) : new Response(value, { headers: { 'Content-Type': 'application/json' } });
  }
  if (request.method !== 'POST') return new Response('GET or POST', { status: 405 });
  const value = await request.text();
  if (value.length > MAX) return new Response('too big', { status: 413 });
  await cache.set(key, value, { ttl: TTL });
  return new Response('ok');
}

// Loaded here, not at the top, so signal_test.mjs can run without the package.
export default { fetch: async request => handle(request, (await import('@vercel/functions')).getCache({ namespace: 'prophunt' })) };
