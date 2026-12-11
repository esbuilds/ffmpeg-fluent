import { spawn } from 'node:child_process';
import type { Readable } from 'node:stream';
import { isReadableStream, killChild, track } from './command.js';
import { resolveFfprobePath } from './config.js';
import {
  FfmpegAbortError,
  FfmpegError,
  FfmpegExitError,
  FfmpegNotFoundError,
  FfmpegTimeoutError,
} from './errors.js';

export interface FfprobeDisposition {
  default: number;
  dub: number;
  original: number;
  comment: number;
  lyrics: number;
  karaoke: number;
  forced: number;
  hearing_impaired: number;
  visual_impaired: number;
  clean_effects: number;
  attached_pic: number;
  timed_thumbnails: number;
  [key: string]: number;
}

export interface FfprobeStream {
  index: number;
  codec_name?: string;
  codec_long_name?: string;
  profile?: string;
  codec_type?: 'video' | 'audio' | 'subtitle' | 'data' | 'attachment';
  codec_tag_string?: string;
  codec_tag?: string;
  // video
  width?: number;
  height?: number;
  coded_width?: number;
  coded_height?: number;
  has_b_frames?: number;
  sample_aspect_ratio?: string;
  display_aspect_ratio?: string;
  pix_fmt?: string;
  level?: number;
  color_range?: string;
  color_space?: string;
  color_transfer?: string;
  color_primaries?: string;
  field_order?: string;
  /** Rational string such as "30000/1001". Use parseFrameRate() for a number. */
  r_frame_rate?: string;
  /** Rational string such as "25/1". Use parseFrameRate() for a number. */
  avg_frame_rate?: string;
  // audio
  sample_fmt?: string;
  /** Hz. */
  sample_rate?: number;
  channels?: number;
  channel_layout?: string;
  bits_per_sample?: number;
  // timing and size (numbers; absent when ffprobe reports N/A)
  time_base?: string;
  start_pts?: number;
  /** Seconds. */
  start_time?: number;
  duration_ts?: number;
  /** Seconds. */
  duration?: number;
  /** bit/s. */
  bit_rate?: number;
  max_bit_rate?: number;
  bits_per_raw_sample?: number;
  nb_frames?: number;
  disposition?: FfprobeDisposition;
  tags?: Record<string, string>;
  [key: string]: unknown;
}

export interface FfprobeFormat {
  filename?: string;
  nb_streams?: number;
  nb_programs?: number;
  format_name?: string;
  format_long_name?: string;
  /** Seconds. */
  start_time?: number;
  /** Seconds. */
  duration?: number;
  /** Bytes. */
  size?: number;
  /** bit/s. */
  bit_rate?: number;
  probe_score?: number;
  tags?: Record<string, string>;
  [key: string]: unknown;
}

export interface FfprobeChapter {
  id: number;
  time_base?: string;
  start?: number;
  /** Seconds. */
  start_time?: number;
  end?: number;
  /** Seconds. */
  end_time?: number;
  tags?: Record<string, string>;
  [key: string]: unknown;
}

export interface FfprobeData {
  format: FfprobeFormat;
  streams: FfprobeStream[];
  chapters: FfprobeChapter[];
}

export interface FfprobeOptions {
  /** Path to the ffprobe executable. Defaults to setFfprobePath(), FFPROBE_PATH, then "ffprobe". */
  ffprobePath?: string;
  /** Extra ffprobe arguments placed before the input, e.g. ["-f", "lavfi"]. */
  args?: readonly string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Abort the probe (the process is killed). */
  signal?: AbortSignal;
  /** Kill the probe after this many milliseconds. */
  timeout?: number;
}

const NUMERIC_FORMAT_KEYS = ['start_time', 'duration', 'size', 'bit_rate'];
const NUMERIC_STREAM_KEYS = [
  'sample_rate',
  'start_time',
  'duration',
  'bit_rate',
  'max_bit_rate',
  'bits_per_raw_sample',
  'nb_frames',
  'nb_read_frames',
  'nb_read_packets',
];
const NUMERIC_CHAPTER_KEYS = ['start_time', 'end_time'];

