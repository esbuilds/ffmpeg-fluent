/**
 * Drop-in entry for code written against fluent-ffmpeg 2.x:
 *
 *   import ffmpeg from 'ffmpeg-fluent/compat';     // was: from 'fluent-ffmpeg'
 *   const ffmpeg = require('ffmpeg-fluent/compat'); // was: require('fluent-ffmpeg')
 *
 * Same chainable methods, aliases, events and argument layout as fluent-ffmpeg 2.1.3, running on
 * this package's process runner. See MIGRATION.md for the method table and the differences.
 */
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { setPriority } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { PassThrough, type Readable, type Writable } from 'node:stream';
// Everything from the core comes through the package's main entry. The build keeps that import
// external, so 'ffmpeg-fluent' and 'ffmpeg-fluent/compat' share one copy of the error classes,
// the configured binary paths and the list of running processes.
import {
  FfmpegAbortError,
  FfmpegNotFoundError,
  FfmpegProcess,
  FfmpegTimeoutError,
  ffprobe as coreFfprobe,
  fileArg,
  parseTime,
  resolveFfmpegPath,
  setFfmpegPath as setGlobalFfmpegPath,
  setFfprobePath as setGlobalFfprobePath,
  stringifyFilter,
  type FfprobeData as CoreFfprobeData,
  type FfprobeFormat as CoreFfprobeFormat,
  type FfprobeStream as CoreFfprobeStream,
  type FilterGraphSpec,
  type FilterSpec,
  type Progress,
} from './index.js';

