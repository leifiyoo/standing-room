import { Engine, type Side } from "./audio/engine";
import { loadSong, probe, SongError } from "./audio/loader";
import { Cancelled } from "./audio/render";
import { PRE, TAIL } from "./dsp/crowd";
import { type Controls, DEFAULTS } from "./dsp/graph";
import type { OutputMode } from "./dsp/hrtf";
import { POSITION_ORDER, VENUE_ORDER, VENUES, type PositionId, type VenueId } from "./dsp/venues";
import { Flat } from "./ui/flat";
import { GELS } from "./ui/gels";
import { landing } from "./ui/landing";
import { StageScene } from "./ui/scene";
import { FINE, MAIN, metres, Slider, type SliderKey } from "./ui/sliders";
import { clock, Wave } from "./ui/wave";

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const body = document.body;
const engine = new Engine(new URL("audio/", document.baseURI).href);

// --- Messages ------------------------------------------------------------------------

const notice = $("notice");
function say(title: string, text: string): void {
  notice.hidden = true;
  $("notice-title").textContent = title;
  $("notice-text").textContent = text;
  notice.hidden = false;
}
function report(e: unknown): void {
  if (e instanceof Cancelled) return;
  if (e instanceof SongError) return say(e.title, e.detail);
  console.error(e);
  if (e instanceof RangeError || (e instanceof DOMException && e.name === "QuotaExceededError"))
    return say("Not enough memory for this song", "Close other tabs or choose a shorter file.");
  if (e instanceof TypeError || /\b(404|5\d\d|missing)\b/.test(String(e)))
    return say("The sound data couldn’t be loaded", "Check your connection and try again.");
  say("Something went wrong", "Reload the page and try again.");
}
$("notice-close").onclick = () => (notice.hidden = true);
engine.onError = report;

// --- Venue, seat and sliders --------------------------------------------------------------

type Settings = Pick<Controls, SliderKey>;
const standard = (): Settings => ({ ...DEFAULTS });
/** Every venue remembers its own slider positions. */
const settings = new Map<VenueId, Settings>(VENUE_ORDER.map((v) => [v, standard()]));

function radio(group: string, value: string, text: string, checked: boolean): HTMLLabelElement {
  const label = document.createElement("label");
  const input = Object.assign(document.createElement("input"), { type: "radio", name: group, value, checked });
  const span = document.createElement("span");
  span.textContent = text;
  label.append(input, span);
  return label;
}
for (const v of VENUE_ORDER) $("venues").append(radio("venue", v, VENUES[v].name, v === engine.controls.venue));
for (const p of POSITION_ORDER) $("positions").append(radio("position", p, "", p === engine.controls.position));

const onSlider = (key: SliderKey, v: number): void => {
  settings.get(engine.controls.venue)![key] = v;
  engine.set({ [key]: v });
};
const sliders = [...MAIN, ...FINE].map((s) => new Slider(s, onSlider, DEFAULTS[s.key]));
sliders.forEach((s, i) => $(i < MAIN.length ? "main-sliders" : "fine-sliders").append(s.el));
const windSlider = sliders.find((s) => s.spec.key === "wind")!;
const clapSlider = sliders.find((s) => s.spec.key === "claps")!;

/** On narrow screens the row of venues scrolls sideways and keeps the chosen one centred. */
function centre(behavior: ScrollBehavior): void {
  const row = $("venues");
  const on = row.querySelector<HTMLElement>("label:has(:checked)")!;
  row.scrollTo({ left: on.offsetLeft + on.offsetWidth / 2 - row.clientWidth / 2, behavior: calm.matches ? "auto" : behavior });
}
const calm = matchMedia("(prefers-reduced-motion: reduce)");
const picked = (e: Event): string => (e.target as HTMLInputElement).value;
const pickVenue = (venue: VenueId): void => engine.set({ venue, ...settings.get(venue)! });
$("venues").addEventListener("change", (e) => {
  pickVenue(picked(e) as VenueId);
  centre("smooth");
});
$("positions").addEventListener("change", (e) => engine.set({ position: picked(e) as PositionId }));
$("mode").addEventListener("change", (e) => engine.set({ mode: picked(e) as OutputMode }));
$("reset").onclick = () => {
  const fresh = standard();
  settings.set(engine.controls.venue, fresh);
  engine.set(fresh);
  document.querySelector<HTMLInputElement>("#venues input:checked")!.focus({ preventScroll: true });
};

