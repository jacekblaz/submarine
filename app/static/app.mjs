import { Game, FLEET, cellsFor, canPlace, randomFleet, coordinate } from './game.mjs';
import { TYPES, RESULTS } from './protocol.mjs';
import { AcousticLink } from './audio.mjs';
import { SONAR_AREAS, SONAR_CHARGES, SONAR_MARKS, SONAR_SECONDS, containsCell, sonarSlot } from './sonar.mjs';

const $ = id => document.getElementById(id);
const randomId = () => { const ids = new Uint16Array(1); do { crypto.getRandomValues(ids); } while (!ids[0]); return ids[0]; };
let game = new Game(randomId());
let selectedShip = 0, vertical = false, selectedTarget = null, hoverCell = null;
let logCount = 0;
let audioState = 'off', noticeTimer, enabling = false;
const flights = new Set();
const autoRetries = new WeakMap();
const retryDelays = { [TYPES.SHOT]: 7200, [TYPES.RESULT]: 8000 };
let retryTimer;
const resultNames = ['miss', 'hit', 'hit and sunk', 'last ship sunk'];
let receivedPackets = 0, ownPackets = 0, sentPackets = 0;
let sonarAnimation = null;
const panel = document.querySelector('.game-panel');
const sonarBeams = {
  source: $('enemy-sonar-field').querySelector('.sonar-beam'),
  defender: $('own-sonar-field').querySelector('.sonar-beam'),
};
const link = new AcousticLink({ onFrame: handleFrame, onLevel: updateLevel, onInput: (label, settings) => {
  $('input-diagnostics').textContent = `${label} · ${settings.sampleRate} Hz · echo cancellation ${settings.echoCancellation ? 'on' : 'off'} · noise suppression ${settings.noiseSuppression ? 'on' : 'off'} · auto gain ${settings.autoGainControl ? 'on' : 'off'}`;
}, onState: state => { audioState = state; renderAudio(); renderControls(); } });
const ownCells = makeBoard('own-board', false), enemyCells = makeBoard('enemy-board', true);
const fleetButtons = FLEET.map((length, id) => {
  const button = document.createElement('button'); button.className = 'fleet-item'; button.type = 'button';
  button.title = `Submarine ${id + 1}: ${length} ${length === 1 ? 'cell' : 'cells'}`;
  button.setAttribute('aria-label', button.title);
  for (let i = 0; i < length; i++) button.append(document.createElement('i'));
  button.onclick = () => { selectedShip = id; hoverCell = null; render(); };
  $('fleet-list').append(button); return button;
});
for (let i = 0; i < 45; i++) $('waveform').append(document.createElement('i'));

function makeBoard(id, enemy) {
  const board = $(id), cells = [];
  const label = text => { const element = document.createElement('span'); element.className = 'grid-label'; element.textContent = text; board.append(element); };
  label(''); for (let c = 1; c <= 10; c++) label(c);
  for (let row = 0; row < 10; row++) {
    label('ABCDEFGHIJ'[row]);
    for (let col = 0; col < 10; col++) {
      const cell = row * 10 + col, button = document.createElement('button'); button.type = 'button';
      button.setAttribute('aria-label', `${enemy ? 'Target' : 'Your cell'} ${coordinate(cell)}`);
      button.onclick = () => enemy ? chooseTarget(cell) : ownCellAction(cell);
      if (!enemy) {
        const preview = value => { if (game.phase === 'setup') { hoverCell = value; renderBoards(); } };
        button.onpointerenter = () => preview(cell); button.onfocus = () => preview(cell); button.onblur = () => preview(null);
      }
      cells.push(button); board.append(button);
    }
  }
  if (!enemy) board.onpointerleave = () => { if (game.phase === 'setup') { hoverCell = null; renderBoards(); } };
  return cells;
}

