import { spawn as spawnChild, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { Readable, Writable, finished } from 'node:stream';
import { resolveFfmpegPath } from './config.js';
import {
  FfmpegAbortError,
  FfmpegError,
  FfmpegExitError,
  FfmpegNotFoundError,
  FfmpegTimeoutError,
  FfmpegUsageError,
} from './errors.js';
import { stringifyFilter, stringifyFilterGraph, type FilterGraphSpec, type FilterSpec } from './filters.js';
import { parseDurationLine, parseProgressLine, parseTime, type Progress } from './progress.js';

/** A file path or URL, a readable stream (piped to stdin), or in-memory bytes (written to a temp file). */
export type InputSource = string | Readable | Uint8Array;
/** A file path or URL, or a writable stream (fed from ffmpeg's stdout). */
export type OutputTarget = string | Writable;

export interface CommandOptions {
  /** Path to the ffmpeg executable. Defaults to setFfmpegPath(), FFMPEG_PATH, then "ffmpeg". */
  ffmpegPath?: string;
  /** Working directory for the ffmpeg process. */
  cwd?: string;
  /** Environment for the ffmpeg process. Defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  /** Abort the run. The process gets SIGTERM, then SIGKILL after `killGraceMs`. */
  signal?: AbortSignal;
  /** Kill the run after this many milliseconds. */
  timeout?: number;
  /** How long to wait after SIGTERM before sending SIGKILL. Default 2000. */
  killGraceMs?: number;
  /** How many stderr lines to keep for results and errors. Default 500. */
  maxStderrLines?: number;
}

export interface RunOptions extends CommandOptions {
  /** Total output duration in seconds, used for `percent` when ffmpeg cannot report one. */
  totalDuration?: number;
  /** Called for every progress update. */
  onProgress?: (progress: Progress) => void;
  /** Called for every stderr line, including status lines. */
  onStderr?: (line: string) => void;
}

export interface RunResult {
  /** Arguments ffmpeg was started with. */
  args: string[];
  /** The full command line, quoted for display. Do not pass it to a shell. */
  command: string;
  /** Captured stderr without status lines (last `maxStderrLines` lines). */
  stderr: string;
  /** Captured stdout as text. Empty when an output was piped to a stream. */
  stdout: string;
  exitCode: 0;
  /** Wall time of the run in milliseconds. */
  elapsedMs: number;
  /** The final progress update, if ffmpeg printed any. */
  progress?: Progress;
}

interface InputSpec {
  source: InputSource;
  options: string[];
}

interface OutputSpec {
  target?: OutputTarget;
  endStream: boolean;
  options: string[];
  videoFilters: string[];
  audioFilters: string[];
  size?: string;
  pad?: string;
  duration?: number;
}

type OptionArgs = ReadonlyArray<string | number | ReadonlyArray<string | number>>;

/**
 * Flatten option arguments. A string that starts with "-" and contains a space is split once,
 * so `'-crf 23'`, `['-crf', '23']` and `('-crf', 23)` all mean the same thing.
 */
export function normalizeOptions(values: OptionArgs): string[] {
  const out: string[] = [];
  for (const value of values.flat()) {
    const text = String(value);
    const split = /^(-\S+)\s+(.+)$/s.exec(text);
    if (split) out.push(split[1]!, split[2]!);
    else out.push(text);
  }
  return out;
}

function bitrate(value: string | number): string {
  return /^\d+(\.\d+)?$/.test(String(value)) ? `${value}k` : String(value);
}

function scaleFilters(size: string, pad: string | undefined): string[] {
  const percent = /^(\d+(?:\.\d+)?)%$/.exec(size);
  if (percent) {
    const ratio = Number(percent[1]) / 100;
    return [`scale=trunc(iw*${ratio}/2)*2:trunc(ih*${ratio}/2)*2`];
  }
  const dims = /^(\d+|\?)x(\d+|\?)$/.exec(size);
  if (!dims || (dims[1] === '?' && dims[2] === '?')) {
    throw new FfmpegUsageError(
      `Invalid size "${size}". Use "640x480", "640x?", "?x480" or "50%".`,
    );
  }
  const [w, h] = [dims[1]!, dims[2]!];
  if (w === '?') return [`scale=-2:${h}`];
  if (h === '?') return [`scale=${w}:-2`];
  if (pad !== undefined) {
    return [
      `scale=${w}:${h}:force_original_aspect_ratio=decrease`,
      `pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:${pad}`,
    ];
  }
  return [`scale=${w}:${h}`];
}

function mapSpec(spec: string): string {
  // "0:a", "1", "-0:s" are stream specifiers; anything else is a filtergraph label.
  if (/^\[.*\]$/.test(spec) || /^-?\d+(:|$)/.test(spec)) return spec;
  return `[${spec}]`;
}

/**
 * ffmpeg reads any argument that starts with "-" as an option, so a relative file name such as
 * "-draft.mp4" gets a "./" prefix. A bare "-" (ffmpeg's own name for stdin/stdout) is left alone.
 */
export function fileArg(path: string): string {
  return path.length > 1 && path.startsWith('-') ? `./${path}` : path;
}

/** The seconds given to the last `flag` in an option list, if it parses. */
function optionSeconds(options: readonly string[], flag: string): number | undefined {
  const index = options.lastIndexOf(flag);
  if (index === -1 || index + 1 >= options.length) return undefined;
  const seconds = parseTime(options[index + 1]!);
  return Number.isNaN(seconds) ? undefined : seconds;
}

/**
 * Children that are still running. Nothing else stops ffmpeg when the Node process goes away,
 * so they are killed when it exits (process.exit(), an uncaught exception) and when it is about
 * to die from a signal nothing else listens for. SIGKILL of the parent cannot be caught.
 *
 * The registry lives on globalThis so that two copies of this package in one process (the ESM
 * and CommonJS builds, or two installed versions) share one set and one signal listener.
 */
interface ChildRegistry {
  live: Set<ChildProcess>;
  exitHook: boolean;
  onSignal: (signal: NodeJS.Signals) => void;
}
const FATAL_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

/**
 * Stop a child and, on Windows, everything it started. Windows has no process groups or
 * catchable signals, and Chocolatey's ffmpeg is a shim that runs the real binary as a child.
 * Terminating only the shim leaves ffmpeg running with its output pipes open, so `close` never
 * fires. `taskkill /T /F` ends the whole tree. Elsewhere this is plain `child.kill(signal)`.
 */
export function killChild(child: ChildProcess, signal: NodeJS.Signals): void {
  if (process.platform === 'win32' && child.pid !== undefined) {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  }
  child.kill(signal);
}

/**
 * Windows only. A launcher such as Chocolatey's shim can start the real ffmpeg.exe just after
 * `taskkill /T` read its tree (a stop that lands right after spawn). That ffmpeg outlives the
 * launcher with the output pipes open, so `close` never fires. Windows keeps the dead parent's
 * PID on its children, so find them by it and end them. Matching the executable name as well
 * keeps a reused PID from taking an unrelated process's children with it.
 */
function killOrphans(parentPid: number, binary: string): void {
  const name = `${basename(binary).replace(/\.exe$/i, '')}.exe`.replace(/'/g, "''");
  const script =
    `Get-CimInstance Win32_Process -Filter "ParentProcessId=${parentPid} AND Name='${name}'" | ` +
    `ForEach-Object { taskkill /pid $_.ProcessId /T /F }`;
  spawnChild('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
    stdio: 'ignore',
    windowsHide: true,
  }).on('error', () => {});
}
const REGISTRY_KEY = Symbol.for('ffmpeg-fluent.children.v1');

function createRegistry(): ChildRegistry {
  const registry: ChildRegistry = {
    live: new Set(),
    exitHook: false,
    onSignal(signal) {
      // Step out of the way first: other listeners must see the process as if we were not here.
      for (const name of FATAL_SIGNALS) process.removeListener(name, registry.onSignal);
      // Someone else handles this signal, so shutting down is their call. If they exit, the
      // exit hook cleans up. If nobody does, do what Node would have done on its own: die.
      if (process.listenerCount(signal) > 0) return;
      for (const running of registry.live) killChild(running, 'SIGKILL');
      process.kill(process.pid, signal);
    },
  };
  return registry;
}

const globals = globalThis as { [REGISTRY_KEY]?: ChildRegistry };
const registry: ChildRegistry = (globals[REGISTRY_KEY] ??= createRegistry());

export function track(child: ChildProcess): void {
  if (!registry.exitHook) {
    registry.exitHook = true;
    process.on('exit', () => {
      for (const running of registry.live) killChild(running, 'SIGKILL');
    });
  }
  // Listen only while something runs, so an idle process keeps Node's default signal behavior.
  // Re-adding is a no-op when the listener is still there.
  for (const name of FATAL_SIGNALS) {
    if (!process.listeners(name).includes(registry.onSignal)) process.prependListener(name, registry.onSignal);
  }
  registry.live.add(child);
  const forget = () => {
    if (!registry.live.delete(child) || registry.live.size > 0) return;
    for (const name of FATAL_SIGNALS) process.removeListener(name, registry.onSignal);
  };
  child.once('close', forget);
  child.once('error', forget);
}

/** A Node readable stream, including ones that do not inherit from stream.Readable. */
export function isReadableStream(value: unknown): value is Readable {
  return (
    value instanceof Readable ||
    (typeof value === 'object' && value !== null && typeof (value as { pipe?: unknown }).pipe === 'function')
  );
}

function quote(arg: string): string {
  return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, "'\\''")}'`;
}

