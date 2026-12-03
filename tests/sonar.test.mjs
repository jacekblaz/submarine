import test from 'node:test';
import assert from 'node:assert/strict';
import { Game, validateFleet } from '../app/static/game.mjs';
import { synthesizeSonarCue } from '../app/static/audio.mjs';
import { SONAR_AREAS, SONAR_SECONDS, SONAR_ECHO_MS, containsCell, sonarSlot } from '../app/static/sonar.mjs';
import { FRAME_END_DELAY_MS, TYPES, ToneDecoder, encodeFrame, decodeFrame, synthesizeFrame } from '../app/static/protocol.mjs';

const fleet = [[0, 1, 2, 3], [6, 7, 8], [30, 31, 32], [50, 51], [56, 57], [80, 81], [25], [39], [85], [99]];
const send = events => events.find(event => event.kind === 'send')?.frame;
const kinds = events => events.map(event => event.kind);

function players() {
  const clock = { now: 0 };
  const attacker = new Game(11, () => clock.now, () => 0);
  const defender = new Game(22, () => clock.now, () => 0);
  assert.equal(validateFleet(fleet), true);
  for (const player of [attacker, defender]) {
    player.ships = fleet.map(ship => [...ship]);
    player.ready();
  }
  attacker.begin(true); defender.begin(false);
  return { attacker, defender, clock };
}

function transmit(attacker, defender, clock, frame = attacker.activateSonar(2)) {
  const events = defender.receive(decodeFrame(encodeFrame(frame)));
  clock.now += FRAME_END_DELAY_MS;
  assert.equal(attacker.sonarFrameSent(frame), true);
  return { frame, events };
}

test('the ten-second scan covers every cell in both passes and narrows the area', () => {
  for (const wide of [true, false]) {
    const areas = SONAR_AREAS.filter(area => area.wide === wide);
    for (let cell = 0; cell < 100; cell++) assert.equal(areas.filter(area => containsCell(area, cell)).length, 1);
    assert.ok(areas.every(area => wide ? area.width === 10 : area.width <= 4 && area.height <= 4));
  }
  assert.equal(sonarSlot(-1), null);
  assert.equal(sonarSlot(2999).area.wide, true);
  assert.equal(sonarSlot(3000).area.wide, false);
  assert.equal(sonarSlot(9999).index, SONAR_AREAS.length - 1);
  assert.equal(sonarSlot(10000), null);
});

test('one frame spends one charge, starts aligned scans and gives the defender the next turn', () => {
  const { attacker, defender, clock } = players();
  const { frame, events } = transmit(attacker, defender, clock);
  assert.deepEqual(frame, { type: TYPES.SONAR_START, sender: 11, target: 0, seq: 1, cell: 0, value: 0 });
  assert.deepEqual(kinds(events), ['sonar-detected']);
  assert.equal(attacker.sonarCharges, 2);
  assert.equal(attacker.sonar.started, defender.sonar.started);
  assert.equal(attacker.sonar.targets, undefined);
  assert.equal(defender.sonar.targets.size, 4);
  assert.equal(attacker.retryFrame, null);
  assert.throws(() => attacker.fire(90)); assert.throws(() => defender.fire(90));
  clock.now = attacker.sonar.started + SONAR_SECONDS * 1000;
  assert.deepEqual(kinds(attacker.tickSonar()), ['sonar-finished']);
  assert.deepEqual(kinds(defender.tickSonar()), ['sonar-finished']);
  assert.equal(attacker.phase, 'their-turn'); assert.equal(defender.phase, 'my-turn');
  const response = send(attacker.receive(defender.fire(90)));
  assert.equal(response.type, TYPES.RESULT);
  attacker.resultSent(response); attacker.receive(send(defender.receive(response)));
  assert.equal(attacker.retryFrame, null);
});

test('the source pings, the defender echoes only on occupied areas, and diving immediately silences a ship', () => {
  const { attacker, defender, clock } = players();
  transmit(attacker, defender, clock);
  const start = attacker.sonar.started;
  clock.now = start;
  assert.deepEqual(kinds(attacker.tickSonar()), ['sonar-ping']);
  assert.deepEqual(defender.tickSonar(), []);
  clock.now = start + SONAR_ECHO_MS;
  assert.deepEqual(kinds(defender.tickSonar()), ['sonar-echo']);
  assert.deepEqual(defender.tickSonar(), []);
  assert.deepEqual(attacker.tickSonar(), []);

  assert.equal(defender.hideSonarTarget(31), true);
  assert.equal(defender.hideSonarTarget(32), false);
  assert.equal(defender.hideSonarTarget(56), false);
  assert.equal(defender.hideSonarTarget(50), true);
  clock.now = start + 1000 + SONAR_ECHO_MS;
  assert.deepEqual(defender.tickSonar(), []);

  clock.now = start + 2000 + SONAR_ECHO_MS;
  assert.deepEqual(defender.tickSonar(), []);
  clock.now = start + 3000 + SONAR_ECHO_MS;
  assert.deepEqual(kinds(defender.tickSonar()), ['sonar-echo']);
  assert.equal(defender.hideSonarTarget(0), true);
  clock.now = start + 3000 + SONAR_AREAS[3].duration + SONAR_ECHO_MS + 1;
  assert.deepEqual(defender.tickSonar(), []);
});

test('few surviving ships are all selected and delayed playback never emits an old cue', () => {
  const { attacker, defender, clock } = players();
  fleet.slice(0, 8).flat().forEach(cell => defender.incoming.set(cell, 2));
  transmit(attacker, defender, clock);
  assert.deepEqual([...defender.sonar.targets], [8, 9]);
  clock.now = defender.sonar.started + 2350;
  assert.deepEqual(defender.tickSonar(), []);
  assert.deepEqual(attacker.tickSonar(), []);
  clock.now = defender.sonar.started + 10000;
  assert.equal(defender.hideSonarTarget(99), false);
});

