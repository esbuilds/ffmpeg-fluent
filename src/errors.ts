import { existsSync } from 'node:fs';

export type FfmpegErrorCode =
  | 'BINARY_NOT_FOUND'
  | 'EXIT'
  | 'ABORTED'
  | 'TIMEOUT'
  | 'USAGE'
  | 'OUTPUT_EXISTS'
  | 'PROBE_PARSE';

export type BinaryName = 'ffmpeg' | 'ffprobe';

/** Base class for every error this package throws. Switch on `code`. */
export class FfmpegError extends Error {
  readonly code: FfmpegErrorCode;
  /** Which binary was involved. */
  readonly binary: BinaryName;
  /** Arguments passed to the binary, when a process was (or was about to be) spawned. */
  readonly args: readonly string[];
  /** Captured stderr (tail), when a process ran. */
  readonly stderr: string;
  /** What to try next, when the failure is one this package recognizes. */
  readonly hint?: string;

  constructor(
    code: FfmpegErrorCode,
    message: string,
    details: {
      binary?: BinaryName;
      args?: readonly string[];
      stderr?: string;
      cause?: unknown;
      hint?: string;
    } = {},
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause });
    this.name = new.target.name;
    this.code = code;
    this.binary = details.binary ?? 'ffmpeg';
    this.args = details.args ?? [];
    this.stderr = details.stderr ?? '';
    if (details.hint) this.hint = details.hint;
  }
}

/** The ffmpeg/ffprobe executable could not be started (missing or not executable). */
export class FfmpegNotFoundError extends FfmpegError {
  readonly path: string;
  constructor(binary: BinaryName, path: string, cause?: unknown, cwd?: string) {
    const setter = binary === 'ffmpeg' ? 'setFfmpegPath()' : 'setFfprobePath()';
    const env = binary === 'ffmpeg' ? 'FFMPEG_PATH' : 'FFPROBE_PATH';
    const errno = (cause as NodeJS.ErrnoException | undefined)?.code;
    let what: string;
    let hint: string;
    if (cwd !== undefined && !existsSync(cwd)) {
      what = `Could not start ${binary}: the working directory "${cwd}" does not exist.`;
      hint = 'Create the directory or fix the cwd option.';
    } else if (errno === 'EACCES') {
      what = `Could not start ${binary}: "${path}" is not executable (EACCES).`;
      hint = `Run chmod +x on it, or point to the right file with ${setter} or ${env}.`;
    } else if (errno === 'ENOENT' || errno === undefined) {
      what = /[\\/]/.test(path)
        ? `Could not start ${binary}: no file at "${path}".`
        : `Could not start ${binary}: "${path}" was not found on PATH.`;
      hint =
        `Install ${binary === 'ffprobe' ? 'ffmpeg (ffprobe ships with it)' : 'ffmpeg'} ` +
        `(brew install ffmpeg, apt-get install ffmpeg, or https://ffmpeg.org/download.html), ` +
        `or point to the binary with ${setter} or the ${env} environment variable.`;
    } else {
      what = `Could not start ${binary} at "${path}" (${errno}).`;
      hint = `Check the path given through ${setter} or ${env}.`;
    }
    super('BINARY_NOT_FOUND', `${what} ${hint}`, { binary, cause, hint });
    this.path = path;
  }
}

/** The process ran and exited with a non-zero code, or was killed by a signal we did not send. */
export class FfmpegExitError extends FfmpegError {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  constructor(details: {
    binary: BinaryName;
    args: readonly string[];
    stderr: string;
    exitCode: number | null;
    signal: NodeJS.Signals | null;
  }) {
    const how =
      details.signal !== null
        ? `was killed with signal ${details.signal}`
        : `exited with code ${details.exitCode}`;
    const { reason, hint } = explainStderr(details.stderr);
    const tail = stderrTail(details.stderr, 5).filter((line) => !line.includes(reason));
    super(
      'EXIT',
      `${details.binary} ${how}${reason ? `: ${reason}` : ''}` +
        (hint ? `\n${hint}` : '') +
        (reason && tail.length ? `\nLast lines of stderr:\n${tail.map((l) => `  ${l}`).join('\n')}` : ''),
      { ...details, hint },
    );
    this.exitCode = details.exitCode;
    this.signal = details.signal;
  }
}

/** The run was cancelled through an AbortSignal, `kill()`, or by leaving a progress loop early. */
export class FfmpegAbortError extends FfmpegError {
  constructor(details: { binary: BinaryName; args: readonly string[]; stderr: string; cause?: unknown }) {
    super('ABORTED', `${details.binary} was aborted`, details);
  }
}

/** The run exceeded the `timeout` option and was killed. */
export class FfmpegTimeoutError extends FfmpegError {
  readonly timeout: number;
  constructor(details: { binary: BinaryName; args: readonly string[]; stderr: string; timeout: number }) {
    super('TIMEOUT', `${details.binary} timed out after ${details.timeout} ms`, details);
    this.timeout = details.timeout;
  }
}

/** The builder was used incorrectly. Thrown before any process is spawned. */
export class FfmpegUsageError extends FfmpegError {
  constructor(message: string, binary: BinaryName = 'ffmpeg') {
    super('USAGE', message, { binary });
  }
}

