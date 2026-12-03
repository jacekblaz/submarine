import { ToneDecoder } from './protocol.mjs';

class SonarReceiver extends AudioWorkletProcessor {
  constructor() {
    super();
    this.decoder = new ToneDecoder(sampleRate,
      frame => this.port.postMessage({ kind: 'frame', frame }),
      (level, receiving, diagnostics) => this.port.postMessage({ kind: 'level', level, receiving, diagnostics }));
  }
  process(inputs, outputs) {
    const input = inputs[0]?.[0];
    if (input) this.decoder.push(input);
    // Keep the audio graph alive without playing microphone audio through speakers.
    for (const output of outputs) for (const channel of output) channel.fill(0);
    return true;
  }
}
registerProcessor('sonar-receiver', SonarReceiver);
