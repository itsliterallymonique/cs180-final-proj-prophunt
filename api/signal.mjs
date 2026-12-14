import { Redis } from '@upstash/redis';

const redis = new Redis({
  url: process.env.KV_REST_API_URL ?? process.env.UPSTASH_REDIS_REST_URL,
  token: process.env.KV_REST_API_TOKEN ?? process.env.UPSTASH_REDIS_REST_TOKEN,
});

// room:<code> (the host's invitation), or room:<code>:<invitation id> (a joiner's answer)
const keyOf = req => {
  const key = new URL(req.url).searchParams.get('key');
  return /^room:[A-Z0-9]{1,8}(:[0-9a-f-]{36})?$/.test(key ?? '') ? key : null;
};

// Read what's under a key: the message, or null if there's nothing yet.
export async function GET(req) {
  const key = keyOf(req);
  if (!key) return new Response('bad key', { status: 400 });
  return Response.json((await redis.get(key)) ?? null);
}

// Leave a message under a key, replacing what was there.
export async function POST(req) {
  const key = keyOf(req), body = await req.text();
  if (!key) return new Response('bad key', { status: 400 });
  if (body.length > 100_000) return new Response('too big', { status: 413 });
  let value;
  try { value = JSON.parse(body); } catch { return new Response('not JSON', { status: 400 }); }
  await redis.set(key, value, { ex: 120 });
  return new Response(null, { status: 204 });
}