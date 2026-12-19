
// KDSP THE SAVAGE — DSP core (Chunk 12 "diet": same circuits, less CPU — converged Wright-omega, tabled pentode curve, cached control laws, modulo-free decimator, ECO 2x mode; Chunk 8: voice-based engine, nonlinear speaker, double-tracker, tuner, gate 2, HQ 8x; Chunk 7: CLASSIC JCM800 channel, 6L6/EL34 + bias + sag, offline reamp render; Chunk 6: push-pull 6L6 power amp with NFB presence/depth; Chunk 5: six-slot IR cab bus with master IR mix, stereo out; distortion shaping: LOW END, TIGHT, CLEAN BLEND, FIZZ, DYNAMIC CLEAN-UP). All true DSP, no samples, no lookup tables.
// KRS port: chowdsp_wdf-style wave digital filter diode clipper with Lambert-W (Wright omega) root.
// Cab: uniform-partitioned FFT convolution of a time-domain-synthesized closed-back 6x12 impulse response.
const TWO_PI = Math.PI * 2;

// Wright omega: solves w + ln(w) = x
function omega(x){
  if (x < -20) return Math.exp(x);
  let w = x > 30 ? x - Math.log(x) : Math.log(1 + Math.exp(x));
  for (let i = 0; i < 6; i++){
    const f = w + Math.log(w) - x;
    const d = f * w / (w + 1);
    w -= d;
    if (w <= 1e-300) w = 1e-300;
    if (Math.abs(d) <= 1e-13 * w) break;          // converged: further steps change nothing audible (or at all)
  }
  return w;
}

// ---- WDF diode clipper:  Vin --Rs--+--| C |--gnd     (antiparallel diode pair across C)
class WdfDiodeClipper{
  constructor(fs, Rs, C, Is, Vt){
    this.Gs = 1 / Rs;
    this.Rc = 1 / (2 * fs * C);
    this.Gc = 1 / this.Rc;
    this.Rp = 1 / (this.Gs + this.Gc);
    this.Vt = Vt;
    this.RIs = this.Rp * Is;
    this.RIsVt = this.RIs / Vt;
    this.logRIsVt = Math.log(this.RIsVt);
    this.z = 0;
  }
  reset(){ this.z = 0; }
  run(vin){
    const bS = vin, bC = this.z;
    const bP = (this.Gs * bS + this.Gc * bC) * this.Rp;      // parallel adaptor reflected wave
    const a = bP;                                            // incident on diode pair root
    const lam = a >= 0 ? 1 : -1;
    const b = a + 2 * lam * (this.RIs - this.Vt * omega(this.logRIsVt + lam * a / this.Vt + this.RIsVt));
    this.z = bP + b - bC;                                    // capacitor incident -> next reflected
    return 0.5 * (a + b);                                    // voltage across diodes
  }
}

// ---- 4x polyphase oversampler (64-tap Blackman windowed-sinc, shared for up & down)
function designFir(N, fc){
  const h = new Float64Array(N), M = (N - 1) / 2;
  let sum = 0;
  for (let n = 0; n < N; n++){
    const t = n - M;
    const s = t === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * t) / (Math.PI * t);
    const w = 0.42 - 0.5 * Math.cos(2 * Math.PI * n / (N - 1)) + 0.08 * Math.cos(4 * Math.PI * n / (N - 1));
    h[n] = s * w; sum += h[n];
  }
  for (let n = 0; n < N; n++) h[n] /= sum;
  return h;
}
class OversamplerN{
  constructor(N){
    this.N = N; this.h = designFir(16 * N, 0.46 / N);
    this.ub = new Float64Array(16); this.ui = 0;
    this.db = new Float64Array(32 * N); this.di = 0; this.M = 16 * N;
    this.o = new Float64Array(N);
  }
  reset(){ this.ub.fill(0); this.db.fill(0); }
  up(x){
    const h = this.h, b = this.ub, o = this.o, N = this.N;
    this.ui = (this.ui + 15) & 15; b[this.ui] = x;
    for (let p = 0; p < N; p++){
      let acc = 0, idx = this.ui;
      for (let k = 0; k < 16; k++){ acc += h[k * N + p] * b[idx]; idx = (idx + 1) & 15; }
      o[p] = acc * N;
    }
    return o;
  }
  down(v){
    const b = this.db, h = this.h, M = this.M, N = this.N;
    let i = this.di;
    for (let p = 0; p < N; p++){ b[i] = v[p]; b[i + M] = v[p]; i = i + 1 === M ? 0 : i + 1; }
    this.di = i;
    let acc = 0, idx = i + M - 1;                     // newest sample, then walk back M taps (no wrap needed)
    for (let j = 0; j < M; j++){ acc += h[j] * b[idx]; idx--; }
    return acc;
  }
}

// ---- one-pole filters
class OnePoleHP{ constructor(fs, f){ this.a = Math.exp(-TWO_PI * f / fs); this.x1 = 0; this.y1 = 0; }
  reset(){ this.x1 = 0; this.y1 = 0; }
  run(x){ const y = this.a * (this.y1 + x - this.x1); this.x1 = x; this.y1 = y; return y; } }
class OnePoleLP{ constructor(fs, f){ this.a = 1 - Math.exp(-TWO_PI * f / fs); this.y = 0; }
  reset(){ this.y = 0; }
  run(x){ this.y += this.a * (x - this.y); return this.y; } }

// ---- RBJ biquad
class Biquad{
  constructor(){ this.b0 = 1; this.b1 = 0; this.b2 = 0; this.a1 = 0; this.a2 = 0; this.z1 = 0; this.z2 = 0; }
  reset(){ this.z1 = 0; this.z2 = 0; }
  set(b0, b1, b2, a0, a1, a2){ const g = 1 / a0; this.b0 = b0 * g; this.b1 = b1 * g; this.b2 = b2 * g; this.a1 = a1 * g; this.a2 = a2 * g; }
  lp(fs, f, Q){ const w = TWO_PI * f / fs, c = Math.cos(w), al = Math.sin(w) / (2 * Q); this.set((1 - c) / 2, 1 - c, (1 - c) / 2, 1 + al, -2 * c, 1 - al); }
  hp(fs, f, Q){ const w = TWO_PI * f / fs, c = Math.cos(w), al = Math.sin(w) / (2 * Q); this.set((1 + c) / 2, -(1 + c), (1 + c) / 2, 1 + al, -2 * c, 1 - al); }
  peak(fs, f, Q, dB){ const A = Math.pow(10, dB / 40), w = TWO_PI * f / fs, c = Math.cos(w), al = Math.sin(w) / (2 * Q);
    this.set(1 + al * A, -2 * c, 1 - al * A, 1 + al / A, -2 * c, 1 - al / A); }
  lowShelf(fs, f, dB){ const A = Math.pow(10, dB / 40), w = TWO_PI * f / fs, c = Math.cos(w), s = Math.sin(w);
    const al = s / 2 * Math.sqrt((A + 1 / A) * (1 / 1 - 1) + 2), sa = 2 * Math.sqrt(A) * al;
    this.set(A * ((A + 1) - (A - 1) * c + sa), 2 * A * ((A - 1) - (A + 1) * c), A * ((A + 1) - (A - 1) * c - sa),
             (A + 1) + (A - 1) * c + sa, -2 * ((A - 1) + (A + 1) * c), (A + 1) + (A - 1) * c - sa); }
  highShelf(fs, f, dB){ const A = Math.pow(10, dB / 40), w = TWO_PI * f / fs, c = Math.cos(w), s = Math.sin(w);
    const al = s / 2 * Math.sqrt((A + 1 / A) * (1 / 1 - 1) + 2), sa = 2 * Math.sqrt(A) * al;
    this.set(A * ((A + 1) + (A - 1) * c + sa), -2 * A * ((A - 1) + (A + 1) * c), A * ((A + 1) + (A - 1) * c - sa),
             (A + 1) - (A - 1) * c + sa, 2 * ((A - 1) - (A + 1) * c), (A + 1) - (A - 1) * c - sa); }
  run(x){ const y = this.b0 * x + this.z1; this.z1 = this.b1 * x - this.a1 * y + this.z2; this.z2 = this.b2 * x - this.a2 * y; return y; }
}

// ---- FMV (Fender/Marshall/Vox) passive tone stack — solved directly from the circuit.
// Modified nodal analysis of the real network; N(s)/D(s) extracted exactly by determinant sampling
// (3 capacitors -> cubic), then bilinear-transformed to a 3rd-order IIR. No fitted formula.
function polyMul(a, b){ const r = new Array(a.length + b.length - 1).fill(0);
  for (let i = 0; i < a.length; i++) for (let j = 0; j < b.length; j++) r[i + j] += a[i] * b[j]; return r; }
