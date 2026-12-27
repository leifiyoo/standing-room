// Tests the finished interface in a real browser. The groups run at the same time.
// One only: node tests/app.mjs flow   Screenshots end up in tests/shots/
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { open } from "./server.mjs";

const tmp = mkdtempSync(join(tmpdir(), "standing-room-"));
const shots = fileURLToPath(new URL("./shots/", import.meta.url));
mkdirSync(shots, { recursive: true });
let failed = 0;
const check = (name, ok, info = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "ok    " : "FAILED"}  ${name}  ${info}`);
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** 16-bit WAV from a function t -> [l, r]. */
function wav(path, seconds, f) {
  const n = Math.round(seconds * 48000);
  const b = Buffer.alloc(44 + n * 4);
  b.write("RIFF", 0), b.writeUInt32LE(36 + n * 4, 4), b.write("WAVEfmt ", 8), b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20), b.writeUInt16LE(2, 22), b.writeUInt32LE(48000, 24), b.writeUInt32LE(192000, 28);
  b.writeUInt16LE(4, 32), b.writeUInt16LE(16, 34), b.write("data", 36), b.writeUInt32LE(n * 4, 40);
  for (let i = 0; i < n; i++) f(i / 48000).forEach((v, c) => b.writeInt16LE(Math.round(Math.max(-1, Math.min(1, v)) * 32767), 44 + i * 4 + c * 2));
  writeFileSync(path, b);
  return path;
}

export async function app(context = {}) {
  const s = await open("", { context: { viewport: { width: 1440, height: 900 }, ...context } });
  const { page } = s;
  s.load = async (file) => {
    await page.setInputFiles("#file", file);
    await page.waitForFunction(() => document.body.dataset.state === "ready" || !document.querySelector("#notice").hidden, null, { timeout: 60000 });
  };
  s.pick = (value) => page.locator(`.live-only input[value="${value}"]`).check({ force: true });
  s.pos = () => page.evaluate(() => window.engine.position);
  s.idle = () => page.waitForFunction(() => !window.engine.busy, null, { timeout: 30000 });
  s.finish = async (name) => {
    check(`${name}: console`, !s.errors.length, s.errors.join(" | ") || "no errors");
    await s.close();
  };
  /**
   * Records the output after the limiter, sample-accurate through its own worklet. It counts by
   * itself, because Chromium reports the same currentFrame for several blocks under load.
   */
  await page.evaluate(() => {
    window.record = async (seconds, during) => {
      const { ctx, node } = window.engine.tap;
      const code = `registerProcessor("rec", class extends AudioWorkletProcessor { process(i){ this.f = this.f === undefined ? currentFrame : this.f + 128; const [l, r] = i[0]; if (l) this.port.postMessage([this.f, l.slice(), (r || l).slice()]); return true; } })`;
      if (!window.recReady) await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([code], { type: "text/javascript" })));
      window.recReady = true;
      const rec = new AudioWorkletNode(ctx, "rec", { channelCount: 2, channelCountMode: "explicit" });
      const n = Math.round(seconds * 48000);
      const l = new Float32Array(n);
      const r = new Float32Array(n);
      let first = -1;
      const done = new Promise((ok) => {
        rec.port.onmessage = ({ data: [f, a, b] }) => {
          if (first < 0) first = f;
          const at = f - first;
          if (at + 128 > n) return ok();
          l.set(a, at);
          r.set(b, at);
        };
      });
      node.connect(rec);
      const action = during?.();
      await done;
      await action;
      node.disconnect(rec);
      rec.port.close();
      return { l, r, first };
    };
  });
  return s;
}

const groups = {
  /** The page before a song is loaded. */
  async landing() {
    const s = await app();
    const { page } = s;
    const early = await page.evaluate(() => performance.getEntriesByType("resource").filter((r) => /audio\/(crowd|hrtf)/.test(r.name)).length);
    check("No sound data before it is needed", early === 0, `${early} requests`);
    await page.locator("#seam").focus();
    await page.keyboard.press("End");
    check("Seam moves by keyboard", (await page.locator("#seam").getAttribute("aria-valuetext")) === "100% original, 0% live");
    await page.locator("#rooms").scrollIntoViewIfNeeded();
    const curve = () => page.evaluate(() => document.querySelector("#echo").toDataURL().length);
    await wait(3000);
    const arena = await curve();
    await page.locator('#room-list input[value="club"]').check({ force: true });
    await wait(2500);
    check("Room changes the echo", Math.abs((await curve()) - arena) > 50 && /0\.8 seconds/.test(await page.locator("#echo-text").innerText()));
    check("Room changes the whole page", /Small Club/.test(await page.locator("#last-title").innerText()));
    const heard = await page.evaluate(async () => {
      const start = AudioBufferSourceNode.prototype.start;
      const played = new Promise((ok) => (AudioBufferSourceNode.prototype.start = function (...a) { ok(this.buffer.duration); return start.apply(this, a); }));
      document.querySelector("#clap").click();
      return Promise.race([played, new Promise((ok) => setTimeout(() => ok(0), 5000))]);
    });
    check("Clap plays", heard > 0.2, `${heard.toFixed(2)} s`);
    await page.locator("#questions summary").first().click();
    check("Answer opens", await page.locator("#questions details p").first().isVisible());
    await s.finish("Landing");
  },

  async flow() {
    const s = await app({ acceptDownloads: true });
    const { page } = s;
    const song = join(tmp, "Test song.wav");
    const b64 = await page.evaluate(async () => (await import("/tests/lab.ts")).demoWav(34));
    writeFileSync(song, Buffer.from(b64, "base64"));

    // Broken and foreign files first
    const say = async (name, data) => {
      writeFileSync(join(tmp, name), data);
      await page.evaluate(() => (document.querySelector("#notice").hidden = true));
      await s.load(join(tmp, name));
      return page.locator("#notice").innerText();
    };
    const broken = await say("broken.mp3", Buffer.from("this is not music ".repeat(200)));
    check("Broken file is explained", /can’t be read/.test(broken), broken.replace(/\n/g, " "));
    check("Empty file is explained", /empty/.test(await say("empty.wav", "")));
    check("Foreign format is explained", /isn’t supported/.test(await say("image.png", Buffer.from("x".repeat(500)))));
    wav(join(tmp, "silence.wav"), 4, () => [0, 0]);
    check("Silence is explained", /silent/.test(await say("silence.wav", readFileSync(join(tmp, "silence.wav")))));
    s.errors.length = 0; // the failed attempts may write decoding errors to the console

    // Load by drag and drop
    const dt = await page.evaluateHandle((b) => {
      const d = new DataTransfer();
      d.items.add(new File([Uint8Array.from(atob(b), (c) => c.charCodeAt(0))], "Test song.wav", { type: "audio/wav" }));
      return d;
    }, b64);
    await page.dispatchEvent("body", "drop", { dataTransfer: dt });
    await page.waitForSelector('body[data-state="ready"]', { timeout: 60000 });
    check("Song loaded by drag and drop", (await page.locator("#song-name").innerText()) === "Test song");

    await page.click("#play");
    await wait(1500);
    const a = await s.pos();
    check("Playback starts with the crowd intro", a > -4 && a < -1, `${a.toFixed(2)} s`);
    const box = await page.locator("#wave").boundingBox();
    await page.mouse.click(box.x + box.width * 0.5, box.y + 20);
    await wait(700);
    const mid = await s.pos();
    check("Seek in the waveform", Math.abs(mid - (-4 + 47 * 0.5)) < 1.6, `${mid.toFixed(2)} s`);
    await page.locator("#wave").focus();
    await page.keyboard.press("ArrowRight");
    await wait(300);
    check("Seek by keyboard", (await s.pos()) > mid + 4.5, `${(await s.pos()).toFixed(2)} s`);

    await page.keyboard.press("o");
    check("A/B by key", (await page.evaluate(() => window.engine.side)) === "original");
    const orig = await page.evaluate(async () => {
      const { l } = await window.record(0.5);
      return Math.max(...l.map(Math.abs));
    });
    check("Original is audible", orig > 0.02, `peak ${orig.toFixed(2)}`);
    await s.pick("live");
    await page.keyboard.press(" ");
    await wait(200);
    const p1 = await s.pos();
    await wait(400);
    check("Space pauses", !(await page.evaluate(() => window.engine.playing)) && Math.abs((await s.pos()) - p1) < 0.02);
    await page.keyboard.press(" ");
    await wait(500);
    check("Resumes at the same place", (await s.pos()) - p1 > 0.2 && (await s.pos()) - p1 < 1.2);

    await page.locator("#wave").focus();
    await page.keyboard.press("End");
    await page.waitForFunction(() => !window.engine.playing, null, { timeout: 15000 });
    check("Player stops at the end and returns to the start", Math.abs((await s.pos()) + 4) < 0.01);
    await s.pick("original");
    check("Original starts without the intro", (await s.pos()) === 0);
    await s.pick("live");
    await page.keyboard.press(" ");

    // Every slider has to reach the graph
    const spec = { bass: 4, room: 0.8, crowd: 0.2, distance: 0.52, treble: -3, drive: 1.5, width: 0.5, early: 3, reactions: 0.5, claps: 0.5 };
    await page.locator("#fine summary").click();
    for (const [k, v] of Object.entries(spec)) await page.locator(`#r-${k}`).fill(String(v));
    await s.idle();
    const got = await page.evaluate(() => window.engine.controls);
    check("All sliders work", Object.entries(spec).every(([k, v]) => Math.abs(got[k] - v) < 0.03), JSON.stringify(spec));
    await s.pick("club");
    await s.idle();
    check("New venue starts with its defaults", (await page.evaluate(() => window.engine.controls.bass)) === 0);
    await s.pick("arena");
    await s.idle();
    check("Venue remembers its sliders", (await page.evaluate(() => window.engine.controls.bass)) === 4);
    await page.click("#reset");
    check("Reset", (await page.evaluate(() => window.engine.controls.bass)) === 0 && (await page.locator("#reset").isDisabled()));

    // Export: cancel first, then all of it
    await page.click("#export");
    await page.click("#export-start");
    await page.waitForFunction(() => Number(document.querySelector("#export-progress").ariaValueNow) > 10, null, { timeout: 60000 });
    await page.screenshot({ path: shots + "export.png" });
    await page.click("#export-cancel");
    await wait(300);
    check("Export cancelled", !(await page.locator("#export-dialog").isVisible()) && (await page.locator("#notice").isHidden()));
    await page.click("#export");
    const file = page.waitForEvent("download", { timeout: 90000 });
    await page.click("#export-start");
    const dl = await file;
    const out = join(tmp, "export.wav");
    await dl.saveAs(out);
    const head = readFileSync(out).subarray(0, 44);
    const sec = (statSync(out).size - 44) / 288000;
    check("Export as WAV", head.toString("latin1", 0, 4) === "RIFF" && Math.abs(sec - 47) < 0.1, `${dl.suggestedFilename()}, ${sec.toFixed(1)} s, ${head.readUInt16LE(34)} bit, ${head.readUInt32LE(24)} Hz`);
    // Cross-check with an independent meter if ffmpeg is available
    const ff = spawnSync("ffmpeg", ["-hide_banner", "-i", out, "-af", "ebur128=peak=true", "-f", "null", "-"], { encoding: "utf8" });
    if (ff.status === 0) {
      const end = ff.stderr.slice(ff.stderr.lastIndexOf("Summary"));
      const [i, tp] = [/I:\s+(-?[\d.]+)/, /Peak:\s+(-?[\d.]+)/].map((re) => Number(re.exec(end)?.[1]));
      check("Export according to ffmpeg", tp <= -1 && i < -10 && i > -20, `${i} LUFS, ${tp} dBTP`);
    }
    await page.click("#export-cancel");
    await s.finish("Flow");
    if (process.env.KEEP) writeFileSync(process.env.KEEP, readFileSync(out));
  },

  /** A pure tone reveals every click: it creates energy where the tone has none. */
  async changes() {
    const s = await app();
    const tone = wav(join(tmp, "tone.wav"), 60, (t) => [0.3 * Math.sin(2 * Math.PI * 330 * t), 0.3 * Math.sin(2 * Math.PI * 330 * t)]);
    await s.load(tone);
    const res = await s.page.evaluate(async () => {
      const { band } = await import("/tests/metrics.ts");
      const e = window.engine;
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const idle = async () => {
        while (e.busy) await wait(30);
      };
      e.set({ crowd: 0 });
      await wait(1500);
      await e.play();
      e.seek(5);
      await wait(1200);
      const worst = async (name, sec, f) => {
        const { l } = await window.record(sec, f);
        const hi = band(l, 5000, 20000);
        // The edges of the recording do not count
        let p = 0;
        for (let i = 4000; i < hi.length - 4000; i++) p = Math.max(p, Math.abs(hi[i]));
        let gap = 0;
        let run = 0;
        for (const v of l) gap = Math.max(gap, (run = Math.abs(v) < 1e-5 ? run + 1 : 0));
        const mid = l.subarray(4000, l.length - 4000);
        const top = mid.reduce((a, v) => Math.max(a, Math.abs(v)), 0);
        return [name, 20 * Math.log10(p / top + 1e-9), gap / 48];
      };
      return [
        await worst("idle", 1.5),
        await worst("venue", 4, async () => { await wait(300); e.set({ venue: "hall" }); await idle(); await wait(500); e.set({ venue: "club" }); await idle(); }),
        await worst("seat and output", 4, async () => { await wait(300); e.set({ position: "back" }); await idle(); await wait(400); e.set({ mode: "speakers" }); await idle(); }),
        await worst("sliders", 2.5, async () => { for (let i = 0; i < 16; i++) { e.set({ bass: i / 2 - 4, room: i / 16, width: 1 - i / 32 }); await wait(60); } }),
        await worst("A/B", 1.6, async () => { for (let i = 0; i < 6; i++) { e.setSide(i % 2 ? "live" : "original"); await wait(170); } }),
        await worst("seek", 1.5, async () => { await wait(300); e.seek(20); await wait(400); e.seek(12); }),
      ];
    });
    const quiet = res[0][1];
    for (const [name, v, gap] of res) check(`Change without clicks: ${name}`, v < Math.max(-52, quiet + 8), `energy above 5 kHz ${v.toFixed(0)} dB, longest silence ${gap.toFixed(0)} ms`);
    await s.finish("Changes");
  },

  /** What you hear and what is exported has to be identical with the same settings. */
  async parity() {
    const s = await app();
    const b64 = await s.page.evaluate(async () => (await import("/tests/lab.ts")).demoWav(30));
    writeFileSync(join(tmp, "same.wav"), Buffer.from(b64, "base64"));
    await s.load(join(tmp, "same.wav"));
    await s.pick("hall");
    await s.idle();
    const r = await s.page.evaluate(async () => {
      const { renderSegment } = await import("/src/audio/render.ts");
      const { LATENCY } = await import("/src/dsp/graph.ts");
      const e = window.engine;
      e.set({ bass: 3, room: 0.6 });
      await new Promise((ok) => setTimeout(ok, 2500));
      const take = async (side) => {
        e.setSide(side);
        e.seek(6);
        await e.play();
        const rec = await window.record(5);
        const { started } = e.tap;
        e.pause();
        return { ...rec, offset: rec.first - started * 48000 };
      };
      const live = await take("live");
      const orig = await take("original");
      const scene = await e.scene();
      const file = await renderSegment(scene, 6, 13);
      const F = [file.getChannelData(0), file.getChannelData(1)];
      const O = e.song.buffer.getChannelData(0);
      // Recording against render, find the offset to the exact sample
      const fit = (x, y, guess, from, n, span) => {
        let best = [-1, 0, 0];
        for (let d = -span; d <= span; d++) {
          let xy = 0, xx = 0, yy = 0;
          for (let i = from; i < from + n; i += 3) {
            const a = x[i], b = y[i + guess + d] ?? 0;
            xy += a * b; xx += a * a; yy += b * b;
          }
          const c = xy / Math.sqrt(xx * yy + 1e-20);
          if (c > best[0]) best = [c, d, xy / (yy + 1e-20)];
        }
        return best;
      };
      const g = Math.round(live.offset);
      const [corr, shift] = fit(live.l, F[0], g, 24000, 96000, 40);
      let d2 = 0, s2 = 0;
      for (const [x, y] of [[live.l, F[0]], [live.r, F[1]]])
        for (let i = 24000; i < 216000; i++) { d2 += (x[i] - y[i + g + shift]) ** 2; s2 += y[i + g + shift] ** 2; }
      // Original: same place in the song, delayed by the latency of the live path
      const og = Math.round(orig.offset + 6 * 48000 - LATENCY * 48000);
      const [oc, od] = fit(orig.l, O, og, 24000, 48000, 40);
      return { corr, shift, diff: 10 * Math.log10(d2 / s2), oc, od };
    });
    check("Realtime equals export", r.diff < -35, `difference ${r.diff.toFixed(1)} dB, correlation ${r.corr.toFixed(5)}, offset ${r.shift} samples`);
    check("Original runs in sync with live", r.oc > 0.999 && Math.abs(r.od) <= 1, `correlation ${r.oc.toFixed(5)}, offset ${r.od} samples`);
    await s.finish("Parity");
  },

  async formats() {
    const s = await app();
    const src = wav(join(tmp, "src.wav"), 6, (t) => [0.4 * Math.sin(2 * Math.PI * 220 * t), 0.3 * Math.sin(2 * Math.PI * 330 * t)]);
    const list = [["mp3", ["-b:a", "192k"]], ["flac", []], ["ogg", ["-c:a", "libvorbis"]], ["opus", ["-c:a", "libopus"]], ["m4a", ["-c:a", "aac"]], ["wav", ["-ar", "44100", "-ac", "1"]]];
    for (const [ext, args] of list) {
      const f = join(tmp, `format.${ext}`);
      try {
        execFileSync("ffmpeg", ["-v", "error", "-y", "-i", src, ...args, f]);
      } catch {
        console.log(`        ${ext} skipped, ffmpeg is missing or can’t do it`);
        continue;
      }
      await s.page.evaluate(() => { window.engine.unload(); document.body.dataset.state = "empty"; document.querySelector("#notice").hidden = true; });
      await s.load(f);
      const ok = await s.page.evaluate(() => !!window.engine.song);
      const text = ok ? "loaded" : (await s.page.locator("#notice").innerText()).replace(/\n/g, " ");
      // Free Chromium has no AAC decoder, then the clear message counts
      check(`Format ${ext}`, ok || (ext === "m4a" && /can’t play M4A/.test(text)), text);
    }
    s.errors.length = 0;
    await s.finish("Formats");
  },

  async views() {
    const file = wav(join(tmp, "A rather long song title that does not fit on one line.wav"), 20, (t) => {
      const v = 0.5 * Math.sin(2 * Math.PI * 110 * t) * (0.4 + 0.6 * Math.abs(Math.sin(t * 0.9))) * Math.exp(-((t * 2) % 1) * 2);
      return [v, v];
    });
    for (const [name, ctx] of [
      ["desktop", { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 }],
      ["tablet", { viewport: { width: 900, height: 1100 } }],
      ["phone", { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true }],
      ["small", { viewport: { width: 320, height: 640 }, isMobile: true, hasTouch: true, reducedMotion: "reduce" }],
    ]) {
      const s = await app(ctx);
      await s.page.locator("#rooms").scrollIntoViewIfNeeded();
      await wait(2500);
      await s.page.screenshot({ path: `${shots}${name}-start.png`, fullPage: true });
      check(`Landing ${name}`, await s.page.evaluate(() => document.documentElement.scrollWidth <= screen.width));
      await s.load(file);
      await s.page.locator("#play").click();
      await wait(1800);
      await s.page.screenshot({ path: `${shots}${name}.png` });
      await s.page.locator("#fine summary").click();
      const m = await s.page.evaluate(() => {
        const small = [];
        for (const e of document.querySelectorAll("button, summary, input[type=range], .segment label, .venues label")) {
          const r = e.getBoundingClientRect();
          if (r.width && getComputedStyle(e).opacity !== "0" && (r.height < 40 || r.width < 40)) small.push(`${e.id || e.textContent.trim()} ${Math.round(r.width)}x${Math.round(r.height)}`);
        }
        const cut = [...document.querySelectorAll(".button span, .segment span, .slider b, .slider output, .facts, h1, h2, .room-list label")].filter((e) => e.scrollWidth > e.clientWidth + 1 && e.clientWidth).map((e) => e.textContent);
        return { over: document.documentElement.scrollWidth - Math.min(innerWidth, screen.width), small, cut, font: document.fonts.check("600 20px Instrument Sans") };
      });
      check(`View ${name}`, m.over <= 0 && !m.small.length && !m.cut.length && m.font, JSON.stringify(m));
      await s.finish(name);
    }
  },
};

const pick = process.argv.slice(2);
try {
  await Promise.all((pick.length ? pick : Object.keys(groups)).map((g) => groups[g]().catch((e) => check(`${g} aborted`, false, String(e).slice(0, 600)))));
} finally {
  if (existsSync(tmp)) rmSync(tmp, { recursive: true });
}
console.log(failed ? `\n${failed} checks failed` : "\nAll interface checks passed");
process.exit(failed ? 1 : 0);
