import { TYPES, RESULTS, FRAME_END_DELAY_MS, resultAck } from './protocol.mjs';
import { SONAR_CHARGES, SONAR_SECONDS, SONAR_MARKS, SONAR_LEAD_MS, SONAR_ECHO_MS, sonarSlot, containsCell, pickSonarTargets } from './sonar.mjs';

export const FLEET = [4, 3, 3, 2, 2, 2, 1, 1, 1, 1];
export const coordinate = cell => `${'ABCDEFGHIJ'[Math.floor(cell / 10)]}${cell % 10 + 1}`;

export function cellsFor(start, length, vertical) {
  if (!Number.isInteger(start) || start < 0 || start > 99) return null;
  const row = Math.floor(start / 10), col = start % 10;
  if ((vertical ? row : col) + length > 10) return null;
  return Array.from({ length }, (_, i) => start + i * (vertical ? 10 : 1));
}

export function canPlace(ships, id, cells) {
  if (!cells) return false;
  return ships.every((ship, index) => index === id || !ship || ship.every(other => cells.every(cell =>
    Math.abs(Math.floor(cell / 10) - Math.floor(other / 10)) > 1 || Math.abs(cell % 10 - other % 10) > 1)));
}

export function validateFleet(ships) {
  if (!Array.isArray(ships) || ships.length !== FLEET.length) return false;
  return ships.every((cells, id) => {
    if (!cells || cells.length !== FLEET[id] || new Set(cells).size !== cells.length) return false;
    const sorted = [...cells].sort((a, b) => a - b);
    return [false, true].some(vertical => JSON.stringify(cellsFor(sorted[0], cells.length, vertical)) === JSON.stringify(sorted)) && canPlace(ships, id, cells);
  });
}

export function randomFleet(random = Math.random) {
  for (let attempt = 0; attempt < 1000; attempt++) {
    const ships = [];
    for (let id = 0; id < FLEET.length; id++) {
      let placed = false;
      for (let n = 0; n < 500; n++) {
        const cells = cellsFor(Math.floor(random() * 100), FLEET[id], random() < 0.5);
        if (canPlace(ships, id, cells)) { ships.push(cells); placed = true; break; }
      }
      if (!placed) break;
    }
    if (ships.length === FLEET.length) return ships;
  }
  throw new Error('Could not position the fleet. Please try again.');
}