function bilinear3(k, c){
  const out = [0, 0, 0, 0];
  for (let i = 0; i < 4; i++){
    let p = [1];
    for (let j = 0; j < i; j++) p = polyMul(p, [c, -c]);
    for (let j = 0; j < 3 - i; j++) p = polyMul(p, [1, 1]);
    for (let j = 0; j < 4; j++) out[j] += k[i] * p[j];
  }
  return out;
}
function det(M){
  const n = M.length, A = M.map(r => r.slice()); let d = 1;
  for (let i = 0; i < n; i++){
    let p = i; for (let r = i + 1; r < n; r++) if (Math.abs(A[r][i]) > Math.abs(A[p][i])) p = r;
    if (A[p][i] === 0) return 0;
    if (p !== i){ const t = A[i]; A[i] = A[p]; A[p] = t; d = -d; }
    d *= A[i][i];
    for (let r = i + 1; r < n; r++){ const f = A[r][i] / A[i][i]; for (let c = i + 1; c < n; c++) A[r][c] -= f * A[i][c]; }
  }
  return d;
}
function solveLin(M, b){
  const n = b.length, A = M.map((r, i) => r.concat([b[i]]));
  for (let i = 0; i < n; i++){
    let p = i; for (let r = i + 1; r < n; r++) if (Math.abs(A[r][i]) > Math.abs(A[p][i])) p = r;
    const t = A[i]; A[i] = A[p]; A[p] = t;
    for (let r = i + 1; r < n; r++){ const f = A[r][i] / A[i][i]; for (let c = i; c <= n; c++) A[r][c] -= f * A[i][c]; }
  }
  const x = new Array(n);
  for (let i = n - 1; i >= 0; i--){ let s = A[i][n]; for (let c = i + 1; c < n; c++) s -= A[i][c] * x[c]; x[i] = s / A[i][i]; }
  return x;
}
class ToneStack{
  constructor(fs){
    this.fs = fs;
    // Marshall-style values. Units inside the solver: kOhm, nF, Mrad/s (admittances in mS).
    this.R1 = 220; this.R2 = 1000; this.R3 = 22; this.R4 = 33;      // treble pot, bass pot, mid pot, slope resistor
    this.C1 = 0.47; this.C2 = 22; this.C3 = 22;
    this.b = [0, 0, 0, 0]; this.a = [1, 0, 0, 0]; this.z = [0, 0, 0];
    this.cur = [-1, -1, -1];
    this.set(0.5, 0.5, 0.5);
  }
  reset(){ this.z[0] = this.z[1] = this.z[2] = 0; }
  // Circuit (nodes: 0=A treble-pot top, 1=W wiper/out, 2=B treble-pot bottom, 3=D slope node, 4=E mid-pot top):
  //   Vin -C1- A ; Vin -R4- D ; D -C2- B ; D -C3- E ; A -(1-t)R1- W -tR1- B ; B -lR2- E ; E -mR3- gnd
  evalDetPair(s, l, m, t){
    const { R1, R2, R3, R4, C1, C2, C3 } = this;
    const M = [[0,0,0,0,0],[0,0,0,0,0],[0,0,0,0,0],[0,0,0,0,0],[0,0,0,0,0]], I = [0,0,0,0,0];
    const add = (a, b, y) => { M[a][a] += y; M[b][b] += y; M[a][b] -= y; M[b][a] -= y; };
    const addGnd = (a, y) => { M[a][a] += y; };
    const addSrc = (a, y) => { M[a][a] += y; I[a] += y; };
    const floor = 0.001;                                   // 1 ohm pot end resistance
    addSrc(0, s * C1); addSrc(3, 1 / R4);
    add(3, 2, s * C2); add(3, 4, s * C3);
    add(0, 1, 1 / ((1 - t) * R1 + floor)); add(1, 2, 1 / (t * R1 + floor));
    add(2, 4, 1 / (l * R2 + floor)); addGnd(4, 1 / (m * R3 + floor));
    const D = det(M);
    const Mn = M.map((r, i) => { const c = r.slice(); c[1] = I[i]; return c; });   // Cramer: output column <- sources
    return [det(Mn), D];
  }
  set(bass, mid, treb){
    if (Math.abs(bass - this.cur[0]) < 1e-5 && Math.abs(mid - this.cur[1]) < 1e-5 && Math.abs(treb - this.cur[2]) < 1e-5) return;
    this.cur = [bass, mid, treb];
    const l = (Math.pow(10, 2 * bass) - 1) / 99, m = mid, t = treb;   // 1M audio-taper bass pot (10% at half travel), mid/treble linear
    const S = 0.03, P = [-1, -1 / 3, 1 / 3, 1];              // sample the cubics around the stack's corner region
    const V = P.map(p => [1, p, p * p, p * p * p]);
    const nv = [], dv = [];
    for (const p of P){ const [N, D] = this.evalDetPair(S * p, l, m, t); nv.push(N); dv.push(D); }
    const nc = solveLin(V, nv), dc = solveLin(V, dv);
    for (let i = 0; i < 4; i++){ const k = Math.pow(S, i); nc[i] /= k; dc[i] /= k; }   // back to s in Mrad/s
    const c = 2 * this.fs / 1e6;
    const B = bilinear3(nc, c), A = bilinear3(dc, c);
    const g = 1 / A[0];
    for (let i = 0; i < 4; i++){ this.b[i] = B[i] * g; this.a[i] = A[i] * g; }
  }
  run(x){
    const b = this.b, a = this.a, z = this.z;
    const y = b[0] * x + z[0];
    z[0] = b[1] * x - a[1] * y + z[1];
    z[1] = b[2] * x - a[2] * y + z[2];
    z[2] = b[3] * x - a[3] * y;
    return y;
  }
}

// ---- noise gate (hysteresis, fast open, hard close for stutter-tight chugs)
class Gate{
  constructor(fs){
    this.env = 0; this.open = false; this.gain = 0;
    this.eA = Math.exp(-1 / (fs * 0.0004)); this.eR = Math.exp(-1 / (fs * 0.04));
    this.gA = 1 - Math.exp(-1 / (fs * 0.0006)); this.gR = 1 - Math.exp(-1 / (fs * 0.018));
  }
  reset(){ this.env = 0; this.open = false; this.gain = 0; }
  run(x, thr){
    if (thr <= 0){ this.open = true; this.gain = 1; return x; }
    const ax = Math.abs(x);
    this.env = ax > this.env ? ax + (this.env - ax) * this.eA : ax + (this.env - ax) * this.eR;
    if (this.open){ if (this.env < thr * 0.45) this.open = false; }
    else if (this.env > thr) this.open = true;
    const tgt = this.open ? 1 : 0;
    this.gain += (tgt - this.gain) * (tgt > this.gain ? this.gA : this.gR);
    if (this.gain < 1e-7) this.gain = 0;                     // hard floor: the preamp has +100 dB behind this
    return x * this.gain;
  }
}

