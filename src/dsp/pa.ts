/** The PA system: crossover, sub path, bass harmonics, tops with bus compression and saturation. */
import { Biquad } from "./biquad";
import { clamp, db, lerp, SR } from "./util";
import type { PaVoice } from "./venues";

export interface PaSettings {
  voice: PaVoice;
  /** Input gain, normalises the song to −16 LUFS. */
  input: number;
  width: number;
  /** Bass slider in dB. */
  bass: number;
  /** Treble slider in dB. */
  treble: number;
  /** Punch: amount of compression and saturation, 1 = default. */
  drive: number;
  wind: number;
}

/** 31-tap half-band filter for twofold oversampling. */
const HALF = ((): Float64Array => {
  const n = 31;
  const m = 15;
  const h = new Float64Array(n);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const x = i - m;
    const s = x === 0 ? 0.5 : Math.sin((Math.PI * x) / 2) / (Math.PI * x);
    const w = 0.42 + 0.5 * Math.cos((Math.PI * x) / (m + 1)) + 0.08 * Math.cos((2 * Math.PI * x) / (m + 1));
    h[i] = s * w;
    sum += h[i];
  }
  return h.map((v) => v / sum);
})();

/** Saturation with twofold oversampling, latency 15 samples. */
class Saturator {
  static readonly LATENCY = 15;
  private readonly up = new Float64Array(64);
  private readonly dn = new Float64Array(64);
  private p = 0;
  private q = 0;

  run(x: number, k: number): number {
    const { up, dn } = this;
    this.p = (this.p + 1) & 31;
    up[this.p] = up[this.p + 32] = x;
    let a = 0;
    let b = 0;
    const base = this.p + 32;
    for (let i = 0; i < 16; i++) a += HALF[i * 2] * up[base - i];
    for (let i = 0; i < 15; i++) b += HALF[i * 2 + 1] * up[base - i];
    a = shape(2 * a, k);
    b = shape(2 * b, k);
    this.q = (this.q + 2) & 31;
    const q0 = (this.q + 31) & 31;
    dn[q0] = dn[q0 + 32] = a;
    dn[this.q] = dn[this.q + 32] = b;
    let y = 0;
    // Output on the even phase, otherwise the signal would be off by half a sample
    const e = q0 + 32;
    for (let i = 0; i < 31; i++) y += HALF[i] * dn[e - i];
    return y;
  }
}

/** Soft, slightly asymmetric curve. Low levels stay unchanged. */
function shape(x: number, k: number): number {
  if (k < 1e-3) return x;
  const d = k * (x > 0 ? 1.06 : 1);
  return Math.tanh(x * d) / d;
}

const coef = (sec: number): number => Math.exp(-1 / (sec * SR));

export class PaCore {
  /** Fixed delay of all outputs in samples. */
  static readonly LATENCY = Saturator.LATENCY;

  private cur: PaSettings;
  private target: PaSettings;
  private readonly lpM = [new Biquad(), new Biquad()];
  private readonly hpMS = [new Biquad(), new Biquad()];
  private readonly rumble = new Biquad();
  private readonly subEq = new Biquad();
  private readonly tops = [new Biquad(), new Biquad(), new Biquad(), new Biquad(), new Biquad()];
  private readonly harmHp = [new Biquad(), new Biquad()];
  private readonly harmLp = new Biquad();
  private readonly side = new Biquad();
  private readonly windShelf = [new Biquad(), new Biquad()];
  private readonly satL = new Saturator();
  private readonly satR = new Saturator();
  private readonly subDelay = new Float64Array(16);
  private sp = 0;
  private subEnv = 0;
  private subGr = 1;
  private harmEnv = 0;
  private dc = 0;
  private rms = 0;
  private gr = 1;
  private grSlow = 1;
  private count = 0;
  /** Precomputed gains, renewed with every filter update. */
  private subLin = 1;
  private harmLin = 1;
  private settled = false;
  private goal = 1;
  private subWant = 1;

  constructor(s: PaSettings) {
    this.cur = structuredCloneSettings(s);
    this.target = structuredCloneSettings(s);
    this.update(1);
    this.weather(0);
  }

  set(s: PaSettings): void {
    this.target = structuredCloneSettings(s);
    this.settled = false;
  }

  private tick(clock: number): void {
    if (!this.settled) {
      this.update(0.12);
      this.settled = this.close();
      if (this.settled) this.update(1);
    }
    if (this.cur.wind > 0.01 || !this.settled) this.weather(clock);
    this.clean();
  }

