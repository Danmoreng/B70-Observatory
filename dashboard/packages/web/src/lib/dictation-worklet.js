/* global AudioWorkletProcessor, registerProcessor, sampleRate */

class DictationWorklet extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / 16_000;
    this.remaining = this.ratio;
    this.sum = 0;
    this.packet = new DataView(new ArrayBuffer(16_000));
    this.offset = 0;
  }

  process(inputs) {
    const channel = inputs[0]?.[0];
    if (!channel) return true;
    // Average source samples over each destination sample's time span.
    // This also handles browser sample rates that aren't a multiple of 16 kHz.
    for (const sample of channel) {
      let weight = 1;
      while (weight >= this.remaining) {
        weight -= this.remaining;
        this.sum += sample * this.remaining;
        const pcm = Math.max(-1, Math.min(1, this.sum / this.ratio)) * 32767;
        this.packet.setInt16(this.offset, pcm, true);
        this.offset += 2;
        if (this.offset === this.packet.byteLength) {
          this.port.postMessage(this.packet.buffer, [this.packet.buffer]);
          this.packet = new DataView(new ArrayBuffer(16_000));
          this.offset = 0;
        }
        this.remaining = this.ratio;
        this.sum = 0;
      }
      this.remaining -= weight;
      this.sum += sample * weight;
    }
    return true;
  }
}

registerProcessor('observatory-dictation', DictationWorklet);