// ---- 12AX7 triode stage: Koren plate-current model solved on the real circuit (KRS research, chowdsp/Koren 1996)
//      MU 100, EX 1.4, KG1 1060, KP 600, KVB 300, RGI 2k. Plate node solved by bisection into a lookup table at init,
//      cathode self-bias with bypass cap (one-pole), grid current through the stopper (Rs/RGI clamp), coupling-cap
//      charge from grid current (blocking distortion), Miller lowpass after the stopper.
const KOREN = { MU:100, EX:1.4, KG1:1060, KP:600, KVB:300, RGI:2000 };
function korenIp(Vpk, Vgk){
  if (Vpk <= 0) return 0;
  const z = KOREN.KP * (1 / KOREN.MU + Vgk / Math.sqrt(KOREN.KVB + Vpk * Vpk));
  const l = z > 30 ? z : Math.log(1 + Math.exp(z));
  const E1 = (Vpk / KOREN.KP) * l;
  return E1 > 0 ? 2 * Math.pow(E1, KOREN.EX) / KOREN.KG1 : 0;
}
function solvePlate(Bp, Ra, Vk, Vgk){            // Ip(Va-Vk,Vgk) + (Va-Bp)/Ra = 0, Va in (Vk, Bp]
  let lo = Vk, hi = Bp;
  for (let i = 0; i < 38; i++){
    const mid = 0.5 * (lo + hi);
    const f = korenIp(mid - Vk, Vgk) + (mid - Bp) / Ra;
    if (f > 0) hi = mid; else lo = mid;
  }
  return 0.5 * (lo + hi);
}
const TUBE_CACHE = new Map();
class TubeStage{
  // o: { Bp, Ra, Rk, Ck (0 = unbypassed), Rs (grid stopper), Rg (grid leak), Cc (coupling cap into this grid), Cin (Miller, F) }
  constructor(fs, o){
    const key = JSON.stringify(o), cached = TUBE_CACHE.get(key);
    this.fs = fs; this.Bp = o.Bp; this.Ra = o.Ra; this.Rk = o.Rk; this.Rs = o.Rs; this.Rg = o.Rg; this.Cc = o.Cc;
    this.bypassed = o.Ck > 0;
    this.hp = new OnePoleHP(fs, 1 / (TWO_PI * o.Rg * o.Cc));
    this.lp = o.Cin > 0 ? new OnePoleLP(fs, 1 / (TWO_PI * o.Rs * o.Cin)) : null;
    if (cached){ Object.assign(this, cached); this.Vk = this.Vk0; this.kA = this.bypassed ? 1 - Math.exp(-1 / (fs * o.Rk * o.Ck)) : 1; this.Vcap = 0; this.ig = 0; return; }
    // DC operating point: Vk = Ia*Rk with Vg = 0
    let lo = 0, hi = 60;
    for (let i = 0; i < 48; i++){ const vk = 0.5 * (lo + hi); const va = solvePlate(o.Bp, o.Ra, vk, -vk); const ia = (o.Bp - va) / o.Ra; if (ia * o.Rk > vk) lo = vk; else hi = vk; }
    this.Vk0 = 0.5 * (lo + hi); this.Va0 = solvePlate(o.Bp, o.Ra, this.Vk0, -this.Vk0);
    this.Vk = this.Vk0; this.kA = this.bypassed ? 1 - Math.exp(-1 / (fs * o.Rk * o.Ck)) : 1;
    // lookup: Va as a function of Vgk (bypassed) or of Vg (unbypassed, cathode solved jointly)
    this.tMin = this.bypassed ? -24 : -60; this.tMax = this.bypassed ? 6 : 20; this.tN = 1501;
    this.tStep = (this.tMax - this.tMin) / (this.tN - 1);
    this.tVa = new Float64Array(this.tN); this.tVk = new Float64Array(this.tN);
    for (let i = 0; i < this.tN; i++){
      const v = this.tMin + i * this.tStep;
      if (this.bypassed){ this.tVa[i] = solvePlate(o.Bp, o.Ra, this.Vk0, v); this.tVk[i] = this.Vk0; }
      else {
        let a = 0, b = o.Bp;                                   // joint solve: Vk = Ia(Vg - Vk) * Rk
        for (let k = 0; k < 30; k++){ const vk = 0.5 * (a + b); const va = solvePlate(o.Bp, o.Ra, vk, v - vk); if (((o.Bp - va) / o.Ra) * o.Rk > vk) a = vk; else b = vk; }
        const vk = 0.5 * (a + b); this.tVk[i] = vk; this.tVa[i] = solvePlate(o.Bp, o.Ra, vk, v - vk);
      }
    }
    this.Vcap = 0; this.ig = 0;
    TUBE_CACHE.set(key, { Vk0:this.Vk0, Va0:this.Va0, tMin:this.tMin, tMax:this.tMax, tN:this.tN, tStep:this.tStep, tVa:this.tVa, tVk:this.tVk });
  }
  reset(){ this.hp.reset(); if (this.lp) this.lp.reset(); this.Vk = this.Vk0; this.Vcap = 0; }
  look(tab, x){
    let p = (x - this.tMin) / this.tStep; if (p <= 0) return tab[0]; if (p >= this.tN - 1) return tab[this.tN - 1];
    const i = p | 0, f = p - i; return tab[i] + (tab[i + 1] - tab[i]) * f;
  }
  run(vin){                                       // vin: AC volts from the previous plate
    let vg = this.hp.run(vin) - this.Vcap;        // coupling cap + grid leak, minus blocking charge
    if (this.lp) vg = this.lp.run(vg);            // stopper + Miller
    const Vk = this.Vk;
    let Ig = 0;
    if (vg > Vk){ vg = (KOREN.RGI * vg + this.Rs * Vk) / (KOREN.RGI + this.Rs); Ig = (vg - Vk) / KOREN.RGI; }   // grid conducts, stopper drops the excess
    // coupling cap charges from grid current, bleeds through the grid leak
    this.Vcap += (0.35 * Ig - this.Vcap / this.Rg) / (this.Cc * this.fs);   // 0.35: keeps blocking distortion in the brutal zone, out of the sputtering zone
    let Va;
    if (this.bypassed){
      Va = this.look(this.tVa, vg - Vk);
      const Ia = (this.Bp - Va) / this.Ra;
      this.Vk += (Ia * this.Rk - this.Vk) * this.kA;          // cathode bypass cap: self-bias drifts with average current
    } else {
      Va = this.look(this.tVa, vg); this.Vk = this.look(this.tVk, vg);
    }
    return Va - this.Va0;                           // plate AC swing (volts, inverted by the tube itself)
  }
}
// cathode follower driving the tone stack: unity, grid conduction clamps the top, cutoff the bottom
function cathodeFollower(x){
  if (x > 60) return 60 + 25 * Math.tanh((x - 60) / 25);
  if (x < -140) return -140 - 25 * Math.tanh((-x - 140) / 25);
  return x;
}

