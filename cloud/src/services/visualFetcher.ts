import type { VideoFormat } from "@/generated/prisma/enums";
import { optionalEnv, requireEnv } from "@/lib/env";
import { PipelineError, errorMessage } from "@/lib/errors";

export type Orientation = "portrait" | "landscape";

export interface Canvas {
  width: number;
  height: number;
  orientation: Orientation;
}

export function canvasFor(format: VideoFormat): Canvas {
  return format === "SHORT"
    ? { width: 1080, height: 1920, orientation: "portrait" }
    : { width: 1920, height: 1080, orientation: "landscape" };
}

// Pollinations.ai

const MAX_PROMPT_CHARS = 900;
const MAX_RETRIES = 3;

export interface PollinationsOptions {
  width: number;
  height: number;
  seed?: number;
  model?: string;
  timeoutMs?: number;
}

export interface GeneratedImage {
  bytes: Buffer;
  contentType: string;
  seed: number;
  sourceUrl: string;
}

export function randomSeed(): number {
  return Math.floor(Math.random() * 2_147_483_647);
}

export function buildPollinationsUrl(
  prompt: string,
  options: PollinationsOptions & { seed: number }
): string {
  const base = optionalEnv(
    "POLLINATIONS_IMAGE_URL",
    "https://image.pollinations.ai/prompt"
  ).replace(/\/+$/, "");

  const params = new URLSearchParams({
    width: String(options.width),
    height: String(options.height),
    seed: String(options.seed),
    model: options.model ?? optionalEnv("POLLINATIONS_MODEL", "flux"),
    nologo: "true",
    safe: "true",
  });

  const cleanPrompt = prompt
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_PROMPT_CHARS);

  return `${base}/${encodeURIComponent(cleanPrompt)}?${params}`;
}

export async function generatePollinationsImage(
  prompt: string,
  options: PollinationsOptions
): Promise<GeneratedImage> {
  if (!prompt.trim()) {
    throw new PipelineError(
      "CONFLICT",
      "The scene has no visual prompt."
    );
  }

  const seed = options.seed ?? randomSeed();
  const sourceUrl = buildPollinationsUrl(prompt, {
    ...options,
    seed,
  });

  const token = optionalEnv("POLLINATIONS_TOKEN");

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    let res: Response;

    try {
      res = await fetch(sourceUrl, {
        headers: token
          ? { Authorization: `Bearer ${token}` }
          : undefined,
        signal: AbortSignal.timeout(
          options.timeoutMs ?? 90_000
        ),
      });
    } catch (error) {
      throw new PipelineError(
        "PROVIDER",
        `Pollinations request failed: ${errorMessage(error)}`,
        { cause: error }
      );
    }

    const contentType =
      res.headers.get("content-type") ?? "";

    if (res.ok && contentType.startsWith("image/")) {
      const bytes = Buffer.from(await res.arrayBuffer());

      if (bytes.length < 2048) {
        throw new PipelineError(
          "PROVIDER",
          "Pollinations returned an unexpectedly small image."
        );
      }

      return {
        bytes,
        contentType,
        seed,
        sourceUrl,
      };
    }

    const detail = await res.text().catch(() => "");

    const rateLimited =
      res.status === 429 ||
      (res.status === 402 && detail.includes("FREE_LIMIT"));

    if (rateLimited && attempt < MAX_RETRIES) {
      const match = detail.match(/Retry after (\d+)s/i);

      const retryAfter = res.headers.get("retry-after");

      let waitMs = match
        ? (Number(match[1]) + 5) * 1000
        : 50_000;

      if (retryAfter) {
        const seconds = Number(retryAfter);

        if (Number.isFinite(seconds)) {
          waitMs = Math.max(
            waitMs,
            (seconds + 5) * 1000
          );
        } else {
          const date = Date.parse(retryAfter);

          if (Number.isFinite(date)) {
            waitMs = Math.max(
              waitMs,
              date - Date.now() + 5000
            );
          }
        }
      }

      console.log(
        `Pollinations rate limited. Retry ${attempt + 1}/${MAX_RETRIES} after ${waitMs / 1000}s`
      );

      await new Promise<void>((resolve) =>
        setTimeout(resolve, waitMs)
      );

      continue;
    }

    const hint =
      res.status === 429
        ? " (rate limit reached)"
        : res.status === 402
          ? " (free limit or payment required)"
          : "";

    throw new PipelineError(
      "PROVIDER",
      `Pollinations returned ${res.status} ${contentType}${hint}: ${detail.slice(0, 300)}`
    );
  }

  throw new PipelineError(
    "PROVIDER",
    "Pollinations retries exhausted."
  );
}

// Pexels

export interface PexelsVideoFile {
  id: number;
  quality: string | null;
  file_type: string;
  width: number | null;
  height: number | null;
  link: string;
}