function placeShip(cell) {
  if (game.phase !== 'setup') return;
  const cells = cellsFor(cell, FLEET[selectedShip], vertical);
  if (!canPlace(game.ships, selectedShip, cells)) { notify('That submarine will not fit here. Leave one cell between submarines, including diagonally.'); return; }
  game.ships[selectedShip] = cells;
  const next = game.ships.findIndex(ship => !ship);
  if (next >= 0) selectedShip = next;
  hoverCell = null; hideNotice(); render();
}
async function ownCellAction(cell) {
  if (game.phase === 'setup') { placeShip(cell); return; }
  if (game.phase === 'sonar-active' && game.sonar.role === 'defender') {
    if (game.hideSonarTarget(cell)) render();
    return;
  }
  if (!link.active || link.busy || flights.size) return;
  try {
    const frame = game.activateSonar(cell);
    selectedTarget = null; hoverCell = null;
    log(`Transmitting sonar start. Charges left: ${game.sonarCharges}.`);
    hideNotice(); render(); await sendFrame(frame);
  } catch (error) { notify(error.message); }
}
function chooseTarget(cell) {
  if (game.phase !== 'my-turn' || game.outgoing.has(cell) || !link.active || link.busy) return;
  selectedTarget = cell; render();
}
function rotate() { if (game.phase === 'setup') { vertical = !vertical; render(); } }
function notify(message, good = false, persist = false) {
  clearTimeout(noticeTimer); $('notice').textContent = message; $('notice').className = `notice${good ? ' good' : ''}`;
  if (!persist) noticeTimer = setTimeout(hideNotice, 10000);
}
function hideNotice() { clearTimeout(noticeTimer); $('notice').classList.add('hidden'); }
function log(message, type = '') {
  if (!logCount) $('event-log').replaceChildren();
  logCount++;
  const row = document.createElement('li'), dot = document.createElement('span'), text = document.createElement('p'), time = document.createElement('time');
  dot.className = `log-dot ${type}`; text.textContent = message;
  time.textContent = new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  row.append(dot, text, time); $('event-log').prepend(row);
  while ($('event-log').children.length > 50) $('event-log').lastChild.remove();
  $('log-count').textContent = `${String(logCount).padStart(2, '0')} EVENTS`;
}

function renderBoards() {
  const setup = game.phase === 'setup';
  const defense = game.phase === 'sonar-active' && game.sonar.role === 'defender' ? game.sonar : null;
  const markedAreas = [...game.sonarMarks].map(index => SONAR_AREAS[index]);
  const ghost = setup && hoverCell !== null ? cellsFor(hoverCell, FLEET[selectedShip], vertical) : null;
  const validGhost = ghost && canPlace(game.ships, selectedShip, ghost);
  ownCells.forEach((button, cell) => {
    const classes = ['cell'];
    if (cell < 10) classes.push('top-edge'); if (cell % 10 === 0) classes.push('left-edge');
    const shipId = game.ships.findIndex(ship => ship?.includes(cell));
    if (shipId >= 0) {
      const ship = game.ships[shipId]; classes.push('ship');
      if (ship[0] === cell) classes.push('ship-start'); if (ship.at(-1) === cell) classes.push('ship-end');
      if (ship.length > 1 && ship[1] - ship[0] === 10) classes.push('vertical');
      if (setup && shipId === selectedShip) classes.push('chosen');
    }
    const shot = game.incoming.get(cell);
    if (shot !== undefined) classes.push(shot === RESULTS.MISS ? 'miss' : shot >= RESULTS.SUNK ? 'sunk' : 'hit');
    if (ghost?.includes(cell) || (!ghost && cell === hoverCell)) classes.push(validGhost ? 'ghost-valid' : 'ghost-invalid');
    const target = defense?.targets.has(shipId), hidden = defense?.hidden.has(shipId);
    if (target) classes.push(hidden ? 'dive-hidden' : 'dive-target');
    const canStart = game.phase === 'my-turn' && game.sonarCharges > 0 && link.active && !link.busy && !flights.size && game.livingSubmarine(cell);
    button.className = classes.join(' '); button.disabled = !(setup || canStart || target && !hidden);
    const shipState = target ? (hidden ? ', submerged' : ', tap to dive') : shipId >= 0 ? ', submarine' : '';
    button.setAttribute('aria-label', `Your cell ${coordinate(cell)}${shipState}${shot !== undefined ? `, ${resultNames[shot]}` : ''}`);
  });
  enemyCells.forEach((button, cell) => {
    const classes = ['cell'];
    if (cell < 10) classes.push('top-edge'); if (cell % 10 === 0) classes.push('left-edge');
    const shot = game.outgoing.get(cell);
    if (shot !== undefined) classes.push(shot === 'pending' ? 'pending' : shot === RESULTS.MISS ? 'miss' : shot >= RESULTS.SUNK ? 'sunk' : 'hit');
    if (selectedTarget === cell) classes.push('selected');
    button.className = classes.join(' ');
    button.disabled = game.phase !== 'my-turn' || shot !== undefined || !link.active || link.busy;
    const meaning = shot !== undefined ? (shot === 'pending' ? 'awaiting result' : resultNames[shot]) :
      markedAreas.some(area => containsCell(area, cell)) ? 'your echo mark' : '';
    button.setAttribute('aria-label', `Target ${coordinate(cell)}${meaning ? `, ${meaning}` : ''}`);
    button.title = `${coordinate(cell)}${meaning ? `: ${meaning}` : ''}`;
    button.setAttribute('aria-pressed', String(selectedTarget === cell));
  });
}

