/*
 * AMPLIFY voice processor. Runs on the browser's real-time audio thread.
 *
 * Every stage works sample by sample with no look-ahead, so it adds no delay:
 *   input gain > low cut > mud cut > presence > soft gate > compressor
 *              > volume > talk/mute ramp > peak limiter
 *
 * It can also measure the true mic-to-speaker delay: it plays short chirps and
 * records the mic on the same sample clock (see 'measure').
 */

const db = (v) => Math.pow(10, v / 20);
const coef = (ms) => Math.exp(-1 / ((ms / 1000) * sampleRate));

// Second-order filter (RBJ cookbook), transposed direct form II.
class Biquad {
  constructor(type, freq, q, gainDb = 0) {
    const w = (2 * Math.PI * freq) / sampleRate;
    const cos = Math.cos(w);
    const alpha = Math.sin(w) / (2 * q);
    const A = Math.pow(10, gainDb / 40);
    let b0, b1, b2, a0, a1, a2;
    if (type === 'highpass') {
      b0 = (1 + cos) / 2; b1 = -(1 + cos); b2 = b0;
      a0 = 1 + alpha; a1 = -2 * cos; a2 = 1 - alpha;
    } else { // peaking
      b0 = 1 + alpha * A; b1 = -2 * cos; b2 = 1 - alpha * A;
      a0 = 1 + alpha / A; a1 = b1; a2 = 1 - alpha / A;
    }
    this.b0 = b0 / a0; this.b1 = b1 / a0; this.b2 = b2 / a0;
    this.a1 = a1 / a0; this.a2 = a2 / a0;
    this.z1 = 0; this.z2 = 0;
  }
  run(x) {
    const y = this.b0 * x + this.z1;
    this.z1 = this.b1 * x - this.a1 * y + this.z2;
    this.z2 = this.b2 * x - this.a2 * y;
    return y;
  }
}

const CEILING = db(-1);      // limiter: output never exceeds this
const GATE_FLOOR = db(-20);  // a closed gate turns down, it does not cut to silence
const COMP_THRESHOLD = -20;  // dB
const COMP_SLOPE = 1 - 1 / 3; // 3:1
const COMP_MAKEUP = db(5);

class PTProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.lowCut = new Biquad('highpass', 90, 0.707);
    this.mudCut = new Biquad('peaking', 300, 1, -2.5);
    this.presence = new Biquad('peaking', 3500, 0.8, 3.5);

    this.gain = this.gainTarget = 1;
    this.volume = this.volumeTarget = 0;
    this.talk = 0;
    this.talkTarget = 0;
    this.smooth = coef(15);
    this.talkStep = 1 / (0.005 * sampleRate); // 5 ms fade, so no clicks

    this.gateOpenAt = db(-50);
    this.gateEnabled = true;
    this.gateOpen = false;
    this.gateGain = GATE_FLOOR;
    this.gateEnv = 0;
    this.gateHold = 0;
    this.gateHoldLen = Math.round(0.3 * sampleRate); // rides over gaps between words
    this.gateEnvRelease = coef(20);
    this.gateAttack = coef(1);
    this.gateRelease = coef(120);

    this.compEnv = 0;
    this.compAttack = coef(5);
    this.compRelease = coef(120);

    this.limGain = 1;
    this.limRelease = coef(80);

    this.test = null;
    this.alive = true;
    this.port.onmessage = (e) => this.onMessage(e.data);
  }

  onMessage(m) {
    if (m.type === 'params') {
      if (m.gain !== undefined) this.gainTarget = m.gain;
      if (m.volume !== undefined) this.volumeTarget = m.volume;
      if (m.talk !== undefined) this.talkTarget = m.talk ? 1 : 0;
      if (m.gateDb !== undefined) {
        this.gateEnabled = m.gateDb !== null;
        if (this.gateEnabled) this.gateOpenAt = db(m.gateDb);
      }
    } else if (m.type === 'measure') {
      this.startTest(m.level);
    } else if (m.type === 'stop') {
      this.alive = false;
    }
  }

  startTest(level) {
    if (this.test) return;
    const chirpLen = Math.round(0.02 * sampleRate);
    const chirp = new Float32Array(chirpLen);
    for (let i = 0; i < chirpLen; i++) {
      const t = i / sampleRate;
      const phase = 2 * Math.PI * (1000 * t + (4000 / 0.02) * t * t / 2); // 1 to 5 kHz
      chirp[i] = level * Math.sin(phase) * Math.sin((Math.PI * i) / chirpLen);
    }
    const lead = Math.round(0.4 * sampleRate);
    const gap = Math.round(0.8 * sampleRate);
    const starts = [lead, lead + gap, lead + 2 * gap];
    this.test = { pos: 0, chirp, starts, rec: new Float32Array(lead + 3 * gap) };
  }

  runTest(input, out) {
    const t = this.test;
    for (let i = 0; i < out.length; i++) {
      out[i] = 0;
      if (t.pos >= t.rec.length) continue;
      t.rec[t.pos] = input ? input[i] : 0;
      for (let k = 0; k < t.starts.length; k++) {
        const c = t.pos - t.starts[k];
        if (c >= 0 && c < t.chirp.length) out[i] = t.chirp[c];
      }
      t.pos++;
    }
    if (t.pos >= t.rec.length) {
      this.port.postMessage(
        { type: 'measured', rec: t.rec, chirp: t.chirp, starts: t.starts, sampleRate },
        [t.rec.buffer, t.chirp.buffer]);
      this.test = null;
      this.talk = 0; // fade back in
    }
  }

  process(inputs, outputs) {
    const input = inputs[0][0];
    const out = outputs[0][0];
    if (this.test) { this.runTest(input, out); return this.alive; }

    for (let i = 0; i < out.length; i++) {
      this.gain += (this.gainTarget - this.gain) * (1 - this.smooth);
      this.volume += (this.volumeTarget - this.volume) * (1 - this.smooth);

      let x = (input ? input[i] : 0) * this.gain;
      x = this.presence.run(this.mudCut.run(this.lowCut.run(x)));

      // Soft gate: opens in about 1 ms, holds 300 ms, then eases down.
      const mag = Math.abs(x);
      this.gateEnv = mag > this.gateEnv ? mag : this.gateEnv * this.gateEnvRelease;
      if (this.gateEnv >= this.gateOpenAt) {
        this.gateOpen = true;
        this.gateHold = this.gateHoldLen;
      } else if (this.gateEnv >= this.gateOpenAt * 0.5) {
        if (this.gateOpen) this.gateHold = this.gateHoldLen; // hysteresis: closes 6 dB lower
      } else if (this.gateHold > 0) {
        this.gateHold--;
      } else {
        this.gateOpen = false;
      }
      const gateTarget = !this.gateEnabled || this.gateOpen ? 1 : GATE_FLOOR;
      const gc = gateTarget > this.gateGain ? this.gateAttack : this.gateRelease;
      this.gateGain = gateTarget + (this.gateGain - gateTarget) * gc;
      x *= this.gateGain;

      // Gentle compressor: evens out quiet and loud speech.
      const level = Math.abs(x);
      const cc = level > this.compEnv ? this.compAttack : this.compRelease;
      this.compEnv = level + (this.compEnv - level) * cc;
      const over = 20 * Math.log10(this.compEnv + 1e-9) - COMP_THRESHOLD;
      if (over > 0) x *= db(-over * COMP_SLOPE);
      x *= COMP_MAKEUP * this.volume;

      // Talk / mute
      if (this.talk < this.talkTarget) this.talk = Math.min(this.talkTarget, this.talk + this.talkStep);
      else if (this.talk > this.talkTarget) this.talk = Math.max(this.talkTarget, this.talk - this.talkStep);
      x *= this.talk;

      // Limiter: instant attack, so peaks and feedback cannot run away.
      this.limGain = 1 + (this.limGain - 1) * this.limRelease;
      const peak = Math.abs(x);
      if (peak * this.limGain > CEILING) this.limGain = CEILING / peak;
      out[i] = x * this.limGain;
    }
    return this.alive;
  }
}

registerProcessor('pt-processor', PTProcessor);