/** Fluent builder for one ffmpeg invocation. Nothing runs until run(), progress(), buffer() or spawn(). */
export class FfmpegCommand {
  private _inputs: InputSpec[] = [];
  private _outputs: OutputSpec[] = [];
  private _global: string[] = [];
  private _complex: string[] = [];
  private _overwrite = true;
  private _options: CommandOptions;

  constructor(input?: InputSource, options: CommandOptions = {}) {
    this._options = { ...options };
    if (input !== undefined) this.input(input);
  }

  // ---- inputs ----------------------------------------------------------------

  /** Add an input. Input methods that follow apply to this input. */
  input(source: InputSource): this {
    if (typeof source !== 'string' && !isReadableStream(source) && !(source instanceof Uint8Array)) {
      throw new FfmpegUsageError(
        'An input must be a path or URL string, a Node Readable stream, or a Buffer/Uint8Array. ' +
          'Convert a web ReadableStream with Readable.fromWeb() first.',
      );
    }
    if (isReadableStream(source) && this._inputs.some((i) => isReadableStream(i.source))) {
      throw new FfmpegUsageError('Only one input can be a stream, because ffmpeg has one stdin.');
    }
    this._inputs.push({ source, options: [] });
    return this;
  }

  private get _input(): InputSpec {
    const input = this._inputs[this._inputs.length - 1];
    if (!input) throw new FfmpegUsageError('Add an input before setting input options.');
    return input;
  }