function render() {
  const setup = game.phase === 'setup', choosing = game.phase === 'choose', ended = ['won', 'lost'].includes(game.phase);
  const states = {
    setup: ['DEPLOY FLEET', 'Select a submarine, then a starting cell. R: rotate.'],
    choose: ['FLEET READY', 'Choose who starts.'],
    'my-turn': ['YOUR TURN', 'Enemy cell: fire. Own submarine: sonar.'],
    'their-turn': ['OPPONENT TURN', game.retryFrame ? 'If the opponent missed the scan, repeat sonar.' : 'Waiting for a move.'],
    'awaiting-result': ['AWAITING RESULT', 'Waiting for the result. The shot can repeat automatically.'],
    'sending-result': ['SENDING RESULT', 'Wait for transmission.'],
    'awaiting-receipt': ['AWAITING CONFIRMATION', 'Your turn starts when the opponent confirms the result.'],
    won: ['VICTORY', 'Enemy fleet sunk.'],
    lost: ['DEFEAT', 'Your fleet sunk.'],
    conflict: ['TURN CONFLICT', 'Reset both devices. Choose one starting player.'],
    'sonar-transmitting': ['ARMING SONAR', 'Sending the start signal. Turn up your speakers.'],
    'sonar-active': ['', ''],
  };
  const texts = states[game.phase];
  ['phase-title', 'phase-description'].forEach((id, i) => $(id).textContent = texts[i]);
  $('ready-button').classList.toggle('hidden', !setup); $('restart-button').classList.toggle('hidden', setup);
  $('choose-turn').classList.toggle('hidden', !choosing); $('fleet-controls').classList.toggle('hidden', !setup);
  $('shot-controls').classList.toggle('hidden', setup || choosing || ended || game.phase === 'conflict');
  $('enemy-overlay').classList.toggle('hidden', !setup && !choosing);
  $('own-count').textContent = setup ? `${game.ships.filter(Boolean).length} / 10` : `${game.remaining} / 10`;
  $('enemy-count').textContent = setup || choosing ? '—' : `${game.enemyRemaining} / 10`;
  $('rotate-label').textContent = vertical ? 'VERTICAL' : 'HORIZONTAL';
  fleetButtons.forEach((button, id) => { button.classList.toggle('selected', selectedShip === id); button.classList.toggle('placed', !!game.ships[id]); button.setAttribute('aria-pressed', String(selectedShip === id)); button.title = `${FLEET[id]} ${FLEET[id] === 1 ? 'cell' : 'cells'}${game.ships[id] ? ' — placed, click to move' : ' — not placed'}`; });
  $('selected-coordinate').textContent = selectedTarget === null ? '—' : coordinate(selectedTarget);
  panel.classList.toggle('winning', game.phase === 'won');
  renderSonar();
  renderControls();
}