test('the source can keep two unverified areas and clicks in the same area use one mark', () => {
  const { attacker, defender, clock } = players();
  transmit(attacker, defender, clock);
  const start = attacker.sonar.started;
  assert.equal(attacker.markSonarEcho(), false);
  clock.now = start + 2000 + SONAR_ECHO_MS;
  assert.equal(attacker.markSonarEcho(), true); // no one of the selected ships occupies this band
  assert.equal(attacker.markSonarEcho(), false);
  assert.equal(defender.markSonarEcho(), false);
  clock.now = start + 4000;
  assert.equal(attacker.markSonarEcho(), true);
  clock.now = start + 5000;
  assert.equal(attacker.markSonarEcho(), false);
  clock.now = start + 10000;
  attacker.tickSonar();
  assert.deepEqual([...attacker.sonarMarks], [2, 4]);
  assert.equal(defender.sonarMarks.size, 0);
  assert.equal(attacker.markSonarEcho(), false);
});

test('a lost activation can be repeated after the scan without an extra charge', () => {
  const { attacker, defender, clock } = players();
  const frame = attacker.activateSonar(2);
  assert.equal(attacker.sonarFrameSent(frame), true);
  clock.now = attacker.sonar.started + 10000;
  attacker.tickSonar();
  assert.equal(defender.phase, 'their-turn');
  assert.equal(attacker.retryFrame, frame);
  transmit(attacker, defender, clock, attacker.retryFrame);
  const startsAt = defender.sonar.started;
  assert.deepEqual(defender.receive(frame), []);
  assert.equal(defender.sonar.started, startsAt);
  assert.equal(attacker.sonar.started, startsAt);
  assert.equal(attacker.sonarCharges, 2);
});

test('both players can use their three charges in alternating turns without a shot', () => {
  const { attacker, defender, clock } = players();
  for (let round = 0; round < 6; round++) {
    const [source, target] = round % 2 ? [defender, attacker] : [attacker, defender];
    const { frame } = transmit(source, target, clock);
    clock.now = source.sonar.started + 10000;
    source.tickSonar(); target.tickSonar();
    assert.deepEqual(target.receive(frame), []);
    assert.equal(target.phase, 'my-turn');
  }
  assert.equal(attacker.sonarCharges, 0); assert.equal(defender.sonarCharges, 0);
  assert.throws(() => attacker.activateSonar(2));
  assert.equal(attacker.fire(90).type, TYPES.SHOT);
});

test('a shot arriving before the local scan ends is applied once at the end', () => {
  const { attacker, defender, clock } = players();
  transmit(attacker, defender, clock);
  clock.now = attacker.sonar.started + 10000;
  defender.tickSonar();
  const shot = defender.fire(90);
  assert.deepEqual(kinds(attacker.receive(shot)), ['sonar-action-buffered']);
  const result = send(attacker.tickSonar());
  assert.equal(attacker.incoming.size, 1);
  attacker.resultSent(result); attacker.receive(send(defender.receive(result)));
  assert.equal(attacker.phase, 'my-turn'); assert.equal(defender.phase, 'their-turn');
});

test('sonar can start on the turn opened by a confirmed shot', () => {
  const { attacker, defender, clock } = players();
  const shot = attacker.fire(90), result = send(defender.receive(shot));
  defender.resultSent(result);
  assert.throws(() => defender.activateSonar(0));
  defender.receive(send(attacker.receive(result)));
  transmit(defender, attacker, clock);
  assert.equal(attacker.sonar.role, 'defender');
  assert.equal(attacker.sonar.started, defender.sonar.started);
});

test('simultaneous initial sonar and shot flag a turn conflict', () => {
  const { attacker, defender } = players();
  defender.phase = 'my-turn';
  const frame = attacker.activateSonar(0), shot = defender.fire(90);
  assert.deepEqual(kinds(attacker.receive(shot)), ['first-turn-conflict']);
  assert.deepEqual(kinds(defender.receive(frame)), ['first-turn-conflict']);
  assert.equal(attacker.retryFrame, null); assert.equal(defender.retryFrame, null);
});

for (const rate of [44100, 48000]) test(`sonar start survives PCM at ${rate} Hz and gameplay sounds produce no frames`, () => {
  const { attacker } = players();
  const frame = attacker.activateSonar(0);
  const start = synthesizeFrame(frame, rate, 0.12);
  const ping = synthesizeSonarCue('sonar-ping', rate, 0.45);
  const echo = synthesizeSonarCue('sonar-echo', rate, 0.45);
  const samples = new Float32Array(start.length + rate * 2);
  samples.set(start);
  samples.set(ping, start.length + rate / 2);
  samples.set(echo, start.length + rate);
  for (let i = 0; i < samples.length; i++) samples[i] += Math.sin(2 * Math.PI * 740 * i / rate) * 0.07;
  const packets = [];
  let until = 0, decodedAt = 0;
  const decoder = new ToneDecoder(rate, packet => { packets.push(packet); decodedAt = until; });
  for (let i = 0; i < samples.length; i += 128) {
    until = i + 128;
    decoder.push(samples.subarray(i, until));
  }
  assert.deepEqual(packets, [frame]);
  assert.ok(Math.abs((start.length - decodedAt) / rate * 1000 - FRAME_END_DELAY_MS) < 30);
  assert.ok(echo.length > ping.length);
  assert.ok(ping.some(sample => Math.abs(sample) > 0.05));
  assert.ok(echo.some(sample => Math.abs(sample) > 0.05));
});