  /** Raw options placed before the current input's `-i`. */
  inputOptions(...options: OptionArgs): this {
    this._input.options.push(...normalizeOptions(options));
    return this;
  }

  /** Force the current input's format (`-f`), e.g. "lavfi", "rawvideo", "concat". */
  inputFormat(format: string): this {
    return this.inputOptions('-f', format);
  }

  /** Set the current input's frame rate (`-r` before `-i`). */
  inputFps(fps: number | string): this {
    return this.inputOptions('-r', fps);
  }

  /** Fast seek in the current input (`-ss` before `-i`). Seconds or "HH:MM:SS.xx". */
  seekInput(time: number | string): this {
    return this.inputOptions('-ss', time);
  }

  /** Loop the current input (`-loop 1`). Pass a duration to stop the output after that long. */
  loop(duration?: number | string): this {
    this.inputOptions('-loop', '1');
    return duration === undefined ? this : this.duration(duration);
  }

  /** Read the current input at its native frame rate (`-re`). */
  native(): this {
    return this.inputOptions('-re');
  }

  // ---- outputs ---------------------------------------------------------------

  private get _output(): OutputSpec {
    let output = this._outputs[this._outputs.length - 1];
    if (!output) {
      output = { endStream: true, options: [], videoFilters: [], audioFilters: [] };
      this._outputs.push(output);
    }
    return output;
  }