function positionSonarArea(element, area) {
  element.style.left = `${area.left * 10}%`;
  element.style.top = `${area.top * 10}%`;
  element.style.width = `${area.width * 10}%`;
  element.style.height = `${area.height * 10}%`;
}

function renderSonar() {
  const playing = !['setup', 'choose', 'won', 'lost', 'conflict'].includes(game.phase);
  const active = game.phase === 'sonar-active', role = active ? game.sonar.role : '';
  const entering = role && panel.dataset.sonar !== role;
  $('sonar-panel').classList.toggle('hidden', !playing);
  $('sonar-charges').textContent = `${game.sonarCharges} / ${SONAR_CHARGES}`;
  $('sonar-timer').classList.toggle('hidden', !active);
  $('sonar-footer').classList.toggle('hidden', !active);
  $('mark-echo-button').classList.toggle('hidden', role !== 'source');
  $('sonar-title').textContent = role === 'source' ? 'LISTEN FOR THE RETURN' : role === 'defender' ? 'INCOMING SONAR' : 'SONAR';
  $('sonar-description').textContent = role === 'source' ? 'Hear a metallic echo? Mark the area inside the beam.' :
    role === 'defender' ? 'Tap each glowing submarine to dive.' : game.phase === 'my-turn' ?
      (game.sonarCharges ? 'Click one of your subs to scan.' : 'No charges left.') : '';
  panel.dataset.sonar = role;
  panel.classList.toggle('sonar-duel', active);
  const marks = [...game.sonarMarks].map(index => {
    const mark = document.createElement('span');
    mark.className = 'echo-mark';
    positionSonarArea(mark, SONAR_AREAS[index]);
    return mark;
  });
  $('enemy-sonar-field').replaceChildren(...marks, sonarBeams.source);
  $('echo-legend').classList.toggle('hidden', !marks.length);
  if (active) {
    const { marks: saved, hidden, targets } = game.sonar;
    $('sonar-status').textContent = role === 'source' ? `${SONAR_MARKS - saved.size} / ${SONAR_MARKS} marks left` :
      `${hidden.size} / ${targets.size} submerged`;
  }
  if (entering) {
    document.querySelector('dialog[open]')?.close();
    if (panel.getBoundingClientRect().top < 0) panel.scrollIntoView({ block: 'start' });
  }
  if (active && sonarAnimation === null) renderSonarSweep();
  if (!active && sonarAnimation !== null) {
    cancelAnimationFrame(sonarAnimation); sonarAnimation = null;
    for (const beam of Object.values(sonarBeams)) beam.classList.add('hidden');
  }
}

function renderSonarSweep() {
  sonarAnimation = null;
  const elapsed = game.sonarElapsed;
  if (elapsed === null) return;
  const seconds = Math.min(SONAR_SECONDS, Math.max(0, SONAR_SECONDS - elapsed / 1000));
  const display = (Math.ceil(seconds * 10) / 10).toFixed(1);
  if ($('sonar-time').textContent !== display) {
    $('sonar-time').textContent = display;
    $('sonar-progress').value = seconds;
  }
  const slot = sonarSlot(elapsed), beam = sonarBeams[game.sonar.role];
  beam.classList.toggle('hidden', !slot);
  panel.classList.toggle('sonar-urgent', seconds <= 3);
  if (slot) {
    if (beam.dataset.index !== String(slot.index)) {
      positionSonarArea(beam, slot.area);
      beam.dataset.index = slot.index;
      beam.classList.toggle('narrow', !slot.area.wide);
    }
    beam.style.setProperty('--beam-progress', `${(slot.offset / slot.area.duration) * 100}%`);
  }
  if (game.sonar.role === 'source') {
    $('mark-echo-button').disabled = !slot || game.sonar.marks.size >= SONAR_MARKS || game.sonar.marks.has(slot.index);
  }
  sonarAnimation = requestAnimationFrame(renderSonarSweep);
}

