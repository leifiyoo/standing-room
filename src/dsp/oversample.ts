/** Fourfold interpolation for true-peak detection: 4 phases with 12 coefficients each. */
export const coefTable: Float64Array = (() => {
  const phases = 4;
  const taps = 12;
  const n = phases * taps;
  const out = new Float64Array(n);
  for (let p = 0; p < phases; p++) {
    let sum = 0;
    for (let k = 0; k < taps; k++) {
      // Phase 0 sits exactly on the sample with a delay of 6
      const x = k - 6 + p / phases;
      const s = x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
      const u = x / 6.5;
      const w = Math.abs(u) >= 1 ? 0 : Math.cos((Math.PI * u) / 2) ** 2;
      out[p * taps + k] = s * w;
      sum += s * w;
    }
    for (let k = 0; k < taps; k++) out[p * taps + k] /= sum;
  }
  return out;
})();
