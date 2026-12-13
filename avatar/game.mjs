// game.mjs: the rules of prop hunt (as in Garry's Mod), as plain data plus one function that changes it.
// Only the host runs apply(). For multiplayer, the clients send it their actions and it sends back the events
// (or the whole state, which is plain JSON). Nothing here knows about three.js or the network.
//
// A round: one random player seeks and the rest hide. For the first HIDE seconds the seekers are blind and can't
// move, while the hiders hide. Hiders can turn into any prop, but not into the map. Seekers melee whatever they
// suspect:
//   - hitting a hider costs it HIT health. A hider that runs out is caught and joins the seekers, and its
//     catcher gets BONUS health back.
//   - hitting a plain prop costs the seeker MISS health. A seeker that runs out is out for the round.
//   - a hider can leave up to DECOYS copies of themselves about (state.decoys) to fool them: of the prop they are
//     (as), or of themselves as they are (as: null). One hit pops a decoy, and, as a wrong guess, costs the seeker
//     MISS health.
// Seekers win when no hiders are left. Hiders win if they're still around after SEEK seconds, or if no seekers
// are left. Then, AFTER seconds later, apply() asks for a new round.
export const RULES = { HIDE: 30, SEEK: 600, AFTER: 10, HP: 100, HIT: 25, MISS: 5, BONUS: 20, COOLDOWN: 0.4, DECOYS: 3 };

// players: [{ id, name, ... }] (anything else is kept), props: the ids of the props hiders may become.
export function newRound(players, props, random = Math.random) {
  const seeker = players[Math.floor(random() * players.length)].id;
  return {
    phase: 'hiding', time: RULES.HIDE, clock: 0, winner: null, props: [...props], decoys: {},
    players: Object.fromEntries(players.map(p => [p.id,
      { ...p, team: p.id === seeker ? 'seeker' : 'hider', alive: true, hp: RULES.HP, disguise: null, ready: 0 }])),
  };
}

// Actions: { type: 'tick', dt }, { type: 'disguise', id, prop }, { type: 'decoy', id, at } (where its feet go),
// { type: 'hit', id, target } (a player's id, a prop's or a decoy's), { type: 'leave', id }.
// Returns the events it caused: seek, disguise, decoy, hit, pop, hurt, caught, out, leave, over, restart.
// No one joins mid-round: newcomers watch until the next (the game's lobby).
export function apply(state, action) {
  const events = [], me = state.players[action.id];
  if (action.type === 'leave' && me) {
    delete state.players[me.id];
    events.push({ type: 'leave', id: me.id, name: me.name });
  }
  if (action.type === 'tick') {
    state.clock += action.dt;
    state.time = Math.max(0, state.time - action.dt);
    if (state.time > 0) return events;
    if (state.phase === 'hiding') Object.assign(state, { phase: 'seeking', time: RULES.SEEK }), events.push({ type: 'seek' });
    else if (state.phase === 'seeking') end(state, 'hiders', events);
    else events.push({ type: 'restart' });
  }
  if (action.type === 'disguise' && me?.alive && me.team === 'hider' && state.phase !== 'over' && state.props.includes(action.prop)) {
    me.disguise = action.prop;
    events.push({ type: 'disguise', id: me.id, prop: action.prop });
  }
  if (action.type === 'decoy' && me?.alive && me.team === 'hider' && state.phase !== 'over' && (me.decoys ?? 0) < RULES.DECOYS &&
      Array.isArray(action.at) && action.at.length === 3 && action.at.every(Number.isFinite)) {
    const id = `${me.id}.decoy${(me.decoys = (me.decoys ?? 0) + 1)}`;
    state.decoys[id] = { as: me.disguise ?? null, at: [...action.at], by: me.id };
    events.push({ type: 'decoy', id: me.id, decoy: id, left: RULES.DECOYS - me.decoys });
  }
  if (action.type === 'hit' && me?.alive && me.team === 'seeker' && state.phase === 'seeking' && state.clock >= me.ready) {
    me.ready = state.clock + RULES.COOLDOWN;
    events.push({ type: 'hit', id: me.id, target: action.target });
    const target = state.players[action.target], decoy = state.decoys[action.target];
    if (target?.alive && target.team === 'hider') {
      target.hp -= RULES.HIT;
      events.push({ type: 'hurt', id: target.id, by: me.id, hp: target.hp });
      if (target.hp <= 0) {
        Object.assign(target, { team: 'seeker', hp: RULES.HP, disguise: null });
        me.hp = Math.min(RULES.HP, me.hp + RULES.BONUS);
        events.push({ type: 'caught', id: target.id, by: me.id });
      }
    } else if (!target && (decoy || state.props.includes(action.target))) {
      if (decoy) delete state.decoys[action.target], events.push({ type: 'pop', decoy: action.target, at: decoy.at });
      me.hp -= RULES.MISS;
      events.push({ type: 'hurt', id: me.id, by: me.id, hp: me.hp });
      if (me.hp <= 0) me.alive = false, events.push({ type: 'out', id: me.id });
    }
  }
  if (events.length && (action.type === 'hit' || action.type === 'leave') && state.phase !== 'over') {
    const left = team => Object.values(state.players).some(p => p.alive && p.team === team);
    if (!left('hider')) end(state, 'seekers', events);
    else if (!left('seeker')) end(state, 'hiders', events);
  }
  return events;
}

function end(state, winner, events) {
  Object.assign(state, { phase: 'over', time: RULES.AFTER, winner });
  events.push({ type: 'over', winner });
}
