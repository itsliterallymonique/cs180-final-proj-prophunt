// p2p.mjs: multiplayer without a game server. The host's browser is the relay as well as the referee: everyone
// else connects straight to it (a WebRTC data channel each), and it passes on what each sends, stamped with who sent
// it, as server.py's /ws does. To the game, host(code) and join(code) work like a WebSocket to /ws: each is
// (message, close) => send, where message(m) gets every message and close(reason) is called if the link goes.
// A message with `to` goes to that player only.
// Players meet through a mailbox at api/signal (api/signal.mjs on Vercel, server.py locally). The host keeps an
// invitation (a WebRTC offer) under room:<code>, a new one every INVITE seconds. A joiner reads it and leaves its
// answer under room:<code>:<invitation id>, where the host, looking every 2 s, finds it and connects.
// Two public STUN servers (Google's and Cloudflare's, no account needed) tell each browser its address as the
// internet sees it. No game data goes through them.
// ponytail: no TURN relay, so some pairs of networks (strict campus or office NATs) can't connect directly; those
// players can use a relay server instead (?relay=). And if the host leaves, the game ends for the rest: the upgrade
// is the oldest player hosting the same room, and the rest joining it again.
const ICE = { iceServers: [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }] }, INVITE = 20;
const wait = ms => new Promise(done => setTimeout(done, ms));
// Leave `body` under `key`; or, with no body, read what's there (null if nothing).
const mail = (key, body) => fetch(`api/signal?key=${encodeURIComponent(key)}`, body && { method: 'POST', body: JSON.stringify(body) })
  .then(res => (res.ok && !body ? res.json() : null)).catch(() => null);
// pc's offer or answer, once it has all its ICE candidates (or after 3 s, with those it has).
async function describe(pc, make) {
  await pc.setLocalDescription(await make.call(pc));
  if (pc.iceGatheringState !== 'complete') {
    await Promise.race([new Promise(done => pc.addEventListener('icegatheringstatechange', () => pc.iceGatheringState === 'complete' && done())), wait(3000)]);
  }
  return { type: pc.localDescription.type, sdp: pc.localDescription.sdp };
}
// A channel's messages, parsed. Anything that isn't a JSON object is dropped.
const listen = (ch, got) => (ch.onmessage = e => {
  try {
    const m = JSON.parse(e.data);
    if (m && typeof m === 'object' && !Array.isArray(m)) got(m);
  } catch { /* not JSON */ }
});

// Host room `code`: you're p1, and each who joins is the next p<n>.
export const host = code => message => {
  const peers = new Map(); // id -> its open channel
  // m.to: a message for one player only, such as a piece of the map (the game's sendMap).
  const relay = (from, m) => { for (const [id, ch] of peers) if (id !== from && (m.to ?? id) === id && ch.readyState === 'open') ch.send(JSON.stringify({ ...m, from })); };
  setTimeout(() => message({ type: 'welcome', id: 'p1', host: 'p1' }));
  (async () => {
    for (let n = 2; ;) {
      const pc = new RTCPeerConnection(ICE), ch = Object.assign(pc.createDataChannel('game'), { bufferedAmountLowThreshold: 1 << 20 }), invite = crypto.randomUUID();
      await mail(`room:${code}`, { invite, ...(await describe(pc, pc.createOffer)) });
      let answer = null;
      for (let t = 0; t < INVITE / 2 && !answer; t++) answer = (await wait(2000), await mail(`room:${code}:${invite}`));
      if (!answer || !(await pc.setRemoteDescription(answer).then(() => true, () => false))) { pc.close(); continue; }
      const id = `p${n++}`, gone = () => {
        if (!peers.delete(id)) return;
        pc.close();
        message({ type: 'leave', from: id, host: 'p1' });
        relay(id, { type: 'leave', host: 'p1' });
      };
      ch.onopen = () => { peers.set(id, ch); ch.send(JSON.stringify({ type: 'welcome', id, host: 'p1' })); };
      ch.onclose = gone;
      pc.onconnectionstatechange = () => ['failed', 'closed'].includes(pc.connectionState) && gone();
      listen(ch, m => (message({ ...m, from: id }), relay(id, m)));
      setTimeout(() => ch.readyState === 'open' || pc.close(), 15000); // it never connected
    }
  })();
  // Sending to one player resolves once their link has caught up, so a file sent in pieces doesn't pile up in memory.
  return m => {
    relay('p1', m);
    const ch = peers.get(m.to);
    if (ch?.bufferedAmount > ch?.bufferedAmountLowThreshold) {
      return new Promise(done => ['bufferedamountlow', 'close'].forEach(e => ch.addEventListener(e, done, { once: true })));
    }
  };
};

// Join room `code`: try the host's invitation until one connects, or give up after a few tries.
export const join = code => (message, close) => {
  let ch = null;
  (async () => {
    for (let tries = 0; tries < 4 && !ch; tries++) {
      const offer = await mail(`room:${code}`);
      if (!offer?.invite) { await wait(3000); continue; }
      const pc = new RTCPeerConnection(ICE);
      const opened = new Promise(done => (pc.ondatachannel = e => { listen(e.channel, message); e.channel.onopen = () => done(e.channel); }));
      await pc.setRemoteDescription(offer);
      await mail(`room:${code}:${offer.invite}`, await describe(pc, pc.createAnswer));
      ch = await Promise.race([opened, wait(10000)]); // a newer invitation, or another joiner, may have beaten it
      if (!ch) { pc.close(); continue; }
      ch.onclose = () => close('The host left: playing on alone');
      pc.onconnectionstatechange = () => pc.connectionState === 'failed' && ch.close();
    }
    if (!ch) close(`Couldn't reach room ${code}: no one is hosting it, or your networks can't connect directly`);
  })();
  return m => ch?.readyState === 'open' && ch.send(JSON.stringify(m));
};