  /**
   * Set the output target. Output methods called before the first output() apply to it;
   * calling output() again starts a new output with its own options.
   */
  output(target: OutputTarget, options: { end?: boolean } = {}): this {
    let output = this._output;
    if (output.target !== undefined) {
      output = { endStream: true, options: [], videoFilters: [], audioFilters: [] };
      this._outputs.push(output);
    }
    if (target instanceof Writable && this._outputs.some((o) => o.target instanceof Writable)) {
      throw new FfmpegUsageError('Only one output can be a stream, because ffmpeg has one stdout.');
    }
    output.target = target;
    output.endStream = options.end ?? true;
    return this;
  }

  /** Raw options placed before the current output's target. */
  outputOptions(...options: OptionArgs): this {
    this._output.options.push(...normalizeOptions(options));
    return this;
  }

  /** Output container format (`-f`). Required when the output is a stream. */
  format(format: string): this {
    return this.outputOptions('-f', format);
  }

  videoCodec(codec: string): this {
    return this.outputOptions('-c:v', codec);
  }

  audioCodec(codec: string): this {
    return this.outputOptions('-c:a', codec);
  }

  /** Video bitrate. A bare number means kbit/s; strings like "2M" pass through. */
  videoBitrate(value: number | string): this {
    return this.outputOptions('-b:v', bitrate(value));
  }

  /** Audio bitrate. A bare number means kbit/s; strings like "128k" pass through. */
  audioBitrate(value: number | string): this {
    return this.outputOptions('-b:a', bitrate(value));
  }

  audioChannels(count: number): this {
    return this.outputOptions('-ac', count);
  }

  /** Audio sample rate in Hz (`-ar`). */
  audioFrequency(hz: number): this {
    return this.outputOptions('-ar', hz);
  }

  /** Audio quality (`-q:a`), meaning depends on the codec. */
  audioQuality(quality: number): this {
    return this.outputOptions('-q:a', quality);
  }

  /** Output frame rate (`-r`). */
  fps(fps: number | string): this {
    return this.outputOptions('-r', fps);
  }

  /** Stop after this many video frames (`-frames:v`). */
  frames(count: number): this {
    return this.outputOptions('-frames:v', count);
  }

  /**
   * Scale the video: "1280x720" (exact), "1280x?" or "?x720" (keep aspect, even dimensions),
   * or "50%". Implemented as a scale filter placed before videoFilters().
   */
  size(size: string): this {
    scaleFilters(size, undefined); // validate now, not at run time
    this._output.size = size;
    return this;
  }

  /** With an exact size(), keep the aspect ratio and pad the rest with this color. */
  autopad(color: string | false = 'black'): this {
    this._output.pad = color === false ? undefined : color;
    return this;
  }

  /** Display aspect ratio (`-aspect`), e.g. "16:9". */
  aspect(ratio: string | number): this {
    return this.outputOptions('-aspect', ratio);
  }

  /** Drop audio (`-an`). */
  noAudio(): this {
    return this.outputOptions('-an');
  }

  /** Drop video (`-vn`). */
  noVideo(): this {
    return this.outputOptions('-vn');
  }

  /** Accurate seek on the output (`-ss` after `-i`). Slower than seekInput(). */
  seek(time: number | string): this {
    return this.outputOptions('-ss', time);
  }

  /** Limit the output duration (`-t`). Seconds or "HH:MM:SS.xx". */
  duration(time: number | string): this {
    const seconds = parseTime(time);
    if (!Number.isNaN(seconds)) this._output.duration = seconds;
    return this.outputOptions('-t', time);
  }

  /** Simple video filters for the current output (`-vf`). */
  videoFilters(...filters: Array<FilterSpec | readonly FilterSpec[]>): this {
    this._output.videoFilters.push(...(filters.flat() as FilterSpec[]).map(stringifyFilter));
    return this;
  }

