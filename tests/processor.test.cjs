// Run with: node --test tests/processor.test.cjs
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { analyseDelay } = require('../measure.js');

const SR = 48000;
let Processor;
const src = fs.readFileSync(path.join(__dirname, '..', 'pt-processor.js'), 'utf8');
class Base { constructor() { this.port = { sent: [], postMessage(m) { this.sent.push(m); } }; } }
new Function('sampleRate', 'AudioWorkletProcessor', 'registerProcessor', src)(SR, Base, (_, c) => { Processor = c; });

function make(params) {
  const p = new Processor();
  p.port.onmessage({ data: { type: 'params', gain: 1, volume: 1, talk: true, gateDb: -50, ...params } });
  return p;
}
function run(p, input) {
  const out = new Float32Array(input.length);
  for (let i = 0; i + 128 <= input.length; i += 128)
    p.process([[input.subarray(i, i + 128)]], [[out.subarray(i, i + 128)]]);
  return out;
}
const tone = (sec, amp, f = 1000) => Float32Array.from({ length: sec * SR }, (_, i) => amp * Math.sin(2 * Math.PI * f * i / SR));
const rms = (a, from = 0, to = a.length) => { let s = 0; for (let i = from; i < to; i++) s += a[i] * a[i]; return Math.sqrt(s / (to - from)); };
const maxAbs = (a) => a.reduce((m, v) => Math.max(m, Math.abs(v)), 0);

test('adds no delay: an impulse comes out on the same sample', () => {
  const p = make({ gateDb: null });
  run(p, new Float32Array(SR / 2 - (SR / 2) % 128));
  const x = new Float32Array(1280); x[300] = 0.5;
  const y = run(p, x);
  let peakAt = 0;
  y.forEach((v, i) => { if (Math.abs(v) > Math.abs(y[peakAt])) peakAt = i; });
  assert.equal(peakAt, 300);
});

test('limiter: output never passes the ceiling, even at maximum settings', () => {
  const y = run(make({ gain: 4, volume: 1.5 }), tone(1, 1));
  assert.ok(maxAbs(y) <= Math.pow(10, -1 / 20) + 1e-6);
  assert.ok(y.every(Number.isFinite));
});

test('gate: does not chop a 200 ms gap between words, and turns down steady quiet noise', () => {
  const p = make();
  const word = tone(0.4, 0.1);
  const quiet = tone(0.2, 0.0005);
  run(p, word);
  run(p, quiet);
  assert.ok(p.gateGain > 0.95, 'still open after a short gap');
  run(p, tone(1.5, 0.0005));
  assert.ok(p.gateGain < 0.15, 'closed after a long pause');
});

test('mute silences fully and fades without a click', () => {
  const p = make();
  run(p, tone(0.5, 0.2));
  p.port.onmessage({ data: { type: 'params', talk: false } });
  const y = run(p, tone(0.2, 0.2));
  assert.equal(maxAbs(y.subarray(SR * 0.01)), 0);
  assert.ok(rms(y, 0, 100) > 0.01, 'fades rather than cutting instantly');
});

for (const ms of [12, 45, 250]) {
  test(`delay test finds a ${ms} ms loop in a noisy room`, () => {
    const p = make();
    p.port.onmessage({ data: { type: 'measure', level: 0.5 } });
    const d = Math.round(ms / 1000 * SR);
    const N = Math.ceil(2.9 * SR / 128) * 128;
    const played = new Float32Array(N);
    let seed = 1;
    const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5;
    // Mic hears the speaker d samples later, 20 dB down. d > 128, so block-wise is exact.
    for (let i = 0; i < N; i += 128) {
      const mic = new Float32Array(128);
      for (let j = 0; j < 128; j++) mic[j] = (i + j >= d ? played[i + j - d] * 0.1 : 0) + rand() * 0.01;
      p.process([[mic]], [[played.subarray(i, i + 128)]]);
    }
    const got = analyseDelay(p.port.sent.find((m) => m.type === 'measured'));
    assert.ok(Math.abs(got - ms) < 1, `got ${got}`);
  });
}

test('delay test reports nothing when the chirps are not heard', () => {
  const p = make();
  p.port.onmessage({ data: { type: 'measure', level: 0.5 } });
  const noise = Float32Array.from({ length: 3 * SR }, () => (Math.random() - 0.5) * 0.05);
  run(p, noise);
  assert.equal(analyseDelay(p.port.sent.find((m) => m.type === 'measured')), null);
});