function coerce(record: Record<string, unknown>, keys: readonly string[]): void {
  for (const key of keys) {
    const value = record[key];
    if (typeof value !== 'string') continue;
    const number = Number(value);
    if (value.trim() === '' || value === 'N/A') delete record[key];
    // With "-unit", ffprobe prints "322427 bit/s": leave anything that is not a plain number.
    else if (!Number.isNaN(number)) record[key] = number;
  }
}

/** Convert a rational such as "30000/1001" to a number. Returns undefined for "0/0" or junk. */
export function parseFrameRate(rate: string | undefined): number | undefined {
  if (!rate) return undefined;
  const [num, den = '1'] = rate.split('/');
  const value = Number(num) / Number(den);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * Run ffprobe and return its format, streams and chapters. Numeric fields that ffprobe prints
 * as strings (duration, bit_rate, size, sample_rate...) are converted to numbers.
 *
 * The input can be a path or URL, a readable stream, or in-memory bytes (both are piped to
 * stdin, so formats that need seeking may probe incompletely).
 */
export function ffprobe(
  input: string | Readable | Uint8Array,
  options: FfprobeOptions = {},
): Promise<FfprobeData> {
  const binary = resolveFfprobePath(options.ffprobePath);
  const fromStdin = typeof input !== 'string';
  const args = [
    '-v',
    'error',
    '-print_format',
    'json',
    '-show_format',
    '-show_streams',
    '-show_chapters',
    ...(options.args ?? []),
    // "-i" keeps a file name that starts with "-" from being read as an option.
    '-i',
    fromStdin ? 'pipe:0' : input,
  ];

  return new Promise<FfprobeData>((resolve, reject) => {
    const child = spawn(binary, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: [fromStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    track(child);
    let stdout = '';
    let stderr = '';
    let stopReason: 'abort' | 'timeout' | undefined;
    let settled = false;

    const stop = (reason: 'abort' | 'timeout') => {
      stopReason ??= reason;
      killChild(child, 'SIGKILL');
    };
    const onAbort = () => stop('abort');
    if (options.signal) {
      if (options.signal.aborted) onAbort();
      else options.signal.addEventListener('abort', onAbort, { once: true });
    }
    const timer =
      options.timeout !== undefined && options.timeout > 0
        ? setTimeout(() => stop('timeout'), options.timeout)
        : undefined;
    const cleanup = () => {
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
    };

    child.stdout!.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
    child.stderr!.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));

    if (fromStdin) {
      // ffprobe stops reading once it has what it needs; EPIPE is expected.
      child.stdin!.on('error', () => {});
      if (isReadableStream(input)) {
        input.once('error', () => stop('abort'));
        input.pipe(child.stdin!);
      } else {
        child.stdin!.end(input);
      }
    }

    child.once('error', (error) => {
      if (settled) return;
      cleanup();
      reject(new FfmpegNotFoundError('ffprobe', binary, error, options.cwd));
    });

    child.once('close', (exitCode, signal) => {
      if (settled) return;
      cleanup();
      const details = { binary: 'ffprobe' as const, args, stderr: stderr.trim() };
      if (stopReason === 'timeout') {
        return reject(new FfmpegTimeoutError({ ...details, timeout: options.timeout ?? 0 }));
      }
      if (stopReason === 'abort') {
        return reject(new FfmpegAbortError({ ...details, cause: options.signal?.reason }));
      }
      if (exitCode !== 0) return reject(new FfmpegExitError({ ...details, exitCode, signal }));
      try {
        const raw = JSON.parse(stdout) as Partial<FfprobeData>;
        const data: FfprobeData = {
          format: raw.format ?? {},
          streams: raw.streams ?? [],
          chapters: raw.chapters ?? [],
        };
        coerce(data.format, NUMERIC_FORMAT_KEYS);
        for (const stream of data.streams) coerce(stream, NUMERIC_STREAM_KEYS);
        for (const chapter of data.chapters) coerce(chapter, NUMERIC_CHAPTER_KEYS);
        resolve(data);
      } catch (cause) {
        reject(
          new FfmpegError('PROBE_PARSE', 'Could not parse ffprobe output as JSON', {
            ...details,
            cause,
          }),
        );
      }
    });
  });
}