const scene = new StageScene(
  $<HTMLCanvasElement>("scene"),
  engine.controls,
  () => (engine.song ? engine.energy() : [0.7, 0.45]),
  () => engine.playing && engine.side === "live",
);
const flat = new Flat($<HTMLCanvasElement>("flat"));

// The seam between file and concert. The handle is 44 px wide and stays inside the stage.
const seam = $<HTMLInputElement>("seam");
const setSeam = (): void => {
  const p = seam.valueAsNumber / 100;
  $("stage").style.setProperty("--seam", `calc(${p * 100}% + ${(0.5 - p) * 44}px)`);
  seam.setAttribute("aria-valuetext", `${Math.round(p * 100)}% original, ${Math.round(100 - p * 100)}% live`);
};
seam.oninput = setSeam;
setSeam();
const page = landing(engine, pickVenue);

// --- Player --------------------------------------------------------------------------

const wave = new Wave($("wave"), (t) => engine.seek(t), () => engine.position);
$("play").onclick = () => void toggle();
async function toggle(): Promise<void> {
  if (engine.playing) return engine.pause();
  try {
    await engine.play();
  } catch (e) {
    report(e);
  }
}
$("side").addEventListener("change", (e) => engine.setSide(picked(e) as Side));
const volume = $<HTMLInputElement>("volume");
const setVolume = (): void => {
  const p = volume.valueAsNumber / 100;
  volume.style.setProperty("--v", `calc(${p * 100}% + ${(0.5 - p) * 22}px)`);
  engine.setVolume(p);
};
volume.oninput = setVolume;
setVolume();

// On phones the volume moves from the player to the desk
const narrow = matchMedia("(max-width: 760px)");
const placeVolume = (): void => {
  if (narrow.matches) $("main-sliders").after($("volume-box"));
  else $("export").before($("volume-box"));
};
narrow.addEventListener("change", placeVolume);
placeVolume();

document.addEventListener("keydown", (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey || body.dataset.state !== "ready" || document.querySelector("dialog[open]")) return;
  const el = e.target as HTMLElement;
  const input = el instanceof HTMLInputElement ? el : null;
  if (e.key === " " && !el.closest("button, summary") && !(input?.type === "radio" && !input.checked)) {
    e.preventDefault();
    if (!e.repeat) void toggle();
  } else if (e.key.toLowerCase() === "o" && !e.repeat) {
    engine.setSide(engine.side === "live" ? "original" : "live");
  } else if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && !input) {
    e.preventDefault();
    engine.seek(engine.position + (e.key === "ArrowLeft" ? -5 : 5));
  }
});

let loop = 0;
function follow(): void {
  loop = 0;
  if (!engine.song) return;
  wave.update(engine.position);
  if (engine.side === "original") flat.show(wave.shown);
  const t = wave.shown;
  const d = engine.song.buffer.duration;
  $("now").textContent = clock(t);
  $("phase").textContent = t < 0 ? "Before the show" : t > d ? "After the last note" : "";
  if (engine.playing) loop = requestAnimationFrame(follow);
}
$("wave").addEventListener("pointermove", () => !loop && follow());

// --- View ----------------------------------------------------------------------------

