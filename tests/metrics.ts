import { FFT } from "../src/dsp/fft";
import { SR } from "../src/dsp/util";

/** Band filter in the frequency domain, cosine-shaped slopes. */
export function band(x: Float32Array, lo: number, hi: number): Float32Array {
  let n = 1;
  while (n < x.length + 8192) n *= 2;
  const f = new FFT(n);
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  re.set(x);
  f.forward(re, im);
  for (let k = 0; k <= n / 2; k++) {
    const hz = (k * SR) / n;
    const a = Math.min(1, Math.max(0, (Math.log2(hz / lo + 1e-9) + 0.17) / 0.34));
    const b = Math.min(1, Math.max(0, (0.17 - Math.log2(hz / hi + 1e-9)) / 0.34));
    const g = Math.sin((a * Math.PI) / 2) * Math.sin((b * Math.PI) / 2);
    re[k] *= g;
    im[k] *= g;
    if (k > 0 && k < n / 2) {
      re[n - k] *= g;
      im[n - k] *= g;
    }
  }
  f.inverse(re, im);
  return Float32Array.from(re.subarray(0, x.length));
}

export const energy = (x: Float32Array, a = 0, b = x.length): number => {
  let s = 0;
  for (let i = Math.max(0, a); i < Math.min(b, x.length); i++) s += x[i] * x[i];
  return s;
};
export const dB = (e: number): number => 10 * Math.log10(e + 1e-20);

/** Reverb time from backward-integrated energy, extrapolated to 60 dB. */
export function rt(x: Float32Array, from = -5, to = -25): number {
  const c = new Float64Array(x.length);
  let s = 0;
  for (let i = x.length - 1; i >= 0; i--) c[i] = s += x[i] * x[i];
  const pts: [number, number][] = [];
  for (let i = 0; i < x.length; i += 48) {
    const v = 10 * Math.log10(c[i] / c[0] + 1e-20);
    if (v <= from && v >= to) pts.push([i / SR, v]);
  }
  if (pts.length < 4) return 0;
  const mx = pts.reduce((a, p) => a + p[0], 0) / pts.length;
  const my = pts.reduce((a, p) => a + p[1], 0) / pts.length;
  const k = pts.reduce((a, p) => a + (p[0] - mx) * (p[1] - my), 0) / pts.reduce((a, p) => a + (p[0] - mx) ** 2, 0);
  return -60 / k;
}

export function corr(a: Float32Array, b: Float32Array, from = 0, to = a.length): number {
  let ab = 0;
  let aa = 0;
  let bb = 0;
  for (let i = from; i < Math.min(to, a.length); i++) {
    ab += a[i] * b[i];
    aa += a[i] * a[i];
    bb += b[i] * b[i];
  }
  return ab / Math.sqrt(aa * bb + 1e-30);
}

/** Average power spectrum in octaves, in dB. */
export function octaves(x: Float32Array, bands = [63, 125, 250, 500, 1000, 2000, 4000, 8000]): number[] {
  return bands.map((f) => dB(energy(band(x, f / Math.SQRT2, f * Math.SQRT2)) / x.length));
}

/** Spectral ripple: high values hint at metallic ringing or comb filtering. */
export function ringing(x: Float32Array, from: number, len: number): number {
  const n = 16384;
  const f = new FFT(n);
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  for (let i = 0; i < Math.min(len, n); i++) re[i] = (x[from + i] ?? 0) * Math.sin((Math.PI * i) / Math.min(len, n));
  f.forward(re, im);
  let max = 0;
  const p: number[] = [];
  for (let k = 0; k < n / 2; k++) p.push(re[k] * re[k] + im[k] * im[k]);
  for (let k = Math.round((300 * n) / SR); k < (6000 * n) / SR; k++) {
    let s = 0;
    for (let j = k - 40; j <= k + 40; j++) s += p[j];
    max = Math.max(max, p[k] / (s / 81));
  }
  return 10 * Math.log10(max);
}

export function badSamples(ch: Float32Array[]): { nan: number; gap: number; clip: number } {
  let nan = 0;
  let clip = 0;
  let gap = 0;
  let run = 0;
  for (let i = 0; i < ch[0].length; i++) {
    let zero = true;
    for (const c of ch) {
      if (!Number.isFinite(c[i])) nan++;
      if (Math.abs(c[i]) >= 1) clip++;
      if (c[i] !== 0) zero = false;
    }
    run = zero ? run + 1 : 0;
    gap = Math.max(gap, run);
  }
  return { nan, clip, gap };
}
