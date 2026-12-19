// KERNEL
const OS = 4;
const TAPS = 97;
const LATENCY = 24;
const FC = 0.9 / (2 * OS);

function designLowpass(taps, fc) {
  const h = new Float32Array(taps);
  const mid = (taps - 1) / 2;
  let sum = 0;
  for (let i = 0; i < taps; i++) {
    const n = i - mid;
    const w = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (taps - 1)));
    const sinc = n === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * n) / (Math.PI * n);
    h[i] = sinc * w;
    sum += h[i];
  }
  for (let i = 0; i < taps; i++) h[i] /= sum;
  return h;
}

const H = designLowpass(TAPS, FC);

function shapeSample(kind, x, drive) {
  if (kind === "off") return x;
  const g = x * drive;
  if (kind === "hard") return Math.max(-1, Math.min(1, g));
  if (kind === "tanh") return Math.tanh(g);
  if (kind === "diode") {
    const s = Math.sign(g);
    return s * (1 - Math.exp(-Math.abs(g)));
  }
  let z = g;
  for (let n = 0; n < 12; n++) {
    if (z > 1) z = 2 - z;
    else if (z < -1) z = -2 - z;
    else break;
  }
  if (z > 1) return 1;
  if (z < -1) return -1;
  return z;
}

function filterDb(cycles) {
  let re = 0;
  let im = 0;
  for (let i = 0; i < H.length; i++) {
    const w = -2 * Math.PI * cycles * i;
    re += H[i] * Math.cos(w);
    im += H[i] * Math.sin(w);
  }
  return 20 * Math.log10(Math.max(Math.hypot(re, im), 1e-12));
}

function makeClipStep() {
  const up = new Float32Array(TAPS);
  const down = new Float32Array(TAPS);
  let upPos = 0;
  let downPos = 0;
  const dry = new Float32Array(LATENCY);
  let dryPos = 0;
  function dotPush(hist, pos, x) {
    hist[pos] = x;
    let acc = 0;
    let j = pos;
    for (let i = TAPS - 1; i >= 0; i--) {
      acc += hist[j] * H[i];
      j = j === 0 ? TAPS - 1 : j - 1;
    }
    return { acc: acc, pos: (pos + 1) % TAPS };
  }
  return function step(x, kind, drive, mix, trim) {
    if (kind === "off") return x;
    let wet = 0;
    for (let k = 0; k < OS; k++) {
      const stuffed = k === 0 ? x * OS : 0;
      const a = dotPush(up, upPos, stuffed);
      upPos = a.pos;
      const shaped = shapeSample(kind, a.acc, drive) * trim;
      const b = dotPush(down, downPos, shaped);
      downPos = b.pos;
      if (k === 0) wet = b.acc;
    }
    const delayed = dry[dryPos];
    dry[dryPos] = x;
    dryPos = (dryPos + 1) % LATENCY;
    return delayed * (1 - mix) + wet * mix;
  };
}
// END KERNEL

class KdspClipper extends AudioWorkletProcessor {
  constructor() {
    super();
    this.kind = "tanh";
    this.drive = 6;
    this.mix = 1;
    this.trim = 0.8;
    this.step = makeClipStep();
    this.port.onmessage = (event) => {
      const data = event.data || {};
      if (typeof data.kind === "string") {
        const next = data.kind;
        if (next === "off" || this.kind === "off") this.step = makeClipStep();
        this.kind = next;
      }
      if (typeof data.drive === "number") this.drive = data.drive;
      if (typeof data.mix === "number") this.mix = data.mix;
      if (typeof data.trim === "number") this.trim = data.trim;
    };
  }

  process(inputs, outputs) {
    const input = inputs[0];
    const output = outputs[0];
    if (!input || !input[0] || !output || !output[0]) return true;
    const src = input[0];
    const dst0 = output[0];
    const n = Math.min(src.length, dst0.length);
    for (let i = 0; i < n; i++) {
      dst0[i] = this.step(src[i], this.kind, this.drive, this.mix, this.trim);
    }
    for (let c = 1; c < output.length; c++) {
      const dst = output[c];
      if (!dst) continue;
      dst.set(dst0.subarray(0, Math.min(dst.length, n)));
    }
    return true;
  }
}

class KdspAbs extends AudioWorkletProcessor {
  process(inputs, outputs) {
    const input = inputs[0];
    const output = outputs[0];
    if (!input || !input[0] || !output || !output[0]) return true;
    const src0 = input[0];
    for (let c = 0; c < output.length; c++) {
      const src = input[c] || src0;
      const dst = output[c];
      if (!dst) continue;
      const n = Math.min(src.length, dst.length);
      for (let i = 0; i < n; i++) dst[i] = Math.abs(src[i]);
    }
    return true;
  }
}

class KdspGate extends AudioWorkletProcessor {
  constructor() {
    super();
    this.env = 1;
    this.threshold = 0.01;
    this.release = 0.05;
    this.attack = 0.002;
    this.port.onmessage = (event) => {
      const data = event.data || {};
      if (typeof data.thresholdLin === "number") this.threshold = data.thresholdLin;
      if (typeof data.releaseSec === "number") this.release = data.releaseSec;
      if (typeof data.attackSec === "number") this.attack = data.attackSec;
    };
  }

  process(inputs, outputs) {
    const input = inputs[0];
    const output = outputs[0];
    if (!input || !input[0] || !output || !output[0]) return true;
    const src0 = input[0];
    const n = src0.length;
    const envs = new Float32Array(n);
    const attackA = 1 - Math.exp(-1 / Math.max(0.0001, this.attack) / sampleRate);
    const releaseA = 1 - Math.exp(-1 / Math.max(0.001, this.release) / sampleRate);
    for (let i = 0; i < n; i++) {
      const open = Math.abs(src0[i]) >= this.threshold;
      const target = open ? 1 : 0;
      const a = open ? attackA : releaseA;
      this.env += (target - this.env) * a;
      envs[i] = this.env;
    }
    for (let c = 0; c < output.length; c++) {
      const src = input[c] || src0;
      const dst = output[c];
      if (!dst) continue;
      for (let i = 0; i < dst.length; i++) dst[i] = src[i] * envs[i];
    }
    return true;
  }
}

registerProcessor("kdsp-clipper", KdspClipper);
registerProcessor("kdsp-abs", KdspAbs);
registerProcessor("kdsp-gate", KdspGate);
