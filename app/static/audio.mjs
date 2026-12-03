import { synthesizeFrame } from './protocol.mjs';

export function synthesizeSonarCue(kind, rate, volume) {
  const echo = kind === 'sonar-echo';
  const samples = new Float32Array(Math.round(rate * (echo ? 0.34 : 0.15)));
  const cycle = 2 * Math.PI;
  for (let i = 0; i < samples.length; i++) {
    const t = i / rate;
    if (echo) {
      const reflection = Math.max(0, t - 0.061);
      const metallic = (Math.sin(cycle * 821 * t) + 0.52 * Math.sin(cycle * 1009 * t)) * Math.exp(-t * 13);
      const tail = Math.sin(cycle * 687 * reflection) * Math.exp(-reflection * 16) * Math.min(1, reflection * 260);
      samples[i] = (metallic * Math.min(1, t * 280) + 0.52 * tail) * volume * 0.53;
    } else {
      samples[i] = Math.sin(cycle * (490 * t + 405 * t * t)) * Math.exp(-t * 22) * Math.min(1, t * 220) * volume * 0.36;
    }
    samples[i] *= Math.min(1, (samples.length - i) / (rate * 0.018));
  }
  return samples;
}

export class AcousticLink {
  constructor({ onFrame, onLevel, onState, onInput = () => {} }) {
    this.onFrame = onFrame; this.onLevel = onLevel; this.onState = onState;
    this.onInput = onInput;
    this.context = null; this.stream = null; this.volume = 0.45; this.busy = false;
    this.receiving = false;
    this.queue = Promise.resolve(); this.starting = null; this.wakeLock = null;
  }
  get active() { return this.context?.state === 'running' && this.stream?.getAudioTracks().some(track => track.readyState === 'live' && !track.muted); }
  async start() {
    if (this.starting) return this.starting;
    this.starting = this.initialize();
    try { await this.starting; } finally { this.starting = null; }
  }
  async initialize() {
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) throw new Error('The microphone requires HTTPS. On this computer, you can also use localhost.');
    if (this.context && this.stream?.active) {
      await this.context.resume(); await this.keepAwake(); this.onState(this.active ? 'listening' : 'paused'); return;
    }
    if (this.context) await this.context.close();
    const Context = window.AudioContext || window.webkitAudioContext;
    if (!Context || !window.AudioWorkletNode) throw new Error('This browser does not support the audio receiver. Open this page in a current version of Safari, Chrome or Firefox.');
    this.context = new Context();
    // Resume within the user's click, before awaiting the microphone permission.
    await this.context.resume();
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 }, video: false });
      const input = this.stream.getAudioTracks()[0];
      this.onInput(input.label, input.getSettings());
      await this.context.audioWorklet.addModule('/static/receiver-worklet.mjs');
      this.receiver = new AudioWorkletNode(this.context, 'sonar-receiver');
      this.source = this.context.createMediaStreamSource(this.stream);
      this.source.connect(this.receiver); this.receiver.connect(this.context.destination);
      this.receiver.port.onmessage = ({ data }) => {
        if (data.kind === 'frame') this.onFrame(data.frame);
        else {
          this.receiving = data.receiving;
          this.onLevel(data.level, data.receiving, data.diagnostics);
        }
      };
      for (const track of this.stream.getAudioTracks()) {
        track.onended = () => this.onState('paused');
        track.onmute = () => this.onState('paused');
        track.onunmute = () => this.onState(this.active ? 'listening' : 'paused');
      }
      this.context.onstatechange = () => this.onState(this.active ? (this.busy ? 'sending' : 'listening') : 'paused');
      await this.context.resume(); await this.keepAwake();
      this.onState(this.active ? 'listening' : 'paused');
    } catch (error) {
      this.stream?.getTracks().forEach(track => track.stop()); this.stream = null;
      await this.context.close(); this.context = null;
      const message = error.name === 'NotAllowedError' ? 'Allow microphone access in the settings for this site, then try again.' : error.name === 'NotFoundError' ? 'No microphone found. Connect one and try again.' : error.message;
      throw new Error(message);
    }
  }
  async keepAwake() {
    try { if (navigator.wakeLock && document.visibilityState === 'visible' && !this.wakeLock) { this.wakeLock = await navigator.wakeLock.request('screen'); this.wakeLock.addEventListener('release', () => { this.wakeLock = null; }); } } catch { /* Screen lock is optional. */ }
  }
  enqueue(task) {
    const result = this.queue.then(async () => {
      if (!this.active) throw new Error('Listening was interrupted. Click “Resume microphone”.');
      this.busy = true; this.onState('sending');
      try { await task(); } finally { this.busy = false; this.onState(this.active ? 'listening' : 'paused'); }
    });
    this.queue = result.catch(() => {});
    return result;
  }
  send(frame, shouldSend) {
    return this.enqueue(async () => {
      const deadline = performance.now() + 7000;
      // Wait until the current frame and its acoustic tail have passed.
      do {
        await new Promise(resolve => setTimeout(resolve, 250));
        if (shouldSend && !shouldSend()) return false;
        if (!this.active) throw new Error('Listening was interrupted. Click “Resume microphone”.');
        if (performance.now() >= deadline && this.receiving) throw new Error('The audio channel is busy. Wait and repeat the signal.');
      } while (this.receiving);
      const samples = synthesizeFrame(frame, this.context.sampleRate, this.volume);
      await this.play(samples);
      return true;
    });
  }
  play(samples) {
    return new Promise((resolve, reject) => {
      const buffer = this.context.createBuffer(1, samples.length, this.context.sampleRate);
      buffer.copyToChannel(samples, 0);
      const source = this.context.createBufferSource(); source.buffer = buffer; source.connect(this.context.destination);
      let timeout;
      const cleanup = () => { clearTimeout(timeout); source.disconnect(); };
      source.onended = () => { cleanup(); resolve(); };
      timeout = setTimeout(() => { source.stop(); cleanup(); reject(new Error('Playback was interrupted. Resume the microphone and repeat the signal.')); }, buffer.duration * 1000 + 3000);
      source.start();
    });
  }
  explosion() {
    return this.enqueue(async () => {
      const rate = this.context.sampleRate, duration = 0.65;
      const samples = new Float32Array(Math.round(rate * duration));
      let filtered = 0;
      for (let i = 0; i < samples.length; i++) {
        const t = i / rate;
        filtered = filtered * 0.9 + (Math.random() * 2 - 1) * 0.1;
        samples[i] = (filtered * 2.2 + Math.sin(2 * Math.PI * (85 * t - 25 * t * t)) * 0.35) * Math.exp(-t * 7) * Math.min(1, t * 200) * this.volume;
      }
      await this.play(samples);
    });
  }
  async sonarCue(kind) {
    if (this.active && !this.busy) await this.play(synthesizeSonarCue(kind, this.context.sampleRate, this.volume));
  }
}
