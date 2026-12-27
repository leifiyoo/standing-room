import type { Bands, Vec3 } from "./util";

export type VenueId = "club" | "hall" | "arena" | "stadium" | "festival";
export type PositionId = "front" | "middle" | "back";

/** Absorption per octave band (63 Hz to 16 kHz). 1 = open, nothing comes back. */
const M = {
  audience: [0.12, 0.25, 0.45, 0.65, 0.82, 0.9, 0.92, 0.93, 0.94],
  concrete: [0.22, 0.18, 0.12, 0.09, 0.08, 0.08, 0.1, 0.14, 0.2],
  plaster: [0.3, 0.26, 0.2, 0.16, 0.15, 0.16, 0.2, 0.26, 0.34],
  drape: [0.15, 0.25, 0.45, 0.6, 0.7, 0.75, 0.75, 0.75, 0.78],
  acousticCeiling: [0.35, 0.42, 0.55, 0.68, 0.7, 0.68, 0.66, 0.66, 0.7],
  stands: [0.2, 0.28, 0.42, 0.55, 0.62, 0.68, 0.72, 0.76, 0.8],
  stagehouse: [0.3, 0.4, 0.55, 0.65, 0.7, 0.75, 0.78, 0.8, 0.85],
  facade: [0.3, 0.28, 0.3, 0.32, 0.35, 0.38, 0.45, 0.55, 0.65],
  open: [1, 1, 1, 1, 1, 1, 1, 1, 1],
} satisfies Record<string, Bands>;

export interface Wall {
  absorb: Bands;
  /** Share that is scattered instead of mirrored. */
  scatter: number;
}

/** Scattering surfaces outside the box: stands, trees, towers. */
export interface ScatterZone {
  /** Point on the surface with its normal, from three random numbers in 0..1. */
  sample: (a: number, b: number, c: number) => { p: Vec3; n: Vec3 };
  area: number;
  absorb: Bands;
  points: number;
}

export interface Position {
  label: string;
  /** Distance to the stage edge and ear height in metres. */
  x: number;
  z: number;
  /** Stereo width of the PA at this seat: 1 = full, 0 = mono. */
  width: number;
  /** Subwoofer level relative to the tops. */
  sub: number;
  /** Crowd: level of people nearby, of the mass, and where it sits (−1 behind me, 1 in front). */
  near: number;
  mass: number;
  crowdFront: number;
}

export interface PaVoice {
  crossover: number;
  subGain: number;
  /** Lower limit of the subwoofer in Hz. */
  subLow: number;
  lowMid: { f: number; g: number };
  presence: { f: number; g: number };
  high: { f: number; g: number };
  lowpass: number;
  drive: number;
  /** Bus compression: ratio and threshold in dB. */
  ratio: number;
  threshold: number;
  harmonics: number;
}

export interface Venue {
  id: VenueId;
  name: string;
  size: string;
  /** Inner size in metres: depth, width, height. */
  room: Vec3;
  pa: { x: number; y: number; z: number };
  aim: Vec3;
  walls: { stage: Wall; rear: Wall; left: Wall; right: Wall; floor: Wall; ceiling: Wall };
  maxOrder: number;
  zones: ScatterZone[];
  /** Level correction of the scattering surfaces in dB. */
  zoneTrim: number;
  /** Reverb time per band in seconds. */
  rt: Bands;
  /** From here statistical reverb dominates, in seconds. */
  mixing: number;
  /** Correction of the computed reverb level in dB. */
  lateTrim: number;
  /** Extra low cut of the reverb per band in dB. */
  lateShape: Bands;
  sub: { reflect: number; tail: number; rt: number };
  voice: PaVoice;
  /** Treble change caused by wind in dB, only outdoors. */
  wind: number;
  crowd: { level: number; people: number; clap: number; whistle: number; near: number; spread: number };
  positions: Record<PositionId, Position>;
}

const wall = (absorb: Bands, scatter: number): Wall => ({ absorb, scatter });