  /** Simple audio filters for the current output (`-af`). */
  audioFilters(...filters: Array<FilterSpec | readonly FilterSpec[]>): this {
    this._output.audioFilters.push(...(filters.flat() as FilterSpec[]).map(stringifyFilter));
    return this;
  }

  /** Map a stream ("0:a", "1:v:0") or a filtergraph label ("out" or "[out]") into the current output. */
  map(spec: string): this {
    return this.outputOptions('-map', mapSpec(spec));
  }

  // ---- global ----------------------------------------------------------------

  /**
   * Complex filtergraph (`-filter_complex`). In an array, each item is a chain; a nested array
   * is one chain of several filters. `map` adds `-map` for the given labels to the current output.
   */
  complexFilter(spec: FilterGraphSpec, map?: string | readonly string[]): this {
    this._complex.push(stringifyFilterGraph(spec));
    if (map !== undefined) {
      for (const m of typeof map === 'string' ? [map] : map) this.map(m);
    }
    return this;
  }

  /** Raw options placed at the start of the command line. */
  globalOptions(...options: OptionArgs): this {
    this._global.push(...normalizeOptions(options));
    return this;
  }

  /** Overwrite existing outputs (`-y`, the default) or refuse to (`-n`). */
  overwrite(enabled = true): this {
    this._overwrite = enabled;
    return this;
  }

  /** Copy this command, including inputs, outputs and options. Streams are shared, not copied. */
  clone(): FfmpegCommand {
    const copy = new FfmpegCommand(undefined, this._options);
    copy._inputs = this._inputs.map((i) => ({ ...i, options: [...i.options] }));
    copy._outputs = this._outputs.map((o) => ({
      ...o,
      options: [...o.options],
      videoFilters: [...o.videoFilters],
      audioFilters: [...o.audioFilters],
    }));
    copy._global = [...this._global];
    copy._complex = [...this._complex];
    copy._overwrite = this._overwrite;
    return copy;
  }

  // ---- introspection ---------------------------------------------------------

  /** The inputs added so far. */
  get inputs(): readonly InputSource[] {
    return this._inputs.map((i) => i.source);
  }

  /**
   * The argument list ffmpeg will receive. Stream inputs and outputs show as "pipe:0" and
   * "pipe:1"; in-memory inputs show as "buffer:N" (they become temp files at run time).
   */
  args(): string[] {
    return this._build((_, index) => `buffer:${index}`);
  }

  /** The command line for display or logging. */
  toString(): string {
    return [resolveFfmpegPath(this._options.ffmpegPath), ...this.args()].map(quote).join(' ');
  }

  private _build(bufferPath: (bytes: Uint8Array, index: number) => string): string[] {
    if (!this._inputs.length) throw new FfmpegUsageError('No input. Call input() first.');
    const outputs = this._outputs.filter((o) => o.target !== undefined);
    if (!outputs.length) {
      throw new FfmpegUsageError('No output. Call output(), or use buffer() to collect the result.');
    }
    const args = [this._overwrite ? '-y' : '-n', ...this._global];
    this._inputs.forEach((input, index) => {
      const source =
        typeof input.source === 'string'
          ? fileArg(input.source)
          : isReadableStream(input.source)
            ? 'pipe:0'
            : bufferPath(input.source, index);
      args.push(...input.options, '-i', source);
    });
    if (this._complex.length) args.push('-filter_complex', this._complex.join(';'));
    for (const output of outputs) {
      const isStream = typeof output.target !== 'string';
      if (isStream && !output.options.includes('-f')) {
        throw new FfmpegUsageError(
          'A stream output needs an explicit container: call format() (for example "matroska", ' +
            '"mp3", "mpegts", or "mp4" with outputOptions("-movflags frag_keyframe+empty_moov")).',
        );
      }
      const videoFilters = [
        ...(output.size ? scaleFilters(output.size, output.pad) : []),
        ...output.videoFilters,
      ];
      args.push(...output.options);
      if (videoFilters.length) args.push('-vf', videoFilters.join(','));
      if (output.audioFilters.length) args.push('-af', output.audioFilters.join(','));
      args.push(isStream ? 'pipe:1' : fileArg(output.target as string));
    }
    return args;
  }