let seat = "";
let shownSong: unknown = null;
function render(): void {
  const c = engine.controls;
  const v = VENUES[c.venue];
  body.classList.toggle("playing", engine.playing);
  body.classList.toggle("busy", engine.busy);
  body.dataset.side = engine.side;
  $("play").ariaLabel = engine.playing ? "Pause" : "Play";
  for (const [group, value] of [["venue", c.venue], ["position", c.position], ["mode", c.mode], ["side", engine.side]])
    document.querySelector<HTMLInputElement>(`input[name="${group}"][value="${value}"]`)!.checked = true;
  POSITION_ORDER.forEach((p, i) => ($("positions").querySelectorAll("span")[i].textContent = v.positions[p].label));
  $("facts").textContent = `${v.size}, ${metres(c)} m from the PA`;
  for (const s of sliders) s.set(c);
  windSlider.el.hidden = v.wind === 0;
  $<HTMLButtonElement>("reset").disabled = !engine.song || sliders.every((s) => c[s.spec.key] === DEFAULTS[s.spec.key]);
  const key = `${c.venue}|${c.position}|${c.distance}`;
  if (key !== seat) {
    seat = key;
    scene.show(c);
    document.documentElement.style.setProperty("--gel", GELS[c.venue].css);
    wave.setColour(GELS[c.venue].css);
  }
  page.render();
  if (engine.playing) scene.wake();
  const song = engine.song;
  if (song) {
    const d = song.buffer.duration;
    if (song !== shownSong) {
      shownSong = song;
      $("song-name").textContent = song.name;
      $("song-name").title = song.name;
      $("total").textContent = clock(d);
      const steady = song.analysis.beatConfidence >= 0.45;
      clapSlider.enable(steady);
      $("clap-note").hidden = steady;
      flat.setSong(song.buffer);
      wave.setSong(song.analysis, d, [-PRE, d + TAIL]);
    }
    wave.setActive([engine.from, engine.to]);
    if (!loop) follow();
  }
}
engine.onChange = render;

// --- Load a file ---------------------------------------------------------------------------

const file = $<HTMLInputElement>("file");
const pick = $("pick");
const pickText = pick.querySelector("span")!;
let loading = false;

const choose = (): void => {
  if (!loading) file.click();
};
pick.onclick = choose;
pick.onpointerenter = pick.onfocus = () => engine.warm();
$("pick-last").onclick = choose;
$("change").onclick = choose;
file.onchange = () => {
  const f = file.files?.[0];
  file.value = "";
  if (f) void open(f);
};

function step(text: string, p: number): void {
  pickText.textContent = text;
  pick.style.setProperty("--p", String(p));
  if (engine.song) $("change").textContent = text;
}

async function open(f: File): Promise<void> {
  if (loading) return;
  loading = true;
  engine.warm();
  notice.hidden = true;
  pick.ariaDisabled = "true";
  if (!engine.song) {
    body.dataset.state = "loading";
    $("stage").scrollIntoView({ block: "end", behavior: calm.matches ? "auto" : "smooth" });
  }
  try {
    step("Checking the file", 0.02);
    const size = await probe(f);
    const long = size.duration ? `${Math.round(size.duration / 60)} minutes` : `${Math.round(f.size / 1048576)} MB`;
    const need = size.memory ? `about ${(size.memory / 1024).toFixed(1)} GB of` : "a lot of";
    if (size.verdict === "tooLarge")
      throw new SongError("This file is too long", `At ${long} it needs ${need} memory. Cut it into shorter parts first.`);
    if (size.verdict === "warn" && !(await ask(`At ${long} it needs ${need} memory. On weaker devices the tab can crash.`))) return;
    step("Reading the song", 0.08);
    const song = await loadSong(f, (s, p) => step(s === "read" ? "Reading the song" : "Finding the beat", s === "read" ? 0.1 : 0.3 + 0.5 * p));
    step("Building the stage", 0.85);
    await engine.setSong(song);
    body.dataset.state = "ready";
    $("stage").style.removeProperty("--seam");
    scrollTo(0, 0);
    render();
    centre("auto");
    $("play").focus({ preventScroll: true });
  } catch (e) {
    report(e);
  } finally {
    loading = false;
    pick.ariaDisabled = null;
    pickText.textContent = "Choose a song";
    $("change").textContent = "Change song";
    if (!engine.song) body.dataset.state = "empty";
  }
}

