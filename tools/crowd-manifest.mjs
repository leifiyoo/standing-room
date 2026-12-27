// Reads public/audio/crowd/<folder>/ and writes manifest.json. Runs before every dev and build,
// so it is enough to put files into the folders or delete them.
import { readdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../public/audio/crowd/", import.meta.url));
const kinds = ["ambience", "murmur", "cheers", "applause", "shouts", "claps"];
const out = {};
for (const k of kinds) {
  let files = [];
  try {
    files = readdirSync(root + k).filter((f) => /\.(mp3|wav|m4a|flac)$/i.test(f)).sort();
  } catch {
    // missing folder: this layer stays silent
  }
  out[k] = files.map((f) => `${k}/${f}`);
}
writeFileSync(root + "manifest.json", JSON.stringify(out, null, 1) + "\n");
console.log("Crowd:", kinds.map((k) => `${k} ${out[k].length}`).join(", "));