interface PexelsVideo {
  id: number;
  width: number;
  height: number;
  duration: number;
  url: string;
  image: string;
  user?: { name?: string };
  video_files: PexelsVideoFile[];
}

interface PexelsPhoto {
  id: number;
  width: number;
  height: number;
  url: string;
  photographer?: string;
  src: { original: string; medium: string };
}

export interface StockVisual {
  kind: "video" | "photo";
  url: string;
  previewUrl: string;
  width: number;
  height: number;
  durationSeconds: number | null;
  pexelsId: number;
  pageUrl: string;
  credit: string | null;
}

export interface StockSearchOptions {
  orientation: Orientation;
  minDurationSeconds?: number;
  excludeUrls?: string[];
}

async function pexelsGet<T>(
  path: string,
  params: Record<string, string>
): Promise<T> {
  const url =
    `https://api.pexels.com${path}?${new URLSearchParams(params)}`;

  let res: Response;

  try {
    res = await fetch(url, {
      headers: {
        Authorization: requireEnv("PEXELS_API_KEY"),
      },
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    if (error instanceof PipelineError) throw error;

    throw new PipelineError(
      "PROVIDER",
      `Pexels request failed: ${errorMessage(error)}`,
      { cause: error }
    );
  }

  if (!res.ok) {
    const hint =
      res.status === 429
        ? " (hourly quota reached)"
        : res.status === 401
          ? " (check PEXELS_API_KEY)"
          : "";

    throw new PipelineError(
      "PROVIDER",
      `Pexels returned ${res.status}${hint}`
    );
  }

  return (await res.json()) as T;
}

export function pickVideoFile(
  files: PexelsVideoFile[],
  orientation: Orientation
): PexelsVideoFile | null {
  const TARGET_SHORT_SIDE = 1080;

  const candidates = files.filter((f) => {
    if (
      f.file_type !== "video/mp4" ||
      !f.width ||
      !f.height
    ) {
      return false;
    }

    return orientation === "portrait"
      ? f.height >= f.width
      : f.width >= f.height;
  });

  const score = (f: PexelsVideoFile) => {
    const shortSide = Math.min(f.width!, f.height!);

    return shortSide >= TARGET_SHORT_SIDE
      ? shortSide - TARGET_SHORT_SIDE
      : (TARGET_SHORT_SIDE - shortSide) * 4;
  };

  return candidates.sort(
    (a, b) => score(a) - score(b)
  )[0] ?? null;
}

export async function searchPexelsVideo(
  query: string,
  options: StockSearchOptions
): Promise<StockVisual | null> {
  const data = await pexelsGet<{
    videos?: PexelsVideo[];
  }>("/videos/search", {
    query,
    orientation: options.orientation,
    size: "medium",
    per_page: "20",
  });

  const exclude = new Set(options.excludeUrls ?? []);
  const minDuration = options.minDurationSeconds ?? 0;

  const eligible = (data.videos ?? [])
    .map((video) => ({
      video,
      file: pickVideoFile(
        video.video_files,
        options.orientation
      ),
    }))
    .filter(({ file }) => file && !exclude.has(file.link));

  const choice =
    eligible.find(
      ({ video }) => video.duration >= minDuration
    ) ?? eligible[0];

  if (!choice?.file) return null;

  return {
    kind: "video",
    url: choice.file.link,
    previewUrl: choice.video.image,
    width: choice.file.width!,
    height: choice.file.height!,
    durationSeconds: choice.video.duration,
    pexelsId: choice.video.id,
    pageUrl: choice.video.url,
    credit: choice.video.user?.name ?? null,
  };
}

export async function searchPexelsPhoto(
  query: string,
  options: StockSearchOptions
): Promise<StockVisual | null> {
  const data = await pexelsGet<{
    photos?: PexelsPhoto[];
  }>("/v1/search", {
    query,
    orientation: options.orientation,
    per_page: "20",
  });

  const exclude = new Set(options.excludeUrls ?? []);

  const [w, h] =
    options.orientation === "portrait"
      ? [1080, 1920]
      : [1920, 1080];

  for (const photo of data.photos ?? []) {
    const url =
      `${photo.src.original}?auto=compress&cs=tinysrgb&fit=crop&w=${w}&h=${h}`;

    if (exclude.has(url)) continue;

    return {
      kind: "photo",
      url,
      previewUrl: photo.src.medium,
      width: w,
      height: h,
      durationSeconds: null,
      pexelsId: photo.id,
      pageUrl: photo.url,
      credit: photo.photographer ?? null,
    };
  }

  return null;
}

export async function findStockVisual(
  query: string,
  options: StockSearchOptions
): Promise<StockVisual | null> {
  return (
    (await searchPexelsVideo(query, options)) ??
    (await searchPexelsPhoto(query, options))
  );
}