export interface CompatLogger {
  debug(message: string): void;
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface CompatOptions {
  /** Input file or stream (same as passing it as the first argument). */
  source?: string | Readable;
  /** Timeout in SECONDS, as in fluent-ffmpeg. */
  timeout?: number;
  /** Working directory for ffmpeg. */
  cwd?: string;
  /** Number of stderr lines to keep. Default 100. */
  stdoutLines?: number;
  /** Receives the few warnings this entry logs. */
  logger?: CompatLogger;
  /** Process niceness, -20 to 20. Applied with os.setPriority() after ffmpeg starts. */
  niceness?: number;
  /** Alias of niceness. */
  priority?: number;
  /** Folder to load named presets from. Without it, "divx", "flashvideo" and "podcast" are built in. */
  presets?: string;
  /** Alias of presets. */
  preset?: string;
}

/** The `progress` event payload, in fluent-ffmpeg's shape. */
export interface CompatProgress {
  frames?: number;
  currentFps?: number;
  currentKbps?: number;
  /** Output size so far in kB. */
  targetSize?: number;
  timemark: string;
  percent?: number;
}

/** The `codecData` event payload (one argument per input). */
export interface CompatCodecData {
  format: string;
  duration: string;
  audio: string;
  audio_details?: string[];
  video: string;
  video_details?: string[];
}

export interface CompatScreenshotsConfig {
  /** Number of evenly spaced screenshots. */
  count?: number;
  /** Positions: seconds, "HH:MM:SS.xx" or "50%". */
  timemarks?: Array<number | string>;
  /** Alias of timemarks. */
  timestamps?: Array<number | string>;
  /** Filename pattern. Tokens: %i index, %s seconds, %b input basename, %f input filename, %r WxH, %w, %h. */
  filename?: string;
  folder?: string;
  size?: string;
  /** Accepted and ignored: every screenshot uses input seeking. */
  fastSeek?: boolean;
}

export interface CompatFormat {
  description: string;
  canDemux: boolean;
  canMux: boolean;
}
export interface CompatCodec {
  type: 'video' | 'audio' | 'subtitle' | 'data' | 'attachment';
  description: string;
  canDecode: boolean;
  canEncode: boolean;
  intraFrameOnly?: boolean;
  isLossy?: boolean;
  isLossless?: boolean;
}
export interface CompatEncoder {
  type: 'video' | 'audio' | 'subtitle';
  description: string;
  frameMT: boolean;
  sliceMT: boolean;
  experimental: boolean;
  drawHorizBand: boolean;
  directRendering: boolean;
}
export interface CompatFilter {
  description: string;
  input: 'video' | 'audio' | 'none';
  multipleInputs: boolean;
  output: 'video' | 'audio' | 'none';
  multipleOutputs: boolean;
}

// Distinct names, so the `ffmpeg.FfprobeData` style namespace types below survive .d.ts bundling.
export interface CompatFfprobeData extends CoreFfprobeData {}
export interface CompatFfprobeStream extends CoreFfprobeStream {}
export interface CompatFfprobeFormat extends CoreFfprobeFormat {}

type FfprobeCallback = (err: Error | null, data: CoreFfprobeData) => void;
type Callback<T> = (err: Error | null, data: T) => void;
type Options = Array<string | number | ReadonlyArray<string | number>>;
type Filters = Array<FilterSpec | readonly FilterSpec[]>;

interface CompatEvents {
  start: [commandLine: string];
  codecData: [data: CompatCodecData, ...more: CompatCodecData[]];
  progress: [progress: CompatProgress];
  stderr: [line: string];
  filenames: [filenames: string[]];
  error: [err: Error, stdout?: string | null, stderr?: string | null];
  end: [stdout?: string | null, stderr?: string | null];
}

/** fluent-ffmpeg keeps numbers as numbers in its argument list (`args.indexOf(25)`), so this does too. */
type Arg = string | number;

interface InputState {
  source: string | Readable;
  isStream: boolean;
  options: Arg[];
}

interface SizeData {
  size?: string;
  aspect?: number;
  pad?: string | false;
}

interface OutputState {
  target?: string | Writable;
  pipeopts: { end?: boolean };
  flags: { flvmeta?: boolean };
  audio: Arg[];
  audioFilters: string[];
  video: Arg[];
  videoFilters: string[];
  sizeFilters: string[];
  options: Arg[];
  sizeData?: SizeData;
}

function isStream(value: unknown, flag: 'readable' | 'writable'): boolean {
  return typeof value === 'object' && value !== null && flag in value;
}

/**
 * fluent-ffmpeg's option splitting: with a single string or array argument, an item with exactly
 * one space is split in two. One addition: an item that starts with "-" and has more spaces is
 * split at the first one, so '-metadata title=My Movie' works. Several arguments are never split.
 */
function splitOptions(args: Options): Arg[] {
  const split = args.length <= 1;
  const out: Arg[] = [];
  for (const option of split ? [args[0] ?? []].flat() : args.flat()) {
    if (typeof option === 'number') {
      out.push(option);
      continue;
    }
    const text = String(option);
    const parts = text.split(' ');
    const flagged = /^(-\S+)\s+(.+)$/s.exec(text);
    if (split && parts.length === 2) out.push(parts[0]!, parts[1]!);
    else if (split && flagged) out.push(flagged[1]!, flagged[2]!);
    else out.push(text);
  }
  return out;
}

function filterList(filters: Filters): string[] {
  return (filters.flat() as FilterSpec[]).map(stringifyFilter);
}

function kbit(bitrate: string | number): string {
  // A unit other than k ("2M") passes through; fluent-ffmpeg turned it into "2Mk".
  return /[a-zA-Z]$/.test(String(bitrate)) ? String(bitrate) : `${bitrate}k`;
}

function mapSpec(spec: string): string {
  // Stream specifiers ("0:a", "1", "-0:s") pass through; filtergraph labels get brackets.
  if (/^\[.*\]$/.test(spec) || /^-?\d+(:|$)/.test(spec)) return spec;
  return `[${spec}]`;
}

function scalePadFilters(width: number, height: number, aspect: number, color: string): FilterSpec[] {
  return [
    {
      filter: 'scale',
      options: {
        w: `if(gt(a,${aspect}),${width},trunc(${height}*a/2)*2)`,
        h: `if(lt(a,${aspect}),${height},trunc(${width}/a/2)*2)`,
      },
    },
    {
      filter: 'pad',
      options: {
        w: width,
        h: height,
        x: `if(gt(a,${aspect}),0,(${width}-iw)/2)`,
        y: `if(lt(a,${aspect}),0,(${height}-ih)/2)`,
        color,
      },
    },
  ];
}

/** The scale/pad filters fluent-ffmpeg derives from size(), aspect() and autopad() together. */
function createSizeFilters(data: SizeData): FilterSpec[] {
  if (data.size === undefined) return [];
  const even = (n: number) => Math.round(n / 2) * 2;
  const fixedSize = /([0-9]+)x([0-9]+)/.exec(data.size);
  const fixedWidth = /([0-9]+)x\?/.exec(data.size);
  const fixedHeight = /\?x([0-9]+)/.exec(data.size);
  const percent = /\b([0-9]{1,3})%/.exec(data.size);

  if (percent) {
    const ratio = Number(percent[1]) / 100;
    return [{ filter: 'scale', options: { w: `trunc(iw*${ratio}/2)*2`, h: `trunc(ih*${ratio}/2)*2` } }];
  }
  if (fixedSize) {
    const width = even(Number(fixedSize[1]));
    const height = even(Number(fixedSize[2]));
    if (data.pad) return scalePadFilters(width, height, width / height, data.pad);
    return [{ filter: 'scale', options: { w: width, h: height } }];
  }
  if (fixedWidth || fixedHeight) {
    if (data.aspect !== undefined) {
      const width = even(fixedWidth ? Number(fixedWidth[1]) : Math.round(Number(fixedHeight![1]) * data.aspect));
      const height = even(fixedHeight ? Number(fixedHeight[1]) : Math.round(Number(fixedWidth![1]) / data.aspect));
      if (data.pad) return scalePadFilters(width, height, data.aspect, data.pad);
      return [{ filter: 'scale', options: { w: width, h: height } }];
    }
    if (fixedWidth) {
      return [{ filter: 'scale', options: { w: even(Number(fixedWidth[1])), h: 'trunc(ow/a/2)*2' } }];
    }
    return [{ filter: 'scale', options: { w: 'trunc(oh*a/2)*2', h: even(Number(fixedHeight![1])) } }];
  }
  throw new Error(`Invalid size specified: ${data.size}`);
}

type Preset = (command: CompatCommand) => void;

/** The three presets fluent-ffmpeg shipped in lib/presets. */
const BUILTIN_PRESETS: Record<string, Preset> = {
  divx: (command) =>
    command
      .format('avi')
      .videoBitrate('1024k')
      .videoCodec('mpeg4')
      .size('720x?')
      .audioBitrate('128k')
      .audioChannels(2)
      .audioCodec('libmp3lame')
      .outputOptions(['-vtag DIVX']),
  flashvideo: (command) =>
    command
      .format('flv')
      .flvmeta()
      .size('320x?')
      .videoBitrate('512k')
      .videoCodec('libx264')
      .fps(24)
      .audioBitrate('96k')
      .audioCodec('aac')
      .audioFrequency(22050)
      .audioChannels(2),
  podcast: (command) =>
    command
      .format('m4v')
      .videoBitrate('512k')
      .videoCodec('libx264')
      .size('320x176')
      .audioBitrate('128k')
      .audioCodec('aac')
      .audioChannels(1)
      .outputOptions([
        '-flags', '+loop', '-cmp', '+chroma', '-partitions', '+parti4x4+partp8x8+partb8x8',
        '-flags2', '+mixed_refs', '-me_method umh', '-subq 5', '-bufsize 2M',
        "-rc_eq 'blurCplx^(1-qComp)'", '-qcomp 0.6', '-qmin 10', '-qmax 51', '-qdiff 4', '-level 13',
      ]),
};

/** Method name to its fluent-ffmpeg aliases. Applied to the prototype below. */
export const ALIASES = {
  input: ['addInput', 'mergeAdd'],
  inputFormat: ['withInputFormat', 'fromFormat'],
  inputFPS: ['withInputFps', 'withInputFPS', 'withFpsInput', 'withFPSInput', 'inputFps', 'fpsInput', 'FPSInput'],
  native: ['nativeFramerate', 'withNativeFramerate'],
  seekInput: ['setStartTime'],
  inputOptions: ['addInputOption', 'addInputOptions', 'withInputOption', 'withInputOptions', 'inputOption'],
  noAudio: ['withNoAudio'],
  audioCodec: ['withAudioCodec'],
  audioBitrate: ['withAudioBitrate'],
  audioChannels: ['withAudioChannels'],
  audioFrequency: ['withAudioFrequency'],
  audioQuality: ['withAudioQuality'],
  audioFilters: ['withAudioFilter', 'withAudioFilters', 'audioFilter'],
  noVideo: ['withNoVideo'],
  videoCodec: ['withVideoCodec'],
  videoBitrate: ['withVideoBitrate'],
  videoFilters: ['withVideoFilter', 'withVideoFilters', 'videoFilter'],
  fps: ['withOutputFps', 'withOutputFPS', 'withFpsOutput', 'withFPSOutput', 'withFps', 'withFPS', 'outputFPS', 'outputFps', 'fpsOutput', 'FPSOutput', 'FPS'],
  frames: ['takeFrames', 'withFrames'],
  size: ['withSize', 'setSize'],
  aspect: ['withAspect', 'withAspectRatio', 'setAspect', 'setAspectRatio', 'aspectRatio'],
  autopad: ['applyAutopadding', 'applyAutoPadding', 'applyAutopad', 'applyAutoPad', 'withAutopadding', 'withAutoPadding', 'withAutopad', 'withAutoPad', 'autoPad'],
  output: ['addOutput'],
  seek: ['seekOutput'],
  duration: ['withDuration', 'setDuration'],
  format: ['toFormat', 'withOutputFormat', 'outputFormat'],
  outputOptions: ['addOutputOption', 'addOutputOptions', 'addOption', 'addOptions', 'withOutputOption', 'withOutputOptions', 'withOption', 'withOptions', 'outputOption'],
  complexFilter: ['filterGraph'],
  preset: ['usingPreset'],
  run: ['exec', 'execute'],
  save: ['saveToFile'],
  pipe: ['stream', 'writeToStream'],
  screenshots: ['takeScreenshots', 'thumbnail', 'thumbnails', 'screenshot'],
  mergeToFile: ['concat', 'concatenate'],
  flvmeta: ['updateFlvMetadata'],
  getAvailableFormats: ['availableFormats'],
  getAvailableCodecs: ['availableCodecs'],
  getAvailableEncoders: ['availableEncoders'],
  getAvailableFilters: ['availableFilters'],
  keepDAR: ['keepPixelAspect', 'keepDisplayAspect', 'keepDisplayAspectRatio'],
} as const;

class CompatCommand extends EventEmitter<CompatEvents> {
  /** @internal */ _inputs: InputState[] = [];
  /** @internal */ _currentInput: InputState | undefined;
  /** @internal */ _outputs: OutputState[] = [];
  /** @internal */ _currentOutput!: OutputState;
  /** @internal */ _global: Arg[] = [];
  /** @internal */ _complexFilters: string[] = [];
  private _proc: FfmpegProcess | undefined;
  private _killSignal: string | undefined;
  /** The running ffmpeg child process, as in fluent-ffmpeg. Undefined before run() and after exit. */
  ffmpegProc: ChildProcess | undefined;
  options: CompatOptions & { stdoutLines: number; niceness: number };
  logger: CompatLogger;