  private close(): boolean {
    const flat = (s: PaSettings): number[] => {
      const v = s.voice;
      return [
        s.input, s.width, s.bass, s.treble, s.drive, s.wind, v.crossover / 50, v.subGain, v.subLow / 20, v.lowpass / 5000, v.drive,
        v.ratio, v.threshold, v.harmonics, v.lowMid.f / 100, v.lowMid.g, v.presence.f / 1000, v.presence.g, v.high.f / 3000, v.high.g,
      ];
    };
    const a = flat(this.cur);
    return flat(this.target).every((x, i) => Math.abs(x - a[i]) < 0.004);
  }

  /** Glides all values to their targets and recomputes the filters. Every 128 samples. */
  private update(a: number): void {
    const c = this.cur;
    const t = this.target;
    const g = (x: number, y: number): number => lerp(x, y, a);
    c.input = g(c.input, t.input);
    c.width = g(c.width, t.width);
    c.bass = g(c.bass, t.bass);
    c.treble = g(c.treble, t.treble);
    c.drive = g(c.drive, t.drive);
    c.wind = g(c.wind, t.wind);
    const v = c.voice;
    const u = t.voice;
    v.crossover = g(v.crossover, u.crossover);
    v.subGain = g(v.subGain, u.subGain);
    v.subLow = g(v.subLow, u.subLow);
    v.lowpass = g(v.lowpass, u.lowpass);
    v.drive = g(v.drive, u.drive);
    v.ratio = g(v.ratio, u.ratio);
    v.threshold = g(v.threshold, u.threshold);
    v.harmonics = g(v.harmonics, u.harmonics);
    for (const k of ["lowMid", "presence", "high"] as const) {
      v[k].f = g(v[k].f, u[k].f);
      v[k].g = g(v[k].g, u[k].g);
    }
    this.subLin = db(v.subGain + c.bass);
    this.harmLin = v.harmonics * db(v.subGain * 0.5 + c.bass * 0.8);
    for (const f of this.lpM) f.set("low", v.crossover, Math.SQRT1_2);
    for (const f of this.hpMS) f.set("high", v.crossover, Math.SQRT1_2);
    this.rumble.set("high", v.subLow, 0.8);
    this.subEq.set("peak", 56, 0.9, 1.5 + c.bass * 0.25);
    this.tops[0].set("lowshelf", 150, 0.7, clamp(c.bass, -8, 8) * 0.45 + 1);
    this.tops[1].set("peak", v.lowMid.f, 0.9, v.lowMid.g);
    this.tops[2].set("peak", v.presence.f, 0.7, v.presence.g);
    this.tops[3].set("highshelf", v.high.f, 0.7, v.high.g + c.treble);
    this.tops[4].set("low", v.lowpass, 0.62);
    for (const f of this.harmHp) f.set("high", v.crossover * 1.15, Math.SQRT1_2);
    this.harmLp.set("low", 330, 0.6);
    this.side.set("high", 170, 0.6);
  }

  private weather(clock: number): void {
    // Wind: very slow, irregular change in treble, different left and right.
    for (let ch = 0; ch < 2; ch++) {
      const p = ch * 1.9;
      const w =
        0.5 * Math.sin(2 * Math.PI * 0.071 * clock + p) +
        0.3 * Math.sin(2 * Math.PI * 0.163 * clock + 2.1 * p + 1) +
        0.2 * Math.sin(2 * Math.PI * 0.317 * clock + 3.7 * p + 2);
      this.windShelf[ch].set("highshelf", 4200, 0.5, -this.cur.wind * (0.5 + 0.5 * w));
    }
  }

  private clean(): void {
    for (const f of [...this.lpM, ...this.hpMS, ...this.tops, ...this.harmHp, ...this.windShelf]) f.clean();
    for (const f of [this.rumble, this.subEq, this.harmLp, this.side]) f.clean();
    for (const k of ["subEnv", "harmEnv", "rms", "gr", "grSlow", "subGr", "dc"] as const)
      if (!Number.isFinite(this[k])) this[k] = k === "gr" || k === "grSlow" || k === "subGr" ? 1 : 0;
  }