function markEcho() {
  if (game.markSonarEcho()) render();
}

function renderControls() {
  $('fire-button').disabled = selectedTarget === null || game.phase !== 'my-turn' || !link.active || link.busy;
  $('ready-button').disabled = game.ships.filter(Boolean).length !== 10 || enabling;
  $('ready-button').textContent = enabling ? 'MIC...' : 'READY / MIC ON';
  $('first-button').disabled = !link.active || link.busy; $('second-button').disabled = !link.active || link.busy;
  $('mic-button').disabled = enabling || link.busy;
  $('retry-button').classList.toggle('hidden', !game.retryFrame);
  $('retry-button').textContent = game.retryFrame?.type >= TYPES.SONAR_START ? 'REPEAT SONAR' : game.retryFrame?.type === TYPES.RESULT ? 'REPEAT RESULT' : 'REPEAT SHOT';
  $('retry-button').disabled = !link.active || link.busy || !!flights.size;
  renderBoards();
}
function renderAudio() {
  const panel = document.querySelector('.audio-panel'); panel.classList.remove('listening', 'sending', 'paused');
  if (audioState !== 'off') panel.classList.add(audioState);
  const states = {
    off: ['MIC OFF', 'MIC ON'],
    listening: ['LISTENING', 'MIC ON'],
    sending: ['TRANSMITTING', 'WAIT'],
    paused: ['MIC PAUSED', 'RESUME MIC'],
  };
  const texts = states[audioState];
  $('audio-state').lastChild.textContent = ` ${texts[0]}`; $('mic-button').textContent = texts[1];
  $('mic-button').classList.toggle('hidden', audioState === 'listening' || audioState === 'sending');
}
function updateLevel(level, receiving, diagnostics) {
  if (diagnostics) $('receiver-diagnostics').textContent = JSON.stringify({ ...diagnostics, rms: level, tx: sentPackets, received: receivedPackets, own: ownPackets });
  const amplitude = Math.min(1, level * 6);
  document.querySelectorAll('#waveform i').forEach((bar, i) => {
    const envelope = 0.2 + 0.8 * Math.sin((i / 44) * Math.PI);
    const variation = 0.2 + Math.abs(Math.sin(i * 2.7 + Date.now() / 180));
    bar.style.height = `${3 + amplitude * 36 * envelope * variation}px`;
    bar.style.backgroundColor = receiving ? 'var(--accent)' : 'var(--ship)';
  });
}