  constructor(input?: string | Readable | CompatOptions, options?: CompatOptions) {
    super();
    let settings: CompatOptions;
    if (typeof input === 'object' && input !== null && !isStream(input, 'readable')) {
      settings = input as CompatOptions;
    } else {
      settings = options ?? {};
      if (input !== undefined) settings.source = input as string | Readable;
    }
    this.output();
    if (settings.source) this.input(settings.source);
    // fluent-ffmpeg writes its defaults onto the object it was given.
    const filled = settings as this['options'];
    filled.stdoutLines = 'stdoutLines' in settings ? (settings.stdoutLines as number) : 100;
    filled.presets = settings.presets || settings.preset;
    filled.niceness = settings.niceness || settings.priority || 0;
    this.options = filled;
    this.logger = settings.logger ?? { debug() {}, info() {}, warn() {}, error() {} };
  }

  // ---- inputs ----------------------------------------------------------------

  input(source: string | Readable): this {
    let stream = false;
    if (typeof source !== 'string') {
      if (!isStream(source, 'readable') || !source.readable) throw new Error('Invalid input');
      if (this._inputs.some((i) => i.isStream)) throw new Error('Only one input stream is supported');
      stream = true;
      source.pause();
    }
    this._inputs.push((this._currentInput = { source, isStream: stream, options: [] }));
    return this;
  }
  private get _input(): InputState {
    if (!this._currentInput) throw new Error('No input specified');
    return this._currentInput;
  }
  inputFormat(format: string): this {
    this._input.options.push('-f', format);
    return this;
  }
  inputFPS(fps: number | string): this {
    this._input.options.push('-r', fps);
    return this;
  }
  native(): this {
    this._input.options.push('-re');
    return this;
  }
  seekInput(time: string | number): this {
    this._input.options.push('-ss', time);
    return this;
  }
  loop(duration?: string | number): this {
    this._input.options.push('-loop', '1');
    if (duration !== undefined) this.duration(duration);
    return this;
  }
  inputOptions(...options: Options): this {
    this._input.options.push(...splitOptions(options));
    return this;
  }

  // ---- audio -----------------------------------------------------------------

  noAudio(): this {
    this._currentOutput.audio = ['-an'];
    this._currentOutput.audioFilters = [];
    return this;
  }
  audioCodec(codec: string): this {
    this._currentOutput.audio.push('-acodec', codec);
    return this;
  }
  audioBitrate(bitrate: string | number): this {
    this._currentOutput.audio.push('-b:a', kbit(bitrate));
    return this;
  }
  audioChannels(channels: number): this {
    this._currentOutput.audio.push('-ac', channels);
    return this;
  }
  audioFrequency(freq: number): this {
    this._currentOutput.audio.push('-ar', freq);
    return this;
  }
  audioQuality(quality: number): this {
    this._currentOutput.audio.push('-aq', quality);
    return this;
  }
  audioFilters(...filters: Filters): this {
    this._currentOutput.audioFilters.push(...filterList(filters));
    return this;
  }

  // ---- video -----------------------------------------------------------------

  noVideo(): this {
    this._currentOutput.video = ['-vn'];
    this._currentOutput.videoFilters = [];
    return this;
  }
  videoCodec(codec: string): this {
    this._currentOutput.video.push('-vcodec', codec);
    return this;
  }
  /** `constant` pins min/max rate to the target, as fluent-ffmpeg did. */
  videoBitrate(bitrate: string | number, constant = false): this {
    const value = kbit(bitrate);
    this._currentOutput.video.push('-b:v', value);
    if (constant) this._currentOutput.video.push('-maxrate', value, '-minrate', value, '-bufsize', '3M');
    return this;
  }
  videoFilters(...filters: Filters): this {
    this._currentOutput.videoFilters.push(...filterList(filters));
    return this;
  }
  fps(fps: number | string): this {
    this._currentOutput.video.push('-r', fps);
    return this;
  }
  frames(frames: number): this {
    this._currentOutput.video.push('-vframes', frames);
    return this;
  }
  private _size(change: SizeData): this {
    const data = (this._currentOutput.sizeData = { ...this._currentOutput.sizeData, ...change });
    this._currentOutput.sizeFilters = createSizeFilters(data).map(stringifyFilter);
    return this;
  }
  size(size: string): this {
    return this._size({ size });
  }
  /** Used with a "640x?" or "?x480" size to compute the missing side. Does not add `-aspect`. */
  aspect(aspect: string | number): this {
    let ratio = Number(aspect);
    if (Number.isNaN(ratio)) {
      const match = /^(\d+):(\d+)$/.exec(String(aspect));
      if (!match) throw new Error(`Invalid aspect ratio: ${aspect}`);
      ratio = Number(match[1]) / Number(match[2]);
    }
    return this._size({ aspect: ratio });
  }
  autopad(pad: boolean | string = true, color?: string): this {
    if (typeof pad === 'string') {
      color = pad;
      pad = true;
    }
    return this._size({ pad: pad ? color || 'black' : false });
  }
  keepDAR(): this {
    return this.videoFilters([
      { filter: 'scale', options: { w: 'if(gt(sar,1),iw*sar,iw)', h: 'if(lt(sar,1),ih/sar,ih)' } },
      { filter: 'setsar', options: '1' },
    ]);
  }

  // ---- outputs ---------------------------------------------------------------

