/** Song analysis: loudness, beats, quiet passages, build-ups and drops. Runs in a worker. */
import { FFT } from "./fft";
import { gated, Loudness, lufs } from "./loudness";
import { clamp, smoothstep, SR } from "./util";

const N = 2048;
const HOP = 512;
export const FPS = SR / HOP;

export interface SongAnalysis {
  duration: number;
  /** Integrated loudness in LUFS and true peak (linear). */
  loudness: number;
  peak: number;
  /** Audible start and end in seconds. */
  start: number;
  end: number;
  /** Does the song end in a fade-out? */
  fadeOut: boolean;
  /** Curves with 10 values per second: loudness relative to the song average, and bass share in dB. */
  level: Float32Array;
  bass: Float32Array;
  /** 0 = loud, 1 = quiet passage. */
  calm: Float32Array;
  beats: { time: number; confidence: number; accent: number }[];
  bpm: number;
  /** 0..1: how reliably the beat was detected overall. */
  beatConfidence: number;
  events: { time: number; type: "drop" | "build" | "break"; strength: number }[];
  /** Waveform: peak, loudness and bass share per slot, 0..1. */
  wave: { peak: Float32Array; rms: Float32Array; bass: Float32Array };
}

export class SongAnalyzer {
  private readonly loud = new Loudness();
  private readonly fft = new FFT(N);
  private readonly win = new Float64Array(N);
  private readonly buf = new Float32Array(N);
  private fill = 0;
  private samples = 0;
  private readonly prev: Float64Array;
  private readonly edges: number[];
  private readonly flux: number[] = [];
  private readonly snare: number[] = [];
  private readonly low: number[] = [];
  private readonly re = new Float64Array(N);
  private readonly im = new Float64Array(N);
  private readonly fine: { p: number; e: number }[] = [];
  private fp = 0;
  private fe = 0;
  private fn = 0;

