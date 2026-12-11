/** One progress update parsed from ffmpeg's stderr status line. */
export interface Progress {
  /** Frames written so far (absent for audio-only outputs). */
  frames?: number;
  /** Current encoding speed in frames per second. */
  fps?: number;
  /** Output size so far, in bytes. */
  size?: number;
  /** Output position in seconds. */
  time: number;
  /** Output position as ffmpeg printed it, e.g. "00:01:02.50". */
  timemark: string;
  /** Current output bitrate in kbit/s. */
  bitrate?: number;
  /** Speed relative to realtime (2 means twice realtime). */
  speed?: number;
  /**
   * 0 to 100. Present only when the total duration is known: from the input's
   * `Duration:` header, from `.duration()`, or from the `totalDuration` run option.
   */
  percent?: number;
}

/** Convert "HH:MM:SS.xx", "MM:SS", "90", "1500ms", "2.5s" or a number to seconds. NaN if unparseable. */
export function parseTime(value: string | number): number {
  if (typeof value === 'number') return value;
  const text = value.trim();
  const unit = /^(-?\d+(?:\.\d+)?)(ms|us|s)?$/.exec(text);
  if (unit) {
    const n = Number(unit[1]);
    if (unit[2] === 'ms') return n / 1e3;
    if (unit[2] === 'us') return n / 1e6;
    return n;
  }
  const clock = /^(-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(text);
  if (!clock) return Number.NaN;
  const seconds = Number(clock[2] ?? 0) * 3600 + Number(clock[3]) * 60 + Number(clock[4]);
  return clock[1] ? -seconds : seconds;
}

/** Format seconds as "HH:MM:SS.mmm". */
export function formatTime(seconds: number): string {
  const sign = seconds < 0 ? '-' : '';
  const total = Math.abs(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total - h * 3600 - m * 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${sign}${pad(h)}:${pad(m)}:${s.toFixed(3).padStart(6, '0')}`;
}

const SIZE_UNITS: Record<string, number> = {
  B: 1,
  kB: 1024,
  KiB: 1024,
  mB: 1024 ** 2,
  MiB: 1024 ** 2,
  GiB: 1024 ** 3,
};

/**
 * Parse one ffmpeg status line such as
 * `frame=  125 fps=0.0 q=-1.0 Lsize=  12KiB time=00:00:04.96 bitrate=19.3kbits/s speed=65.8x`.
 * Returns undefined for any other line.
 */
export function parseProgressLine(line: string, totalDuration?: number): Progress | undefined {
  if (!line.includes('time=') || !line.includes('bitrate=')) return undefined;
  const timeMatch = /time=\s*(-?\d+:\d+:\d+(?:\.\d+)?)/.exec(line);
  if (!timeMatch) return undefined; // "time=N/A" before the first frame is written
  const timemark = timeMatch[1]!;
  const progress: Progress = { time: Math.max(0, parseTime(timemark)), timemark };

  const frame = /frame=\s*(\d+)/.exec(line);
  if (frame) progress.frames = Number(frame[1]);
  const fps = /fps=\s*([\d.]+)/.exec(line);
  if (fps) progress.fps = Number(fps[1]);
  const size = /size=\s*(\d+)\s*([A-Za-z]+)/.exec(line);
  if (size) progress.size = Number(size[1]) * (SIZE_UNITS[size[2]!] ?? 1024);
  const bitrate = /bitrate=\s*([\d.]+)\s*kbits\/s/.exec(line);
  if (bitrate) progress.bitrate = Number(bitrate[1]);
  const speed = /speed=\s*([\d.e+-]+)x/.exec(line);
  if (speed) progress.speed = Number(speed[1]);

  if (totalDuration !== undefined && totalDuration > 0) {
    progress.percent = Math.min(100, Math.max(0, (progress.time / totalDuration) * 100));
  }
  return progress;
}

/** Parse an input header line: `  Duration: 00:00:05.00, start: 0.000000, bitrate: 46 kb/s`. */
export function parseDurationLine(line: string): number | undefined {
  const match = /^\s*Duration:\s*(\d+:\d+:\d+(?:\.\d+)?)/.exec(line);
  if (!match) return undefined;
  const seconds = parseTime(match[1]!);
  return Number.isNaN(seconds) ? undefined : seconds;
}
