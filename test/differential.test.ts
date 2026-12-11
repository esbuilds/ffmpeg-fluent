/**
 * The compat entry must build the same ffmpeg arguments as fluent-ffmpeg 2.1.3 for the same calls.
 * Each recipe runs against both libraries; neither spawns anything (`_getArguments()` only builds
 * the list), so no ffmpeg binary is needed. A recipe listed in KNOWN_DIFFERENCES documents a
 * deliberate change and asserts that it still differs, so the list cannot go stale.
 */
import { createRequire } from 'node:module';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import ours from '../src/compat.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Cmd = any;
const upstream: (input?: unknown) => Cmd = createRequire(import.meta.url)('fluent-ffmpeg');

const recipes: Record<string, (c: Cmd) => Cmd> = {
  'codecs and bitrates': (c) =>
    c.videoCodec('libx264').videoBitrate('1000k').audioCodec('aac').audioBitrate(128).output('out.mp4'),
  'constant video bitrate': (c) => c.videoBitrate(800, true).output('out.mp4'),
  'audio settings': (c) => c.audioChannels(2).audioFrequency(44100).audioQuality(5).output('out.mp3'),
  'no audio, no video': (c) => c.noAudio().output('a.mp4').output('b.mp4').noVideo(),
  'fixed size': (c) => c.size('640x480').output('out.mp4'),
  'size with fixed width': (c) => c.size('640x?').output('out.mp4'),
  'size with fixed height': (c) => c.size('?x480').output('out.mp4'),
  'size in percent': (c) => c.size('50%').output('out.mp4'),
  'size with aspect': (c) => c.size('640x?').aspect('4:3').output('out.mp4'),
  'size with aspect and autopad': (c) => c.size('640x480').aspect(1.5).autopad(true, 'black').output('out.mp4'),
  'size with keepDAR': (c) => c.size('640x480').keepDAR().output('out.mp4'),
  'seek, seekInput, duration': (c) => c.seekInput(10).seek('00:00:05').duration(30).output('out.mp4'),
  'input format, fps, native, loop': (c) =>
    c.inputFormat('image2').inputFPS(25).native().loop(5).output('out.mp4'),
  'fps and frames': (c) => c.fps(30).frames(100).output('out.mp4'),
  'format': (c) => c.format('webm').output('out.webm'),
  'video filters, array': (c) => c.videoFilters(['fade=in:0:30', 'hflip', 'vflip']).output('out.mp4'),
  'video filters, objects': (c) =>
    c.videoFilters({ filter: 'scale', options: { w: 320, h: -1 } }, { filter: 'fade', options: ['in', 0, 30] }).output('out.mp4'),
  'audio filters': (c) => c.audioFilters('volume=0.5', { filter: 'atempo', options: '1.5' }).output('out.mp3'),
  'complex filter string with map': (c) =>
    c.input('b.mp4').complexFilter('[0:v][1:v]hstack[out]', 'out').output('out.mp4'),
  'complex filter objects': (c) =>
    c
      .input('b.mp4')
      .complexFilter(
        [
          { filter: 'scale', options: '320:240', inputs: '0:v', outputs: 'a' },
          { filter: 'overlay', inputs: ['a', '1:v'], outputs: 'out' },
        ],
        ['out'],
      )
      .output('out.mp4'),
  'map a label': (c) => c.input('b.mp3').map('out').map('[1:a]').output('out.mp4'),
  'input and output options': (c) =>
    c.inputOptions('-re', '-thread_queue_size 512').outputOptions('-movflags', '+faststart').outputOptions('-crf 23').output('out.mp4'),
  'output options as one array': (c) => c.outputOptions(['-preset fast', '-tune film']).output('out.mp4'),
  'multiple inputs and outputs': (c) =>
    c.input('b.mp4').output('a.mp4').videoCodec('libx264').output('b.webm').videoCodec('libvpx'),
  'stream output': (c) => c.format('mp4').output(new PassThrough()),
  'preset flashvideo': (c) => c.preset('flashvideo').output('out.flv'),
  'preset podcast': (c) => c.preset('podcast').output('out.m4v'),
  'preset divx': (c) => c.preset('divx').output('out.avi'),
  'function preset': (c) => c.preset((cmd: Cmd) => cmd.videoCodec('libx265')).output('out.mp4'),
  'video filters, string then array': (c) => c.videoFilters('fade=in:0:30', ['hflip', 'vflip']).output('out.mp4'),
  'map a stream specifier': (c) => c.input('b.mp3').map('0:v').map('[1:a]').output('out.mp4'),
  'options, array among several arguments': (c) =>
    c.outputOptions(['-movflags', '+faststart'], '-crf', '23').output('out.mp4'),
  'option with several spaces': (c) => c.outputOptions('-metadata title=My Movie').output('out.mp4'),
  'bitrate with M unit': (c) => c.videoBitrate('2M').output('out.mp4'),
  'file names starting with -': (c) => c.output('-clip.mp4'),
};

/**
 * Deliberate differences, with the reason. Each one is asserted to still differ, and each is
 * listed under "Differences to check" in MIGRATION.md.
 */
const KNOWN_DIFFERENCES: Record<string, string> = {
  'video filters, string then array': 'fluent-ffmpeg stringified the array into "function filter() {...}"',
  'map a stream specifier': 'fluent-ffmpeg bracketed it into -map [0:v], which ffmpeg rejects',
  'options, array among several arguments': 'fluent-ffmpeg joined the array into "-movflags,+faststart"',
  'option with several spaces': 'split at the first space so the value keeps its spaces',
  'bitrate with M unit': 'fluent-ffmpeg rewrote 2M to 2Mk',
  'file names starting with -': 'passed as ./-clip.mp4 so ffmpeg does not read it as an option',
};

describe('compat builds the same arguments as fluent-ffmpeg 2.1.3', () => {
  for (const [name, recipe] of Object.entries(recipes)) {
    const reason = KNOWN_DIFFERENCES[name];
    it(reason ? `${name} (differs: ${reason})` : name, () => {
      const theirs = recipe(upstream('in.mp4'))._getArguments().map(String);
      const mine = recipe(ours('in.mp4'))._getArguments().map(String);
      if (reason) expect(mine).not.toEqual(theirs);
      else expect(mine).toEqual(theirs);
    });
  }
});