  output(target?: string | Writable, pipeopts?: { end?: boolean }): this {
    if (!target && this._currentOutput) throw new Error('Invalid output');
    if (target && typeof target !== 'string') {
      if (!isStream(target, 'writable') || !target.writable) throw new Error('Invalid output');
    }
    if (target && this._currentOutput && this._currentOutput.target === undefined) {
      this._currentOutput.target = target;
      this._currentOutput.pipeopts = pipeopts ?? {};
      return this;
    }
    if (target && typeof target !== 'string' && this._outputs.some((o) => o.target && typeof o.target !== 'string')) {
      throw new Error('Only one output stream is supported');
    }
    this._outputs.push(
      (this._currentOutput = {
        target,
        pipeopts: pipeopts ?? {},
        flags: {},
        audio: [],
        audioFilters: [],
        video: [],
        videoFilters: [],
        sizeFilters: [],
        options: [],
      }),
    );
    return this;
  }
  seek(time: string | number): this {
    this._currentOutput.options.push('-ss', time);
    return this;
  }
  duration(duration: string | number): this {
    this._currentOutput.options.push('-t', duration);
    return this;
  }
  format(format: string): this {
    this._currentOutput.options.push('-f', format);
    return this;
  }
  map(spec: string): this {
    this._currentOutput.options.push('-map', mapSpec(spec));
    return this;
  }
  outputOptions(...options: Options): this {
    this._currentOutput.options.push(...splitOptions(options));
    return this;
  }
  /** Replaces any earlier complex filtergraph, as in fluent-ffmpeg. */
  complexFilter(spec: FilterGraphSpec, map?: string | readonly string[]): this {
    const chains = (Array.isArray(spec) ? spec : [spec]) as Array<FilterSpec | readonly FilterSpec[]>;
    const graph = chains
      .map((chain) =>
        Array.isArray(chain) ? (chain as FilterSpec[]).map(stringifyFilter).join(',') : stringifyFilter(chain as FilterSpec),
      )
      .join(';');
    this._complexFilters = ['-filter_complex', graph];
    for (const m of map === undefined ? [] : typeof map === 'string' ? [map] : map) {
      this._complexFilters.push('-map', mapSpec(m));
    }
    return this;
  }
  /** Accepted for compatibility. flvtool2/flvmeta are not run. */
  flvmeta(): this {
    this._currentOutput.flags.flvmeta = true;
    return this;
  }
  /** Set the niceness (-20 to 20) of the current and future ffmpeg processes. */
  renice(niceness = 0): this {
    if (niceness < -20 || niceness > 20) {
      this.logger.warn(`Invalid niceness value: ${niceness}, must be between -20 and 20`);
    }
    this.options.niceness = Math.min(20, Math.max(-20, niceness));
    this._applyNiceness();
    return this;
  }
  private _applyNiceness(): void {
    const pid = this._proc?.child.pid;
    if (pid === undefined || !this.options.niceness) return;
    try {
      setPriority(pid, this.options.niceness);
    } catch (error) {
      // Lowering niceness needs privileges; the run itself is not affected.
      this.logger.warn(`could not renice process ${pid}: ${(error as Error).message}`);
    }
  }
  /** A function, one of the built-in names ("divx", "flashvideo", "podcast"), or a module in `options.presets`. */
  preset(preset: string | ((command: this) => void)): this {
    if (typeof preset === 'function') {
      preset(this);
      return this;
    }
    if (!this.options.presets) {
      const builtin = BUILTIN_PRESETS[preset];
      if (!builtin) {
        throw new Error(
          `preset ${preset} could not be loaded: built-in presets are divx, flashvideo and podcast. ` +
            `Pass a function, or set the "presets" option to the folder that holds ${preset}.js.`,
        );
      }
      builtin(this);
      return this;
    }
    const modulePath = resolve(this.options.presets, preset);
    try {
      const loaded = createRequire(join(process.cwd(), 'noop.js'))(modulePath) as { load?: unknown };
      if (typeof loaded.load !== 'function') throw new Error(`preset ${modulePath} has no load() function`);
      (loaded.load as (command: this) => void)(this);
    } catch (error) {
      throw new Error(`preset ${modulePath} could not be loaded: ${(error as Error).message}`);
    }
    return this;
  }

  // ---- running ---------------------------------------------------------------

  /** The argument list, in fluent-ffmpeg's order. Old code logs this, so it stays available. */
  _getArguments(): Arg[] {
    const args: Arg[] = [];
    for (const input of this._inputs) {
      args.push(...input.options, '-i', typeof input.source === 'string' ? fileArg(input.source) : 'pipe:0');
    }
    args.push(...this._global);
    if (this._outputs.some((o) => typeof o.target === 'string' && !/^(?!file:)[a-z]{2,}:/i.test(o.target))) {
      args.push('-y');
    }
    args.push(...this._complexFilters);
    for (const output of this._outputs) {
      const videoFilters = [...output.videoFilters, ...output.sizeFilters];
      args.push(...output.audio);
      if (output.audioFilters.length) args.push('-filter:a', output.audioFilters.join(','));
      args.push(...output.video);
      if (videoFilters.length) args.push('-filter:v', videoFilters.join(','));
      args.push(...output.options);
      if (output.target !== undefined) {
        args.push(typeof output.target === 'string' ? fileArg(output.target) : 'pipe:1');
      }
    }
    return args;
  }

  /** Spawn ffmpeg for the current state. Shared by run() and the recipes. */
  private _spawn(): FfmpegProcess {
    const streamOutput = this._outputs.find((o) => o.target !== undefined && typeof o.target !== 'string');
    const firstOutput = this._outputs.find((o) => o.target !== undefined);
    const seconds = (options: readonly Arg[] | undefined, flag: string): number | undefined => {
      const index = options ? options.lastIndexOf(flag) : -1;
      const value = index === -1 ? Number.NaN : parseTime(options![index + 1] ?? '');
      return Number.isNaN(value) ? undefined : value;
    };
    const codec = new CodecDataParser((inputs) => this.emit('codecData', ...inputs));
    return new FfmpegProcess({
      args: this._getArguments().map(String),
      options: {
        cwd: this.options.cwd,
        timeout: this.options.timeout ? this.options.timeout * 1000 : undefined,
        maxStderrLines: this.options.stdoutLines || undefined,
        onStderr: (line) => {
          codec.push(line);
          this.emit('stderr', line);
        },
        onProgress: (progress) => this.emit('progress', toCompatProgress(progress)),
      },
      stdin: this._inputs.find((i) => i.isStream)?.source as Readable | undefined,
      stdout: streamOutput?.target as Writable | undefined,
      endStdout: streamOutput?.pipeopts.end ?? true,
      // Old code stops a run gracefully with `command.ffmpegProc.stdin.write('q')`.
      openStdin: true,
      outputDuration: seconds(firstOutput?.options, '-t'),
      seekOffset:
        this._inputs.length === 1
          ? (seconds(this._inputs[0]!.options, '-ss') ?? 0) + (seconds(firstOutput?.options, '-ss') ?? 0)
          : 0,
    });
  }

