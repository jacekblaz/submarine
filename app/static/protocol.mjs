// Acoustic transport: 4-FSK, 60 ms tone + 40 ms silence per two-bit symbol.
// A separate 3000 Hz preamble synchronizes the receiver; CRC-16 rejects noise.
export const TONES = [1200, 1600, 2000, 2400];
export const SYNC = 3000;
export const TONE_SECONDS = 0.060;
export const SYMBOL_SECONDS = 0.100;
const SYNC_AT = 0.025;
const DATA_AT = 0.28;
const DECODE_SYMBOL_AT = 0.07;
const FRAME_SILENCE_SECONDS = 0.15;
// Time from the end of decoding to the end of the sender's audio buffer.
export const FRAME_END_DELAY_MS = (SYMBOL_SECONDS - DECODE_SYMBOL_AT + FRAME_SILENCE_SECONDS) * 1000;
export const TYPES = Object.freeze({ SHOT: 1, RESULT: 2, RESULT_ACK: 3, SONAR_START: 6 });
const VERSION = 0xe0;
export const RESULTS = Object.freeze({ MISS: 0, HIT: 1, SUNK: 2, WIN: 3 });
export const FRAME_BYTES = 10;
const ACK_BYTES = 5;

const frameLength = type => type === TYPES.RESULT_ACK ? ACK_BYTES : FRAME_BYTES;

export function crc16(bytes) {
  let crc = 0xffff;
  for (const byte of bytes) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit++) crc = ((crc & 0x8000) ? (crc << 1) ^ 0x1021 : crc << 1) & 0xffff;
  }
  return crc;
}

export function encodeFrame(frame) {
  const { type, sender, target = 0, seq = 0, cell = 0, value = 0 } = frame;
  if (type === TYPES.RESULT_ACK) {
    if (!Number.isInteger(frame.token) || frame.token < 0 || frame.token > 65535) throw new Error('Invalid result receipt');
    const bytes = Uint8Array.of(VERSION | type, frame.token >> 8, frame.token & 255, 0, 0);
    const crc = crc16(bytes.subarray(0, -2));
    bytes.set([crc >> 8, crc & 255], bytes.length - 2);
    return bytes;
  }
  if (!Object.values(TYPES).includes(type) || !Number.isInteger(sender) || sender < 1 || sender > 65535 ||
      !Number.isInteger(target) || target < 0 || target > 65535 ||
      !Number.isInteger(seq) || seq < 0 || seq > 255 ||
      !Number.isInteger(cell) || cell < 0 || cell > 99 ||
      !Number.isInteger(value) || value < 0 || value > 3) throw new Error('Invalid acoustic frame');
  if (type === TYPES.SHOT && value !== 0) throw new Error('Invalid shot frame');
  if (type === TYPES.SONAR_START && (cell !== 0 || value !== 0)) throw new Error('Invalid sonar frame');
  if (frame.payload !== undefined) throw new Error('Unexpected payload');
  const bytes = new Uint8Array(FRAME_BYTES);
  bytes.set([VERSION | type, sender >> 8, sender & 255, target >> 8, target & 255, seq, cell, value]);
  const crc = crc16(bytes.subarray(0, -2));
  bytes[bytes.length - 2] = crc >> 8; bytes[bytes.length - 1] = crc & 255;
  return bytes;
}

export function decodeFrame(bytes) {
  const type = bytes[0] & 15;
  if (bytes.length !== frameLength(type) || (bytes[0] & 0xf0) !== VERSION ||
      crc16(bytes.slice(0, -2)) !== ((bytes[bytes.length - 2] << 8) | bytes[bytes.length - 1])) return null;
  if (type === TYPES.RESULT_ACK) return { type, token: (bytes[1] << 8) | bytes[2] };
  const frame = { type, sender: (bytes[1] << 8) | bytes[2], target: (bytes[3] << 8) | bytes[4], seq: bytes[5], cell: bytes[6], value: bytes[7] };
  try { encodeFrame(frame); return frame; } catch { return null; }
}

export function resultAck(result) {
  const bytes = encodeFrame(result);
  return { type: TYPES.RESULT_ACK, token: (bytes.at(-2) << 8) | bytes.at(-1) };
}

export function frameSymbols(frame) {
  return Array.from(encodeFrame(frame)).flatMap(byte => [byte >> 6, (byte >> 4) & 3, (byte >> 2) & 3, byte & 3]);
}

export function synthesizeFrame(frame, sampleRate, volume = 0.45) {
  const symbols = frameSymbols(frame);
  const duration = DATA_AT + symbols.length * SYMBOL_SECONDS + FRAME_SILENCE_SECONDS;
  const data = new Float32Array(Math.ceil(duration * sampleRate));
  function tone(frequency, start, length) {
    const offset = Math.round(start * sampleRate), count = Math.round(length * sampleRate);
    for (let i = 0; i < count; i++) {
      const envelope = Math.min(1, i / (sampleRate * 0.005), (count - i) / (sampleRate * 0.005));
      data[offset + i] = Math.sin(2 * Math.PI * frequency * i / sampleRate) * envelope * volume;
    }
  }
  tone(SYNC, SYNC_AT, 0.16);
  symbols.forEach((symbol, i) => tone(TONES[symbol], DATA_AT + i * SYMBOL_SECONDS, TONE_SECONDS));
  return data;
}