  constructor() {
    for (let i = 0; i < N; i++) this.win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N);
    const bands = 36;
    const mel = (f: number): number => 1127 * Math.log(1 + f / 700);
    this.edges = Array.from({ length: bands + 1 }, (_, i) => {
      const m = mel(35) + ((mel(12000) - mel(35)) * i) / bands;
      return Math.round(((700 * (Math.exp(m / 1127) - 1)) / SR) * N);
    });
    for (let i = 1; i < this.edges.length; i++) this.edges[i] = Math.max(this.edges[i], this.edges[i - 1] + 1);
    this.prev = new Float64Array(bands);
  }

  push(l: Float32Array, r: Float32Array): void {
    this.loud.push(l, r);
    for (let i = 0; i < l.length; i++) {
      const m = (l[i] + r[i]) * 0.5;
      const a = Math.max(Math.abs(l[i]), Math.abs(r[i]));
      if (a > this.fp) this.fp = a;
      this.fe += l[i] * l[i] + r[i] * r[i];
      if (++this.fn === 480) {
        this.fine.push({ p: this.fp, e: this.fe / 960 });
        this.fp = this.fe = this.fn = 0;
      }
      this.buf[this.fill++] = m;
      if (this.fill === N) {
        this.frame();
        this.buf.copyWithin(0, HOP);
        this.fill = N - HOP;
      }
    }
    this.samples += l.length;
  }

  private frame(): void {
    const { re, im } = this;
    for (let i = 0; i < N; i++) {
      re[i] = this.buf[i] * this.win[i];
      im[i] = 0;
    }
    this.fft.forward(re, im);
    let flux = 0;
    let snare = 0;
    let low = 0;
    for (let b = 0; b < this.prev.length; b++) {
      let e = 0;
      for (let k = this.edges[b]; k < this.edges[b + 1]; k++) e += re[k] * re[k] + im[k] * im[k];
      if (b < 3) low += e;
      const v = Math.log(1 + 40 * Math.sqrt(e / (this.edges[b + 1] - this.edges[b])) / 32);
      const d = Math.max(0, v - this.prev[b]);
      flux += d * (b < 3 ? 1.8 : 1);
      if (b > 14 && b < 30) snare += d;
      this.prev[b] = v;
    }
    this.flux.push(flux);
    this.snare.push(snare);
    this.low.push(low);
  }

  finish(): SongAnalysis {
    const duration = this.samples / SR;
    const blocks = this.loud.blocks;
    const loudness = gated(blocks);
    const n = Math.max(1, blocks.length);
    const level = new Float32Array(n);
    const bass = new Float32Array(n);
    const inst = blocks.map((e) => lufs(e) - loudness);
    const lowDb = Array.from({ length: n }, (_, i) => {
      const a = Math.floor((i / 10) * FPS);
      let s = 0;
      let c = 0;
      for (let k = a; k < a + FPS / 10 && k < this.low.length; k++, c++) s += this.low[k];
      return 10 * Math.log10(s / Math.max(1, c) + 1e-6);
    });
    const lowRef = percentile(lowDb, 0.8);
    for (let i = 0; i < n; i++) {
      level[i] = meanDb(inst, i - 8, i + 9);
      bass[i] = clamp(meanDb(lowDb, i - 4, i + 5) - lowRef, -40, 12);
    }
    const audible = (i: number): boolean => inst[i] > -26;
    let first = 0;
    while (first < n - 1 && !audible(first)) first++;
    let last = n - 1;
    while (last > first && !audible(last)) last--;
    const start = first / 10;
    const end = Math.min(duration, (last + 1) / 10);

    const calm = new Float32Array(n);
    const slow = Array.from({ length: n }, (_, i) => meanDb(inst, i - 15, i + 16));
    for (let i = 0; i < n; i++) calm[i] = smoothstep(-4, -11, slow[i]);

    // Fade-out: steadily quieter over eight seconds, without a clear final chord
    const tail = [8, 6, 4, 2].map((s) => meanDb(inst, last - s * 10, last - s * 10 + 15));
    const fadeOut = duration > 25 && tail.every((v, i) => i === 0 || v < tail[i - 1] - 1) && tail[3] < tail[0] - 9;

    const tempo = this.beats();
    return {
      duration,
      loudness,
      peak: this.loud.peak,
      start,
      end,
      fadeOut,
      level,
      bass,
      calm,
      ...tempo,
      events: findEvents(inst, lowDb, tempo.beats, start, end),
      wave: this.wave(),
    };
  }

  private beats(): Pick<SongAnalysis, "beats" | "bpm" | "beatConfidence"> {
    const none = { beats: [], bpm: 0, beatConfidence: 0 };
    const F = this.flux.length;
    if (F < FPS * 8) return none;
    // Onset strength against the local average
    const o = new Float64Array(F);
    const w = Math.round(FPS * 0.5);
    let sum = 0;
    for (let i = 0; i < Math.min(w, F); i++) sum += this.flux[i];
    for (let i = 0; i < F; i++) {
      if (i + w < F) sum += this.flux[i + w];
      if (i - w - 1 >= 0) sum -= this.flux[i - w - 1];
      const c = Math.min(F - 1, i + w) - Math.max(0, i - w) + 1;
      o[i] = Math.max(0, this.flux[i] - (sum / c) * 1.1);
    }
    const mean = o.reduce((a, b) => a + b, 0) / F;
    if (mean < 1e-4) return none;
    const cap = mean * 12;
    for (let i = 0; i < F; i++) o[i] = Math.min(o[i], cap) / mean;

    // Tempo from autocorrelation, favouring 90 to 150 beats per minute
    const min = Math.floor((60 / 210) * FPS);
    const max = Math.ceil((60 / 55) * FPS);
    const ac = new Float64Array(max * 2 + 3);
    for (let lag = min - 1; lag < ac.length; lag++) {
      let s = 0;
      for (let i = 0; i + lag < F; i += 1) s += o[i] * o[i + lag];
      ac[lag] = s / (F - lag);
    }
    let zero = 0;
    for (let i = 0; i < F; i++) zero += o[i] * o[i];
    zero /= F;
    let best = min;
    let score = -1;
    for (let lag = min; lag <= max; lag++) {
      const bpm = (60 * FPS) / lag;
      const prior = Math.exp(-0.5 * (Math.log2(bpm / 118) / 0.7) ** 2);
      const v = (ac[lag] + 0.5 * Math.max(ac[lag * 2 - 1], ac[lag * 2], ac[lag * 2 + 1])) * prior;
      if (v > score) {
        score = v;
        best = lag;
      }
    }
    const [a, b, c] = [ac[best - 1], ac[best], ac[best + 1]];
    const den = a - 2 * b + c;
    const period = best + (Math.abs(den) > 1e-9 ? clamp((0.5 * (a - c)) / den, -0.5, 0.5) : 0);
    const periodicity = clamp((b - 1) / Math.max(0.5, zero - 1), 0, 1);

    // Beat sequence by dynamic programming (Ellis 2007)
    const cum = new Float64Array(F);
    const back = new Int32Array(F).fill(-1);
    const lo = Math.round(period * 0.6);
    const hi = Math.round(period * 1.7);
    for (let i = 0; i < F; i++) {
      let bs = 0;
      let bi = -1;
      for (let d = lo; d <= hi && i - d >= 0; d++) {
        const x = Math.log(d / period);
        const v = cum[i - d] - 90 * x * x;
        if (v > bs) {
          bs = v;
          bi = i - d;
        }
      }
      const on = Math.max(o[i], (o[i - 1] ?? 0) * 0.6, (o[i + 1] ?? 0) * 0.6);
      cum[i] = on + bs;
      back[i] = bi;
    }
    let p = F - 1;
    for (let i = Math.max(0, F - hi); i < F; i++) if (cum[i] > cum[p]) p = i;
    const idx: number[] = [];
    while (p >= 0) {
      idx.push(p);
      p = back[p];
    }
    idx.reverse();
    if (idx.length < 8) return none;

    const peakAt = (i: number, r: number): number => {
      let m = 0;
      for (let k = Math.max(0, i - r); k <= Math.min(F - 1, i + r); k++) m = Math.max(m, o[k]);
      return m;
    };
    const on = idx.map((i) => peakAt(i, 2));
    const off = idx.map((i) => peakAt(Math.round(i + period * 0.37), 1) * 0.5 + peakAt(Math.round(i + period * 0.63), 1) * 0.5);
    const accent = idx.map((i) => {
      let m = 0;
      for (let k = Math.max(0, i - 2); k <= Math.min(F - 1, i + 2); k++) m = Math.max(m, this.snare[k]);
      return m;
    });
    const conf = idx.map((_, k) => {
      let s = 0;
      let f = 0;
      let hit = 0;
      let n = 0;
      let jitter = 0;
      for (let j = Math.max(0, k - 8); j <= Math.min(idx.length - 1, k + 8); j++) {
        s += on[j];
        f += off[j];
        if (on[j] > 1.6) hit++;
        n++;
        if (j > 0) jitter += Math.abs((idx[j] - idx[j - 1]) / period - 1);
      }
      const contrast = smoothstep(1.3, 3, s / (f + n * 0.4));
      const steady = 1 - smoothstep(0.03, 0.09, jitter / n);
      return contrast * steady * smoothstep(0.45, 0.8, hit / n);
    });
    const overall = conf.reduce((x, y) => x + y, 0) / conf.length;
    // Centre of the FFT frame window, onsets sit slightly before it
    const time = (i: number): number => (i * HOP + N * 0.62) / SR;
    // Smooth the beat times: clapping follows the pulse, not every grid error
    const t = idx.map(time);
    const smooth = t.map((v, k) => {
      if (k < 2 || k > t.length - 3) return v;
      return (t[k - 2] + t[k - 1] + v + t[k + 1] + t[k + 2]) / 5;
    });
    return {
      beats: smooth.map((v, k) => ({ time: v, confidence: conf[k], accent: accent[k] })),
      bpm: (60 * FPS) / period,
      beatConfidence: overall * smoothstep(0.03, 0.18, periodicity),
    };
  }

  private wave(): SongAnalysis["wave"] {
    const bins = 900;
    const F = this.fine.length;
    const peak = new Float32Array(bins);
    const rms = new Float32Array(bins);
    const bass = new Float32Array(bins);
    if (!F) return { peak, rms, bass };
    const total = percentile(this.low, 0.95) + 1e-9;
    for (let b = 0; b < bins; b++) {
      const from = Math.floor((b * F) / bins);
      const to = Math.max(from + 1, Math.floor(((b + 1) * F) / bins));
      let e = 0;
      for (let i = from; i < to && i < F; i++) {
        peak[b] = Math.max(peak[b], this.fine[i].p);
        e += this.fine[i].e;
      }
      rms[b] = Math.sqrt(e / (to - from));
      const k = Math.min(this.low.length - 1, Math.floor((b * this.low.length) / bins));
      bass[b] = k >= 0 ? clamp(Math.sqrt(this.low[k] / total), 0, 1) : 0;
    }
    const m = Math.max(1e-6, ...peak);
    for (let b = 0; b < bins; b++) {
      peak[b] /= m;
      rms[b] /= m;
    }
    return { peak, rms, bass };
  }
}