  run(): this {
    if (!this._outputs.some((o) => o.target !== undefined)) throw new Error('No output specified');
    let ended = false;
    // Listener errors must surface as uncaught exceptions, not vanish inside a promise chain.
    const emitEnd = (error: Error | null, stdout?: string, stderr?: string) => {
      if (ended) return;
      ended = true;
      this.ffmpegProc = undefined;
      process.nextTick(() => (error ? this.emit('error', error, stdout, stderr) : this.emit('end', stdout, stderr)));
    };
    if (!this._inputs.length) {
      emitEnd(new Error('No input specified'));
      return this;
    }

    // fluent-ffmpeg reports stream failures with its own messages; keep them.
    let streamError: Error | undefined;
    const input = this._inputs.find((i) => i.isStream)?.source as Readable | undefined;
    const output = this._outputs.find((o) => o.target !== undefined && typeof o.target !== 'string')?.target as
      | Writable
      | undefined;
    input?.once('error', (error: Error) => {
      streamError ??= Object.assign(new Error(`Input stream error: ${error.message}`), { inputStreamError: error });
    });
    output?.once('error', (error: Error) => {
      streamError ??= Object.assign(new Error(`Output stream error: ${error.message}`), { outputStreamError: error });
    });

    let proc: FfmpegProcess;
    try {
      proc = this._spawn();
    } catch (error) {
      emitEnd(error as Error);
      return this;
    }
    this._proc = proc;
    this._killSignal = undefined;
    this.ffmpegProc = proc.child;
    // Like fluent-ffmpeg, `start` fires only once ffmpeg is really running.
    proc.child.once('spawn', () => {
      this._applyNiceness();
      this.emit('start', `ffmpeg ${proc.args.join(' ')}`);
    });
    proc.done.then(
      (result) => emitEnd(null, result.stdout, result.stderr),
      (error: Error & { stderr?: string }) => {
        const stderr = error.stderr ?? '';
        if (error instanceof FfmpegTimeoutError) {
          error.message = `process ran into a timeout (${this.options.timeout}s)`;
        } else if (error instanceof FfmpegNotFoundError) {
          error.message = `Cannot find ffmpeg: ${error.message}`;
        } else if (error instanceof FfmpegAbortError) {
          if (streamError) return emitEnd(streamError, '', stderr);
          if (this._killSignal) error.message = `ffmpeg was killed with signal ${this._killSignal}`;
          else if (output) error.message = 'Output stream closed';
        }
        emitEnd(error, '', stderr);
      },
    );
    return this;
  }

  save(output: string): this {
    this.output(output).run();
    return this;
  }

  /** With no stream, returns a PassThrough carrying the output. */
  pipe(options?: { end?: boolean }): PassThrough;
  pipe<T extends Writable>(stream: T, options?: { end?: boolean }): T;
  pipe(stream?: Writable | { end?: boolean }, options?: { end?: boolean }): Writable {
    if (stream && !isStream(stream, 'writable')) {
      options = stream as { end?: boolean };
      stream = undefined;
    }
    const target = (stream as Writable | undefined) ?? new PassThrough();
    this.output(target, options).run();
    return target;
  }

  /** SIGSTOP and SIGCONT suspend and resume; anything else stops the run and emits `error`. */
  kill(signal: NodeJS.Signals = 'SIGKILL'): this {
    if (!this._proc || !this.ffmpegProc) {
      this.logger.warn('No running ffmpeg process, cannot send signal');
    } else if (signal === 'SIGSTOP' || signal === 'SIGCONT') {
      this._proc.child.kill(signal);
    } else {
      this._killSignal = signal;
      this._proc.kill(signal);
    }
    return this;
  }

  /** Copies inputs and options. As in fluent-ffmpeg, output targets are not copied. */
  clone(): CompatCommand {
    const copy = new CompatCommand();
    copy.options = this.options;
    copy.logger = this.logger;
    copy._inputs = this._inputs.map((i) => ({ ...i, options: [...i.options] }));
    copy._currentInput = copy._inputs[copy._inputs.length - 1];
    if (this._outputs[0]!.target === undefined) {
      const from = this._currentOutput;
      copy._outputs = [
        (copy._currentOutput = {
          pipeopts: {},
          flags: { ...from.flags },
          audio: [...from.audio],
          audioFilters: [...from.audioFilters],
          video: [...from.video],
          videoFilters: [...from.videoFilters],
          sizeFilters: [...from.sizeFilters],
          options: [...from.options],
          ...(from.sizeData ? { sizeData: { ...from.sizeData } } : {}),
        }),
      ];
    }
    copy._global = [...this._global];
    copy._complexFilters = [...this._complexFilters];
    return copy;
  }

  /** Probe an input (the last one by default). Returns a promise when no callback is given. */
  ffprobe(callback: FfprobeCallback): void;
  ffprobe(index: number, callback: FfprobeCallback): void;
  ffprobe(options: string[], callback: FfprobeCallback): void;
  ffprobe(index: number, options: string[], callback: FfprobeCallback): void;
  ffprobe(index?: number, options?: string[]): Promise<CoreFfprobeData>;
  ffprobe(...args: Array<number | string[] | FfprobeCallback | undefined>): void | Promise<CoreFfprobeData> {
    const callback = args.find((a): a is FfprobeCallback => typeof a === 'function');
    const index = args.find((a): a is number => typeof a === 'number');
    const extra = args.find((a): a is string[] => Array.isArray(a));
    let promise: Promise<CoreFfprobeData>;
    if (!this._currentInput) promise = Promise.reject(new Error('No input specified'));
    else if (index !== undefined && !this._inputs[index]) promise = Promise.reject(new Error('Invalid input index'));
    else {
      const input = index === undefined ? this._currentInput : this._inputs[index]!;
      promise = coreFfprobe(input.source, { args: extra, cwd: this.options.cwd }).then(legacyNumbers);
    }
    if (!callback) return promise;
    promise.then(
      (data) => process.nextTick(callback, null, data),
      (error: Error) => process.nextTick(callback, error, undefined as unknown as CoreFfprobeData),
    );
  }

  /** Takes one ffmpeg run per screenshot, seeking on the input. Emits `filenames`, `start` per run, then `end`. */
  screenshots(config: number | CompatScreenshotsConfig = { count: 1 }, folder?: string): this {
    const settings: CompatScreenshotsConfig = typeof config === 'number' ? { count: config } : { ...config };
    settings.folder ??= folder ?? '.';
    if (settings.timestamps) settings.timemarks = settings.timestamps;
    if (!settings.timemarks && !settings.count) {
      throw new Error('Cannot take screenshots: neither a count nor a timemark list are specified');
    }
    if (settings.size !== undefined && !/^(\d+x\d+|\d+x\?|\?x\d+|\d+%)$/.test(settings.size)) {
      throw new Error(`Invalid size parameter: ${settings.size}`);
    }
    this._screenshots(settings).then(
      () => process.nextTick(() => this.emit('end', '', '')),
      (error: Error) => process.nextTick(() => this.emit('error', error)),
    );
    return this;
  }

