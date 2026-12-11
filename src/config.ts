let ffmpegPath: string | undefined;
let ffprobePath: string | undefined;

/** Set the ffmpeg executable used by every command that does not pass its own `ffmpegPath`. */
export function setFfmpegPath(path: string | undefined): void {
  ffmpegPath = path || undefined;
}

/** Set the ffprobe executable used by every probe that does not pass its own `ffprobePath`. */
export function setFfprobePath(path: string | undefined): void {
  ffprobePath = path || undefined;
}

/** Resolution order: explicit option, setFfmpegPath(), FFMPEG_PATH, then "ffmpeg" on PATH. */
export function resolveFfmpegPath(explicit?: string): string {
  return explicit || ffmpegPath || process.env.FFMPEG_PATH || 'ffmpeg';
}

/** Resolution order: explicit option, setFfprobePath(), FFPROBE_PATH, then "ffprobe" on PATH. */
export function resolveFfprobePath(explicit?: string): string {
  return explicit || ffprobePath || process.env.FFPROBE_PATH || 'ffprobe';
}