export class Game {
  constructor(id, now = () => performance.now(), random = Math.random) {
    this.id = id; this.peer = null; this.phase = 'setup'; this.ships = Array(10).fill(null);
    this.incoming = new Map(); this.outgoing = new Map(); this.responses = new Map();
    this.completed = new Map(); this.sequence = 0; this.pending = null; this.response = null;
    this.deferredAction = null;
    this.now = now; this.random = random;
    this.sonarCharges = SONAR_CHARGES; this.sonar = null;
    this.incomingSonars = new Set();
    this.sonarMarks = new Set();
  }
  ready() {
    if (!validateFleet(this.ships)) throw new Error('Place all 10 submarines. Submarines cannot touch.');
    if (this.phase !== 'setup') throw new Error('The fleet is already ready.');
    this.phase = 'choose';
  }
  begin(first) {
    if (this.phase !== 'choose') return;
    this.phase = first ? 'my-turn' : 'their-turn';
  }
  fire(cell) {
    if (this.phase !== 'my-turn') throw new Error('Wait for your turn.');
    if (!Number.isInteger(cell) || cell < 0 || cell > 99 || this.outgoing.has(cell)) throw new Error('Choose a new cell.');
    this.pending = { type: TYPES.SHOT, sender: this.id, target: this.peer || 0, seq: ++this.sequence, cell, value: 0 };
    this.outgoing.set(cell, 'pending'); this.phase = 'awaiting-result';
    return this.pending;
  }
  get retryFrame() {
    return ['conflict', 'sonar-active'].includes(this.phase) ? null : this.pending || this.response;
  }
  receive(frame, receivedAt = this.now()) {
    const events = [];
    if (frame.type === TYPES.RESULT_ACK) {
      if (!this.response || frame.token !== resultAck(this.response).token) return [];
      this.phase = this.response.value === RESULTS.WIN ? 'lost' : 'my-turn';
      this.response = null;
      return [{ kind: 'result-confirmed' }];
    }
    if (frame.sender === this.id || (frame.target !== 0 && frame.target !== this.id)) return events;
    if (['setup', 'conflict'].includes(this.phase) || (this.peer !== null && frame.sender !== this.peer)) return events;
    if ([TYPES.SHOT, TYPES.SONAR_START].includes(frame.type)) {
      const key = `${frame.sender}:${frame.seq}`;
      const cached = this.responses.get(key);
      if (cached) {
        return frame.type === TYPES.SHOT && cached === this.response && cached.cell === frame.cell ?
          [{ kind: 'send', frame: cached }] : [];
      }
      if (this.incomingSonars.has(key)) return [];

      const openingConflict = frame.target === 0 && this.sequence === 1 && !this.incoming.size &&
        ['awaiting-result', 'sonar-transmitting', 'sonar-active', 'their-turn'].includes(this.phase) && this.pending;
      if (openingConflict) { this.phase = 'conflict'; return [{ kind: 'first-turn-conflict' }]; }
      // An addressed action can arrive a little before the local scan expires.
      if (frame.target === this.id && this.pending?.type === TYPES.SONAR_START &&
          ['sonar-transmitting', 'sonar-active'].includes(this.phase)) {
        if (this.deferredAction) return events;
        this.deferredAction = { frame, receivedAt };
        return [{ kind: 'sonar-action-buffered' }];
      }
      if (!this.incoming.size && !this.incomingSonars.size && this.sequence === 0 && this.phase === 'my-turn') {
        this.phase = 'their-turn'; events.push({ kind: 'first-turn-adjusted' });
      }
      if (!['choose', 'their-turn'].includes(this.phase)) return events;
      if (frame.type === TYPES.SONAR_START) {
        const startsAt = receivedAt + FRAME_END_DELAY_MS + SONAR_LEAD_MS;
        if (this.now() >= startsAt) return [{ kind: 'sonar-missed' }];
        this.peer = frame.sender; this.pending = null;
        this.incomingSonars.add(key);
        this.beginSonar({ role: 'defender', targets: pickSonarTargets(this.ships, this.incoming, this.random), hidden: new Set() }, startsAt);
        return [...events, { kind: 'sonar-detected' }];
      }
      if (this.incoming.has(frame.cell)) return events;
      this.peer = frame.sender;
      this.pending = null;
      const ship = this.ships.find(cells => cells.includes(frame.cell));
      let result = ship ? RESULTS.HIT : RESULTS.MISS;
      this.incoming.set(frame.cell, result);
      if (ship && ship.every(cell => this.incoming.has(cell))) {
        result = RESULTS.SUNK;
        for (const cell of ship) this.incoming.set(cell, RESULTS.SUNK);
      }
      if (this.ships.every(cells => cells.every(cell => this.incoming.has(cell)))) result = RESULTS.WIN;
      this.response = { type: TYPES.RESULT, sender: this.id, target: frame.sender, seq: frame.seq, cell: frame.cell, value: result };
      this.responses.set(key, this.response); this.phase = 'sending-result';
      events.push({ kind: 'incoming', cell: frame.cell, result });
      if (ship) events.push({ kind: 'explosion' });
      events.push({ kind: 'send', frame: this.response });
    } else if (frame.type === TYPES.RESULT) {
      const prior = this.completed.get(frame.seq);
      if (prior) {
        return frame.seq === this.sequence && frame.sender === prior.sender && frame.target === prior.target && frame.cell === prior.cell && frame.value === prior.value ?
          [{ kind: 'send', frame: resultAck(prior) }] : [];
      }
      if (!this.pending || this.pending.type !== TYPES.SHOT || frame.target !== this.id || frame.seq !== this.pending.seq || frame.cell !== this.pending.cell) return events;
      this.peer = frame.sender; this.outgoing.set(frame.cell, frame.value); this.completed.set(frame.seq, frame);
      this.pending = null; this.phase = frame.value === RESULTS.WIN ? 'won' : 'their-turn';
      events.push({ kind: 'result', cell: frame.cell, result: frame.value }, { kind: 'send', frame: resultAck(frame) });
    }
    return events;
  }
  resultSent(frame) {
    if (this.phase !== 'sending-result' || this.response !== frame) return false;
    this.phase = 'awaiting-receipt';
    return true;
  }
  livingSubmarine(cell) {
    return this.ships.find(ship => ship?.includes(cell) && !ship.every(part => this.incoming.has(part)));
  }
  applyDeferredAction() {
    const deferred = this.deferredAction; this.deferredAction = null;
    return deferred && this.phase === 'their-turn' ? this.receive(deferred.frame, deferred.receivedAt) : [];
  }
  activateSonar(cell) {
    if (this.phase !== 'my-turn') throw new Error('Sonar replaces your shot. Wait for your turn.');
    if (this.sonarCharges <= 0) throw new Error('All three sonar charges have been used.');
    if (!this.livingSubmarine(cell)) throw new Error('Choose one of your surviving submarines.');
    const frame = { type: TYPES.SONAR_START, sender: this.id, target: this.peer || 0, seq: ++this.sequence, cell: 0, value: 0 };
    this.sonarCharges--;
    this.sonar = { role: 'source', startFrame: frame, marks: new Set() };
    this.pending = frame; this.phase = 'sonar-transmitting';
    return frame;
  }
  beginSonar(session, startsAt) {
    session.started = startsAt; session.lastCue = -1;
    this.sonar = session; this.phase = 'sonar-active';
  }
  sonarFrameSent(frame) {
    if (this.sonar?.startFrame !== frame || this.pending !== frame ||
        !['sonar-transmitting', 'their-turn'].includes(this.phase)) return false;
    this.beginSonar(this.sonar, this.now() + SONAR_LEAD_MS);
    return true;
  }
  get sonarElapsed() { return this.phase === 'sonar-active' ? this.now() - this.sonar.started : null; }
  hideSonarTarget(cell) {
    const elapsed = this.sonarElapsed;
    if (elapsed === null || elapsed >= SONAR_SECONDS * 1000 || this.sonar.role !== 'defender') return false;
    const id = this.ships.findIndex(ship => ship.includes(cell));
    if (!this.sonar.targets.has(id) || this.sonar.hidden.has(id)) return false;
    this.sonar.hidden.add(id);
    return true;
  }
  markSonarEcho() {
    const elapsed = this.sonarElapsed;
    if (elapsed === null || this.sonar.role !== 'source' || this.sonar.marks.size >= SONAR_MARKS) return false;
    const slot = sonarSlot(elapsed);
    if (!slot || this.sonar.marks.has(slot.index)) return false;
    this.sonar.marks.add(slot.index); this.sonarMarks.add(slot.index);
    return true;
  }
  tickSonar() {
    const elapsed = this.sonarElapsed;
    if (elapsed === null || elapsed < 0) return [];
    const session = this.sonar;
    if (elapsed >= SONAR_SECONDS * 1000) {
      this.phase = session.role === 'source' ? 'their-turn' : 'my-turn';
      return [{ kind: 'sonar-finished' }, ...this.applyDeferredAction()];
    }
    const slot = sonarSlot(elapsed);
    const isSource = session.role === 'source', delay = isSource ? 0 : SONAR_ECHO_MS;
    if (slot.index === session.lastCue || slot.offset < delay) return [];
    session.lastCue = slot.index;
    // A throttled tab should never play an old cue over the next area.
    if (slot.offset - delay > 120) return [];
    if (isSource) return [{ kind: 'sonar-ping' }];
    const occupied = [...session.targets].some(id => !session.hidden.has(id) &&
      this.ships[id].some(cell => containsCell(slot.area, cell)));
    return occupied ? [{ kind: 'sonar-echo' }] : [];
  }
  get remaining() { return this.ships.filter(cells => cells && !cells.every(cell => this.incoming.has(cell))).length; }
  get enemyRemaining() { return 10 - [...this.outgoing.values()].filter(value => value === RESULTS.SUNK || value === RESULTS.WIN).length; }
}