  private async _screenshots(config: CompatScreenshotsConfig): Promise<void> {
    const source = this._currentInput?.source;
    if (source === undefined) throw new Error('No input specified');
    let marks = config.timemarks;
    if (!marks) {
      const interval = 100 / (1 + config.count!);
      marks = Array.from({ length: config.count! }, (_, i) => `${interval * (i + 1)}%`);
    }

    let pattern = config.filename || 'tn.png';
    if (!pattern.includes('.')) pattern += '.png';
    if (marks.length > 1 && !/%(s|0*i)/.test(pattern)) {
      const ext = extname(pattern);
      pattern = join(dirname(pattern), `${basename(pattern, ext)}_%i${ext}`);
    }

    let probed: CoreFfprobeData | undefined;
    const video = async () => {
      probed ??= await coreFfprobe(source as string, { cwd: this.options.cwd });
      return probed.streams
        .filter((s) => s.codec_type === 'video')
        .sort((a, b) => (b.width ?? 0) * (b.height ?? 0) - (a.width ?? 0) * (a.height ?? 0))[0];
    };

    const percent = /^[\d.]+%$/;
    let positions: Array<number | string> = marks;
    if (marks.some((m) => percent.test(String(m)))) {
      if (typeof source !== 'string') {
        throw new Error('Cannot compute screenshot timemarks with an input stream, please specify fixed timemarks');
      }
      const stream = await video();
      if (!stream?.width) throw new Error('No video stream in input, cannot take screenshots');
      const total = stream.duration ?? probed!.format.duration;
      if (total === undefined) throw new Error('Could not get input duration, please specify fixed timemarks');
      positions = marks.map((m) => (percent.test(String(m)) ? (total * parseFloat(String(m))) / 100 : m));
    }
    const seconds = positions.map((p) => parseTime(p)).sort((a, b) => a - b);

    if (/%[bf]/.test(pattern)) {
      if (typeof source !== 'string') throw new Error('Cannot replace %f or %b when using an input stream');
      pattern = pattern.replace(/%f/g, basename(source)).replace(/%b/g, basename(source, extname(source)));
    }
    if (/%[whr]/.test(pattern)) {
      const fixed = /^(\d+)x(\d+)$/.exec(config.size ?? '');
      let width: number;
      let height: number;
      if (fixed) [width, height] = [Number(fixed[1]), Number(fixed[2])];
      else {
        if (typeof source !== 'string') throw new Error('Could not determine video resolution to replace %w, %h or %r');
        const stream = await video().catch(() => {
          throw new Error('Could not determine video resolution to replace %w, %h or %r');
        });
        if (!stream?.width || !stream.height) throw new Error('No video stream in input, cannot replace %w, %h or %r');
        ({ width, height } = stream as { width: number; height: number });
        const fixedWidth = /^(\d+)x\?$/.exec(config.size ?? '');
        const fixedHeight = /^\?x(\d+)$/.exec(config.size ?? '');
        const scale = /^(\d+)%$/.exec(config.size ?? '');
        if (fixedWidth) [width, height] = [Number(fixedWidth[1]), (height * Number(fixedWidth[1])) / width];
        else if (fixedHeight) [width, height] = [(width * Number(fixedHeight[1])) / height, Number(fixedHeight[1])];
        else if (scale) [width, height] = [(width * Number(scale[1])) / 100, (height * Number(scale[1])) / 100];
        [width, height] = [Math.round(width / 2) * 2, Math.round(height / 2) * 2];
      }
      pattern = pattern.replace(/%r/g, '%wx%h').replace(/%w/g, String(width)).replace(/%h/g, String(height));
    }
    const filenames = seconds.map((second, i) =>
      pattern
        .replace(/%s/g, String(Number(second.toFixed(3))))
        .replace(/%(0*)i/g, (_, zeros: string) => String(i + 1).padStart(zeros.length + 1, '0')),
    );
    this.emit('filenames', filenames);

    await mkdir(config.folder!, { recursive: true });
    for (const [i, second] of seconds.entries()) {
      const shot = this.clone();
      shot.seekInput(second).frames(1);
      if (config.size) shot.size(config.size);
      shot.output(join(config.folder!, filenames[i]!));
      const proc = (this._proc = shot._spawn());
      this.ffmpegProc = proc.child;
      proc.child.once('spawn', () => this.emit('start', `ffmpeg ${proc.args.join(' ')}`));
      try {
        await this._proc.done;
      } finally {
        this.ffmpegProc = undefined;
      }
    }
  }

  /** Concatenate all inputs with the concat filter (inputs are re-encoded, as in fluent-ffmpeg). */
  mergeToFile(target: string | Writable, options?: { end?: boolean } | string): this {
    const index = this._inputs.findIndex((i) => !i.isStream);
    this.ffprobe(index === -1 ? 0 : index, (error, data) => {
      if (error) return void this.emit('error', error);
      const v = data.streams.some((s) => s.codec_type === 'video') ? 1 : 0;
      const a = data.streams.some((s) => s.codec_type === 'audio') ? 1 : 0;
      this.output(target, typeof options === 'object' ? options : undefined)
        .complexFilter({ filter: 'concat', options: { n: this._inputs.length, v, a } })
        .run();
    });
    return this;
  }

  // ---- paths and capability queries ------------------------------------------

  setFfmpegPath(path: string): this {
    setGlobalFfmpegPath(path);
    return this;
  }
  setFfprobePath(path: string): this {
    setGlobalFfprobePath(path);
    return this;
  }
  /** No-op: flvtool is not used. */
  setFlvtoolPath(_path: string): this {
    return this;
  }

