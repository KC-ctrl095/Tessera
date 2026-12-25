// One microphone frame about every 40 ms. A busy tab may receive several
// together, but neither the samples nor their times depend on the page.
class MicrophoneFrames extends AudioWorkletProcessor {
  constructor() {
    super();
    this.at = 0;
    this.samples = new Float32Array(Math.round(sampleRate * .04));
  }
  process(inputs) {
    const input = inputs[0][0];
    if (!input) return true;
    for (let i = 0; i < input.length;) {
      const n = Math.min(input.length - i, this.samples.length - this.at);
      this.samples.set(input.subarray(i, i + n), this.at);
      this.at += n;
      i += n;
      if (this.at === this.samples.length) {
        this.port.postMessage({ samples: this.samples, time: (currentFrame + i) / sampleRate });
        this.at = 0;
      }
    }
    return true;
  }
}
registerProcessor('microphone-frames', MicrophoneFrames);
