// Sound measurements: renders test signals through the real graph and checks them against limits.
// The groups run at the same time, each in its own browser. One only: node tests/sound.mjs room
import { open } from "./server.mjs";

const VENUES = ["club", "hall", "arena", "stadium", "festival"];
const POSITIONS = ["front", "middle", "back"];
const RT = { club: [0.6, 1.0], hall: [1.2, 1.8], arena: [2, 3], stadium: [1.8, 3.5], festival: [0, 1.2] };
let failed = 0;

function check(name, ok, info) {
  if (!ok) failed++;
  console.log(`${ok ? "ok    " : "FAILED"}  ${name}  ${info}`);
}

async function lab(work) {
  const s = await open("tests/lab.html");
  await s.page.waitForFunction(() => window.lab, null, { timeout: 60000 });
  await work((fn, ...args) => s.page.evaluate(([f, a]) => window.lab[f](...a), [fn, args]));
  check("Console", !s.errors.length, s.errors.join(" | ") || "no errors");
  await s.close();
}

const groups = {
  async room() {
    await lab(async (run) => {
      const all = [];
      for (const v of VENUES)
        for (const p of POSITIONS) {
          const r = await run("room", v, p);
          all.push({ v, p, r });
          const rt = (r.reverb[1] + r.reverb[2]) / 2;
          console.log(`        ${v}/${p}: ${r.distance} m, reverb ${r.reverb.join("/")} s (125/500/1k/4k), direct/reverb ${r.dr} dB, C80 ${r.c80} dB, Echos ${r.echoes.join(", ") || "none"}`);
          check(`${v}/${p} reverb time`, rt >= RT[v][0] && rt <= RT[v][1], `${rt.toFixed(2)} s`);
          check(`${v}/${p} reverb L/R decorrelated`, Math.abs(r.reverbCorr) < 0.2, `correlation ${r.reverbCorr}`);
          check(`${v}/${p} no ringing`, r.ringing < 12, `${r.ringing} dB (noise: 8 to 10)`);
          check(`${v}/${p} mono bass`, r.subCorr > 0.95, `correlation ${r.subCorr}`);
        }
      const far = all.filter((x) => x.v === "stadium" && x.p !== "front");
      check("Stadium: separate echoes", far.every((x) => x.r.echoes.length >= 3), far.map((x) => x.r.echoes.length).join(" and ") + " returns");
      check("Festival almost without reverb", all.filter((x) => x.v === "festival").every((x) => x.r.c80 > 15), "C80 above 15 dB");
      // Every pair has to differ clearly in structure or spectrum (1 = just audible)
      const vec = ({ r }) => [r.reverb[1] / 0.15, r.c80 / 1.5, r.dr / 1.5, r.directSpectrum[7] / 1.5, r.roomSpectrum[6] / 1.5, r.distance / 6, r.width / 0.15];
      let min = Infinity;
      let who = "";
      for (let i = 0; i < all.length; i++)
        for (let j = i + 1; j < all.length; j++) {
          const a = vec(all[i]);
          const b = vec(all[j]);
          const d = Math.hypot(...a.map((x, k) => x - b[k]));
          if (d < min) [min, who] = [d, `${all[i].v}/${all[i].p} and ${all[j].v}/${all[j].p}`];
        }
      check("All 15 seats distinguishable", min > 2, `smallest distance ${min.toFixed(1)} (${who})`);
      const sp = await run("room", "arena", "middle", { mode: "speakers" });
      const hp = all.find((x) => x.v === "arena" && x.p === "middle").r;
      check("Localisation only on headphones", hp.earDelay > 0.08 && sp.earDelay === 0, `delay between the ears ${hp.earDelay} ms, on speakers ${sp.earDelay} ms`);
    });
  },
  async music() {
    await lab(async (run) => {
      const spectra = [];
      for (const [v, p, over] of [...VENUES.map((v) => [v, "middle", {}]), ["arena", "back", {}], ["club", "front", { bass: 8, drive: 2 }], ["hall", "middle", { mode: "speakers" }]]) {
        const r = await run("song", v, p, over, 31, 38);
        const name = `${v}/${p}${Object.keys(over).length ? " " + JSON.stringify(over) : ""}`;
        spectra.push(r.spectrum);
        check(`${name} clean`, !r.nan && !r.clip && r.gap < 400, `NaN ${r.nan}, Clipping ${r.clip}, longest gap ${r.gap} samples`);
        check(`${name} True Peak`, r.live.tp <= -1, `${r.live.tp} dBTP`);
        check(`${name} mono-compatible bass`, r.bassMonoLoss > -1, `${r.bassMonoLoss} dB, correlation ${r.bassCorr}`);
        check(`${name} crowd below the music`, r.audience.lufs < r.musicOnly.lufs - 5, `${r.audience.lufs} against ${r.musicOnly.lufs} LUFS`);
        console.log(`        spectrum against original: ${r.spectrum.map((x, i) => (x - r.spectrumOriginal[i]).toFixed(1)).join(" / ")} dB (63 Hz to 8 kHz)`);
      }
    });
  },
  async loudness() {
    await lab(async (run) => {
      for (const [v, p, over] of [["club", "front", {}], ["arena", "middle", {}], ["festival", "back", {}]]) {
        const r = await run("matchCheck", v, p, over, 90);
        check(`${v}/${p} A/B equally loud`, Math.abs(r.difference) <= 1, `Original ${r.original}, Live ${r.live} LUFS`);
        check(`${v}/${p} limiter does not pump`, r.limiterMean > -0.5 && r.limiterStrong > -3, `mean ${r.limiterMean} dB, strongest 2 % from ${r.limiterStrong} dB`);
      }
    });
  },
  async signals() {
    await lab(async (run) => {
      for (const v of ["club", "arena"]) {
        const k = await run("kick", v, "middle");
        check(`${v} defined kick`, k.definition > 12, `${k.definition} dB between hit and rest`);
        check(`${v} voice does not pump`, k.voiceSwing < 2.5, `swing ${k.voiceSwing} dB`);
      }
      const s = await run("sweep", "hall", "middle");
      check("Sweep: strong bass, damped treble", s[63] > 2 && s[10000] < -1 && s[10000] > -16, JSON.stringify(s));
    });
  },
  async export() {
    await lab(async (run) => {
      const e = await run("exportCheck", "arena", "middle");
      check("Export has full length", Math.abs(e.seconds - e.expected) < 0.1, `${e.seconds} s in ${e.renderSeconds} s rendered`);
      check("Export clean", !e.nan && !e.clip && e.tp <= -1, `${e.lufs} LUFS, ${e.tp} dBTP`);
      check("Seams inaudible", e.deviation < -40, `deviation from one continuous pass ${e.deviation} dB, worst second ${e.worstSecond} dB`);
    });
  },
};

const pick = process.argv.slice(2);
await Promise.all((pick.length ? pick : Object.keys(groups)).map((g) => groups[g]()));
console.log(failed ? `\n${failed} checks failed` : "\nAll sound checks passed");
process.exit(failed ? 1 : 0);
