/** The page below the opening: clap test, seats and crowd chart. Shown until a song is loaded. */
import type { Engine } from "../audio/engine";
import type { RoomIr } from "../dsp/room";
import { listenerX, POSITION_ORDER, VENUE_ORDER, VENUES, type VenueId } from "../dsp/venues";
import { ClapRoom } from "./clap";
import { GELS } from "./gels";
import { StageScene } from "./scene";

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

/** Levels in LUFS per two seconds, from four seconds before the song. Source: tests/lab.ts, crowd("arena", "middle"). */
const MUSIC = [-90, -90, -28, -25, -25, -23, -13, -15, -18, -11, -18, -12, -15, -19, -29, -27, -24, -19, -13, -10, -16, -12, -12, -13, -13, -12, -16, -15, -16, -21, -14, -14, -28, -26, -24, -17, -14, -12, -13, -14, -11, -13, -11, -17, -25, -90, -90, -90, -90, -90];
const CROWD = [-18, -19, -18, -18, -23, -30, -23, -22, -28, -33, -34, -34, -33, -35, -33, -32, -40, -31, -20, -20, -28, -33, -33, -31, -32, -32, -32, -32, -33, -34, -34, -32, -28, -31, -35, -25, -20, -23, -29, -33, -32, -33, -33, -32, -24, -17, -16, -17, -26, -49];
const NOTES: [number, string][] = [[0, "Cheers"], [18, "Drop"], [36, "Drop"], [45, "Applause"]];

function chart(): void {
  const n = MUSIC.length;
  const size = (v: number): number => Math.max(0, Math.min(1, (v + 44) / 34));
  const bar = (v: number, i: number, up: boolean): string => {
    const h = size(v) * 118;
    return h < 1 ? "" : `<rect x="${i * 20 + 3}" y="${up ? 128 - h : 134}" width="14" height="${h.toFixed(1)}"/>`;
  };
  $("crowd-chart").innerHTML = `<svg viewBox="0 0 ${n * 20} 256" preserveAspectRatio="none" role="img" aria-label="The crowd is loudest before the first note, right after each drop and after the last note. In between it stays well below the music.">
    <g class="c-music">${MUSIC.map((v, i) => bar(v, i, true)).join("")}</g><g class="c-crowd">${CROWD.map((v, i) => bar(v, i, false)).join("")}</g></svg>
    <span class="c-key c-key-music">Music</span><span class="c-key c-key-crowd">Crowd</span>
    ${NOTES.map(([, t]) => `<span class="c-note">${t}</span>`).join("")}`;
  // Set from script, because the content security policy forbids inline styles
  $("crowd-chart").querySelectorAll<HTMLElement>(".c-note").forEach((e, k) => e.style.setProperty("--x", `${(NOTES[k][0] / n) * 100}%`));
}

/** Plain wording for the measured reverb time. */
const TAIL: Record<VenueId, string> = {
  club: "The reverb takes 0.8 seconds to fade.",
  hall: "The reverb takes 1.6 seconds to fade.",
  arena: "The reverb takes 2.7 seconds to fade.",
  stadium: "Separate echoes return from the stands for almost a second.",
  festival: "There is almost no reverb, only distance.",
};

export function landing(engine: Engine, pickRoom: (v: VenueId) => void): { render: () => void } {
  chart();
  const list = $("room-list");
  for (const v of VENUE_ORDER) {
    const label = document.createElement("label");
    const input = Object.assign(document.createElement("input"), { type: "radio", name: "room", value: v });
    const name = Object.assign(document.createElement("span"), { textContent: VENUES[v].name });
    const people = Object.assign(document.createElement("small"), { textContent: VENUES[v].size });
    label.append(input, name, people);
    list.append(label);
  }
  list.addEventListener("change", (e) => pickRoom((e.target as HTMLInputElement).value as VenueId));

  const still = (): [number, number] => [0.7, 0.45];
  const view = (canvas: HTMLCanvasElement, position = engine.controls.position): StageScene =>
    new StageScene(canvas, { ...engine.controls, position }, still, () => false);
  const room = view($<HTMLCanvasElement>("room-scene"));
  const seats = POSITION_ORDER.map((p) => {
    const figure = document.createElement("figure");
    const canvas = document.createElement("canvas");
    const text = document.createElement("figcaption");
    canvas.setAttribute("aria-hidden", "true");
    figure.append(canvas, text);
    $("seat-views").append(figure);
    return { p, text, scene: view(canvas, p) };
  });

  const clap = new ClapRoom($<HTMLCanvasElement>("echo"), new URL("audio/crowd/claps/freesound-175041.mp3", document.baseURI).href, () => GELS[engine.controls.venue].css);
  let wanted = 0;
  let ready: Promise<void> = Promise.resolve();
  const load = (): Promise<void> => {
    const job = ++wanted;
    return engine.room().then((ir: RoomIr) => {
      if (job === wanted) clap.show(ir);
    });
  };
  // The sound data is only fetched once this section comes close
  let near = false;
  const watch = new IntersectionObserver((e) => {
    if (!e.some((x) => x.isIntersecting)) return;
    watch.disconnect();
    near = true;
    ready = load();
    ready.catch(engine.onError);
  }, { rootMargin: "200px" });
  watch.observe($("rooms"));
  $("clap").onclick = async () => {
    try {
      await ready;
      await clap.play();
    } catch (e) {
      ready = load();
      ready.catch(() => {});
      engine.onError(e);
    }
  };

  let shown = "";
  return {
    render(): void {
      const { venue, position } = engine.controls;
      const v = VENUES[venue];
      const key = `${venue}|${position}`;
      if (key === shown || document.body.dataset.state === "ready") return;
      shown = key;
      list.querySelector<HTMLInputElement>(`input[value="${venue}"]`)!.checked = true;
      room.show({ ...engine.controls, distance: 0 });
      for (const s of seats) {
        s.scene.show({ venue, position: s.p, distance: 0 });
        const m = Math.round(listenerX(v, s.p, 0) - v.pa.x);
        s.text.innerHTML = `<b></b> ${m} m from the PA, heard after ${Math.round((m / 343) * 1000)} ms`;
        s.text.querySelector("b")!.textContent = v.positions[s.p].label;
      }
      $("echo-text").textContent = `What reaches your left ear at the mixing desk after one clap. ${TAIL[venue]}`;
      $("last-title").textContent = `${v.name}, ${v.size.replace(" people", "")} people, waiting for your song`;
      if (near) {
        ready = load();
        ready.catch(engine.onError);
      }
    },
  };
}