  // ---- running ---------------------------------------------------------------

  /** Start ffmpeg and return a handle: await `.done`, iterate it for progress, or `.kill()` it. */
  spawn(options: RunOptions = {}): FfmpegProcess {
    const merged: RunOptions = { ...this._options, ...options };
    let tempDir: string | undefined;
    const args = this._build((bytes, index) => {
      tempDir ??= mkdtempSync(join(tmpdir(), 'ffmpeg-fluent-'));
      const path = join(tempDir, `input-${index}`);
      writeFileSync(path, bytes);
      return path;
    });
    const outputs = this._outputs.filter((o) => o.target !== undefined);
    const streamOutput = outputs.find((o) => typeof o.target !== 'string');
    return new FfmpegProcess({
      args,
      options: merged,
      stdin: this._inputs.map((i) => i.source).find(isReadableStream),
      stdout: streamOutput?.target as Writable | undefined,
      endStdout: streamOutput?.endStream ?? true,
      outputDuration: outputs[0]?.duration,
      // With a single input, a seek shortens what is left to encode.
      seekOffset:
        this._inputs.length === 1
          ? (optionSeconds(this._inputs[0]!.options, '-ss') ?? 0) +
            (optionSeconds(outputs[0]?.options ?? [], '-ss') ?? 0)
          : 0,
      tempDir,
    });
  }

  /** Run ffmpeg to completion. Rejects with an FfmpegError subclass on failure. */
  async run(options: RunOptions = {}): Promise<RunResult> {
    return this.spawn(options).done;
  }

  /**
   * Run ffmpeg and yield progress updates. The loop ends when ffmpeg exits and throws if it
   * failed. Leaving the loop early (break, return, throw) kills the process.
   */
  async *progress(options: RunOptions = {}): AsyncGenerator<Progress, void, void> {
    yield* this.spawn(options);
  }

  /**
   * Run ffmpeg and collect the output in memory. Do not call output(); set output options and
   * a container with format(), then call buffer().
   */
  async buffer(options: RunOptions = {}): Promise<Buffer> {
    const command = this.clone();
    const chunks: Buffer[] = [];
    const sink = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        chunks.push(chunk);
        callback();
      },
    });
    if (command._outputs.some((o) => o.target !== undefined)) {
      throw new FfmpegUsageError(
        'buffer() collects ffmpeg\'s stdout itself. Remove the output() call, or use run().',
      );
    }
    command.output(sink);
    await command.spawn(options).done;
    return Buffer.concat(chunks);
  }
}

interface ProcessInit {
  args: string[];
  options: RunOptions;
  stdin?: Readable;
  stdout?: Writable;
  endStdout: boolean;
  outputDuration?: number;
  /** Seconds skipped at the start of the input (`-ss`), subtracted from its duration for percent. */
  seekOffset?: number;
  /** Open stdin as a pipe even without a stream input, so callers can write "q" to `child.stdin`. */
  openStdin?: boolean;
  tempDir?: string;
}

/** A running ffmpeg process. Async-iterable for progress; `done` settles when it exits. */
export class FfmpegProcess implements AsyncIterable<Progress> {
  readonly args: string[];
  readonly command: string;
  readonly child: ChildProcess;
  /** Resolves with the result on exit code 0, rejects with an FfmpegError subclass otherwise. */
  readonly done: Promise<RunResult>;

  private _listeners = new Set<(progress: Progress) => void>();
  private _stop: (reason: 'abort' | 'timeout', signal?: NodeJS.Signals, cause?: unknown) => void;

