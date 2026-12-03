import test from 'node:test';
import assert from 'node:assert/strict';
import { TYPES, ToneDecoder, encodeFrame, decodeFrame, synthesizeFrame, frameSymbols, crc16, resultAck, SYMBOL_SECONDS } from '../app/static/protocol.mjs';
import { Game, randomFleet } from '../app/static/game.mjs';

const frame = { type: TYPES.SHOT, sender: 42001, target: 312, seq: 73, cell: 99, value: 0 };
function decodeAudio(samples, rate) {
  const frames = [], decoder = new ToneDecoder(rate, packet => frames.push(packet));
  for (let i = 0; i < samples.length; i += 128) decoder.push(samples.subarray(i, i + 128));
  return frames;
}
function noise(seed = 1) {
  return () => { seed = (Math.imul(seed, 1664525) + 1013904223) | 0; return (seed >>> 0) / 4294967296 * 2 - 1; };
}
test('packet round trip and CRC rejects every single-bit corruption', () => {
  const bytes = encodeFrame(frame);
  assert.deepEqual(decodeFrame(bytes), frame);
  for (let i = 0; i < bytes.length; i++) for (let bit = 0; bit < 8; bit++) {
    const damaged = bytes.slice(); damaged[i] ^= 1 << bit;
    assert.equal(decodeFrame(damaged), null);
  }
});
test('old protocol traffic and removed frame types are rejected even with valid CRC', () => {
  assert.ok(!['ACK','PING','PONG'].some(type=>type in TYPES));
  for (const header of [0xa1, 0xb1, 0xc1, 0xc2, 0xc6, 0xd1, 0xd2, 0xd6, 0xe4, 0xe5, 0xe7, 0xe8, 0xe9]) {
    const bytes = encodeFrame(frame); bytes[0] = header;
    const crc = crc16(bytes.subarray(0, 8)); bytes[8] = crc >> 8; bytes[9] = crc & 255;
    assert.equal(decodeFrame(bytes), null);
  }
});
for (const rate of [44100, 48000]) {
  test(`one header tone and one later dropout recover at ${rate} Hz`, () => {
    const audio = synthesizeFrame(frame, rate, 0.13), random = noise(27);
    for (const symbol of [0, 27]) {
      const start = Math.round((0.28 + symbol * SYMBOL_SECONDS) * rate);
      audio.fill(0, start, start + Math.round(0.06 * rate));
    }
    for (let i = 0; i < audio.length; i++) audio[i] += random() * 0.001;
    assert.deepEqual(decodeAudio(audio, rate), [frame]);
  });
  test(`actual PCM waveform decodes at ${rate} Hz with arbitrary start alignment and noise`, () => {
    const audio = synthesizeFrame(frame, rate, 0.2), random = noise();
    const samples = new Float32Array(audio.length + 7139);
    for (let i = 0; i < samples.length; i++) samples[i] = (audio[i - 2753] || 0) * 0.35 + random() * 0.015;
    assert.deepEqual(decodeAudio(samples, rate), [frame]);
  });
  test(`loud low-frequency voices do not block a distinguishable modem signal at ${rate} Hz`, () => {
    const samples = synthesizeFrame(frame, rate, 0.03);
    for (let i = 0; i < samples.length; i++) {
      const t = i / rate;
      samples[i] += Math.sin(2 * Math.PI * 200 * t) * 0.28
        + Math.sin(2 * Math.PI * 400 * t) * 0.16 + Math.sin(2 * Math.PI * 600 * t) * 0.1;
    }
    assert.deepEqual(decodeAudio(samples, rate), [frame]);
  });
  test(`a quiet microphone signal below the former preamble threshold decodes at ${rate} Hz`, () => {
    const samples = synthesizeFrame(frame, rate, 0.003), random = noise(13);
    for (let i = 0; i < samples.length; i++) samples[i] += random() * 0.0001;
    assert.deepEqual(decodeAudio(samples, rate), [frame]);
  });
  test(`packet survives short room echoes at ${rate} Hz`, () => {
    const audio = synthesizeFrame(frame, rate, 0.3), random = noise(7);
    const samples = new Float32Array(audio.length + 5000);
    for (let i = 0; i < samples.length; i++) samples[i] = (audio[i] || 0) + 0.22 * (audio[i - Math.round(rate * 0.012)] || 0) + 0.09 * (audio[i - Math.round(rate * 0.024)] || 0) + random() * 0.005;
    assert.deepEqual(decodeAudio(samples, rate), [frame]);
  });
  test(`symbol clock survives reverberation that fills the silent gaps at ${rate} Hz`, () => {
    const audio = synthesizeFrame(frame, rate, 0.15), random = noise(12);
    const samples = new Float32Array(audio.length + 5000);
    for (let i = 0; i < samples.length; i++) samples[i] = (audio[i] || 0)
      + 0.42 * (audio[i - Math.round(rate * 0.027)] || 0)
      + 0.25 * (audio[i - Math.round(rate * 0.043)] || 0)
      + 0.1 * (audio[i - Math.round(rate * 0.071)] || 0) + random() * 0.001;
    assert.deepEqual(decodeAudio(samples, rate), [frame]);
  });
  test(`different microphone gain at each tone frequency at ${rate} Hz`, () => {
    const audio = synthesizeFrame(frame, rate, 0.15), symbols = frameSymbols(frame), random = noise(9);
    for (let i = 0; i < audio.length; i++) {
      const symbolIndex = Math.floor((i / rate - 0.28) / 0.1);
      const gain = symbolIndex >= 0 && symbolIndex < symbols.length ? [1, 0.24, 0.5, 0.2][symbols[symbolIndex]] : 1;
      audio[i] = audio[i] * gain + random() * 0.001;
    }
    assert.deepEqual(decodeAudio(audio, rate), [frame]);
  });
  test(`clock mismatch of 0.5% decodes at ${rate} Hz`, () => {
    const audio = synthesizeFrame(frame, rate * 1.005, 0.2);
    assert.deepEqual(decodeAudio(audio, rate), [frame]);
  });
}
test('continuous noise and an isolated explosion do not become a shot', () => {
  const rate = 48000, random = noise(30), samples = new Float32Array(rate * 6);
  for (let i = 0; i < samples.length; i++) samples[i] = random() * 0.2 * Math.exp(-(i / rate) * 0.5) + Math.sin(2 * Math.PI * 90 * i / rate) * 0.2;
  assert.deepEqual(decodeAudio(samples, rate), []);
});
test('speech-like harmonic noise cannot trigger a move and receiver recovers after it', () => {
  const rate = 44100, duration = 8, random = noise(81);
  const speech = new Float32Array(rate * duration);
  for (let i = 0; i < speech.length; i++) {
    const t = i / rate, envelope = Math.max(0, Math.sin(t * 14)) * (0.5 + 0.5 * Math.sin(t * 3.1));
    const voiced = Math.sin(2 * Math.PI * (150 * t + 0.7 * Math.sin(t * 4)))
      + Math.sin(2 * Math.PI * 1100 * t) * 0.4 + Math.sin(2 * Math.PI * 2350 * t) * 0.2;
    speech[i] = envelope * (voiced * 0.12 + random() * 0.06);
  }
  assert.deepEqual(decodeAudio(speech, rate), []);
  const quietPacket = synthesizeFrame(frame, rate, 0.15);
  const combined = new Float32Array(speech.length + rate + quietPacket.length);
  combined.set(speech); combined.set(quietPacket, speech.length + rate);
  assert.deepEqual(decodeAudio(combined, rate), [frame]);
});
test('speech-like interference may drop a packet but never creates a different valid move', () => {
  const rate = 48000, packet = synthesizeFrame(frame, rate, 0.15), random = noise(22);
  const samples = new Float32Array(packet.length * 2 + rate);
  for (let i = 0; i < packet.length; i++) {
    const t = i / rate, envelope = Math.max(0, Math.sin(t * 16));
    samples[i] = packet[i] + envelope * (random() * 0.35 + Math.sin(2 * Math.PI * 1300 * t) * 0.15);
  }
  samples.set(packet, packet.length + rate);
  const frames = decodeAudio(samples, rate);
  assert.ok(frames.length >= 1);
  for (const received of frames) assert.deepEqual(received, frame);
});
test('receiver resynchronizes after an interrupted transmission', () => {
  const audio = synthesizeFrame(frame, 48000), samples = new Float32Array(audio.length + 90000);
  samples.set(audio.slice(0, 48000)); samples.set(audio, 90000);
  assert.deepEqual(decodeAudio(samples, 48000), [frame]);
});
test('two game instances exchange a shot, result and compact receipt through the PCM modem', () => {
  const a = new Game(12001), b = new Game(50993);
  for (const player of [a, b]) { player.ships = randomFleet(); player.ready(); }
  a.begin(true); b.begin(false);
  let transmissions = 0;
  const transport = (packet, player, rate) => {
    transmissions++;
    const received = decodeAudio(synthesizeFrame(packet, rate, 0.16), rate);
    assert.equal(received.length, 1);
    return player.receive(received[0]).find(event => event.kind === 'send')?.frame;
  };
  const shot = a.fire(b.ships[0][0]);
  const result = transport(shot, b, 44100);
  assert.equal(result.type, TYPES.RESULT);
  b.resultSent(result);
  const ack = transport(result, a, 48000);
  assert.deepEqual(ack, resultAck(result));
  assert.equal(encodeFrame(ack).length, 5);
  assert.equal(b.phase, 'awaiting-receipt');
  assert.equal(transport(ack, b, 44100), undefined);
  assert.equal(transmissions, 3);
  assert.equal(a.phase, 'their-turn'); assert.equal(b.phase, 'my-turn');
});