  getAvailableFormats(callback: Callback<Record<string, CompatFormat>>): void {
    capability('-formats', callback, (line, data: Record<string, CompatFormat>) => {
      const match = /^\s*([D ])([E ])[d ]?\s+(\S+)\s+(.*)$/.exec(line);
      if (!match || (match[1] === ' ' && match[2] === ' ')) return;
      for (const name of match[3]!.split(',')) {
        const entry = (data[name] ??= { description: match[4]!, canDemux: false, canMux: false });
        if (match[1] === 'D') entry.canDemux = true;
        if (match[2] === 'E') entry.canMux = true;
      }
    });
  }
  getAvailableCodecs(callback: Callback<Record<string, CompatCodec>>): void {
    const types = { V: 'video', A: 'audio', S: 'subtitle', D: 'data', T: 'attachment' } as const;
    capability('-codecs', callback, (line, data: Record<string, CompatCodec>) => {
      const match = /^\s*([D.])([E.])([VASDT])([I.])([L.])([S.])\s+(\S+)\s+(.*)$/.exec(line);
      if (!match || match[7] === '=') return;
      const codec: CompatCodec = {
        type: types[match[3] as keyof typeof types],
        description: match[8]!,
        canDecode: match[1] === 'D',
        canEncode: match[2] === 'E',
        intraFrameOnly: match[4] === 'I',
        isLossy: match[5] === 'L',
        isLossless: match[6] === 'S',
      };
      data[match[7]!] = codec;
      // "(encoders: libx264 h264_videotoolbox)" lists implementations; index those by name too.
      const names = (re: RegExp) => re.exec(codec.description)?.[1]!.trim().split(' ') ?? [];
      for (const name of names(/\(encoders:([^)]+)\)/)) {
        data[name] = { ...codec, canDecode: false, ...data[name], canEncode: true };
      }
      for (const name of names(/\(decoders:([^)]+)\)/)) {
        data[name] = { ...codec, canEncode: false, ...data[name], canDecode: true };
      }
    });
  }
  getAvailableEncoders(callback: Callback<Record<string, CompatEncoder>>): void {
    const types = { V: 'video', A: 'audio', S: 'subtitle' } as const;
    capability('-encoders', callback, (line, data: Record<string, CompatEncoder>) => {
      const match = /^\s*([VAS])([F.])([S.])([X.])([B.])([D.])\s+(\S+)\s+(.*)$/.exec(line);
      if (!match || match[7] === '=') return;
      data[match[7]!] = {
        type: types[match[1] as keyof typeof types],
        description: match[8]!,
        frameMT: match[2] === 'F',
        sliceMT: match[3] === 'S',
        experimental: match[4] === 'X',
        drawHorizBand: match[5] === 'B',
        directRendering: match[6] === 'D',
      };
    });
  }
  getAvailableFilters(callback: Callback<Record<string, CompatFilter>>): void {
    const type = (pads: string) => (pads[0] === 'A' ? 'audio' : pads[0] === 'V' ? 'video' : 'none');
    capability('-filters', callback, (line, data: Record<string, CompatFilter>) => {
      const match = /^\s*(?:[A-Z.]{2,4}\s+)?(\S+)\s+(A+|V+|N|\|)->(A+|V+|N|\|)\s+(.*)$/.exec(line);
      if (!match) return;
      data[match[1]!] = {
        description: match[4]!,
        input: type(match[2]!),
        multipleInputs: match[2]!.length > 1 || match[2] === 'N',
        output: type(match[3]!),
        multipleOutputs: match[3]!.length > 1 || match[3] === 'N',
      };
    });
  }
}

const capabilityCache = new Map<string, unknown>();

/** Run `ffmpeg <flag>` once per binary and parse its listing line by line. */
function capability<T extends object>(
  flag: string,
  callback: Callback<T>,
  parse: (line: string, data: T) => void,
): void {
  const key = `${resolveFfmpegPath()} ${flag}`;
  const cached = capabilityCache.get(key) as T | undefined;
  if (cached) return void process.nextTick(callback, null, cached);
  new FfmpegProcess({ args: ['-hide_banner', flag], options: {}, endStdout: true }).done.then(
    (result) => {
      const data = {} as T;
      for (const line of result.stdout.split(/\r\n|\r|\n/)) parse(line, data);
      capabilityCache.set(key, data);
      process.nextTick(callback, null, data);
    },
    (error: Error) => process.nextTick(callback, error, {} as T),
  );
}

/** fluent-ffmpeg turned every plain numeric value outside `tags` into a number. */
function legacyNumbers(data: CoreFfprobeData): CoreFfprobeData {
  const convert = (record: Record<string, unknown>) => {
    for (const [key, value] of Object.entries(record)) {
      if (typeof value === 'string' && /^[0-9]+(\.[0-9]+)?$/.test(value)) record[key] = Number(value);
    }
  };
  convert(data.format);
  data.streams.forEach(convert);
  data.chapters.forEach(convert);
  return data;
}

// Aliases are assigned at runtime and declared here so they are typed.
interface CompatCommand {
  addInput: CompatCommand['input'];
  mergeAdd: CompatCommand['input'];
  withInputFormat: CompatCommand['inputFormat'];
  fromFormat: CompatCommand['inputFormat'];
  withInputFps: CompatCommand['inputFPS'];
  withInputFPS: CompatCommand['inputFPS'];
  withFpsInput: CompatCommand['inputFPS'];
  withFPSInput: CompatCommand['inputFPS'];
  inputFps: CompatCommand['inputFPS'];
  fpsInput: CompatCommand['inputFPS'];
  FPSInput: CompatCommand['inputFPS'];
  nativeFramerate: CompatCommand['native'];
  withNativeFramerate: CompatCommand['native'];
  setStartTime: CompatCommand['seekInput'];
  addInputOption: CompatCommand['inputOptions'];
  addInputOptions: CompatCommand['inputOptions'];
  withInputOption: CompatCommand['inputOptions'];
  withInputOptions: CompatCommand['inputOptions'];
  inputOption: CompatCommand['inputOptions'];
  withNoAudio: CompatCommand['noAudio'];
  withAudioCodec: CompatCommand['audioCodec'];
  withAudioBitrate: CompatCommand['audioBitrate'];
  withAudioChannels: CompatCommand['audioChannels'];
  withAudioFrequency: CompatCommand['audioFrequency'];
  withAudioQuality: CompatCommand['audioQuality'];
  withAudioFilter: CompatCommand['audioFilters'];
  withAudioFilters: CompatCommand['audioFilters'];
  audioFilter: CompatCommand['audioFilters'];
  withNoVideo: CompatCommand['noVideo'];
  withVideoCodec: CompatCommand['videoCodec'];
  withVideoBitrate: CompatCommand['videoBitrate'];
  withVideoFilter: CompatCommand['videoFilters'];
  withVideoFilters: CompatCommand['videoFilters'];
  videoFilter: CompatCommand['videoFilters'];
  withOutputFps: CompatCommand['fps'];
  withOutputFPS: CompatCommand['fps'];
  withFpsOutput: CompatCommand['fps'];
  withFPSOutput: CompatCommand['fps'];
  withFps: CompatCommand['fps'];
  withFPS: CompatCommand['fps'];
  outputFPS: CompatCommand['fps'];
  outputFps: CompatCommand['fps'];
  fpsOutput: CompatCommand['fps'];
  FPSOutput: CompatCommand['fps'];
  FPS: CompatCommand['fps'];
  takeFrames: CompatCommand['frames'];
  withFrames: CompatCommand['frames'];
  withSize: CompatCommand['size'];
  setSize: CompatCommand['size'];
  withAspect: CompatCommand['aspect'];
  withAspectRatio: CompatCommand['aspect'];
  setAspect: CompatCommand['aspect'];
  setAspectRatio: CompatCommand['aspect'];
  aspectRatio: CompatCommand['aspect'];
  applyAutopadding: CompatCommand['autopad'];
  applyAutoPadding: CompatCommand['autopad'];
  applyAutopad: CompatCommand['autopad'];
  applyAutoPad: CompatCommand['autopad'];
  withAutopadding: CompatCommand['autopad'];
  withAutoPadding: CompatCommand['autopad'];
  withAutopad: CompatCommand['autopad'];
  withAutoPad: CompatCommand['autopad'];
  autoPad: CompatCommand['autopad'];
  addOutput: CompatCommand['output'];
  seekOutput: CompatCommand['seek'];
  withDuration: CompatCommand['duration'];
  setDuration: CompatCommand['duration'];
  toFormat: CompatCommand['format'];
  withOutputFormat: CompatCommand['format'];
  outputFormat: CompatCommand['format'];
  addOutputOption: CompatCommand['outputOptions'];
  addOutputOptions: CompatCommand['outputOptions'];
  addOption: CompatCommand['outputOptions'];
  addOptions: CompatCommand['outputOptions'];
  withOutputOption: CompatCommand['outputOptions'];
  withOutputOptions: CompatCommand['outputOptions'];
  withOption: CompatCommand['outputOptions'];
  withOptions: CompatCommand['outputOptions'];
  outputOption: CompatCommand['outputOptions'];
  filterGraph: CompatCommand['complexFilter'];
  usingPreset: CompatCommand['preset'];
  exec: CompatCommand['run'];
  execute: CompatCommand['run'];
  saveToFile: CompatCommand['save'];
  stream: CompatCommand['pipe'];
  writeToStream: CompatCommand['pipe'];
  takeScreenshots: CompatCommand['screenshots'];
  thumbnail: CompatCommand['screenshots'];
  thumbnails: CompatCommand['screenshots'];
  screenshot: CompatCommand['screenshots'];
  concat: CompatCommand['mergeToFile'];
  concatenate: CompatCommand['mergeToFile'];
  updateFlvMetadata: CompatCommand['flvmeta'];
  keepPixelAspect: CompatCommand['keepDAR'];
  keepDisplayAspect: CompatCommand['keepDAR'];
  keepDisplayAspectRatio: CompatCommand['keepDAR'];
  availableFormats: CompatCommand['getAvailableFormats'];
  availableCodecs: CompatCommand['getAvailableCodecs'];
  availableEncoders: CompatCommand['getAvailableEncoders'];
  availableFilters: CompatCommand['getAvailableFilters'];
}

