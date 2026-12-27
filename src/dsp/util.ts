export const SR = 48000;
export const C = 343;
/** Octave bands used to describe materials, air and reverb. */
export const BANDS = [63, 125, 250, 500, 1000, 2000, 4000, 8000, 16000] as const;
export type Bands = readonly [number, number, number, number, number, number, number, number, number];
export type Vec3 = readonly [number, number, number];

export const db = (x: number): number => Math.pow(10, x / 20);
export const toDb = (x: number): number => 20 * Math.log10(Math.max(x, 1e-12));
export const clamp = (x: number, lo: number, hi: number): number => (x < lo ? lo : x > hi ? hi : x);
export const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
export const smoothstep = (a: number, b: number, x: number): number => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};

/** Deterministic randomness (mulberry32): same input, same sound in preview and export. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function gauss(r: () => number): number {
  return Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());
}

/** Value between the octave bands, interpolated logarithmically over frequency. */
export function bandAt(b: ArrayLike<number>, f: number): number {
  const p = clamp(Math.log2(Math.max(f, 1) / 62.5), 0, 8);
  const i = Math.min(7, Math.floor(p));
  return b[i] + (b[i + 1] - b[i]) * (p - i);
}

/** Air absorption in dB per metre, after ISO 9613-1 at 20 °C and 50 % humidity. */
export const AIR_DB_PER_M: Bands = [0.0001, 0.0004, 0.0013, 0.0027, 0.0047, 0.0099, 0.0297, 0.105, 0.29];
