
/**
 * Timeline maths shared by the Remotion composition,
 * render worker and studio preview.
 */

export const COMPOSITION_ID = "LumenVideo";
export const FPS = 30;

/** Minimal pause for smooth narration between scenes. */
export const SCENE_TAIL_SECONDS = 0.05;

export type VideoFormat = "SHORT" | "LONG_FORM";

export type CaptionWord = {
  word: string;
  startMs: number;
  endMs: number;
};

export type VideoScene = {
  audioSrc: string | null;
  imageSrc: string | null;
  videoSrc: string | null;
  videoDurationSeconds: number | null;
  durationSeconds: number;
  words: CaptionWord[];
};

export type VideoBrand = {
  name: string;
  color: string;
  avatarSrc: string | null;
  cta: string;
};

export type LumenVideoProps = {
  format: VideoFormat;
  scenes: VideoScene[];
  captions: boolean;
  brand?: VideoBrand | null;
};

export const INTRO_FRAMES = 45;
export const OUTRO_FRAMES = 90;

export function dimensionsFor(
  format: VideoFormat
): { width: number; height: number } {
  return format === "SHORT"
    ? { width: 1080, height: 1920 }
    : { width: 1920, height: 1080 };
}

export function sceneFrames(
  durationSeconds: number
): number {
  return Math.max(
    1,
    Math.ceil(
      (durationSeconds + SCENE_TAIL_SECONDS) * FPS
    )
  );
}

export function sceneSlots(
  scenes: Pick<VideoScene, "durationSeconds">[]
): Array<{ from: number; durationInFrames: number }> {
  const slots: Array<{
    from: number;
    durationInFrames: number;
  }> = [];

  for (const scene of scenes) {
    const previous = slots.at(-1);

    slots.push({
      from: previous
        ? previous.from + previous.durationInFrames
        : 0,
      durationInFrames: sceneFrames(
        scene.durationSeconds
      ),
    });
  }

  return slots;
}

export function totalFrames(
  scenes: Pick<VideoScene, "durationSeconds">[],
  brand?: VideoBrand | null
): number {
  const body = scenes.reduce(
    (sum, scene) =>
      sum + sceneFrames(scene.durationSeconds),
    0
  );

  return Math.max(
    1,
    body + (brand ? INTRO_FRAMES + OUTRO_FRAMES : 0)
  );
}

export type CaptionPage = {
  startMs: number;
  endMs: number;
  words: CaptionWord[];
};

export function paginateCaptions(
  words: CaptionWord[],
  maxWords: number
): CaptionPage[] {
  const pages: CaptionPage[] = [];
  let current: CaptionWord[] = [];

  const flush = () => {
    if (current.length === 0) return;

    pages.push({
      startMs: current[0].startMs,
      endMs: current[current.length - 1].endMs,
      words: current,
    });

    current = [];
  };

  words.forEach((word, i) => {
    const previous = words[i - 1];

    if (
      previous &&
      word.startMs - previous.endMs > 600
    ) {
      flush();
    }

    current.push(word);

    if (
      current.length >= maxWords ||
      /[.!?।]$/.test(word.word)
    ) {
      flush();
    }
  });

  flush();

  return pages.map((page, i) => ({
    ...page,
    endMs: Math.max(
      page.endMs,
      Math.min(
        pages[i + 1]?.startMs ?? page.endMs + 400,
        page.endMs + 400
      )
    ),
  }));
}