  constructor(init: ProcessInit) {
    const { args, options } = init;
    const binary = resolveFfmpegPath(options.ffmpegPath);
    this.args = args;
    this.command = [binary, ...args].map(quote).join(' ');

    const started = Date.now();
    const maxLines = options.maxStderrLines ?? 500;
    const stderrLines: string[] = [];
    const stdoutChunks: Buffer[] = [];
    let inputDuration: number | undefined;
    let headerDone = false;
    let lastProgress: Progress | undefined;
    let stopReason: 'abort' | 'timeout' | undefined;
    let stopCause: unknown;
    let killTimer: NodeJS.Timeout | undefined;
    let timeoutTimer: NodeJS.Timeout | undefined;
    let callbackError: { error: unknown } | undefined;

    const child = spawnChild(binary, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: [init.stdin || init.openStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;
    track(child);

    this._stop = (reason, signal = 'SIGTERM', cause) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      stopReason ??= reason;
      stopCause ??= cause;
      killChild(child, signal);
      // The timer is cleared once `close` fires. On Windows it also runs after a SIGKILL, to
      // sweep up an ffmpeg a launcher started too late for taskkill to see (see killOrphans).
      if (!killTimer && (signal !== 'SIGKILL' || process.platform === 'win32')) {
        killTimer = setTimeout(() => {
          killChild(child, 'SIGKILL');
          if (process.platform === 'win32' && child.pid !== undefined) killOrphans(child.pid, binary);
        }, options.killGraceMs ?? 2000);
        killTimer.unref();
      }
    };

    // A throw from onStderr/onProgress must not escape into the stream's data handler (that
    // would be an uncaught exception with ffmpeg left running): stop, and reject with it.
    const guard = (callback: () => void) => {
      if (callbackError) return;
      try {
        callback();
      } catch (error) {
        callbackError = { error };
        this._stop('abort', 'SIGKILL', error);
      }
    };

    const handleLine = (line: string) => {
      if (!line) return;
      if (options.onStderr) guard(() => options.onStderr!(line));
      if (!headerDone) {
        if (/^(Output #|Stream mapping:)/.test(line)) headerDone = true;
        else {
          const duration = parseDurationLine(line);
          if (duration !== undefined) inputDuration = Math.max(inputDuration ?? 0, duration);
        }
      }
      const remaining =
        inputDuration === undefined ? undefined : Math.max(0, inputDuration - (init.seekOffset ?? 0));
      // `-t` longer than what is left of the input cannot be reached, so the smaller one wins.
      const total =
        options.totalDuration ??
        (init.outputDuration !== undefined && remaining !== undefined && remaining > 0
          ? Math.min(init.outputDuration, remaining)
          : (init.outputDuration ?? remaining));
      const progress = parseProgressLine(line, total);
      if (progress) {
        // "Lsize=" marks ffmpeg's closing status line. Its time stops a frame or two short of
        // the duration, so without this a finished run would end at 96 to 99 percent.
        if (progress.percent !== undefined && /\bLsize=/.test(line)) progress.percent = 100;
        lastProgress = progress;
        if (options.onProgress) guard(() => options.onProgress!(progress));
        for (const listener of this._listeners) listener(progress);
        return;
      }
      // A status line with "time=N/A" (nothing encoded yet) is still not part of the log.
      if (/^(frame|size)=.*\bbitrate=/.test(line)) return;
      stderrLines.push(line);
      if (stderrLines.length > maxLines) stderrLines.shift();
    };

    let pending = '';
    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', (chunk: string) => {
      const parts = (pending + chunk).split(/\r\n|\r|\n/);
      pending = parts.pop() ?? '';
      for (const part of parts) handleLine(part);
    });

    let stdoutDone: Promise<void> = Promise.resolve();
    if (init.stdout) {
      const target = init.stdout;
      child.stdout!.pipe(target, { end: init.endStdout });
      stdoutDone = new Promise((resolve) => {
        const cleanup = finished(target, { readable: false }, (error) => {
          cleanup();
          // The consumer went away (closed response, destroyed stream): stop encoding.
          if (error) this._stop('abort', 'SIGKILL', error);
          resolve();
        });
        if (!init.endStdout) child.stdout!.once('close', () => (cleanup(), resolve()));
      });
    } else {
      child.stdout!.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
    }

    // ffmpeg may exit before reading everything; EPIPE here is not the real error.
    child.stdin?.on('error', () => {});
    if (init.stdin) {
      const source = init.stdin;
      source.once('error', (error) => this._stop('abort', 'SIGKILL', error));
      source.pipe(child.stdin!);
    }

    const onAbort = () => this._stop('abort', 'SIGTERM', options.signal?.reason);
    if (options.signal) {
      if (options.signal.aborted) onAbort();
      else options.signal.addEventListener('abort', onAbort, { once: true });
    }
    if (options.timeout !== undefined && options.timeout > 0) {
      timeoutTimer = setTimeout(() => this._stop('timeout'), options.timeout);
    }

    this.done = new Promise<RunResult>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        settled = true;
        clearTimeout(killTimer);
        clearTimeout(timeoutTimer);
        options.signal?.removeEventListener('abort', onAbort);
        if (init.tempDir) rmSync(init.tempDir, { recursive: true, force: true });
      };

      child.once('error', (error) => {
        if (settled) return;
        cleanup();
        reject(new FfmpegNotFoundError('ffmpeg', binary, error, options.cwd));
      });

      child.once('close', (exitCode, signal) => {
        if (settled) return;
        if (pending) handleLine(pending);
        const stderr = stderrLines.join('\n');
        const details = { binary: 'ffmpeg' as const, args, stderr };
        const exists =
          args[0] === '-n' ? stderrLines.find((l) => /^File '.*' already exists\. Exiting\.$/.test(l)) : undefined;
        const finish = () => {
          cleanup();
          if (callbackError) {
            reject(callbackError.error);
          } else if (stopReason === 'timeout') {
            reject(new FfmpegTimeoutError({ ...details, timeout: options.timeout ?? 0 }));
          } else if (stopReason === 'abort') {
            reject(new FfmpegAbortError({ ...details, cause: stopCause }));
          } else if (exists) {
            // With -n, ffmpeg refuses to overwrite. Depending on the version it exits 0 or 1.
            const hint = 'Remove overwrite(false) to replace the file, or pick another output path.';
            reject(
              new FfmpegError(
                'OUTPUT_EXISTS',
                `${exists.replace(/\.?\s*Exiting\.$/, '')} and overwrite(false) is set, so ffmpeg wrote nothing. ${hint}`,
                { ...details, hint },
              ),
            );
          } else if (exitCode === 0) {
            resolve({
              args,
              command: this.command,
              stderr,
              stdout: Buffer.concat(stdoutChunks).toString('utf8'),
              exitCode: 0,
              elapsedMs: Date.now() - started,
              ...(lastProgress ? { progress: lastProgress } : {}),
            });
          } else {
            reject(new FfmpegExitError({ ...details, exitCode, signal }));
          }
        };
        // On success, wait until the piped output has been flushed to its destination.
        if (exitCode === 0 && !stopReason) void stdoutDone.then(finish);
        else finish();
      });
    });
    // Callers that only iterate progress still get the failure from the iterator.
    this.done.catch(() => {});
  }

  /** Stop the process. `done` rejects with FfmpegAbortError. SIGKILL follows after the grace period. */
  kill(signal: NodeJS.Signals = 'SIGTERM'): void {
    this._stop('abort', signal);
  }

  [Symbol.asyncIterator](): AsyncIterator<Progress, void, void> {
    const queue: Progress[] = [];
    let wake: (() => void) | undefined;
    let finishedRun = false;
    let failure: unknown;
    const listener = (progress: Progress) => {
      queue.push(progress);
      wake?.();
    };
    this._listeners.add(listener);
    this.done.then(
      () => {
        finishedRun = true;
        wake?.();
      },
      (error: unknown) => {
        finishedRun = true;
        failure = error;
        wake?.();
      },
    );
    return {
      next: async () => {
        for (;;) {
          const value = queue.shift();
          if (value) return { value, done: false };
          if (finishedRun) {
            this._listeners.delete(listener);
            if (failure) throw failure;
            return { value: undefined, done: true };
          }
          await new Promise<void>((resolve) => (wake = resolve));
        }
      },
      return: async () => {
        this._listeners.delete(listener);
        if (!finishedRun) {
          this.kill();
          await this.done.catch(() => {});
        }
        return { value: undefined, done: true };
      },
    };
  }
}

/** Start building an ffmpeg command. */
export function ffmpeg(input?: InputSource, options?: CommandOptions): FfmpegCommand {
  return new FfmpegCommand(input, options);
}