async function enableMic() {
  enabling = true; renderControls();
  try { await link.start(); hideNotice(); return true; }
  catch (error) { notify(error.message, false, true); return false; }
  finally { enabling = false; renderControls(); }
}
async function sendFrame(frame) {
  const owner = game;
  const flightKey = frame.type === TYPES.RESULT_ACK ? `ack:${frame.token}` : `${frame.type}:${frame.sender}:${frame.seq}:${frame.cell}`;
  const retryable = Boolean(retryDelays[frame.type]);
  if (flights.has(flightKey)) return;
  if (retryable && owner.retryFrame === frame) clearTimeout(retryTimer);
  flights.add(flightKey);
  renderControls();
  try {
    const sent = await link.send(frame, () => owner === game && (!retryable || owner.retryFrame === frame));
    if (sent === false) return;
    sentPackets++;
    if (owner === game && game.sonarFrameSent(frame)) render();
    if (owner === game && game.resultSent(frame)) render();
    if (owner === game && retryable && owner.retryFrame === frame) scheduleRetry(owner, frame);
  } catch (error) {
    if (owner === game) notify(error.message, false, true);
  } finally { flights.delete(flightKey); renderControls(); }
}
function scheduleRetry(owner, frame, delay = retryDelays[frame.type]) {
  clearTimeout(retryTimer);
  if ((autoRetries.get(frame) || 0) >= 2) return;
  retryTimer = setTimeout(() => {
    if (owner !== game || owner.retryFrame !== frame || !link.active) return;
    if (link.busy || link.receiving || flights.size) {
      scheduleRetry(owner, frame, 600);
      return;
    }
    autoRetries.set(frame, (autoRetries.get(frame) || 0) + 1);
    log(frame.type === TYPES.SHOT ? 'No result yet. Repeating shot.' : 'No confirmation yet. Repeating result.');
    sendFrame(frame);
  }, delay);
}
async function handleFrame(frame) {
  receivedPackets++;
  if (frame.sender === game.id) ownPackets++;
  await processEvents(game.receive(frame), game);
}
async function processEvents(events, owner) {
  if (!events.length) return;
  for (const event of events) {
    if (event.kind === 'sonar-ping' || event.kind === 'sonar-echo') {
      link.sonarCue(event.kind).catch(error => notify(error.message, false, true));
    }
  }
  events = events.filter(event => event.kind !== 'sonar-ping' && event.kind !== 'sonar-echo');
  if (!events.length) return;
  if (events.some(event => event.kind === 'incoming' || event.kind === 'sonar-detected')) selectedTarget = null;
  render();
  for (const event of events) {
    if (owner !== game) return;
    if (event.kind === 'first-turn-adjusted') log('The other player fired first. Turn order adjusted automatically.');
    if (event.kind === 'first-turn-conflict') {
      log('Both players fired first. Start a new battle and agree on one starting player.');
      notify('Both players fired first. Start a new battle on both devices and choose one starting player.', false, true);
    }
    if (event.kind === 'sonar-action-buffered') log('The next enemy action is queued until the sonar encounter finishes.');
    if (event.kind === 'sonar-detected') { hideNotice(); log('Incoming sonar. Tap the glowing submarines to dive.', 'hit'); }
    if (event.kind === 'sonar-missed') {
      log('The sonar signal arrived while you were waiting for a previous move.');
      notify('Ask the opponent to repeat sonar to start the scan together.', false, true);
    }
    if (event.kind === 'sonar-finished') log('Sonar finished.', 'good');
    if (event.kind === 'result-confirmed') {
      hideNotice();
      log(game.phase === 'lost' ? 'Result confirmed. Your fleet is sunk.' : 'Result confirmed. Your turn.', 'good');
    }
    if (event.kind === 'incoming') log(`Opponent fires at ${coordinate(event.cell)} — ${resultNames[event.result]}.`, event.result ? 'hit' : '');
    if (event.kind === 'result') { selectedTarget = null; hideNotice(); log(`Your shot ${coordinate(event.cell)} — ${resultNames[event.result]}.`, event.result ? 'hit' : ''); render(); }
    if (event.kind === 'explosion') {
      $('own-board').classList.remove('impact'); void $('own-board').offsetWidth; $('own-board').classList.add('impact');
      try { await link.explosion(); } catch (error) { notify(error.message, false, true); }
    }
    if (event.kind === 'send') await sendFrame(event.frame);
  }
}

