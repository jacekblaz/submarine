import test from 'node:test';
import assert from 'node:assert/strict';
import { Game, FLEET, randomFleet, validateFleet, cellsFor, canPlace } from '../app/static/game.mjs';
import { TYPES, RESULTS } from '../app/static/protocol.mjs';

function players() {
  const a = new Game(11), b = new Game(22);
  for (const game of [a, b]) { game.ships = randomFleet(); game.ready(); }
  a.begin(true); b.begin(false); return [a, b];
}
const sent = events => events.find(event => event.kind === 'send')?.frame;
function exchange(shooter, defender, cell) {
  const shot = shooter.fire(cell), events = defender.receive(shot), result = sent(events);
  assert.ok(result); defender.resultSent(result);
  const receipt = sent(shooter.receive(result));
  assert.equal(receipt.type, TYPES.RESULT_ACK);
  assert.deepEqual(defender.receive(receipt), [{ kind: 'result-confirmed' }]);
  return { shot, result, events };
}
test('100 random fleets have exact composition and no adjacent ships', () => {
  for (let i = 0; i < 100; i++) { const fleet = randomFleet(); assert.equal(validateFleet(fleet), true); assert.deepEqual(fleet.map(ship => ship.length), FLEET); }
});
test('edges, diagonal neighbors and incomplete fleets are rejected', () => {
  assert.equal(cellsFor(9, 2, false), null); assert.equal(cellsFor(90, 2, true), null);
  assert.equal(canPlace([[11]], 1, [22]), false); assert.equal(canPlace([[11]], 1, [33]), true);
  assert.equal(validateFleet([[0, 1, 2, 3]]), false);
  const game = new Game(4); assert.throws(() => game.ready());
});
test('turns alternate even on a hit; target is never transmitted with a fleet', () => {
  const [a, b] = players(), cell = b.ships[0][0];
  const { shot, result, events } = exchange(a, b, cell);
  assert.equal(result.value, RESULTS.HIT); assert.equal(a.phase, 'their-turn'); assert.equal(b.phase, 'my-turn');
  assert.equal(events.filter(event => event.kind === 'explosion').length, 1);
  assert.deepEqual(Object.keys(shot).sort(), ['cell', 'sender', 'seq', 'target', 'type', 'value']);
  assert.throws(() => a.fire(20));
});
test('lost result: retransmitted shot returns cached result without a second explosion', () => {
  const [a, b] = players(), shot = a.fire(b.ships[0][0]);
  const first = b.receive(shot), repeated = b.receive(shot);
  assert.deepEqual(sent(first), sent(repeated)); assert.equal(b.incoming.size, 1);
  assert.equal(repeated.some(event => event.kind === 'explosion'), false);
  b.resultSent(sent(first)); b.receive(sent(a.receive(sent(repeated))));
  assert.equal(b.phase, 'my-turn'); assert.equal(a.phase, 'their-turn');
});
test('a missing result blocks the next shot and recovers without applying the hit twice', () => {
  const [a, b] = players(), shot = a.fire(b.ships[0][0]);
  const result = sent(b.receive(shot));
  assert.equal(b.phase, 'sending-result');
  assert.equal(b.resultSent(result), true);
  assert.throws(() => b.fire(80));
  assert.throws(() => b.activateSonar(b.ships[0][0]));
  assert.equal(b.retryFrame, result);
  assert.equal(a.retryFrame, shot);
  const retryResult = sent(b.receive(a.retryFrame));
  assert.equal(retryResult, result);
  const events = a.receive(retryResult);
  assert.deepEqual(events.map(event => event.kind), ['result', 'send']);
  b.receive(sent(events));
  assert.equal(a.phase, 'their-turn'); assert.equal(b.phase, 'my-turn');
  assert.equal(a.outgoing.size, 1); assert.equal(b.incoming.size, 1);
  assert.deepEqual(b.receive(shot), []);
});
test('a lost confirmation is recovered by repeating only the result', () => {
  const [a, b] = players(), shot = a.fire(80), result = sent(b.receive(shot));
  b.resultSent(result);
  const lost = sent(a.receive(result));
  assert.equal(a.phase, 'their-turn'); assert.equal(b.phase, 'awaiting-receipt');
  assert.deepEqual(b.receive({ ...lost, token: lost.token ^ 1 }), []);
  assert.equal(b.retryFrame, result);
  assert.deepEqual(a.receive({ ...result, value: (result.value + 1) % 4 }), []);
  const events = a.receive(b.retryFrame);
  assert.deepEqual(events, [{ kind: 'send', frame: lost }]);
  assert.deepEqual(b.receive(sent(events)), [{ kind: 'result-confirmed' }]);
  assert.deepEqual(b.receive(lost), []);
  assert.equal(b.phase, 'my-turn');
  assert.equal(a.outgoing.size, 1); assert.equal(b.incoming.size, 1);
});
test('a missed shot remains available for a manual repeat without changing turn', () => {
  const [a, b] = players(), shot = a.fire(90);
  assert.equal(a.retryFrame, shot); assert.equal(a.phase, 'awaiting-result');
  assert.equal(b.phase, 'their-turn'); assert.equal(b.incoming.size, 0);
  const result = sent(b.receive(a.retryFrame)); b.resultSent(result); b.receive(sent(a.receive(result)));
  assert.equal(a.phase, 'their-turn'); assert.equal(b.phase, 'my-turn');
});
test('self echo, unrelated peers and wrong coordinates cannot resolve a shot', () => {
  const [a, b] = players(), shot = a.fire(99);
  assert.deepEqual(a.receive(shot), []);
  assert.deepEqual(a.receive({ ...shot, type: TYPES.RESULT, sender: b.id, target: a.id, cell: 98 }), []);
  exchangePending(a, b, shot);
  assert.deepEqual(a.receive({ ...shot, sender: 33, target: a.id, seq: 50 }), []);
  function exchangePending(a, b, shot) { const result = sent(b.receive(shot)); b.resultSent(result); b.receive(sent(a.receive(result))); }
});
test('unsupported connection-check frames have no effects', () => {
  const a = new Game(11), b = new Game(22);
  for (const type of [4, 5]) assert.deepEqual(b.receive({ type, sender: a.id, target: b.id, seq: 3, cell: 0, value: 0 }), []);
  assert.equal(b.peer, null); assert.equal(b.phase, 'setup');
});
test('first incoming shot is accepted while deciding who starts', () => {
  const [a, b] = players(); b.phase = 'choose';
  exchange(a, b, b.ships[0][0]); assert.equal(b.phase, 'my-turn');
});
test('both selected first: receiving the first shot establishes turn order', () => {
  const [a, b] = players(); b.phase = 'my-turn';
  const { events } = exchange(a, b, b.ships[0][0]);
  assert.ok(events.some(event => event.kind === 'first-turn-adjusted'));
  assert.equal(a.phase, 'their-turn'); assert.equal(b.phase, 'my-turn');
});
test('simultaneous first shots explain the conflict without applying damage', () => {
  const [a, b] = players(); b.phase = 'my-turn';
  const aShot = a.fire(b.ships[0][0]), bShot = b.fire(a.ships[0][0]);
  assert.equal(a.receive(bShot)[0].kind, 'first-turn-conflict');
  assert.equal(b.receive(aShot)[0].kind, 'first-turn-conflict');
  for (const player of [a, b]) {
    assert.equal(player.phase, 'conflict'); assert.equal(player.retryFrame, null);
    assert.equal(player.incoming.size, 0); assert.throws(() => player.fire(30));
  }
  assert.deepEqual(a.receive(bShot), []);
});
test('complete battle ends on both devices, including a manually repeated victory result', () => {
  const [a, b] = players(), targets = b.ships.flat();
  const harmless = Array.from({ length: 100 }, (_, i) => i).filter(cell => !a.ships.flat().includes(cell));
  let last;
  for (let i = 0; i < targets.length; i++) {
    last = exchange(a, b, targets[i]);
    if (i < targets.length - 1) exchange(b, a, harmless[i]);
  }
  assert.equal(a.phase, 'won'); assert.equal(b.phase, 'lost'); assert.equal(b.remaining, 0); assert.equal(a.enemyRemaining, 0);
  assert.equal(last.result.value, RESULTS.WIN);
  assert.deepEqual(b.receive(last.shot), []);
  assert.equal(sent(a.receive(last.result)).type, TYPES.RESULT_ACK);
  assert.equal(a.phase, 'won'); assert.equal(b.phase, 'lost');
  assert.throws(() => a.fire(50));
});
