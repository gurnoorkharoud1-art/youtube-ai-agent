
import type { VideoFormat } from "../../remotion/timeline";

export const AUDIO_BITRATE_BPS = 96_000;

const QUALITY_CEILING_BPS: Record<VideoFormat, number> = {
  SHORT: 10_000_000,
  LONG_FORM: 8_000_000,
};

const MIN_VIDEO_BPS = 200_000;
const SIZE_SAFETY = 0.80;

type Bitrate = `${number}k`;

export interface EncodingPlan {
  crf: number;
  encodingMaxRate: Bitrate;
  encodingBufferSize: Bitrate;
  audioBitrate: Bitrate;
  maxVideoBps: number;
}

const kbps = (bps: number): Bitrate =>
  `${Math.floor(bps / 1000)}k`;

export function planEncoding(
  durationSeconds: number,
  maxBytes: number,
  format: VideoFormat
): EncodingPlan {
  if (!(durationSeconds > 0)) {
    throw new Error("Cannot plan encoding for an empty video.");
  }

  const fitsStorageBps =
    (maxBytes * 8 * SIZE_SAFETY) / durationSeconds -
    AUDIO_BITRATE_BPS;

  const maxVideoBps = Math.floor(
    Math.min(QUALITY_CEILING_BPS[format], fitsStorageBps)
  );

  if (maxVideoBps < MIN_VIDEO_BPS) {
    throw new Error(
      "Video is too long for the current storage limit."
    );
  }

  return {
    crf: 23,
    encodingMaxRate: kbps(maxVideoBps),
    encodingBufferSize: kbps(maxVideoBps * 2),
    audioBitrate: kbps(AUDIO_BITRATE_BPS),
    maxVideoBps,
  };
}