$('ready-button').onclick = async () => {
  if (!await enableMic()) return;
  try { game.ready(); hoverCell = null; log('Fleet ready. Listening active — decide who goes first.', 'good'); render(); }
  catch (error) { notify(error.message); }
};
$('mic-button').onclick = enableMic;
$('mark-echo-button').onclick = markEcho;
$('random-button').onclick = () => { game.ships = randomFleet(); selectedShip = 0; hoverCell = null; hideNotice(); render(); };
$('clear-button').onclick = () => { game.ships = Array(10).fill(null); selectedShip = 0; hoverCell = null; render(); };
$('rotate-button').onclick = rotate;
$('first-button').onclick = () => { game.begin(true); log('You go first. Choose your first target.', 'good'); hideNotice(); render(); };
$('second-button').onclick = () => { game.begin(false); log('Opponent goes first. Waiting for a shot.'); hideNotice(); render(); };
$('fire-button').onclick = async () => {
  if (selectedTarget === null || !link.active || link.busy) return;
  try { const frame = game.fire(selectedTarget); log(`Transmitting shot: ${coordinate(selectedTarget)}.`); selectedTarget = null; render(); await sendFrame(frame); }
  catch (error) { notify(error.message); }
};
$('retry-button').onclick = async () => {
  const frame = game.retryFrame;
  if (!frame || link.busy || flights.size) return;
  autoRetries.delete(frame);
  hideNotice(); log('Manually repeating the last signal.'); await sendFrame(frame);
};
$('volume').oninput = event => { link.volume = Number(event.target.value) / 100; $('volume-value').textContent = `${event.target.value}%`; };
$('help-button').onclick = () => $('help-dialog').showModal();
for (const id of ['close-help', 'understood-button']) $(id).onclick = () => $('help-dialog').close();
$('restart-button').onclick = () => $('restart-dialog').showModal();
$('cancel-restart').onclick = () => $('restart-dialog').close();
$('confirm-restart').onclick = () => {
  if (link.busy || flights.size) { notify('Wait for transmission to finish before starting a new battle.'); $('restart-dialog').close(); return; }
  clearTimeout(retryTimer);
  game = new Game(randomId()); selectedTarget = null; selectedShip = 0; hoverCell = null;
  $('restart-dialog').close(); hideNotice(); log('New battle. The other player should also start again.'); render();
  $('help-dialog').showModal();
};
document.addEventListener('keydown', event => {
  if (event.ctrlKey || event.metaKey || event.altKey || document.querySelector('dialog[open]') ||
      ['INPUT', 'TEXTAREA'].includes(event.target.tagName)) return;
  if (event.code === 'Space' && game.phase === 'sonar-active' && game.sonar.role === 'source') {
    event.preventDefault();
    if (!event.repeat) markEcho();
  }
  if (event.key.toLowerCase() === 'r') { event.preventDefault(); rotate(); }
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && link.context) {
    if (!link.active) { audioState = 'paused'; renderAudio(); renderControls(); notify('The browser interrupted listening. Click “Resume microphone” to continue.', false, true); }
    else link.keepAwake();
  }
});
window.addEventListener('beforeunload', event => { if (!['setup', 'won', 'lost'].includes(game.phase)) { event.preventDefault(); event.returnValue = ''; } });
setInterval(() => {
  const events = game.tickSonar();
  if (events.length) processEvents(events, game).catch(error => notify(error.message, false, true));
}, 25);
function setLights(on) {
  document.body.dataset.lights = on ? 'on' : 'off';
  document.querySelectorAll('[data-lights-toggle]').forEach(button => {
    button.setAttribute('aria-checked', String(on));
    button.querySelector('.lights-label').textContent = on ? 'LIGHTS ON' : 'LIGHTS OFF';
  });
  try { localStorage.setItem('sonar:cabin-lights', on ? 'on' : 'off'); } catch { /* Local preferences are optional. */ }
}
let initialLights = true;
try { initialLights = localStorage.getItem('sonar:cabin-lights') !== 'off'; } catch { /* Default to lights on. */ }
setLights(initialLights);
document.querySelectorAll('[data-lights-toggle]').forEach(button => {
  button.onclick = () => setLights(document.body.dataset.lights !== 'on');
});
render();
$('help-dialog').showModal();