{
  const proto = CompatCommand.prototype as unknown as Record<string, unknown>;
  for (const [name, aliases] of Object.entries(ALIASES)) {
    for (const alias of aliases) proto[alias] = proto[name];
  }
}

function toCompatProgress(progress: Progress): CompatProgress {
  return {
    frames: progress.frames,
    currentFps: progress.fps,
    currentKbps: progress.bitrate,
    targetSize: progress.size === undefined ? undefined : Math.round(progress.size / 1024),
    timemark: progress.timemark,
    percent: progress.percent,
  };
}

/** Collects every input's header from stderr and reports them once, when encoding starts. */
class CodecDataParser {
  private inputs: CompatCodecData[] = [];
  private inInput = false;
  private done = false;
  constructor(private emit: (inputs: [CompatCodecData, ...CompatCodecData[]]) => void) {}

  push(line: string): void {
    if (this.done) return;
    const current = this.inputs[this.inputs.length - 1];
    const format = /Input #[0-9]+, ([^ ]+),/.exec(line);
    let match: RegExpExecArray | null;
    if (format) {
      this.inInput = true;
      this.inputs.push({ format: format[1]!, audio: '', video: '', duration: '' });
    } else if (this.inInput && current && (match = /Duration: ([^,]+)/.exec(line))) {
      current.duration = match[1]!;
    } else if (this.inInput && current && (match = /Audio: (.*)/.exec(line))) {
      current.audio_details = match[1]!.split(', ');
      current.audio = current.audio_details[0]!;
    } else if (this.inInput && current && (match = /Video: (.*)/.exec(line))) {
      current.video_details = match[1]!.split(', ');
      current.video = current.video_details[0]!;
    } else if (/Output #\d+/.test(line)) {
      this.inInput = false;
    } else if (/Stream mapping:|Press (\[q\]|ctrl-c) to stop/.test(line)) {
      this.done = true;
      if (this.inputs.length) this.emit(this.inputs as [CompatCodecData, ...CompatCodecData[]]);
    }
  }
}

/**
 * Create a command. Works with or without `new`, like fluent-ffmpeg:
 * `ffmpeg('in.mp4')`, `ffmpeg({ source: 'in.mp4', timeout: 30 })`, `ffmpeg('in.mp4', options)`.
 */
function ffmpeg(input?: string | Readable | CompatOptions, options?: CompatOptions): CompatCommand {
  return new CompatCommand(input, options);
}
// `cmd instanceof ffmpeg` and `ffmpeg.prototype.myHelper = ...` keep working.
ffmpeg.prototype = CompatCommand.prototype;

// eslint-disable-next-line @typescript-eslint/no-namespace
namespace ffmpeg {
  export type FfmpegCommand = CompatCommand;
  export type FfmpegCommandOptions = CompatOptions;
  export type FfprobeData = CompatFfprobeData;
  export type FfprobeStream = CompatFfprobeStream;
  export type FfprobeFormat = CompatFfprobeFormat;
  export type ScreenshotsConfig = CompatScreenshotsConfig;

  export const setFfmpegPath = (path: string): void => setGlobalFfmpegPath(path);
  export const setFfprobePath = (path: string): void => setGlobalFfprobePath(path);
  /** No-op: flvtool is not used. */
  export const setFlvtoolPath = (_path: string): void => {};

  /** `ffmpeg.ffprobe(file, [index], [options], callback)`. Returns a promise when no callback is given. */
  export function ffprobe(file: string | Readable, callback: FfprobeCallback): void;
  export function ffprobe(file: string | Readable, index: number, callback: FfprobeCallback): void;
  export function ffprobe(file: string | Readable, options: string[], callback: FfprobeCallback): void;
  export function ffprobe(
    file: string | Readable,
    index: number,
    options: string[],
    callback: FfprobeCallback,
  ): void;
  export function ffprobe(file: string | Readable, options?: string[]): Promise<CoreFfprobeData>;
  export function ffprobe(
    file: string | Readable,
    ...rest: Array<number | string[] | FfprobeCallback | undefined>
  ): void | Promise<CoreFfprobeData> {
    const command = new CompatCommand(file);
    return (command.ffprobe as (...args: unknown[]) => void | Promise<CoreFfprobeData>).apply(command, rest);
  }

  const query = new CompatCommand();
  export const getAvailableFormats = query.getAvailableFormats.bind(query);
  export const getAvailableCodecs = query.getAvailableCodecs.bind(query);
  export const getAvailableEncoders = query.getAvailableEncoders.bind(query);
  export const getAvailableFilters = query.getAvailableFilters.bind(query);
  export const availableFormats = getAvailableFormats;
  export const availableCodecs = getAvailableCodecs;
  export const availableEncoders = getAvailableEncoders;
  export const availableFilters = getAvailableFilters;
}

export default ffmpeg;
export { ffmpeg, CompatCommand as FfmpegCommand };
export type {
  CompatFfprobeData as FfprobeData,
  CompatFfprobeFormat as FfprobeFormat,
  CompatFfprobeStream as FfprobeStream,
  CompatScreenshotsConfig as ScreenshotsConfig,
};
