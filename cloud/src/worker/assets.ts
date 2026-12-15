import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createWriteStream } from "node:fs";
import { mkdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import type { LumenVideoProps, VideoScene } from "../../remotion/timeline";
import type { RenderJob } from "@/services/renderContract";

/**
 * Pull every scene asset onto the runner's disk before rendering. Local files make the render
 * deterministic (no mid-render network flakes) and let us measure clip lengths for looping.
 */

const EXTENSIONS: Record<string, string> = {
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/wav": "wav",
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "video/mp4": "mp4",
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function downloadFile(
  url: string,
  destWithoutExt: string,
  options: { attempts?: number; timeoutMs?: number; retryDelayMs?: number } = {},
): Promise<string> {
  const attempts = options.attempts ?? 3;
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(options.timeoutMs ?? 180_000) });
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      const type = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
      const ext = EXTENSIONS[type] ?? path.extname(new URL(url).pathname).slice(1) ?? "bin";
      const dest = `${destWithoutExt}.${ext || "bin"}`;
      await pipeline(Readable.fromWeb(res.body as WebReadableStream), createWriteStream(dest));
      if ((await stat(dest)).size === 0) throw new Error("empty file");
      return dest;
    } catch (error) {
      lastError = error;
      if (attempt < attempts) await sleep((options.retryDelayMs ?? 1500) * attempt);
    }
  }
  throw new Error(`Download failed for ${url}: ${String(lastError)}`);
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return results;
}

const exec = promisify(execFile);

// Detect only edge silence; preserve internal pauses and a small speech safety margin.
export async function prepareVoice(file: string, words: VideoScene["words"]) {
  const probe = async (p: string) => {
    const { stdout } = await exec("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", p], { timeout: 30000 });
    const duration = Number(stdout.trim());
    if (!Number.isFinite(duration) || duration <= 0) throw new Error("Invalid audio duration");
    return duration;
  };
  const duration = await probe(file);
  const { stderr } = await exec("ffmpeg", ["-hide_banner", "-nostats", "-i", file, "-af", "silencedetect=noise=-45dB:d=0.18", "-f", "null", "-"], { timeout: 60000, maxBuffer: 4 * 1024 * 1024 });
  const spans: Array<{start: number; end: number}> = [];
  let pending: number | null = null;
  for (const match of stderr.matchAll(/silence_(start|end):\s*(-?[\d.]+)/g)) {
    const t = Number(match[2]);
    if (match[1] === "start") pending = t;
    else if (pending !== null) { spans.push({start: pending, end: t}); pending = null; }
  }
  if (pending !== null) spans.push({start: pending, end: duration});
  const first = spans[0], last = spans.at(-1);
  let start = first && first.start <= 0.03 ? Math.max(0, first.end - 0.08) : 0;
  let end = last && last.end >= duration - 0.06 ? Math.min(duration, last.start + 0.08) : duration;
  if (words.length) {
    start = Math.min(start, Math.max(0, Math.min(...words.map(w => w.startMs)) / 1000 - 0.08));
    end = Math.max(end, Math.min(duration, Math.max(...words.map(w => w.endMs)) / 1000 + 0.08));
  }
  if (end - start < 0.3 || (start < 0.04 && duration - end < 0.04)) return {file, durationSeconds: duration, words};
  const trimmed = file + ".trimmed.wav";
  await exec("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", file, "-ss", String(start), "-t", String(end - start), "-c:a", "pcm_s16le", trimmed], {timeout: 60000});
  const actual = await probe(trimmed);
  const shift = Math.round(start * 1000);
  const limit = Math.floor(actual * 1000);
  const adjusted = words.map(w => ({...w, startMs: Math.max(0, Math.min(limit, w.startMs - shift)), endMs: Math.max(0, Math.min(limit, w.endMs - shift))}));
  console.log("[render] Voice edge silence removed: " + (duration - actual).toFixed(2) + "s");
  return {file: trimmed, durationSeconds: actual, words: adjusted};
}

export interface PrepareOptions {
  prepareVoice?: typeof prepareVoice;
  /** Seconds of a local video file (the worker passes Remotion's getVideoMetadata). */
  measureVideo: (filePath: string) => Promise<number | null>;
  concurrency?: number;
  downloadOptions?: Parameters<typeof downloadFile>[2];
}

/** Download a job's assets into `publicDir` and return composition props that reference them. */
export async function prepareRenderProps(job: RenderJob, publicDir: string, options: PrepareOptions): Promise<LumenVideoProps> {
  await rm(publicDir, { recursive: true, force: true });
  await mkdir(publicDir, { recursive: true });

  const scenes = await mapLimit(job.scenes, options.concurrency ?? 4, async (scene): Promise<VideoScene> => {
    const prefix = path.join(publicDir, `scene-${String(scene.sceneIndex).padStart(3, "0")}`);
    const audio = await downloadFile(scene.audioUrl, `${prefix}-voice`, options.downloadOptions);
    let voice = {file: audio, durationSeconds: scene.durationSeconds, words: scene.words};
    if (options.prepareVoice) {
      try { voice = await options.prepareVoice(audio, scene.words); }
      catch { console.warn("[render] Audio preparation failed; using original scene audio"); }
    }
    const video = scene.videoClipUrl ? await downloadFile(scene.videoClipUrl, `${prefix}-clip`, options.downloadOptions) : null;
    // With a clip, the still is only a fallback; skip downloading it.
    const image = !video && scene.imageUrl ? await downloadFile(scene.imageUrl, `${prefix}-image`, options.downloadOptions) : null;
    if (!video && !image) throw new Error(`Scene ${scene.sceneIndex + 1} has no visual to render.`);

    return {
      audioSrc: path.basename(voice.file),
      imageSrc: image ? path.basename(image) : null,
      videoSrc: video ? path.basename(video) : null,
      videoDurationSeconds: video ? await options.measureVideo(video) : null,
      durationSeconds: voice.durationSeconds,
      words: voice.words,
    };
  });

  const brand = job.brand ? { name: job.brand.name, color: job.brand.color, avatarSrc: job.brand.avatarUrl, cta: job.brand.cta } : null;
  return { format: job.format, captions: job.captions, scenes, brand };
}
