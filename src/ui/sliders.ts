/** All sliders described in one place. */
import type { Controls } from "../dsp/graph";
import { listenerX, VENUES } from "../dsp/venues";

export type SliderKey = "bass" | "room" | "crowd" | "distance" | "treble" | "drive" | "width" | "early" | "wind" | "reactions" | "claps";

export interface SliderSpec {
  key: SliderKey;
  name: string;
  min: number;
  max: number;
  step: number;
  show: (v: number, c: Controls) => string;
}

const decibel = (v: number): string => (v === 0 ? "0 dB" : `${v > 0 ? "+" : "−"}${String(Math.abs(v))} dB`);
const percent = (v: number): string => `${Math.round(v * 100)}%`;

/** Distance to the speakers in metres. */
export function metres(c: Controls): number {
  const v = VENUES[c.venue];
  return Math.round(listenerX(v, c.position, c.distance) - v.pa.x);
}

export const MAIN: SliderSpec[] = [
  { key: "bass", name: "Bass", min: -8, max: 8, step: 0.5, show: decibel },
  { key: "room", name: "Room", min: 0, max: 1, step: 0.02, show: percent },
  { key: "crowd", name: "Crowd", min: 0, max: 1, step: 0.02, show: (v) => (v ? percent(v) : "off") },
  { key: "distance", name: "Distance", min: -1, max: 1, step: 0.04, show: (_, c) => `${metres(c)} m` },
];

export const FINE: SliderSpec[] = [
  { key: "treble", name: "Treble", min: -8, max: 8, step: 0.5, show: decibel },
  { key: "drive", name: "Punch", min: 0, max: 2, step: 0.05, show: percent },
  { key: "width", name: "Stereo width", min: 0, max: 1.5, step: 0.05, show: percent },
  { key: "early", name: "Early reflections", min: -10, max: 8, step: 0.5, show: decibel },
  { key: "reactions", name: "Cheering", min: 0, max: 1.5, step: 0.05, show: (v) => (v ? percent(v) : "off") },
  { key: "claps", name: "Clapping along", min: 0, max: 1.5, step: 0.05, show: (v) => (v ? percent(v) : "off") },
  { key: "wind", name: "Wind", min: 0, max: 2, step: 0.05, show: (v) => (v ? percent(v) : "off") },
];

export class Slider {
  readonly el = document.createElement("label");
  private readonly input = document.createElement("input");
  private readonly out = document.createElement("output");

  constructor(
    readonly spec: SliderSpec,
    onInput: (key: SliderKey, v: number) => void,
    standard: number,
  ) {
    this.el.className = "slider";
    const name = document.createElement("b");
    name.textContent = spec.name;
    Object.assign(this.input, { type: "range", min: String(spec.min), max: String(spec.max), step: String(spec.step), id: `r-${spec.key}` });
    this.out.htmlFor.add(this.input.id);
    this.el.append(name, this.out, this.input);
    this.input.addEventListener("input", () => onInput(spec.key, this.input.valueAsNumber));
    // A double-click returns a single slider to its default
    this.input.addEventListener("dblclick", () => onInput(spec.key, standard));
  }

  set(c: Controls): void {
    const v = c[this.spec.key];
    if (this.input.valueAsNumber !== v) this.input.valueAsNumber = v;
    const { min, max } = this.spec;
    const p = (v - min) / (max - min);
    // The handle is 22 px wide and stays inside the track
    this.input.style.setProperty("--v", `calc(${p * 100}% + ${(0.5 - p) * 22}px)`);
    const text = this.spec.show(v, c);
    if (this.out.value !== text) {
      this.out.value = text;
      this.input.setAttribute("aria-valuetext", text);
    }
  }

  enable(on: boolean): void {
    this.input.disabled = !on;
    this.el.classList.toggle("off", !on);
  }
}