// Lines that say nothing about a failure: generic closers, and the indented stream/metadata dump.
const CLOSERS = [
  /^Conversion failed!?$/,
  /^Exiting normally/,
  /^\s/,
  /^$/,
  /^(Input|Output) #\d/,
  /^Stream mapping:/,
  /^Press \[q\]/,
  /^ff(mpeg|probe) version /,
];

/** `[libx264 @ 0x600003a1c000] msg` reads better as `msg`. */
function stripContext(line: string): string {
  return line.replace(/^(\[[^\]]*@ [^\]]*\]\s*)+/, '').trim();
}

/** The last `count` informative stderr lines, oldest first. */
export function stderrTail(stderr: string, count: number): string[] {
  const lines = stderr
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => !CLOSERS.some((re) => re.test(line)));
  return lines.slice(-count);
}

const KNOWN: ReadonlyArray<{ match: RegExp; hint: string }> = [
  {
    match: /Unknown encoder '([^']*)'/,
    hint: 'This ffmpeg build has no such encoder. Run "ffmpeg -encoders" to list what it supports (builds differ: libx264, libmp3lame and libfdk_aac are optional).',
  },
  {
    match: /is experimental but experimental codecs are not enabled/,
    hint: 'Add outputOptions("-strict", "experimental") to use this encoder, or pick a non-experimental one (for example libvorbis instead of vorbis, libopus instead of opus).',
  },
  {
    match: /Unknown decoder '([^']*)'/,
    hint: 'This ffmpeg build has no such decoder. Run "ffmpeg -decoders" to list what it supports.',
  },
  {
    match: /No such filter: '([^']*)'/,
    hint: 'Check the filter name and syntax. Run "ffmpeg -filters" to list the filters this build has.',
  },
  {
    match: /Error parsing filterchain '[^']*'|Error parsing a filter description|Error (initializing|reinitializing|configuring) (complex )?filters?|Error applying option/,
    hint: 'ffmpeg rejected the filter string. Check the filter names ("ffmpeg -filters") and their options ("ffmpeg -h filter=NAME").',
  },
  {
    match: /Requested output format '([^']*)' is not (a suitable|known)|Unable to (find a suitable|choose an) output format|Unknown input format: '([^']*)'/,
    hint: 'Check the name passed to format() or inputFormat(). Run "ffmpeg -formats" to list them. A stream output always needs format().',
  },
  {
    match: /(Unrecognized option|Option not found|Missing argument for option) '?([^'.]*)'?/,
    hint: 'Check the raw options. Each flag and its value must be separate items: outputOptions("-crf", 23) or outputOptions("-crf 23").',
  },
  {
    match: /moov atom not found/,
    hint: 'ffmpeg could not find the MP4 index: the file is truncated or still being written. If the input is a stream, note that a plain MP4 often cannot be read from stdin (it is not seekable); pass a file path or a Buffer instead.',
  },
  {
    match: /Protocol not found/,
    hint: 'ffmpeg read the part before ":" as a protocol. For a file name with a colon, prefix the path with "file:".',
  },
  {
    match: /\S.*: No such file or directory/,
    hint: 'Check the path. Relative paths resolve against the cwd option, or process.cwd(). ffmpeg does not create missing output directories.',
  },
  {
    match: /\S.*: Permission denied/,
    hint: 'The process cannot read the input or write the output. Check the permissions on the file and its directory.',
  },
  {
    match: /\S.*: Is a directory/,
    hint: 'The path points at a directory. Pass a file name.',
  },
  {
    match: /Invalid data found when processing input/,
    hint: 'ffmpeg does not recognize the input: it is not a media file, it is truncated, or it needs inputFormat() to say what it is.',
  },
  {
    match: /Output file (#\d+ )?does not contain any stream/,
    hint: 'Nothing was mapped into the output. Check map(), noVideo() and noAudio(), and that the input has the streams you expect.',
  },
  {
    match: /No space left on device/,
    hint: 'The output disk is full.',
  },
];

const ERRORISH =
  /\b(error|invalid|failed|failure|cannot|could not|unable|not found|no such|denied|unknown|unsupported|unrecognized|not supported|does not|nothing was written)\b/i;

/**
 * ffmpeg 7+ splits a file error over two lines ("Error opening input: No such file or directory",
 * then "Error opening input file in.mp4."). Join them so the message names the file.
 */
function withFileName(reason: string, lines: readonly string[]): string {
  const split = /^Error opening (input|output): (.+)$/.exec(reason);
  if (!split) return reason;
  const named = lines.map(stripContext).find((l) => new RegExp(`^Error opening ${split[1]} file .+\\.$`).test(l));
  return named ? `${named.slice(0, -1)}: ${split[2]}` : reason;
}

/** Pick the line of stderr that explains a failure, and a hint when the cause is a known one. */
export function explainStderr(stderr: string): { reason: string; hint?: string } {
  const lines = stderr.split('\n');
  for (const { match, hint } of KNOWN) {
    const line = lines.find((l) => match.test(l));
    if (line) return { reason: withFileName(stripContext(line), lines), hint };
  }
  // No known cause: the first line that reads like an error is usually the root one, and what
  // follows ("Error opening output files", "Conversion failed!") is fallout.
  const errorish = lines.find((l) => ERRORISH.test(l) && !/^\s+(configuration:|lib\w+\s)/.test(l));
  if (errorish) return { reason: stripContext(errorish) };
  const tail = stderrTail(stderr, 1);
  return { reason: tail.length ? stripContext(tail[0]!) : '' };
}
