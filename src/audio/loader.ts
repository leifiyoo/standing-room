/** Check, decode and analyse the file. Everything stays in the browser. */
import type { SongAnalysis } from "../dsp/analysis";
import { SR } from "../dsp/util";
import AnalysisWorker from "../workers/analysis.worker.ts?worker";
import type { Song } from "./render";

/** Error with a text that can be shown in the interface as it is. */
export class SongError extends Error {
  constructor(
    readonly title: string,
    readonly detail: string,
  ) {
    super(title);
  }
}

export interface Probe {
  /** Seconds, or null if the browser does not reveal them in advance. */
  duration: number | null;
  /** Estimated memory of the decoded file in MB. */
  memory: number | null;
  verdict: "ok" | "warn" | "tooLarge";
}

const mobile = (): boolean => matchMedia("(pointer: coarse)").matches && Math.min(screen.width, screen.height) < 900;

/** Checks the length before decoding, because one decoded minute takes about 22 MB. */
export async function probe(file: File): Promise<Probe> {
  const duration = await readDuration(file);
  const [warn, stop] = mobile() ? [9, 25] : [20, 60];
  if (duration !== null) {
    const min = duration / 60;
    return {
      duration,
      memory: Math.round((duration * SR * 8) / 1048576),
      verdict: min > stop ? "tooLarge" : min > warn ? "warn" : "ok",
    };
  }
  const mb = file.size / 1048576;
  return { duration: null, memory: null, verdict: mb > stop * 25 ? "tooLarge" : mb > warn * 11 ? "warn" : "ok" };
}

function readDuration(file: File): Promise<number | null> {
  return new Promise((ok) => {
    const a = new Audio();
    const url = URL.createObjectURL(file);
    const done = (v: number | null): void => {
      clearTimeout(timer);
      a.onloadedmetadata = a.onerror = null;
      a.removeAttribute("src");
      URL.revokeObjectURL(url);
      ok(v);
    };
    const timer = setTimeout(() => done(null), 3000);
    a.preload = "metadata";
    a.onloadedmetadata = () => done(Number.isFinite(a.duration) && a.duration > 0 ? a.duration : null);
    a.onerror = () => done(null);
    a.src = url;
  });
}

const KNOWN: [RegExp, string, string][] = [
  [/\.mp3$/i, "MP3", "audio/mpeg"],
  [/\.wave?$/i, "WAV", "audio/wav"],
  [/\.flac$/i, "FLAC", "audio/flac"],
  [/\.(m4a|aac|mp4)$/i, "M4A/AAC", "audio/mp4; codecs=mp4a.40.2"],
  [/\.(ogg|oga)$/i, "OGG", "audio/ogg; codecs=vorbis"],
  [/\.opus$/i, "Opus", "audio/ogg; codecs=opus"],
];

function explain(file: File): SongError {
  const hit = KNOWN.find(([re]) => re.test(file.name));
  if (!hit)
    return new SongError("This file type isn’t supported", "Choose an MP3, WAV, FLAC, M4A/AAC or OGG/Opus file.");
  if (!new Audio().canPlayType(hit[2]))
    return new SongError(`Your browser can’t play ${hit[1]}`, "Try an MP3 or WAV, or open this page in another browser.");
  return new SongError("This file can’t be read", `The ${hit[1]} file is damaged, incomplete or copy-protected.`);
}

export async function loadSong(file: File, onStep: (step: "read" | "analyse", p: number) => void): Promise<Song> {
  if (!file.size) throw new SongError("This file is empty", "Choose another file.");
  onStep("read", 0);
  let data: ArrayBuffer;
  try {
    data = await file.arrayBuffer();
  } catch {
    throw new SongError("The file couldn’t be opened", "Check that it’s still in the same place, then choose it again.");
  }
  let buffer: AudioBuffer;
  try {
    buffer = await new OfflineAudioContext(2, 1, SR).decodeAudioData(data);
  } catch (e) {
    if (e instanceof RangeError) throw new SongError("Not enough memory for this song", "Choose a shorter file or close other tabs.");
    throw explain(file);
  }
  if (buffer.duration < 2) throw new SongError("This file is too short", "The song has to be at least two seconds long.");
  if (buffer.numberOfChannels > 2) buffer = await downmix(buffer);
  onStep("analyse", 0);
  const analysis = await analyse(buffer, (p) => onStep("analyse", p));
  if (analysis.peak < 1e-4) throw new SongError("This file is silent", "There’s nothing to hear in it. Choose another file.");
  return { name: file.name.replace(/\.[^.]+$/, ""), buffer, analysis };
}

/** Mix multichannel audio to stereo by the rules of the Web Audio API. */
async function downmix(b: AudioBuffer): Promise<AudioBuffer> {
  const ctx = new OfflineAudioContext(2, b.length, SR);
  const s = ctx.createBufferSource();
  s.buffer = b;
  s.connect(ctx.destination);
  s.start();
  return ctx.startRendering();
}

function analyse(b: AudioBuffer, onProgress: (p: number) => void): Promise<SongAnalysis> {
  const worker = new AnalysisWorker();
  const chunk = SR * 5;
  const l = b.getChannelData(0);
  const r = b.getChannelData(Math.min(1, b.numberOfChannels - 1));
  let at = 0;
  const next = (): void => {
    if (at >= b.length) return;
    const x = l.slice(at, at + chunk);
    const y = r.slice(at, at + chunk);
    at += chunk;
    worker.postMessage({ l: x, r: y }, [x.buffer, y.buffer]);
    if (at >= b.length) worker.postMessage({ done: true });
  };
  return new Promise<SongAnalysis>((ok, fail) => {
    worker.onmessage = (e: MessageEvent<{ ack?: true; result?: SongAnalysis }>) => {
      if (e.data.result) return ok(e.data.result);
      onProgress(Math.min(1, at / b.length));
      next();
    };
    worker.onerror = () => fail(new SongError("The song couldn’t be analysed", "Reload the page and try again."));
    // Two blocks in flight keep the worker busy without holding the song in memory twice
    next();
    next();
  }).finally(() => worker.terminate());
}