function ask(text: string): Promise<boolean> {
  const d = $<HTMLDialogElement>("size-dialog");
  $("size-text").textContent = text;
  return new Promise((ok) => {
    let yes = false;
    $("size-yes").onclick = () => ((yes = true), d.close());
    $("size-no").onclick = () => d.close();
    d.onclose = () => ok(yes);
    d.showModal();
  });
}

let depth = 0;
const hasFile = (e: DragEvent): boolean => !!e.dataTransfer?.types.includes("Files");
addEventListener("dragenter", (e) => {
  if (!hasFile(e) || loading) return;
  depth++;
  body.classList.add("dragging");
});
addEventListener("dragleave", (e) => {
  if (hasFile(e) && --depth <= 0) {
    depth = 0;
    body.classList.remove("dragging");
  }
});
addEventListener("dragover", (e) => hasFile(e) && e.preventDefault());
addEventListener("drop", (e) => {
  if (!hasFile(e)) return;
  e.preventDefault();
  depth = 0;
  body.classList.remove("dragging");
  const f = e.dataTransfer!.files[0];
  if (f && !document.querySelector("dialog[open]")) void open(f);
});

// --- Export ----------------------------------------------------------------------------------

const dialog = $<HTMLDialogElement>("export-dialog");
const bar = $("export-progress");
const start = $("export-start");
const cancel = $("export-cancel");
let job: AbortController | null = null;
let saved: { url: string; name: string } | null = null;

function exportView(text: string, main: string | null, second: string): void {
  $("export-text").textContent = text;
  start.hidden = main === null;
  if (main) start.querySelector("span")!.textContent = main;
  cancel.querySelector("span")!.textContent = second;
}
function save(): void {
  const a = document.createElement("a");
  a.href = saved!.url;
  a.download = saved!.name;
  a.click();
}
$("export").onclick = () => {
  const c = engine.controls;
  const v = VENUES[c.venue];
  const d = PRE + engine.song!.buffer.duration + TAIL;
  bar.hidden = true;
  $("export-title").textContent = "Save the concert as WAV";
  exportView(
    `${v.name}, ${v.positions[c.position].label}, with every slider as set. ${clock(d)} minutes including the cheers before and after, ${Math.max(1, Math.round((d * 288000) / 1e6))} MB, 24-bit.`,
    "Export",
    "Cancel",
  );
  dialog.showModal();
};
start.onclick = async () => {
  if (saved) return save();
  const c = engine.controls;
  const name = `${engine.song!.name} (live, ${VENUES[c.venue].name}).wav`;
  job = new AbortController();
  bar.hidden = false;
  const t0 = performance.now();
  const progress = (p: number): void => {
    bar.style.setProperty("--p", String(p));
    bar.ariaValueNow = String(Math.round(p * 100));
    const left = Math.ceil(((performance.now() - t0) / 1000) * (1 / Math.max(p, 0.01) - 1));
    exportView(p > 0.05 ? `${Math.round(p * 100)}%, about ${left > 90 ? `${Math.round(left / 60)} minutes` : `${left} seconds`} left` : "Calculating the concert", null, "Cancel");
  };
  progress(0);
  cancel.focus();
  try {
    const blob = await engine.export(progress, job.signal);
    saved = { url: URL.createObjectURL(blob), name };
    save();
    bar.hidden = true;
    $("export-title").textContent = "Your concert is ready";
    exportView(`${name} is in your downloads.`, "Save again", "Close");
  } catch (e) {
    dialog.close();
    report(e);
  }
  job = null;
};
cancel.onclick = () => dialog.close();
dialog.addEventListener("close", () => {
  job?.abort();
  job = null;
  if (saved) {
    const { url } = saved;
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    saved = null;
  }
});

if (import.meta.env.DEV) Object.assign(window, { engine });
render();
void document.fonts.ready.then(() => centre("auto"));
