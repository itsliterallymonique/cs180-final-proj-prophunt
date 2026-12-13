// Self-check for game.mjs: plays rounds through apply() and checks who wins. Run: node game_test.mjs
import assert from 'node:assert/strict';
import { RULES, newRound, apply } from './game.mjs';

const players = ['a', 'b', 'c'].map(id => ({ id, name: id.toUpperCase() }));
const types = events => events.map(e => e.type);
const round = () => newRound(players, ['crate', 'barrel'], () => 0.5); // 0.5 of 3 players: b seeks
const tick = (s, dt) => apply(s, { type: 'tick', dt });
const hit = (s, target) => { s.clock += RULES.COOLDOWN; return apply(s, { type: 'hit', id: 'b', target }); };

let s = round();
assert.deepEqual(Object.values(s.players).map(p => p.team), ['hider', 'seeker', 'hider']);
assert.deepEqual(hit(s, 'a'), [], 'seekers are blind while the hiders hide');
assert.deepEqual(apply(s, { type: 'disguise', id: 'a', prop: 'wall' }), [], 'the map is not a prop');
assert.deepEqual(apply(s, { type: 'disguise', id: 'b', prop: 'crate' }), [], 'seekers do not disguise');
assert.deepEqual(types(apply(s, { type: 'disguise', id: 'a', prop: 'crate' })), ['disguise']);
assert.deepEqual(types(tick(s, RULES.HIDE)), ['seek']);

// Hits: a hider dies after HP / HIT of them and becomes a seeker. Hits closer than COOLDOWN apart don't count.
assert.deepEqual(types(hit(s, 'a')), ['hit', 'hurt']);
assert.deepEqual(apply(s, { type: 'hit', id: 'b', target: 'a' }), [], 'cooldown');
for (let k = 2; k < RULES.HP / RULES.HIT; k++) hit(s, 'a');
assert.deepEqual(types(hit(s, 'a')), ['hit', 'hurt', 'caught']);
assert.equal(s.players.a.team, 'seeker');
assert.equal(s.players.a.disguise, null);
hit(s, 'barrel'); // a wrong guess costs the seeker
assert.equal(s.players.b.hp, RULES.HP - RULES.MISS);
assert.deepEqual(types(hit(s, 'a')), ['hit'], 'seekers do not hurt seekers');
assert.deepEqual(types(hit(s, 'c').concat(hit(s, 'c'), hit(s, 'c'), hit(s, 'c'))), ['hit', 'hurt', 'hit', 'hurt', 'hit', 'hurt', 'hit', 'hurt', 'caught', 'over']);
assert.equal(s.winner, 'seekers');
assert.deepEqual(types(tick(s, RULES.AFTER)), ['restart']);

// Time runs out: the hiders win.
s = round();
tick(s, RULES.HIDE);
assert.deepEqual(types(tick(s, RULES.SEEK)), ['over']);
assert.equal(s.winner, 'hiders');

// The only seeker guesses wrong until it's out: the hiders win.
s = round();
tick(s, RULES.HIDE);
for (let k = 1; k < RULES.HP / RULES.MISS; k++) hit(s, 'crate');
assert.deepEqual(types(hit(s, 'crate')), ['hit', 'hurt', 'out', 'over']);
assert.equal(s.winner, 'hiders');

// Decoys: a hider can leave DECOYS of themselves, no more: of the prop they are, or of them (as: null). One hit
// pops one, and costs the seeker a miss.
s = round();
const decoy = id => apply(s, { type: 'decoy', id, at: [1, 0, 2] });
assert.deepEqual(types(decoy('a')), ['decoy'], 'not a prop: a copy of them');
assert.deepEqual(Object.values(s.decoys)[0], { as: null, at: [1, 0, 2], by: 'a' });
apply(s, { type: 'disguise', id: 'a', prop: 'crate' });
assert.deepEqual(decoy('b'), [], 'seekers do not make decoys');
for (let k = 1; k < RULES.DECOYS; k++) assert.deepEqual(types(decoy('a')), ['decoy']);
assert.deepEqual(decoy('a'), [], `no more than ${RULES.DECOYS}`);
assert.deepEqual(apply(s, { type: 'decoy', id: 'a', at: [1, 'x', 2] }), [], 'somewhere real');
const d = Object.keys(s.decoys)[1];
assert.deepEqual(s.decoys[d], { as: 'crate', at: [1, 0, 2], by: 'a' });
tick(s, RULES.HIDE);
assert.deepEqual(types(hit(s, d)), ['hit', 'pop', 'hurt']);
assert.equal(s.decoys[d], undefined, 'popped');
assert.equal(s.players.b.hp, RULES.HP - RULES.MISS);
assert.deepEqual(types(hit(s, d)), ['hit'], 'and gone');
assert.equal(Object.keys(s.decoys).length, RULES.DECOYS - 1);

// Leaving: when the last hider leaves, the seekers win; a seeker leaving otherwise changes nothing.
s = round();
assert.deepEqual(types(apply(s, { type: 'leave', id: 'a' })), ['leave']);
assert.equal(s.players.a, undefined);
assert.deepEqual(types(apply(s, { type: 'leave', id: 'c' })), ['leave', 'over']);
assert.equal(s.winner, 'seekers');
s = round();
assert.deepEqual(types(apply(s, { type: 'leave', id: 'b' })), ['leave', 'over'], 'the only seeker left');
assert.equal(s.winner, 'hiders');
console.log('game_test: PASS');