  /**
   * Outputs: room feed L/R (tops), direct feed L/R (tops with wind), subwoofer mono.
   * `clock` is the song time in seconds at the start of the block.
   */
  process(
    inL: Float32Array,
    inR: Float32Array,
    room: [Float32Array, Float32Array],
    direct: [Float32Array, Float32Array],
    sub: Float32Array,
    n: number,
    clock: number,
  ): void {
    const a20 = coef(0.018);
    const r140 = coef(0.13);
    const rmsC = coef(0.012);
    const att = coef(0.028);
    const rel = coef(0.16);
    const relSlow = coef(0.7);
    const envA = coef(0.004);
    const envR = coef(0.07);
    for (let i = 0; i < n; i++) {
      if ((this.count++ & 127) === 0) this.tick(clock + i / SR);
      const c = this.cur;
      const v = c.voice;
      let l = inL[i] * c.input;
      let r = inR[i] * c.input;
      if (!Number.isFinite(l)) l = 0;
      if (!Number.isFinite(r)) r = 0;
      const m = (l + r) * 0.5;
      const s = (l - r) * 0.5 * c.width;

      // Linkwitz-Riley 4th order: sub mono, side signal only in the tops
      const low = this.lpM[1].run(this.lpM[0].run(m, 0), 0);
      let tm = this.hpMS[1].run(this.hpMS[0].run(m, 0), 0);
      const ts = this.hpMS[1].run(this.hpMS[0].run(s, 1), 1);

      // Sub path: the compressor lets the kick attack through, followed by soft limiting
      let b = this.subEq.run(this.rumble.run(low, 0), 0);
      const ab = Math.abs(b);
      this.subEnv = ab > this.subEnv ? lerp(ab, this.subEnv, envA) : lerp(ab, this.subEnv, envR);
      const want = this.subWant;
      this.subGr = want < this.subGr ? lerp(want, this.subGr, a20) : lerp(want, this.subGr, r140);
      b *= this.subGr * this.subLin;
      b = shape(b, 0.55 * c.drive);

      // Bass harmonics: generated independently of level so small headphones carry the punch too
      this.harmEnv = ab > this.harmEnv ? lerp(ab, this.harmEnv, envA) : lerp(ab, this.harmEnv, envR);
      const x = low / (this.harmEnv + 1e-4);
      const y = x * x * 0.55 + Math.tanh(2.2 * x) * 0.6;
      this.dc = lerp(y, this.dc, 0.9985);
      let harm = (y - this.dc) * this.harmEnv * this.subGr;
      harm = this.harmLp.run(this.harmHp[1].run(this.harmHp[0].run(harm, 0), 0), 0);
      tm += harm * this.harmLin;

      let tl = tm + ts;
      let tr = tm - ts;
      for (const f of this.tops) {
        tl = f.run(tl, 0);
        tr = f.run(tr, 1);
      }

      // Bus compression with bass filtered from the sidechain: the kick does not push the vocals away
      const key = this.side.run(Math.max(Math.abs(tl), Math.abs(tr)) * Math.sign(tl + tr || 1), 0);
      this.rms = lerp(key * key, this.rms, rmsC);
      if ((this.count & 7) === 0) {
        const o = 10 * Math.log10(this.rms + 1e-10) - v.threshold;
        const kneed = o <= -4 ? 0 : o >= 4 ? o : ((o + 4) * (o + 4)) / 16;
        this.goal = db(-kneed * (1 - 1 / v.ratio) * Math.min(1.4, c.drive));
        const over = this.subEnv / 0.2;
        this.subWant = over > 1 ? Math.pow(over, -0.5 * c.drive) : 1;
      }
      const goal = this.goal;
      this.gr = goal < this.gr ? lerp(goal, this.gr, att) : lerp(goal, this.gr, rel);
      this.grSlow = lerp(this.gr, this.grSlow, relSlow);
      const g = Math.sqrt(this.gr * this.grSlow) * 1.25;
      const k = v.drive * c.drive;
      tl = this.satL.run(tl * g, k);
      tr = this.satR.run(tr * g, k);

      room[0][i] = tl;
      room[1][i] = tr;
      direct[0][i] = this.windShelf[0].run(tl, 0);
      direct[1][i] = this.windShelf[1].run(tr, 1);
      sub[i] = this.subDelay[this.sp];
      this.subDelay[this.sp] = b;
      this.sp = (this.sp + 1) % Saturator.LATENCY;
    }
  }
}

function structuredCloneSettings(s: PaSettings): PaSettings {
  const v = s.voice;
  return { ...s, voice: { ...v, lowMid: { ...v.lowMid }, presence: { ...v.presence }, high: { ...v.high } } };
}
