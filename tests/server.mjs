import { createServer } from "vite";
import { chromium } from "playwright";

/** Starts Vite and Chromium. */
export async function open(path, opts = {}) {
  const server = await createServer({ server: { port: 0, host: "127.0.0.1", hmr: false }, logLevel: "error" });
  await server.listen();
  const url = server.resolvedUrls.local[0];
  const browser = await chromium.launch({ args: ["--autoplay-policy=no-user-gesture-required"], ...opts.launch });
  const page = await (await browser.newContext(opts.context ?? {})).newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  await page.goto(url + path);
  return { server, browser, page, url, errors, close: async () => (await browser.close(), await server.close()) };
}