function percentile(a: ArrayLike<number>, p: number): number {
  const s = Array.from(a).sort((x, y) => x - y);
  return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : 0;
}

/** Energy average of dB values in the range [a, b). */
function meanDb(x: number[], a: number, b: number): number {
  let s = 0;
  let n = 0;
  for (let i = Math.max(0, a); i < Math.min(x.length, b); i++, n++) s += Math.pow(10, x[i] / 10);
  return n ? 10 * Math.log10(s / n + 1e-9) : -60;
}

function findEvents(
  level: number[],
  low: number[],
  beats: SongAnalysis["beats"],
  start: number,
  end: number,
): SongAnalysis["events"] {
  const n = level.length;
  const out: SongAnalysis["events"] = [];
  const score = new Float64Array(n);
  const fall = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / 10;
    if (t < start + 6 || t > end - 4) continue;
    const dl = meanDb(level, i, i + 40) - meanDb(level, i - 40, i - 3);
    const db = clamp(meanDb(low, i, i + 40) - meanDb(low, i - 40, i - 3), -20, 20);
    const after = meanDb(level, i, i + 40);
    if (after > -3) score[i] = dl + db * 0.35;
    fall[i] = -(dl + db * 0.25);
  }
  const pick = (s: Float64Array, thr: number, gap: number): number[] => {
    const cand = Array.from(s.keys()).filter((i) => s[i] > thr);
    cand.sort((a, b) => s[b] - s[a]);
    const res: number[] = [];
    for (const i of cand) if (res.every((j) => Math.abs(i - j) > gap)) res.push(i);
    return res.sort((a, b) => a - b);
  };
  for (const i of pick(score, 4.5, 120)) {
    // Exact entry: the largest jump nearby, on the closest beat if possible
    let at = i;
    let jump = -99;
    for (let k = Math.max(3, i - 12); k < Math.min(n - 3, i + 13); k++) {
      const j = meanDb(level, k, k + 3) - meanDb(level, k - 3, k) + 0.4 * (meanDb(low, k, k + 3) - meanDb(low, k - 3, k));
      if (j > jump) {
        jump = j;
        at = k;
      }
    }
    let t = at / 10;
    const near = beats.reduce((b, x) => (Math.abs(x.time - t) < Math.abs(b - t) ? x.time : b), -99);
    if (Math.abs(near - t) < 0.2) t = near;
    const strength = smoothstep(3.5, 11, score[i]);
    // Build-up before it: level or density rises over several seconds
    const rise = meanDb(level, at - 25, at) - meanDb(level, at - 90, at - 60);
    if (rise > 1.5) out.push({ time: Math.max(start, t - 7), type: "build", strength: clamp(rise / 8, 0.2, 1) });
    out.push({ time: t, type: "drop", strength });
  }
  for (const i of pick(fall, 5.5, 150)) out.push({ time: i / 10, type: "break", strength: smoothstep(5, 13, fall[i]) });
  return out.sort((a, b) => a.time - b.time);
}
