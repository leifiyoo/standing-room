// Serves dist with the headers from vercel.json and checks that nothing violates the policy.
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize } from "node:path";
import { chromium } from "playwright";

const root = new URL("../dist/", import.meta.url).pathname;
const rules = JSON.parse(readFileSync(new URL("../vercel.json", import.meta.url))).headers;
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".json": "application/json", ".mp3": "audio/mpeg", ".jpg": "image/jpeg" };
const server = createServer((req, res) => {
  const path = decodeURIComponent(new URL(req.url, "http://x").pathname);
  const file = join(root, normalize(path === "/" ? "/index.html" : path));
  for (const r of rules) if (new RegExp(`^${r.source}$`).test(path)) for (const h of r.headers) res.setHeader(h.key, h.value.replace("; upgrade-insecure-requests", ""));
  if (!file.startsWith(root) || !existsSync(file) || !statSync(file).isFile()) return res.writeHead(404).end();
  res.setHeader("Content-Type", types[extname(file)] ?? "application/octet-stream");
  createReadStream(file).pipe(res);
}).listen(0, "127.0.0.1");
await new Promise((ok) => server.once("listening", ok));
const url = process.argv[2] ?? `http://127.0.0.1:${server.address().port}/`;

let failed = 0;
const check = (name, ok, info = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "ok    " : "FAILED"}  ${name}  ${info}`);
};
const rate = 48000;
const wav = Buffer.alloc(44 + rate * 12 * 4);
wav.write("RIFF", 0), wav.writeUInt32LE(wav.length - 8, 4), wav.write("WAVEfmt ", 8), wav.writeUInt32LE(16, 16), wav.writeUInt16LE(1, 20), wav.writeUInt16LE(2, 22);
wav.writeUInt32LE(rate, 24), wav.writeUInt32LE(rate * 4, 28), wav.writeUInt16LE(4, 32), wav.writeUInt16LE(16, 34), wav.write("data", 36), wav.writeUInt32LE(wav.length - 44, 40);
for (let i = 0; i < rate * 12; i++) for (const c of [0, 2]) wav.writeInt16LE(Math.round(12000 * Math.sin((2 * Math.PI * 110 * i) / rate) * Math.exp(-((i / rate) % 0.5) * 6)), 44 + i * 4 + c);

const browser = await chromium.launch({ args: ["--autoplay-policy=no-user-gesture-required"] });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const problems = [];
  const foreign = [];
  const sent = [];
  page.on("console", (m) => ["error", "warning"].includes(m.type()) && problems.push(m.text()));
  page.on("pageerror", (e) => problems.push(String(e)));
  page.on("request", (r) => {
    if (!/^(blob|data):/.test(r.url()) && new URL(r.url()).origin !== new URL(url).origin) foreign.push(r.url());
    if (r.method() !== "GET" || r.postData()) sent.push(r.url());
  });
  const res = await page.goto(url);
  const h = res.headers();
  for (const key of ["content-security-policy", "strict-transport-security", "x-content-type-options", "x-frame-options", "referrer-policy", "permissions-policy"]) check(`Header ${key}`, !!h[key]);
  await page.locator("#rooms").scrollIntoViewIfNeeded();
  await page.locator("#clap").click();
  await page.waitForTimeout(2000);
  await page.setInputFiles("#file", { name: "Beat.wav", mimeType: "audio/wav", buffer: wav });
  await page.waitForSelector('body[data-state="ready"]', { timeout: 60000 });
  await page.click("#play");
  await page.waitForTimeout(2500);
  check("Song plays", (await page.locator("#wave").getAttribute("aria-valuetext")) === "Before the show" && (await page.locator("body.playing").count()) === 1);
  await page.click("#export");
  const file = page.waitForEvent("download", { timeout: 60000 });
  await page.click("#export-start");
  check("Export works", statSync(await (await file).path()).size > 3e6);
  const blocked = await page.evaluate(async () => {
    const seen = [];
    document.addEventListener("securitypolicyviolation", (e) => seen.push(e.effectiveDirective));
    await fetch("https://example.com/").catch(() => {});
    const s = document.createElement("script");
    s.textContent = "window.injected = true";
    document.head.append(s);
    await new Promise((ok) => setTimeout(ok, 200));
    return { seen, injected: !!window.injected };
  });
  check("Injected code and foreign requests are blocked", !blocked.injected && blocked.seen.some((d) => d.startsWith("connect")), blocked.seen.join(", "));
  const own = problems.filter((p) => !/example\.com|inline script/i.test(p));
  check("No policy violation, no error", !own.length, own.join(" | "));
  check("Nothing sent, nothing loaded from elsewhere", !sent.length && !foreign.filter((u) => !u.includes("example.com")).length, [...sent, ...foreign].join(" "));
} finally {
  await browser.close();
  server.close();
}
console.log(failed ? `\n${failed} checks failed` : "\nBuild passed");
process.exit(failed ? 1 : 0);
