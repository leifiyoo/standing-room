/** Fully synthetic test song free of third-party rights: intro, verse, build-up, drop, quiet part, drop, ending. */
import { rng, SR } from "../src/dsp/util";

export const BPM = 122;
export const BEAT = 60 / BPM;
/** Sections in bars of four beats. */
export const FORM = [
  ["intro", 4],
  ["verse", 8],
  ["build", 4],
  ["drop", 8],
  ["quiet", 6],
  ["build", 4],
  ["drop", 8],
] as const;

export function demoSong(): { l: Float32Array; r: Float32Array; sections: { name: string; time: number }[] } {
  const bars = FORM.reduce((a, f) => a + f[1], 0);
  const len = Math.round((bars * 4 * BEAT + 2.5) * SR);
  const l = new Float64Array(len);
  const r = new Float64Array(len);
  const rand = rng(12);
  const noise = (): number => rand() * 2 - 1;
  const mix = (at: number, n: number, f: (t: number, i: number) => number, pan = 0, g = 1): void => {
    const s = Math.round(at * SR);
    const gl = g * Math.cos(((pan + 1) * Math.PI) / 4) * Math.SQRT2;
    const gr = g * Math.sin(((pan + 1) * Math.PI) / 4) * Math.SQRT2;
    for (let i = 0; i < n * SR && s + i < len; i++) {
      const v = f(i / SR, i);
      l[s + i] += v * gl;
      r[s + i] += v * gr;
    }
  };
  const roots = [45, 41, 48, 43];
  const hz = (m: number): number => 440 * Math.pow(2, (m - 69) / 12);
  const kick = (t: number, g: number): void => mix(t, 0.35, (x) => Math.sin(2 * Math.PI * (48 * x + 9 * (1 - Math.exp(-x * 38)))) * Math.exp(-x * 9) + (x < 0.004 ? noise() * 0.3 : 0), 0, g);
  const snare = (t: number, g: number): void => {
    let z = 0;
    mix(t, 0.25, (x) => {
      const n = noise();
      const h = n - z;
      z = n;
      return (h * 0.35 + 0.5 * Math.sin(2 * Math.PI * 190 * x)) * Math.exp(-x * 19);
    }, 0.05, g);
  };
  const hat = (t: number, g: number, pan: number): void => {
    let z = 0;
    let y = 0;
    mix(t, 0.06, (x) => {
      const n = noise();
      const h = n - 2 * z + y;
      y = z;
      z = n;
      return h * 0.25 * Math.exp(-x * 70);
    }, pan, g);
  };
  const bass = (t: number, d: number, m: number, g: number): void => {
    let lp = 0;
    mix(t, d, (x) => {
      const p = (hz(m - 12) * x) % 1;
      lp += 0.06 * (2 * p - 1 - lp);
      return (lp * 1.1 + 0.7 * Math.sin(2 * Math.PI * hz(m - 12) * x)) * Math.min(1, x * 200) * Math.min(1, (d - x) * 60);
    }, 0, g);
  };
  const pad = (t: number, d: number, m: number, g: number, bright: number): void => {
    for (const [k, semi] of [0, 3, 7, 12, 15].entries()) {
      const f = hz(m + 12 + (semi === 3 && m !== 45 ? 4 : semi));
      for (const side of [-1, 1]) {
        let lp = 0;
        const det = 1 + side * 0.0035 * (1 + k * 0.2);
        const ph = rand();
        mix(t, d, (x) => {
          const p = (f * det * x + ph) % 1;
          lp += bright * (2 * p - 1 - lp);
          return lp * Math.min(1, x * 4) * Math.min(1, (d - x) * 5);
        }, side * 0.85, g * 0.09);
      }
    }
  };
  // Singing voice from formants, with consonants: a test signal for intelligibility
  const vowels = [[700, 1150, 2600], [400, 2000, 2700], [500, 900, 2500], [320, 2300, 3000]];
  const voice = (t: number, d: number, m: number, v: number, g: number): void => {
    mix(t - 0.05, 0.06, () => noise() * 0.12, 0, g);
    const f0 = hz(m);
    const st = vowels[v].map(() => [0, 0]);
    const co = vowels[v].map((f, i) => {
      const q = Math.exp((-Math.PI * (70 + i * 40)) / SR);
      return [2 * q * Math.cos((2 * Math.PI * f) / SR), -q * q, 1 - q];
    });
    let ph = 0;
    mix(t, d, (x) => {
      ph += (f0 * (1 + 0.006 * Math.sin(2 * Math.PI * 5.3 * x) * Math.min(1, x * 3))) / SR;
      const p = ph % 1;
      const e = p < 0.6 ? Math.sin((Math.PI * p) / 0.6) ** 2 - 0.35 : -0.35;
      let y = 0;
      for (let i = 0; i < 3; i++) {
        const s = st[i];
        const n = co[i][2] * e * 6 + co[i][0] * s[0] + co[i][1] * s[1];
        s[1] = s[0];
        s[0] = n;
        y += n * [1, 0.7, 0.35][i];
      }
      return y * 0.16 * Math.min(1, x * 40) * Math.min(1, (d - x) * 25);
    }, 0, g);
  };

  const sections: { name: string; time: number }[] = [];
  let bar = 0;
  let vo = 0;
  for (const [name, n] of FORM) {
    sections.push({ name, time: bar * 4 * BEAT });
    for (let b = 0; b < n; b++, bar++) {
      const t = bar * 4 * BEAT;
      const root = roots[bar % 4];
      const drop = name === "drop";
      pad(t, 4 * BEAT, root, name === "quiet" ? 0.55 : drop ? 0.9 : name === "build" ? 0.5 + (0.5 * b) / n : 0.6, drop ? 0.35 : 0.09);
      if (name === "verse" || drop || name === "intro") for (let q = 0; q < 4; q++) if (name !== "intro" || b > 0) kick(t + q * BEAT, name === "intro" ? 0.45 : drop ? 1 : 0.75);
      if (name === "verse" || drop) {
        for (const q of [1, 3]) snare(t + q * BEAT, drop ? 0.6 : 0.4);
        for (let q = 0; q < 8; q++) {
          hat(t + (q * BEAT) / 2, q % 2 ? 0.5 : 0.25, q % 2 ? 0.35 : -0.25);
          bass(t + (q * BEAT) / 2, BEAT * 0.45, root, drop ? 0.5 : 0.34);
        }
      }
      if (name === "build") {
        const div = b < n / 2 ? 2 : 4;
        for (let q = 0; q < 4 * div; q++) snare(t + (q * BEAT) / div, 0.12 + (0.3 * (b + q / (4 * div))) / n);
      }
      if (name === "verse" || name === "quiet" || drop) {
        const mel = [12, 15, 19, 17, 15, 12];
        for (let q = 0; q < 4; q++) voice(t + q * BEAT + 0.06, BEAT * 0.8, root + 12 + mel[(vo * 5 + q) % 6], vo++ % 4, drop ? 0.4 : 0.36);
      }
    }
  }
  const t = bar * 4 * BEAT;
  kick(t, 1);
  snare(t, 0.6);
  pad(t, 2.2, 45, 0.9, 0.3);
  const fl = new Float32Array(len);
  const fr = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    fl[i] = Math.tanh(l[i] * 0.42) * 1.05;
    fr[i] = Math.tanh(r[i] * 0.42) * 1.05;
  }
  return { l: fl, r: fr, sections };
}