// Streaming decoder shared by the real AudioWorklet and synthetic audio tests.
export class ToneDecoder {
  constructor(sampleRate, onFrame, onLevel = () => {}) {
    this.sampleRate = sampleRate; this.onFrame = onFrame; this.onLevel = onLevel;
    this.windowSize = Math.round(sampleRate * 0.01);
    this.buffer = new Float32Array(this.windowSize); this.offset = 0; this.windows = 0;
    this.coefficients = [...TONES, SYNC].map(f => 2 * Math.cos(2 * Math.PI * f / sampleRate));
    this.stats = { syncs: 0, packets: 0, recovered: 0, rejected: 0, lastSymbols: 0, peak: 0, tonePeak: 0, tonePeaks: [0, 0, 0, 0, 0], syncRun: 0 };
    this.reset();
  }
  reset() {
    this.symbols = null; this.last = -1; this.run = 0; this.erasures = [];
    this.firstDataWindow = null; this.slotPowers = [0, 0, 0, 0]; this.slotSamples = 0;
  }
  push(samples) {
    for (let i = 0; i < samples.length; i++) {
      this.buffer[this.offset++] = samples[i];
      if (this.offset === this.windowSize) { this.analyze(); this.offset = 0; }
    }
  }
  analyze() {
    let sum = 0;
    for (const sample of this.buffer) sum += sample * sample;
    const rms = Math.sqrt(sum / this.windowSize);
    const powers = this.coefficients.map(coefficient => {
      let q1 = 0, q2 = 0;
      for (const sample of this.buffer) { const q0 = sample + coefficient * q1 - q2; q2 = q1; q1 = q0; }
      return Math.sqrt(Math.max(0, q1 * q1 + q2 * q2 - coefficient * q1 * q2)) * 2 / this.windowSize;
    });
    let best = 0;
    for (let i = 1; i < powers.length; i++) if (powers[i] > powers[best]) best = i;
    const runnerUp = Math.max(...powers.filter((_, i) => i !== best));
    this.stats.peak = Math.max(this.stats.peak, rms);
    this.stats.tonePeak = Math.max(this.stats.tonePeak, powers[best]);
    for (let i = 0; i < powers.length; i++) this.stats.tonePeaks[i] = Math.max(this.stats.tonePeaks[i], powers[i]);
    // Use energy in the modem bands. Low-frequency speech may dominate total
    // microphone RMS while the data tones are still perfectly distinguishable.
    const detected = powers[best] > 0.001 && powers[best] > runnerUp * 1.9 ? best : -1;
    if (++this.windows % 10 === 0) this.onLevel(rms, this.symbols !== null, {
      ...this.stats, sampleRate: this.sampleRate, frequency: detected < 0 ? 0 : [...TONES, SYNC][detected],
      amplitude: powers[best], symbols: this.symbols?.length ?? 0,
    });
    if (detected === this.last) this.run++; else { this.last = detected; this.run = 1; }
    if (detected === 4) this.stats.syncRun = Math.max(this.stats.syncRun, this.run);
    if (detected === 4 && this.run === 7) {
      this.stats.syncs++; this.symbols = []; this.erasures = [];
      this.slotPowers = [0, 0, 0, 0]; this.slotSamples = 0;
      this.firstDataWindow = this.windows - this.run + Math.round((DATA_AT - SYNC_AT) * this.sampleRate / this.windowSize);
    }
    if (this.symbols === null) return;
    const elapsed = (this.windows - this.firstDataWindow) * this.windowSize / this.sampleRate;
    const withinSlot = elapsed - this.symbols.length * SYMBOL_SECONDS;
    if (withinSlot >= 0.02 && withinSlot <= 0.055) {
      for (let i = 0; i < 4; i++) this.slotPowers[i] += powers[i];
      this.slotSamples++;
    }
    if (withinSlot >= DECODE_SYMBOL_AT) {
      const strongest = Math.max(...this.slotPowers), symbol = this.slotPowers.indexOf(strongest);
      const second = Math.max(...this.slotPowers.filter((_, i) => i !== symbol));
      if (!this.slotSamples || strongest / this.slotSamples < 0.001 || strongest < second * 1.5) this.erasures.push(this.symbols.length);
      this.symbols.push(symbol); this.slotPowers = [0, 0, 0, 0]; this.slotSamples = 0;
      const short = this.symbols.length === ACK_BYTES * 4;
      const full = this.symbols.length === FRAME_BYTES * 4;
      const frame = this.erasures.length <= 2 && (short || full) ? this.decodeSymbols() : null;
      if (frame || full || this.erasures.length > 2) {
        this.stats.lastSymbols = this.symbols.length;
        if (frame) {
          this.stats.packets++;
          if (this.erasures.length) this.stats.recovered++;
        } else this.stats.rejected++;
        this.reset();
        if (frame) this.onFrame(frame);
      }
    }
  }
  decodeSymbols() {
    const bytes = new Uint8Array(this.symbols.length / 4);
    this.symbols.forEach((symbol, index) => { bytes[index >> 2] |= symbol << (6 - (index % 4) * 2); });
    const possibilities = 4 ** this.erasures.length;
    let decoded = null;
    for (let candidate = 0; candidate < possibilities; candidate++) {
      this.erasures.forEach((index, erasure) => {
        const shift = 6 - (index % 4) * 2;
        bytes[index >> 2] = (bytes[index >> 2] & ~(3 << shift)) | (((candidate >> (erasure * 2)) & 3) << shift);
      });
      const frame = decodeFrame(bytes);
      if (frame && decoded) return null;
      if (frame) decoded = frame;
    }
    return decoded;
  }
}