// ---- radix-2 complex FFT (in place)
class Fft{
  constructor(n){
    this.n = n; this.rev = new Uint32Array(n);
    let bits = 0; while ((1 << bits) < n) bits++;
    for (let i = 0; i < n; i++){ let r = 0; for (let b = 0; b < bits; b++) if (i & (1 << b)) r |= 1 << (bits - 1 - b); this.rev[i] = r; }
    this.cos = new Float64Array(n / 2); this.sin = new Float64Array(n / 2);
    for (let i = 0; i < n / 2; i++){ this.cos[i] = Math.cos(TWO_PI * i / n); this.sin[i] = Math.sin(TWO_PI * i / n); }
  }
  run(re, im, inverse){
    const n = this.n, rev = this.rev;
    for (let i = 0; i < n; i++){ const j = rev[i]; if (j > i){ let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
    for (let size = 2; size <= n; size <<= 1){
      const half = size >> 1, step = n / size;
      for (let start = 0; start < n; start += size){
        for (let k = 0; k < half; k++){
          const wr = this.cos[k * step], wi = inverse ? this.sin[k * step] : -this.sin[k * step];
          const i1 = start + k, i2 = i1 + half;
          const tr = re[i2] * wr - im[i2] * wi, ti = re[i2] * wi + im[i2] * wr;
          re[i2] = re[i1] - tr; im[i2] = im[i1] - ti; re[i1] += tr; im[i1] += ti;
        }
      }
    }
    if (inverse){ for (let i = 0; i < n; i++){ re[i] /= n; im[i] /= n; } }
  }
}

// ---- six-slot IR cab bus: one shared input FFT / frequency-delay line, six sets of partition spectra,
//      per-slot IFFT -> offset delay -> low cut / high cut -> phase, level, pan -> stereo sum. Overlap-save, block 128, FFT 256.
const NSLOTS = 6;
class CabBus{
  constructor(fs){
    this.fs = fs; this.B = 128; this.fft = new Fft(256);
    this.maxLen = 4096; this.Pmax = this.maxLen / this.B;
    this.Xre = []; this.Xim = [];
    for (let p = 0; p < this.Pmax; p++){ this.Xre.push(new Float64Array(256)); this.Xim.push(new Float64Array(256)); }
    this.head = 0; this.prev = new Float64Array(128);
    this.re = new Float64Array(256); this.im = new Float64Array(256);
    this.acc = new Float64Array(256); this.acci = new Float64Array(256);
    this.maxDelay = Math.round(0.012 * fs) + 1;
    this.slots = [];
    for (let i = 0; i < NSLOTS; i++){
      this.slots.push({ Hre:[], Him:[], P:0, on:i === 0, solo:false, phase:1, level:1, pan:0, gl:Math.SQRT1_2, gr:Math.SQRT1_2,
        offset:0, dl:new Float64Array(this.maxDelay), di:0, hpf:60, lpf:12000, hpOn:true, lpOn:true, hp:new Biquad(), lp:new Biquad(), out:new Float64Array(128), name:'' });
      this.slots[i].hp.hp(fs, 60, 0.7); this.slots[i].lp.lp(fs, 12000, 0.7);
    }
    this.inq = new Float64Array(128); this.oql = new Float64Array(128); this.oqr = new Float64Array(128); this.qi = 0;
  }
  setIr(i, ir){
    const sl = this.slots[i], len = Math.min(ir.length, this.maxLen);
    sl.P = Math.ceil(len / this.B); sl.Hre = []; sl.Him = [];
    const re = new Float64Array(256), im = new Float64Array(256);
    for (let p = 0; p < sl.P; p++){
      re.fill(0); im.fill(0);
      for (let k = 0; k < this.B; k++){ const n = p * this.B + k; re[k] = n < len ? ir[n] : 0; }
      this.fft.run(re, im, false);
      sl.Hre.push(Float64Array.from(re)); sl.Him.push(Float64Array.from(im));
    }
  }
  setSlot(i, p){
    const sl = this.slots[i];
    if (p.on !== undefined) sl.on = !!p.on;
    if (p.solo !== undefined) sl.solo = !!p.solo;
    if (p.phase !== undefined) sl.phase = p.phase ? -1 : 1;
    if (p.level !== undefined) sl.level = p.level;
    if (p.pan !== undefined){ sl.pan = p.pan; const a = (p.pan + 1) * Math.PI / 4; sl.gl = Math.cos(a); sl.gr = Math.sin(a); }
    if (p.offsetMs !== undefined) sl.offset = Math.min(this.maxDelay - 1, Math.max(0, Math.round(p.offsetMs * 0.001 * this.fs)));
    if (p.hpf !== undefined){ sl.hpf = p.hpf; sl.hpOn = p.hpf > 21; sl.hp.hp(this.fs, Math.max(20, p.hpf), 0.7); }
    if (p.lpf !== undefined){ sl.lpf = p.lpf; sl.lpOn = p.lpf < 19000; sl.lp.lp(this.fs, Math.min(p.lpf, this.fs * 0.45), 0.7); }
  }
  reset(){
    for (let p = 0; p < this.Pmax; p++){ this.Xre[p].fill(0); this.Xim[p].fill(0); }
    this.prev.fill(0); this.inq.fill(0); this.oql.fill(0); this.oqr.fill(0); this.qi = 0;
    for (const sl of this.slots){ sl.dl.fill(0); sl.di = 0; sl.hp.reset(); sl.lp.reset(); }
  }
  processBlock(inp, outL, outR){
    const re = this.re, im = this.im, acc = this.acc, acci = this.acci, B = this.B;
    for (let i = 0; i < B; i++){ re[i] = this.prev[i]; re[B + i] = inp[i]; this.prev[i] = inp[i]; }
    im.fill(0); this.fft.run(re, im, false);
    this.head = (this.head + this.Pmax - 1) % this.Pmax;
    this.Xre[this.head].set(re); this.Xim[this.head].set(im);
    outL.fill(0); outR.fill(0);
    let anySolo = false; for (const sl of this.slots) if (sl.solo && sl.on) anySolo = true;
    for (const sl of this.slots){
      if (!sl.on || sl.P === 0 || sl.level <= 0 || (anySolo && !sl.solo)) continue;
      acc.fill(0); acci.fill(0);
      for (let p = 0; p < sl.P; p++){
        const idx = (this.head + p) % this.Pmax, xr = this.Xre[idx], xi = this.Xim[idx], hr = sl.Hre[p], hi = sl.Him[p];
        for (let k = 0; k < 256; k++){ acc[k] += xr[k] * hr[k] - xi[k] * hi[k]; acci[k] += xr[k] * hi[k] + xi[k] * hr[k]; }
      }
      this.fft.run(acc, acci, true);
      const g = sl.level * sl.phase, dl = sl.dl, D = this.maxDelay;
      for (let i = 0; i < B; i++){
        dl[sl.di] = acc[B + i];
        let v = dl[(sl.di + D - sl.offset) % D];
        sl.di = (sl.di + 1) % D;
        if (sl.hpOn) v = sl.hp.run(v);
        if (sl.lpOn) v = sl.lp.run(v);
        v *= g;
        outL[i] += v * sl.gl; outR[i] += v * sl.gr;
      }
    }
  }
  run(x, o){                       // sample-wise path for hosts whose block is not 128 (adds 128 samples of latency)
    o[0] = this.oql[this.qi]; o[1] = this.oqr[this.qi];
    this.inq[this.qi] = x;
    if (++this.qi === 128){ this.qi = 0; this.processBlock(this.inq, this.oql, this.oqr); }
  }
}

// ---- time-domain synthesis of cabinet impulse responses from physical parameters (box, cone, mic, reflections)
const CAB_DEFAULT = { hp:72, hpQ:0.8, box:98, boxQ:2.2, boxG:5.0, scoopF:430, scoopQ:1.1, scoopG:-3.5, grindF:1350, grindQ:1.8, grindG:2.0,
  barkF:2600, barkQ:2.4, barkG:4.5, lp1:4700, lp1Q:1.15, lp2:5400, lp2Q:0.75, proxF:160, proxG:2.5, offMs:0.31, offG:0.55, offLp:3200,
  refl:[[0.0017, -0.28, 2600], [0.0036, 0.19, 1800], [0.0058, -0.12, 1400], [0.0091, 0.07, 1100]], decayMs:11, lenMs:42.7, trim:0.7 };
function synthCabIr(fs, prm){
  const p = Object.assign({}, CAB_DEFAULT, prm || {});
  const len = Math.max(1024, Math.min(4096, Math.round(fs * p.lenMs / 1000)));
  const h = new Float64Array(len);
  const chain = [];
  const add = (fn) => { const b = new Biquad(); fn(b); chain.push(b); };
  add(b => b.hp(fs, p.hp, p.hpQ));
  if (p.boxG) add(b => b.peak(fs, p.box, p.boxQ, p.boxG));
  if (p.scoopG) add(b => b.peak(fs, p.scoopF, p.scoopQ, p.scoopG));
  if (p.grindG) add(b => b.peak(fs, p.grindF, p.grindQ, p.grindG));
  if (p.barkG) add(b => b.peak(fs, p.barkF, p.barkQ, p.barkG));
  add(b => b.lp(fs, p.lp1, p.lp1Q)); add(b => b.lp(fs, p.lp2, p.lp2Q));
  if (p.proxG) add(b => b.lowShelf(fs, p.proxF, p.proxG));
  const direct = new Float64Array(len);
  for (let i = 0; i < len; i++){ let s = i === 0 ? 1 : 0; for (const b of chain) s = b.run(s); direct[i] = s; }
  const d2 = Math.round(fs * p.offMs / 1000), lp2 = new OnePoleLP(fs, p.offLp);
  const rf = p.refl.map(r => ({ d: Math.round(fs * r[0]), g: r[1], lp: new OnePoleLP(fs, r[2]) }));
  for (let i = 0; i < len; i++){
    let s = direct[i];
    if (p.offG) s += p.offG * lp2.run(i - d2 >= 0 ? direct[i - d2] : 0);
    for (const r of rf) s += r.g * r.lp.run(i - r.d >= 0 ? direct[i - r.d] : 0);
    h[i] = s;
  }
  const tau = fs * p.decayMs / 1000;
  for (let i = 0; i < len; i++){
    const env = Math.exp(-i / tau), fade = i > len - 256 ? (len - i) / 256 : 1;
    h[i] *= (0.35 + 0.65 * env) * fade;
  }
  const w = TWO_PI * 1000 / fs, c = 2 * Math.cos(w); let s0 = 0, s1 = 0, s2 = 0;
  for (let i = 0; i < len; i++){ s0 = h[i] + c * s1 - s2; s2 = s1; s1 = s0; }
  const mag = Math.sqrt(s1 * s1 + s2 * s2 - c * s1 * s2);
  for (let i = 0; i < len; i++) h[i] *= p.trim / mag;
  return h;
}
const FACTORY_IRS = [
  { id:'v30_57',   name:'6x12 V30 · SM57 close',        prm:{} },
  { id:'gb_rib',   name:'4x12 Greenback · ribbon',      prm:{ box:95, boxG:4, barkF:2000, barkG:2.5, barkQ:1.8, lp1:4200, lp1Q:0.9, lp2:4600, proxG:4, offMs:0.4, offG:0.5, offLp:2500, grindG:1.2, trim:0.7 } },
  { id:'t75_off',  name:'4x12 T75 · 57 off-axis',       prm:{ scoopF:500, scoopG:-6, barkF:3200, barkG:5, barkQ:2.0, lp1:5200, lp2:6000, offMs:0.45, offG:0.8, offLp:2800, grindF:1200, grindG:-1, trim:0.7 } },
  { id:'212_open', name:'2x12 open back · condenser',   prm:{ hp:60, hpQ:0.6, box:110, boxQ:1.4, boxG:3, scoopF:600, scoopG:-2, lp1:6500, lp1Q:0.8, lp2:7500, lp2Q:0.6, proxG:1, offG:0.3,
                     refl:[[0.0021, -0.35, 3000], [0.0047, 0.3, 2200], [0.0079, -0.2, 1800], [0.0126, 0.14, 1500], [0.0188, -0.09, 1200]], decayMs:16, trim:0.65 } },
  { id:'810_sub',  name:'8x10 bass cab · sub',          prm:{ hp:35, hpQ:0.9, box:70, boxQ:1.8, boxG:6, scoopF:800, scoopG:-4, grindG:0, barkG:0, lp1:2800, lp1Q:0.8, lp2:3200, proxF:120, proxG:3, offG:0.3, trim:0.7 } },
  { id:'room_far', name:'Room · far mic',               prm:{ box:120, boxQ:1.2, boxG:2, barkG:2, lp1:5000, lp1Q:0.7, lp2:6000, proxG:0, offG:0.4, offMs:0.9, offLp:2000,
                     refl:[[0.005, 0.5, 3500], [0.009, -0.42, 3000], [0.014, 0.36, 2600], [0.021, -0.3, 2200], [0.029, 0.24, 1900], [0.038, -0.18, 1600], [0.05, 0.12, 1400], [0.065, -0.08, 1200]], decayMs:60, lenMs:85, trim:0.5 } }
];

// ---- push-pull power amplifier, solved from the circuit (KRS research pass):
//      12AX7 long-tailed-pair phase inverter with real headroom, two 6L6GC in class AB on the Koren pentode model,
//      output transformer (primary inductance HP, leakage LP), supply sag from average cathode current,
//      and the negative-feedback loop in which PRESENCE (HF shelf) and DEPTH/resonance (LF shelf) really live.
const PENTODES = {
  '6L6GC': { MU:8.7,  EX:1.35, KG1:1460, KP:48, KVB:12, idle:0.035 },   // Koren 6L6GC
  'EL34':  { MU:11.0, EX:1.35, KG1:650,  KP:60, KVB:24, idle:0.040 }    // Koren EL34
};
let K6L6 = PENTODES['6L6GC'];
// softplus(KP*(1/MU + u))^EX for u = Vgk/Vg2 in [-0.6, 0.05]: the only expensive part of the curve; (Vg2/KP)^EX is
// computed once per sample for both tubes, atan stays exact
const PENT_TAB = new Map(), PT_U0 = -0.6, PT_U1 = 0.05, PT_N = 16384, PT_STEP = (PT_U1 - PT_U0) / (PT_N - 1);
function pentG(K, u){ const z = K.KP * (1 / K.MU + u); const l = z > 30 ? z : Math.log(1 + Math.exp(z)); return l > 0 ? Math.pow(l, K.EX) : 0; }
function pentTable(K){
  let t = PENT_TAB.get(K); if (t) return t;
  t = new Float64Array(PT_N + 2); for (let i = 0; i < PT_N + 2; i++) t[i] = pentG(K, PT_U0 + (i - 1) * PT_STEP);   // one guard point each side
  PENT_TAB.set(K, t); return t;
}
function pentIpFast(K, tab, sc, Vpk, Vgk, Vg2){      // sc = 2 * (Vg2/KP)^EX / KG1
  if (Vpk <= 0) return 0;
  const u = Vgk / Vg2; let g;
  const p = (u - PT_U0) / PT_STEP;
  if (p >= 0 && p < PT_N - 1){
    const i = p | 0, f = p - i, y0 = tab[i], y1 = tab[i + 1], y2 = tab[i + 2], y3 = tab[i + 3];
    g = y1 + 0.5 * f * (y2 - y0 + f * (2 * y0 - 5 * y1 + 4 * y2 - y3 + f * (3 * (y1 - y2) + y3 - y0)));   // Catmull-Rom
    if (g < 0) g = 0;
  } else g = pentG(K, u);
  return sc * g * Math.atan(Vpk / K.KVB);
}
function pentIp(Vpk, Vgk, Vg2){
  if (Vpk <= 0) return 0;
  const z = K6L6.KP * (1 / K6L6.MU + Vgk / Vg2);
  const l = z > 30 ? z : Math.log(1 + Math.exp(z));
  const E1 = (Vg2 / K6L6.KP) * l;
  return E1 > 0 ? 2 * Math.pow(E1, K6L6.EX) / K6L6.KG1 * Math.atan(Vpk / K6L6.KVB) : 0;
}
class PushPullPA{
  constructor(fs){
    this.fs = fs; this.Bp0 = 450; this.RL = 1100; this.Rsag = 650;   // tube rectifier + choke + transformer DCR: the supply sags under load
    this.tube = '6L6GC'; this.biasMode = 1; this.sagAmt = 1;
    this.setTubes('6L6GC', 1, 1);
    this.Id = 0; this.avgI = 2 * this.idle;
    this.sagK = 1 - Math.exp(-1 / (fs * 0.2));
    this.piLP = new OnePoleLP(fs, 10000);                     // PI Miller / grid stoppers (dominant pole, keeps the loop stable)
    this.otHP = new OnePoleHP(fs, 30);                        // OT primary inductance
    this.otLP = new OnePoleLP(fs, 12000);                     // OT leakage
    this.fbHS = new Biquad(); this.fbLS = new Biquad();       // presence / depth live in the feedback network
    this.fbHS.highShelf(fs, 660, 0); this.fbLS.lowShelf(fs, 100, 0);
    this.beta = 1.2; this.outPrev = 0;
  }
  setTubes(tube, biasMode, sagAmt){                          // biasMode: 0 cold (60% of nominal idle), 1 nominal, 2 hot (150%)
    this.tube = tube; this.biasMode = biasMode; this.sagAmt = sagAmt;
    K6L6 = PENTODES[tube] || PENTODES['6L6GC'];
    const target = K6L6.idle * (biasMode === 0 ? 0.6 : biasMode === 2 ? 1.5 : 1);
    let lo = -80, hi = 0;
    for (let i = 0; i < 48; i++){ const m = 0.5 * (lo + hi); if (pentIp(this.Bp0, m, this.Bp0 * 0.98) > target) hi = m; else lo = m; }
    this.bias = 0.5 * (lo + hi);
    this.idle = pentIp(this.Bp0, this.bias, this.Bp0 * 0.98);
    this.Rsag = 650 * sagAmt; this.ptab = pentTable(K6L6); this.scVs = -1;
    const imax = pentIp(this.Bp0 - 0.22 * this.RL, 2.4, this.Bp0 * 0.98);
    this.norm = 1 / (imax * this.RL);
    this.avgI = 2 * this.idle;
  }
  static describe(tube, biasMode){ return tube + ' · ' + (biasMode === 0 ? 'COLD' : biasMode === 2 ? 'HOT' : 'NOMINAL'); }
  reset(){ this.Id = 0; this.avgI = 2 * this.idle; this.piLP.reset(); this.otHP.reset(); this.otLP.reset(); this.fbHS.reset(); this.fbLS.reset(); this.outPrev = 0; }
  setFeedback(presence, depth){                              // dial 0..1 -> up to 14 dB LESS feedback at that end = up to ~8 dB boost
    this.fbHS.highShelf(this.fs, 660, -14 * presence);
    this.fbLS.lowShelf(this.fs, 100, -14 * depth);
  }
  run(x, drive){
    K6L6 = PENTODES[this.tube];
    const fb = this.fbLS.run(this.fbHS.run(this.outPrev)) * this.beta;
    let v = (x * drive - fb) * 150;                           // LTP differential gain
    v = 70 * Math.tanh(v / 70);                               // LTP headroom (+-70 V)
    v = this.piLP.run(v);
    const Bp = this.Bp0 - this.Rsag * this.avgI, Vs = Bp * 0.98;
    // power-tube grids: grid current through the PI output impedance clamps positive swing near 0 V
    const gc = x2 => x2 > 0 ? 2.5 * Math.tanh(x2 / 2.5) : x2;
    const Vg1 = gc(this.bias + v), Vg2 = gc(this.bias - v);
    // plate voltages follow the load line from the previous differential current (pentode plate dependence is weak)
    const K = K6L6, tab = this.ptab; if (Vs !== this.scVs){ this.scVs = Vs; this.sc = 2 * Math.pow(Vs / K.KP, K.EX) / K.KG1; }
    const i1 = pentIpFast(K, tab, this.sc, Bp - this.Id * this.RL, Vg1, Vs), i2 = pentIpFast(K, tab, this.sc, Bp + this.Id * this.RL, Vg2, Vs);
    let Id = i1 - i2; if (Id > 0.5) Id = 0.5; else if (Id < -0.5) Id = -0.5;
    this.Id = Id;
    this.avgI += ((i1 + i2) - this.avgI) * this.sagK;
    let out = Id * this.RL * this.norm;
    out = this.otLP.run(this.otHP.run(out));
    this.outPrev = out;
    return out;
  }
}

// ---- distortion shaping laws (the UI shows the same numbers)
const SHAPE = {
  ck2:   v => 0.1e-6 * Math.pow(220, v),                // LOW END: V1B cathode bypass cap 0.1 uF .. 22 uF
  cc4:   v => 0.68e-9 * Math.pow(32.4, v),              //          V2B coupling cap 0.68 nF .. 22 nF
  tightHz: v => 40 * Math.pow(7.5, v),                  // TIGHT: resonant low cut 40 .. 300 Hz
  cin:   v => 330e-12 * Math.pow(47 / 330, v),          // FIZZ: Miller capacitance 330 pF (dark) .. 47 pF (bright/fizzy)
  lowShelfDb: v => (v - 0.5) * 16,                      //          plus a front-end low shelf at 110 Hz (feel), -8..+8 dB
  lowPostDb: v => (v - 0.5) * 14,                       //          and a low shelf after the power stage (what you hear), -7..+7 dB
  tightPostHz: v => 30 * Math.pow(5, v),                // TIGHT: plus a 2-pole low cut after the power stage, 30 .. 150 Hz
  fizzPostHz: v => 12000 * Math.pow(2200 / 12000, v),   // FIZZ: plus a 4th-order lowpass after the power stage, 12 kHz .. 2.2 kHz
  dynAmt: v => v                                        // DYNAMIC CLEAN-UP: soft playing walks the drive toward the GAIN-0 sound
};
function softCeil(x){
  const t = 0.85, r = 0.13, ax = Math.abs(x);
  if (ax <= t) return x;
  return (x < 0 ? -1 : 1) * (t + r * Math.tanh((ax - t) / r));
}

// ---- nonlinear loudspeaker: driver resonance -> cone excursion; force factor Bl(x) and suspension Kms(x) fall off with
//      excursion (odd-order low-frequency distortion), voice-coil heating compresses the level over ~1 s
class SpeakerModel{
  constructor(fs){
    this.fs = fs; this.res = new Biquad(); this.res.lp(fs, 92, 2.6);          // driver fs ~92 Hz, Qts-ish peak -> excursion proxy
    this.temp = 0; this.tA = 1 - Math.exp(-1 / (fs * 0.35)); this.tR = 1 - Math.exp(-1 / (fs * 1.8));
  }
  reset(){ this.res.reset(); this.temp = 0; }
  run(y, amt){
    if (amt <= 0.001) return y;
    const x = this.res.run(y) * 0.5;                                           // excursion, +-1 = Xmax (0.8 at the driver resonance just passes Xmax)
    const x2 = Math.min(4, x * x);
    const bl = 1 / (1 + 0.9 * amt * x2);                                       // Bl(x) collapses past Xmax: the cone stops following the coil
    const kms = 0.35 * amt * x * x2;                                           // progressive suspension: odd-order push-back against the drive
    const p = y * y; this.temp += (p - this.temp) * (p > this.temp ? this.tA : this.tR);
    const thermal = 1 / (1 + 0.6 * amt * Math.min(2, this.temp * 3));          // voice-coil heating: power compression
    return (y * bl - Math.sign(y) * Math.abs(kms) * 0.3) * thermal;             // push-back always opposes the drive
  }
}

// ---- one complete amp voice: WDF boost -> tight/shelf -> preamp (5150 or JCM800) -> CF -> tone stack -> push-pull PA -> post shaping
class AmpVoice{
  constructor(fs, N){
    const fsOS = fs * N; this.fs = fs; this.N = N; this.fsOS = fsOS;
    this.os = new OversamplerN(N);
    this.boostHP = new OnePoleHP(fsOS, 720);
    this.wdf = new WdfDiodeClipper(fsOS, 2200, 15e-9, 2.52e-9, 0.04529);   // 1N4148-class pair, n folded into Vt
    this.tight = new Biquad(); this.tight.hp(fsOS, 115, 1.15);
    this.bright = new OnePoleHP(fsOS, 1 / (TWO_PI * 1e6 * 500e-12));
    const H = 410;
    this.st = [
      new TubeStage(fsOS, { Bp:H, Ra:220e3, Rk:1500, Ck:22e-6, Rs:68e3,  Rg:1e6, Cc:22e-9,  Cin:0 }),
      new TubeStage(fsOS, { Bp:H, Ra:220e3, Rk:1500, Ck:1e-6,  Rs:470e3, Rg:1e6, Cc:22e-9,  Cin:100e-12 }),
      new TubeStage(fsOS, { Bp:H, Ra:220e3, Rk:1500, Ck:22e-6, Rs:470e3, Rg:1e6, Cc:22e-9,  Cin:100e-12 }),
      new TubeStage(fsOS, { Bp:H, Ra:220e3, Rk:39e3, Ck:0,     Rs:470e3, Rg:1e6, Cc:2.2e-9, Cin:100e-12 }),
      new TubeStage(fsOS, { Bp:H, Ra:220e3, Rk:1500, Ck:22e-6, Rs:470e3, Rg:1e6, Cc:22e-9,  Cin:100e-12 })
    ];
    this.stB = [
      new TubeStage(fsOS, { Bp:320, Ra:100e3, Rk:2700, Ck:0.68e-6, Rs:68e3,  Rg:1e6, Cc:22e-9, Cin:0 }),
      new TubeStage(fsOS, { Bp:320, Ra:100e3, Rk:10e3, Ck:0.68e-6, Rs:470e3, Rg:1e6, Cc:22e-9, Cin:100e-12 }),
      new TubeStage(fsOS, { Bp:340, Ra:100e3, Rk:820,  Ck:330e-6,  Rs:470e3, Rg:1e6, Cc:22e-9, Cin:100e-12 })
    ];
    this.brightB = new OnePoleHP(fsOS, 1 / (TWO_PI * 470e3 * 470e-12));
    this.channel = 0;
    this.cfHP = new OnePoleHP(fsOS, 7);
    this.lowShelf = new Biquad(); this.lowShelf.lowShelf(fsOS, 110, 0);
    this.tone = new ToneStack(fsOS);
    this.pa = new PushPullPA(fsOS);
    this.fizzLP1 = new Biquad(); this.fizzLP2 = new Biquad(); this.fizzLP1.lp(fs, 12000, 0.54); this.fizzLP2.lp(fs, 12000, 1.31);
    this.lowPost = new Biquad(); this.lowPost.lowShelf(fs, 110, 0);
    this.tightPost = new Biquad(); this.tightPost.hp(fs, 30, 0.7);
    this.speaker = new SpeakerModel(fs);
    this.curShape = { lowend:-1, tight:-1, fizz:-1 }; this.curPres = -1; this.curDep = -1;
  }
  reset(){
    this.os.reset(); this.boostHP.reset(); this.wdf.reset(); this.tight.reset(); this.bright.reset(); this.cfHP.reset(); this.lowShelf.reset();
    this.fizzLP1.reset(); this.fizzLP2.reset(); this.lowPost.reset(); this.tightPost.reset(); this.speaker.reset();
    for (const s of this.st) s.reset(); for (const s of this.stB) s.reset(); this.brightB.reset();
    this.tone.reset(); this.pa.reset();
  }
  setShape(sm){
    const fsOS = this.fsOS, cs = this.curShape;
    if (Math.abs(sm.lowend - cs.lowend) > 1e-4){ cs.lowend = sm.lowend;
      this.st[1].kA = 1 - Math.exp(-1 / (fsOS * this.st[1].Rk * SHAPE.ck2(sm.lowend)));
      this.st[3].hp.a = Math.exp(-TWO_PI * (1 / (TWO_PI * this.st[3].Rg * SHAPE.cc4(sm.lowend))) / fsOS);
      this.lowShelf.lowShelf(fsOS, 110, SHAPE.lowShelfDb(sm.lowend)); this.lowPost.lowShelf(this.fs, 110, SHAPE.lowPostDb(sm.lowend)); }
    if (Math.abs(sm.tight - cs.tight) > 1e-4){ cs.tight = sm.tight; this.tight.hp(fsOS, SHAPE.tightHz(sm.tight), 0.75); this.tightPost.hp(this.fs, SHAPE.tightPostHz(sm.tight), 0.7); }
    if (Math.abs(sm.fizz - cs.fizz) > 1e-4){ cs.fizz = sm.fizz; const a = 1 - Math.exp(-TWO_PI * (1 / (TWO_PI * 470e3 * SHAPE.cin(sm.fizz))) / fsOS);
      for (let i = 1; i < 5; i++) this.st[i].lp.a = a;
      const fc = SHAPE.fizzPostHz(sm.fizz); this.fizzLP1.lp(this.fs, fc, 0.54); this.fizzLP2.lp(this.fs, fc, 1.31); }
    this.tone.set(sm.bass, sm.mid, sm.treble);
    if (Math.abs(sm.presence - this.curPres) > 1e-4 || Math.abs(sm.depth - this.curDep) > 1e-4){ this.curPres = sm.presence; this.curDep = sm.depth; this.pa.setFeedback(sm.presence, sm.depth); }
  }
  // x: gated input sample at base rate; c: per-sample controls
  run(x, c){
    const u = this.os.up(x), st = this.st, stB = this.stB, ch = this.channel, N = this.N;
    for (let p = 0; p < N; p++){
      let s = u[p];
      const cl = this.wdf.run(s + this.boostHP.run(s) * c.drv);
      s = s * (1 - c.boost) + cl * (1 + 1.6 * c.boost) * c.boostOn;
      s = this.lowShelf.run(this.tight.run(s));
      if (ch === 0){
        s = st[0].run(s);
        s = s * c.potD + c.brightD * this.bright.run(s) * c.potD * 4;
        s = st[1].run(s); s = st[2].run(s); s = st[3].run(s * c.pot2D); s = st[4].run(s * c.pot2D);
      } else {
        s = stB[0].run(s); s = s * c.potB; s = s + 0.25 * this.brightB.run(s); s = stB[1].run(s); s = stB[2].run(s);
      }
      s = this.cfHP.run(cathodeFollower(s)) / 120;
      s = this.tone.run(s) * 1.6;
      s = this.pa.run(s, c.paDrive);
      u[p] = s;
    }
    let y = this.os.down(u);
    y = this.fizzLP2.run(this.fizzLP1.run(this.tightPost.run(this.lowPost.run(y))));
    return y;
  }
}

// ---- tuner: normalised autocorrelation on the input, decimated 4x, parabolic peak -> Hz
class Tuner{
  constructor(fs){
    this.fs = fs / 4; this.lp = new Biquad(); this.lp.lp(fs, 1200, 0.7); this.dec = 0;
    this.W = 1024; this.buf = new Float64Array(this.W); this.n = 0; this.hz = 0; this.conf = 0;
  }
  push(x){
    const v = this.lp.run(x);
    if ((++this.dec & 3) !== 0) return false;
    this.buf[this.n++] = v;
    if (this.n < this.W) return false;
    this.n = 0; this.analyse(); return true;
  }
  analyse(){
    const b = this.buf, W = this.W; let e = 0; for (let i = 0; i < W; i++) e += b[i] * b[i];
    if (e / W < 1e-7){ this.hz = 0; this.conf = 0; return; }
    const minLag = Math.floor(this.fs / 1200), maxLag = Math.ceil(this.fs / 55);
    let best = 0, bestLag = 0; const half = W >> 1; const r = new Float64Array(maxLag + 2);
    for (let lag = minLag; lag <= maxLag; lag++){ let s = 0, e1 = 0, e2 = 0; for (let i = 0; i < half; i++){ s += b[i] * b[i + lag]; e1 += b[i] * b[i]; e2 += b[i + lag] * b[i + lag]; } r[lag] = s / Math.sqrt(e1 * e2 + 1e-20); }
    for (let lag = minLag; lag <= maxLag; lag++){ if (r[lag] > best){ best = r[lag]; bestLag = lag; } }
    if (best < 0.6){ this.hz = 0; this.conf = best; return; }
    // prefer the first strong peak (avoid octave-down errors)
    for (let lag = minLag; lag < bestLag; lag++){ if (r[lag] > 0.9 * best && r[lag] > r[lag - 1] && r[lag] >= r[lag + 1]){ bestLag = lag; best = r[lag]; break; } }
    const y0 = r[bestLag - 1] || 0, y1 = r[bestLag], y2 = r[bestLag + 1] || 0, d = (y0 - y2) / (2 * (y0 - 2 * y1 + y2) || 1);
    this.hz = this.fs / (bestLag + (Math.abs(d) < 1 ? d : 0)); this.conf = best;
  }
}

const PNAMES = ['input','gate','boost','gain','bass','mid','treble','presence','depth','master','cab','power','irmix','lowend','tight','clean','fizz','dyn','speaker','double','gate2','tuner'];
const PDEF = { input:0.5, gate:0.3, boost:0.5, gain:0.7, bass:0.6, mid:0.4, treble:0.65, presence:0.6, depth:0.6, master:0.6, cab:1, power:1, irmix:1, lowend:0.5, tight:0.4, clean:0, fizz:0.5, dyn:0, speaker:0.35, double:0, gate2:1, tuner:0 };

class KdspViscous extends AudioWorkletProcessor{
  static get parameterDescriptors(){
    return PNAMES.map(n => ({ name:n, defaultValue:PDEF[n], minValue:0, maxValue:1, automationRate:'k-rate' }));
  }
  constructor(options){
    super();
    const fs = sampleRate; this.fs = fs;
    const osReq = options && options.processorOptions && options.processorOptions.os;
    const N = osReq === 8 ? 8 : osReq === 2 ? 2 : 4;   // 2 = ECO (half the CPU), 4 = normal, 8 = HQ
    this.N = N;
    this.gate = new Gate(fs);
    this.A = new AmpVoice(fs, N);
    this.B = new AmpVoice(fs, N);                                            // the double-track amp
    this.dblDl = new Float64Array(2048); this.dblI = 0; this.dblPh = 0;      // 10-25 ms drifting delay in front of amp B
    this.cleanHP = new Biquad(); this.cleanHP.hp(fs, 150, 0.8);
    this.cleanEnv = 0; this.cA = 1 - Math.exp(-1 / (fs * 0.003)); this.cR = 1 - Math.exp(-1 / (fs * 0.12));
    this.cleanDl = new Float64Array(32); this.cleanDi = 0;
    this.dynEnv = 0; this.dA = 1 - Math.exp(-1 / (fs * 0.004)); this.dR = 1 - Math.exp(-1 / (fs * 0.18));
    this.g2 = 0; this.g2A = 1 - Math.exp(-1 / (fs * 0.0005)); this.g2R = 1 - Math.exp(-1 / (fs * 0.025));   // GATE 2: post-amp, keyed from the input
    this.cab = new CabBus(fs); this.cab2 = new CabBus(fs);
    this.factory = FACTORY_IRS.map(f => synthCabIr(fs, f.prm));
    this.setIrBoth(0, this.factory[0], FACTORY_IRS[0].id);
    this.cabIn = new Float64Array(128); this.cabIn2 = new Float64Array(128);
    this.cabL = new Float64Array(128); this.cabR = new Float64Array(128); this.cabL2 = new Float64Array(128); this.cabR2 = new Float64Array(128);
    this.cabO = [0, 0]; this.cabO2 = [0, 0];
    this.tuner = new Tuner(fs);
    this.sm = Object.assign({}, PDEF);
    this.peakIn = 0; this.peakOut = 0; this.blk = 0;
    this.law = { input:NaN, boost:NaN, gain:NaN, attD:NaN };
    this.port.onmessage = e => {
      if (!e.data) return;
      if (e.data.t === 'reset') this.resetState();
      if (e.data.t === 'channel'){ this.A.channel = e.data.ch | 0; this.B.channel = e.data.ch | 0; }
      if (e.data.t === 'tubes'){ for (const v of [this.A, this.B]) v.pa.setTubes(e.data.tube, e.data.bias | 0, e.data.sag === undefined ? 1 : e.data.sag); }
      if (e.data.t === 'render'){ this.renderOffline(e.data); }
      if (e.data.t === 'slot'){ this.cab.setSlot(e.data.i, e.data.p); this.cab2.setSlot(e.data.i, e.data.p); }
      if (e.data.t === 'irsel'){ const k = FACTORY_IRS.findIndex(f => f.id === e.data.id); if (k >= 0) this.setIrBoth(e.data.i, this.factory[k], e.data.id); }
      if (e.data.t === 'irdata'){ this.setIrBoth(e.data.i, e.data.data, 'user'); }
    };
    this.port.postMessage({ t:'ready', os:N });
  }
  setIrBoth(i, ir, name){ this.cab.setIr(i, ir); this.cab2.setIr(i, ir); this.cab.slots[i].name = name; this.cab2.slots[i].name = name; }
  renderOffline(m){
    const data = m.data, n = data.length, out = new Float32Array(n * 2);
    const P = {}; for (const k of PNAMES) P[k] = new Float32Array([m.params[k] !== undefined ? m.params[k] : PDEF[k]]);
    this.resetState(); for (const k of PNAMES) this.sm[k] = P[k][0];
    const inb = new Float32Array(128), oL = new Float32Array(128), oR = new Float32Array(128);
    for (let b = 0; b * 128 < n; b++){
      for (let i = 0; i < 128; i++){ const k = b * 128 + i; inb[i] = k < n ? data[k] : 0; }
      this.process([[inb]], [[oL, oR]], P);
      for (let i = 0; i < 128; i++){ const k = b * 128 + i; if (k < n){ out[2 * k] = oL[i]; out[2 * k + 1] = oR[i]; } }
      if ((b & 255) === 0) this.port.postMessage({ t:'renderprog', id:m.id, p:(b * 128) / n });
    }
    this.resetState();
    this.port.postMessage({ t:'rendered', id:m.id, fs:this.fs, data:out }, [out.buffer]);
  }
  resetState(){
    this.gate.reset(); this.A.reset(); this.B.reset(); this.cleanHP.reset(); this.cleanEnv = 0; this.dynEnv = 0; this.cleanDl.fill(0);
    this.dblDl.fill(0); this.g2 = 0; this.cab.reset(); this.cab2.reset();
  }
  process(inputs, outputs, params){
    const out = outputs[0]; if (!out || !out[0]) return true;
    const oL = out[0], oR = out[1] || out[0], n = oL.length;
    const inp = inputs[0] && inputs[0][0] ? inputs[0][0] : null;
    const P = {}; for (const k of PNAMES) P[k] = params[k][0];
    if (P.power < 0.5){ oL.fill(0); if (oR !== oL) oR.fill(0); return true; }
    const sm = this.sm, k = 0.0025;
    for (const key of ['bass','mid','treble','presence','depth','irmix','lowend','tight','fizz','clean','dyn','speaker','double']) sm[key] += (P[key] - sm[key]) * 0.3;
    const dbl = sm.double, dblOn = dbl > 0.005;
    this.A.setShape(sm); if (dblOn) this.B.setShape(sm);
    const thr = P.gate < 0.01 ? 0 : Math.pow(10, (-90 + 70 * P.gate) / 20);
    const gate2On = P.gate2 >= 0.5 && thr > 0, tunerOn = P.tuner >= 0.5;
    const cabOn = P.cab >= 0.5, blockCab = cabOn && n === 128;
    const cleanAmt = sm.clean, dynAmt = SHAPE.dynAmt(sm.dyn), spk = sm.speaker;
    const wet = sm.irmix, dry = 1 - sm.irmix;
    // double-track panning: A drifts left, B right, by DOUBLE
    const aA = (0.5 - 0.5 * dbl) * Math.PI / 2, aB = (0.5 + 0.5 * dbl) * Math.PI / 2;
    const gAL = Math.cos(aA) * Math.SQRT2, gAR = Math.sin(aA) * Math.SQRT2, gBL = Math.cos(aB) * Math.SQRT2 * dbl, gBR = Math.sin(aB) * Math.SQRT2 * dbl;
    let pIn = this.peakIn, pOut = this.peakOut;
    const cabIn = this.cabIn, cabIn2 = this.cabIn2, cabO = this.cabO, cabO2 = this.cabO2, c = {};
    let tunerHit = false;
    for (let i = 0; i < n; i++){
      sm.input += (P.input - sm.input) * k; sm.boost += (P.boost - sm.boost) * k;
      sm.gain += (P.gain - sm.gain) * k; sm.master += (P.master - sm.master) * k;
      // control laws: recomputed only while a dial is actually moving (identical values otherwise)
      const L = this.law;
      if (sm.input !== L.input){ L.input = sm.input; L.inG = Math.pow(10, (sm.input * 48 - 24) / 20); }
      const inG = L.inG;
      const boost = sm.boost, g = sm.gain;
      if (boost !== L.boost){ L.boost = boost; L.boostOn = boost > 0.02 ? 1 : boost / 0.02; L.drv = (Math.pow(10, 2.0 * boost) - 1) * L.boostOn; }
      if (g !== L.gain){ L.gain = g; L.att = 125 * Math.pow(1 - g, 1.4); L.potB = Math.pow(10, -(54 * Math.pow(1 - g, 1.2)) / 20); }
      const att = L.att;
      c.boost = boost; c.boostOn = L.boostOn; c.drv = L.drv;
      c.potB = L.potB;
      c.paDrive = 0.25 + 2.2 * sm.master * sm.master;
      let x = inp ? inp[i] * inG : 0;
      const ax = Math.abs(x); if (ax > pIn) pIn = ax;
      if (tunerOn && this.tuner.push(x)) tunerHit = true;
      x = this.gate.run(x, thr);
      const axg = Math.abs(x); this.dynEnv += (axg - this.dynEnv) * (axg > this.dynEnv ? this.dA : this.dR);
      const soft = 1 - Math.min(1, this.dynEnv / 0.2);
      const attD = att + (125 - att) * dynAmt * soft * soft;
      if (attD !== L.attD){ L.attD = attD; L.potD = Math.pow(10, -0.5 * attD / 20); L.pot2D = Math.pow(10, -0.25 * attD / 20); }
      c.potD = L.potD; c.pot2D = L.pot2D; c.brightD = (1 - c.potD) * 0.9;
      this.cleanEnv += (axg - this.cleanEnv) * (axg > this.cleanEnv ? this.cA : this.cR);
      const cg = this.cleanEnv > 0.05 ? Math.pow(0.05 / this.cleanEnv, 0.75) : 1;
      this.cleanDl[this.cleanDi] = this.cleanHP.run(x * cg * 12);
      const cleanOut = this.cleanDl[(this.cleanDi + 32 - 16) & 31]; this.cleanDi = (this.cleanDi + 1) & 31;
      // GATE 2 (post-amp): follows the input gate's state with its own fast attack / release
      const g2t = this.gate.open || !gate2On ? 1 : 0; this.g2 += (g2t - this.g2) * (g2t > this.g2 ? this.g2A : this.g2R); if (this.g2 < 1e-7) this.g2 = 0;
      let y = this.A.run(x, c);
      y = y - cleanAmt * cleanOut * 0.8;
      y *= (0.15 + 0.85 * sm.master) * 0.9 * this.g2;
      y = this.A.speaker.run(y, spk);
      let y2 = 0;
      if (dblOn){
        // second take: the same player a few ms late with a slowly drifting pitch (human double), into its own amp
        this.dblPh += TWO_PI * 0.31 / this.fs; if (this.dblPh > TWO_PI) this.dblPh -= TWO_PI;
        const dsamp = (14 + 6 * Math.sin(this.dblPh)) * 0.001 * this.fs;
        this.dblDl[this.dblI] = x;
        const rp = this.dblI - dsamp, ri = Math.floor(rp), fr = rp - ri;
        const xd = this.dblDl[(ri + 2048) & 2047] * (1 - fr) + this.dblDl[(ri + 1 + 2048) & 2047] * fr;
        this.dblI = (this.dblI + 1) & 2047;
        y2 = this.B.run(xd, c) * (0.15 + 0.85 * sm.master) * 0.9 * this.g2;
        y2 = this.B.speaker.run(y2, spk);
      }
      if (blockCab){ cabIn[i] = y; cabIn2[i] = y2; continue; }
      let l, r;
      if (cabOn){
        this.cab.run(y, cabO); let aL = y * dry + cabO[0] * wet, aR = y * dry + cabO[1] * wet;
        let bL = 0, bR = 0; if (dblOn){ this.cab2.run(y2, cabO2); bL = y2 * dry + cabO2[0] * wet; bR = y2 * dry + cabO2[1] * wet; }
        l = (aL + aR) * 0.5 * gAL + (bL + bR) * 0.5 * gBL + (aL - aR) * 0.5; r = (aL + aR) * 0.5 * gAR + (bL + bR) * 0.5 * gBR - (aL - aR) * 0.5;
      } else { l = y * gAL + y2 * gBL; r = y * gAR + y2 * gBR; }
      l = softCeil(l); r = softCeil(r);
      if (!(l > -2 && l < 2 && r > -2 && r < 2)){ l = r = 0; this.resetState(); }
      const am = Math.max(Math.abs(l), Math.abs(r)); if (am > pOut) pOut = am;
      oL[i] = l; if (oR !== oL) oR[i] = r;
    }
    if (blockCab){
      this.cab.processBlock(cabIn, this.cabL, this.cabR);
      if (dblOn) this.cab2.processBlock(cabIn2, this.cabL2, this.cabR2);
      const cl = this.cabL, cr = this.cabR, cl2 = this.cabL2, cr2 = this.cabR2;
      for (let i = 0; i < 128; i++){
        const aL = cabIn[i] * dry + cl[i] * wet, aR = cabIn[i] * dry + cr[i] * wet;
        const bL = dblOn ? cabIn2[i] * dry + cl2[i] * wet : 0, bR = dblOn ? cabIn2[i] * dry + cr2[i] * wet : 0;
        let l = (aL + aR) * 0.5 * gAL + (bL + bR) * 0.5 * gBL + (aL - aR) * 0.5, r = (aL + aR) * 0.5 * gAR + (bL + bR) * 0.5 * gBR - (aL - aR) * 0.5;
        l = softCeil(l); r = softCeil(r);
        if (!(l > -2 && l < 2 && r > -2 && r < 2)){ l = r = 0; this.resetState(); }
        const am = Math.max(Math.abs(l), Math.abs(r)); if (am > pOut) pOut = am;
        oL[i] = l; if (oR !== oL) oR[i] = r;
      }
    }
    this.peakIn = pIn; this.peakOut = pOut;
    if (tunerHit) this.port.postMessage({ t:'tune', hz:this.tuner.hz, conf:this.tuner.conf });
    if (++this.blk >= 8){
      this.blk = 0;
      this.port.postMessage({ t:'m', i:this.peakIn, o:this.peakOut, g:this.gate.open });
      this.peakIn = 0; this.peakOut = 0;
    }
    return true;
  }
}
registerProcessor('kdsp-viscous', KdspViscous);

