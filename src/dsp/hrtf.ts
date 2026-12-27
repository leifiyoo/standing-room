import { FFT } from "./fft";
import { clamp, type Vec3 } from "./util";

const N = 512;

export type OutputMode = "headphones" | "speakers";

export interface EarFilter {
  /** Complex spectra (512-point FFT) of the minimum-phase ear filters. */
  re: [Float64Array, Float64Array];
  im: [Float64Array, Float64Array];
  /** Delay per ear in samples. */
  delay: [number, number];
}

/** Direction filters for both ears. Coordinates: x front, y left, z up. */
export class Hrtf {
  private readonly count: number;
  private readonly dir: Float32Array;
  private readonly re: Float64Array[] = [];
  private readonly im: Float64Array[] = [];

  constructor(data: ArrayBuffer) {
    const head = new Uint32Array(data, 0, 3);
    this.count = head[0];
    const taps = head[1];
    this.dir = new Float32Array(data, 12, this.count * 5);
    const ir = new Float32Array(data, 12 + this.count * 20, this.count * 2 * taps);
    const fft = new FFT(N);
    for (let i = 0; i < this.count * 2; i++) {
      const re = new Float64Array(N);
      const im = new Float64Array(N);
      for (let t = 0; t < taps; t++) re[t] = ir[i * taps + t];
      fft.forward(re, im);
      this.re.push(re);
      this.im.push(im);
    }
  }

  /** Blends the three closest measured directions. */
  at(d: Vec3): EarFilter {
    const best = [-1, -1, -1];
    const dots = [-2, -2, -2];
    for (let i = 0; i < this.count; i++) {
      const p = this.dir[i * 5] * d[0] + this.dir[i * 5 + 1] * d[1] + this.dir[i * 5 + 2] * d[2];
      if (p > dots[2]) {
        let k = 2;
        while (k > 0 && p > dots[k - 1]) {
          dots[k] = dots[k - 1];
          best[k] = best[k - 1];
          k--;
        }
        dots[k] = p;
        best[k] = i;
      }
    }
    const w = dots.map((p) => 1 / (Math.acos(clamp(p, -1, 1)) + 0.01));
    const sum = w[0] + w[1] + w[2];
    const out: EarFilter = {
      re: [new Float64Array(N), new Float64Array(N)],
      im: [new Float64Array(N), new Float64Array(N)],
      delay: [0, 0],
    };
    for (let k = 0; k < 3; k++) {
      const g = w[k] / sum;
      for (let e = 0; e < 2; e++) {
        const sr = this.re[best[k] * 2 + e];
        const si = this.im[best[k] * 2 + e];
        for (let i = 0; i < N; i++) {
          out.re[e][i] += g * sr[i];
          out.im[e][i] += g * si[i];
        }
        out.delay[e] += g * this.dir[best[k] * 5 + 3 + e];
      }
    }
    return out;
  }

  /**
   * Cross-power of both ears in the diffuse field, weighted by direction of arrival.
   * Returns the Cholesky triangle per frequency, which creates the reverb with natural
   * coherence between the ears: connected in the lows, decorrelated in the highs.
   */
  diffuse(weight: (d: Vec3) => number): { a: Float64Array; bRe: Float64Array; bIm: Float64Array; c: Float64Array } {
    const H = N / 2 + 1;
    const ll = new Float64Array(H);
    const rr = new Float64Array(H);
    const xr = new Float64Array(H);
    const xi = new Float64Array(H);
    let total = 0;
    for (let i = 0; i < this.count; i++) {
      const w = weight([this.dir[i * 5], this.dir[i * 5 + 1], this.dir[i * 5 + 2]]);
      if (w <= 0) continue;
      total += w;
      const itd = this.dir[i * 5 + 4] - this.dir[i * 5 + 3];
      const lr = this.re[i * 2];
      const li = this.im[i * 2];
      const r0 = this.re[i * 2 + 1];
      const i0 = this.im[i * 2 + 1];
      for (let k = 0; k < H; k++) {
        const ph = (-2 * Math.PI * k * itd) / N;
        const cs = Math.cos(ph);
        const sn = Math.sin(ph);
        const re = r0[k] * cs - i0[k] * sn;
        const im = r0[k] * sn + i0[k] * cs;
        ll[k] += w * (lr[k] * lr[k] + li[k] * li[k]);
        rr[k] += w * (re * re + im * im);
        xr[k] += w * (re * lr[k] + im * li[k]);
        xi[k] += w * (im * lr[k] - re * li[k]);
      }
    }
    const a = new Float64Array(H);
    const bRe = new Float64Array(H);
    const bIm = new Float64Array(H);
    const c = new Float64Array(H);
    for (let k = 0; k < H; k++) {
      a[k] = Math.sqrt(ll[k] / total);
      bRe[k] = xr[k] / total / a[k];
      bIm[k] = xi[k] / total / a[k];
      c[k] = Math.sqrt(Math.max(0, rr[k] / total - bRe[k] * bRe[k] - bIm[k] * bIm[k]));
    }
    return { a, bRe, bIm, c };
  }
}

/** Speaker mode: directions are placed on the stereo base, entirely without HRTF. */
export function speakerGains(d: Vec3): [number, number] {
  const pan = clamp(d[1] / 0.75, -1, 1);
  const back = d[0] < 0 ? 0.75 : 1;
  const a = ((1 - pan) * Math.PI) / 4;
  return [Math.cos(a) * back, Math.sin(a) * back];
}