/** Oval stand: inner and outer radii, inner and outer height, opening at the stage. */
function stands(cx: number, rx: number, ry: number, depth: number, z0: number, z1: number, gap: number) {
  return (a: number, b: number): { p: Vec3; n: Vec3 } => {
    const phi = gap + a * (2 * Math.PI - 2 * gap) + Math.PI;
    const c = Math.cos(phi);
    const s = Math.sin(phi);
    const slope = Math.atan2(z1 - z0, depth);
    return {
      p: [cx + (rx + depth * b) * c, (ry + depth * b) * s, z0 + (z1 - z0) * b],
      n: [-c * Math.sin(slope), -s * Math.sin(slope), Math.cos(slope)],
    };
  };
}

const LATE_LOW: Bands = [-20, -11, -4, -1, 0, 0, 0, 0, 0];

export const VENUES: Record<VenueId, Venue> = {
  club: {
    id: "club",
    name: "Small Club",
    size: "250 people",
    room: [15, 9.5, 3.6],
    pa: { x: 0.9, y: 3.1, z: 2.5 },
    aim: [9, 0, 1.6],
    walls: {
      stage: wall(M.drape, 0.5),
      rear: wall(M.plaster, 0.45),
      left: wall(M.plaster, 0.4),
      right: wall(M.drape, 0.5),
      floor: wall(M.audience, 0.6),
      ceiling: wall(M.acousticCeiling, 0.5),
    },
    maxOrder: 4,
    zones: [],
    zoneTrim: 0,
    rt: [0.9, 0.92, 0.88, 0.82, 0.78, 0.7, 0.58, 0.42, 0.28],
    mixing: 0.035,
    lateTrim: -1.5,
    lateShape: [-18, -10, -4, -1, 0, 0, 0, 0, 0],
    sub: { reflect: 0.26, tail: -15, rt: 0.38 },
    voice: {
      crossover: 98,
      subGain: 10.5,
      subLow: 34,
      lowMid: { f: 160, g: 2 },
      presence: { f: 2600, g: 1.5 },
      high: { f: 8500, g: -2 },
      lowpass: 15500,
      drive: 0.75,
      ratio: 2.2,
      threshold: -19,
      harmonics: 0.55,
    },
    wind: 0,
    crowd: { level: -3, people: 250, clap: 0.8, whistle: 0.6, near: 1, spread: 0.35 },
    positions: {
      front: { label: "Front row", x: 2.6, z: 1.65, width: 0.9, sub: 1.5, near: 0, mass: -2, crowdFront: -0.9 },
      middle: { label: "Mixing desk", x: 7.6, z: 1.65, width: 0.75, sub: 0, near: 1, mass: 0, crowdFront: 0.15 },
      back: { label: "By the bar", x: 13.3, z: 1.65, width: 0.5, sub: 0.5, near: -2, mass: 1, crowdFront: 0.8 },
    },
  },
  hall: {
    id: "hall",
    name: "Concert Hall",
    size: "3,000 people",
    room: [44, 27, 14],
    pa: { x: 1.2, y: 8, z: 7 },
    aim: [24, 0, 1.7],
    walls: {
      stage: wall(M.stagehouse, 0.6),
      rear: wall(M.drape, 0.65),
      left: wall(M.plaster, 0.4),
      right: wall(M.plaster, 0.42),
      floor: wall(M.audience, 0.7),
      ceiling: wall(M.acousticCeiling, 0.5),
    },
    maxOrder: 3,
    zones: [],
    zoneTrim: 0,
    rt: [1.8, 1.85, 1.75, 1.65, 1.58, 1.4, 1.08, 0.7, 0.4],
    mixing: 0.11,
    lateTrim: 0,
    lateShape: LATE_LOW,
    sub: { reflect: 0.24, tail: -16, rt: 0.6 },
    voice: {
      crossover: 90,
      subGain: 9,
      subLow: 32,
      lowMid: { f: 180, g: 1 },
      presence: { f: 2800, g: 2 },
      high: { f: 9000, g: -1.5 },
      lowpass: 16000,
      drive: 0.55,
      ratio: 2,
      threshold: -18,
      harmonics: 0.45,
    },
    wind: 0,
    crowd: { level: -2.5, people: 3000, clap: 0.9, whistle: 0.9, near: 0.9, spread: 0.55 },
    positions: {
      front: { label: "Front row", x: 5.5, z: 1.65, width: 0.92, sub: 2, near: 0, mass: 0, crowdFront: -1 },
      middle: { label: "Mixing desk", x: 22, z: 1.7, width: 0.68, sub: 0, near: 0, mass: 0, crowdFront: 0.1 },
      back: { label: "Balcony", x: 37, z: 6.2, width: 0.42, sub: -1, near: -3, mass: 0.5, crowdFront: 0.85 },
    },
  },
  arena: {
    id: "arena",
    name: "Arena",
    size: "15,000 people",
    room: [98, 72, 27],
    pa: { x: 2, y: 11.5, z: 12 },
    aim: [48, 0, 2],
    walls: {
      stage: wall(M.stagehouse, 0.6),
      rear: wall(M.concrete, 0.5),
      left: wall(M.plaster, 0.55),
      right: wall(M.plaster, 0.55),
      floor: wall(M.audience, 0.7),
      ceiling: wall(M.acousticCeiling, 0.6),
    },
    maxOrder: 3,
    zones: [
      {
        sample: stands(49, 33, 22, 14, 3, 17, 0.7),
        area: 3600,
        absorb: M.stands,
        points: 420,
      },
    ],
    zoneTrim: 2,
    rt: [3.1, 3.1, 3.0, 2.8, 2.65, 2.25, 1.6, 0.92, 0.48],
    mixing: 0.26,
    lateTrim: 1,
    lateShape: [-22, -12, -5, -1.5, 0, 0, 0, 0, 0],
    sub: { reflect: 0.22, tail: -16.5, rt: 0.85 },
    voice: {
      crossover: 88,
      subGain: 9.5,
      subLow: 30,
      lowMid: { f: 200, g: 0.5 },
      presence: { f: 3000, g: 2.5 },
      high: { f: 9000, g: -1 },
      lowpass: 16500,
      drive: 0.5,
      ratio: 2,
      threshold: -18,
      harmonics: 0.4,
    },
    wind: 0,
    crowd: { level: -2.5, people: 15000, clap: 0.8, whistle: 1, near: 0.8, spread: 0.85 },
    positions: {
      front: { label: "Front row", x: 9, z: 1.65, width: 0.92, sub: 2.5, near: 1, mass: 0, crowdFront: -1 },
      middle: { label: "Mixing desk", x: 38, z: 1.8, width: 0.62, sub: 0, near: 0, mass: 0, crowdFront: 0.05 },
      back: { label: "Upper tier", x: 76, z: 13, width: 0.3, sub: -1, near: -3, mass: 0, crowdFront: 0.85 },
    },
  },
  stadium: {
    id: "stadium",
    name: "Stadium",
    size: "60,000 people",
    room: [205, 160, 60],
    pa: { x: 3, y: 16, z: 15 },
    aim: [75, 0, 2],
    walls: {
      stage: wall(M.open, 0),
      rear: wall(M.facade, 0.45),
      left: wall(M.facade, 0.45),
      right: wall(M.facade, 0.45),
      floor: wall(M.audience, 0.7),
      ceiling: wall(M.open, 0),
    },
    maxOrder: 2,
    zones: [
      {
        sample: stands(100, 72, 48, 34, 3, 30, 0.75),
        area: 17000,
        absorb: M.stands,
        points: 1100,
      },
    ],
    zoneTrim: 12,
    rt: [2.6, 2.8, 2.9, 2.9, 2.8, 2.4, 1.6, 0.85, 0.45],
    mixing: 0.6,
    lateTrim: -1,
    lateShape: [-22, -12, -5, -1.5, 0, 0, 0, 0, 0],
    sub: { reflect: 0.2, tail: -20, rt: 1 },
    voice: {
      crossover: 85,
      subGain: 9.5,
      subLow: 30,
      lowMid: { f: 220, g: 0.5 },
      presence: { f: 3000, g: 3 },
      high: { f: 9000, g: -0.5 },
      lowpass: 16500,
      drive: 0.5,
      ratio: 2.2,
      threshold: -18,
      harmonics: 0.4,
    },
    wind: 1.6,
    crowd: { level: -2, people: 60000, clap: 0.55, whistle: 1, near: 0.7, spread: 1 },
    positions: {
      front: { label: "Front row", x: 13, z: 1.65, width: 0.92, sub: 2.5, near: 1, mass: -1, crowdFront: -1 },
      middle: { label: "Mixing desk", x: 55, z: 1.8, width: 0.58, sub: 0, near: 0, mass: 0, crowdFront: 0 },
      back: { label: "Far stand", x: 150, z: 14, width: 0.22, sub: -1.5, near: -2, mass: 0.5, crowdFront: 0.9 },
    },
  },
  festival: {
    id: "festival",
    name: "Open-air Festival",
    size: "40,000 people",
    room: [400, 300, 100],
    pa: { x: 2, y: 14, z: 12 },
    aim: [60, 0, 1.7],
    walls: {
      stage: wall(M.open, 0),
      rear: wall(M.open, 0),
      left: wall(M.open, 0),
      right: wall(M.open, 0),
      floor: wall(M.audience, 0.7),
      ceiling: wall(M.open, 0),
    },
    maxOrder: 1,
    zones: [
      {
        // Stage structure and crowd barrier
        sample: (a, b) => ({ p: [-1 - 6 * b, (a - 0.5) * 34, 1 + 11 * b], n: [1, 0, 0] }),
        area: 300,
        absorb: M.stagehouse,
        points: 90,
      },
      {
        // Trees and tents around the site
        sample: (a, b, c) => {
          const phi = 0.9 + a * (2 * Math.PI - 1.8) + Math.PI;
          const r = 105 + 45 * c;
          return { p: [70 + r * Math.cos(phi), r * Math.sin(phi), 1 + 9 * b], n: [-Math.cos(phi), -Math.sin(phi), 0] };
        },
        area: 5200,
        absorb: [0.75, 0.75, 0.75, 0.78, 0.8, 0.82, 0.85, 0.88, 0.9],
        points: 420,
      },
    ],
    zoneTrim: 4,
    rt: [0.9, 0.9, 0.9, 0.9, 0.85, 0.75, 0.55, 0.35, 0.2],
    mixing: 0.3,
    lateTrim: -10,
    lateShape: [-26, -16, -8, -3, 0, 0, 0, 0, 0],
    sub: { reflect: 0.06, tail: -40, rt: 0.3 },
    voice: {
      crossover: 85,
      subGain: 10,
      subLow: 30,
      lowMid: { f: 220, g: 1 },
      presence: { f: 2800, g: 2 },
      high: { f: 9000, g: -1 },
      lowpass: 16500,
      drive: 0.55,
      ratio: 2.2,
      threshold: -18,
      harmonics: 0.45,
    },
    wind: 3,
    crowd: { level: -2.5, people: 40000, clap: 0.55, whistle: 0.9, near: 0.9, spread: 0.95 },
    positions: {
      front: { label: "Front row", x: 11, z: 1.65, width: 0.92, sub: 2, near: 1, mass: -1, crowdFront: -1 },
      middle: { label: "Mixing desk", x: 50, z: 1.75, width: 0.6, sub: 0, near: 0, mass: 0, crowdFront: 0.05 },
      back: { label: "Back on the hill", x: 105, z: 4, width: 0.28, sub: -0.5, near: 0, mass: 0, crowdFront: 0.8 },
    },
  },
};

export const VENUE_ORDER: VenueId[] = ["club", "hall", "arena", "stadium", "festival"];
export const POSITION_ORDER: PositionId[] = ["front", "middle", "back"];

/** Listener position. `distance` from −1 (closer) to 1 (further away) shifts it continuously. */
export function listenerX(venue: Venue, position: PositionId, distance: number): number {
  const base = venue.positions[position].x;
  const x = base * Math.pow(2, distance * 0.75);
  const max = venue.id === "festival" ? 180 : venue.room[0] - (venue.id === "stadium" ? 30 : 1.2);
  return Math.min(max, Math.max(venue.pa.x + 1.2, x));
}
