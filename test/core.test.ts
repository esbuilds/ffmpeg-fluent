import { createReadStream, createWriteStream, existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { PassThrough } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  FfmpegAbortError,
  FfmpegError,
  FfmpegExitError,
  FfmpegNotFoundError,
  FfmpegTimeoutError,
  FfmpegUsageError,
  ffmpeg,
  ffprobe,
  formatTime,
  parseProgressLine,
  parseTime,
  type Progress,
} from '../src/index.js';
import { X264, createFixtures, type Fixtures } from './helpers.js';

let fx: Fixtures;
beforeAll(async () => {
  fx = await createFixtures();
});
afterAll(() => fx?.cleanup());

describe('argument building', () => {
  it('orders global, input, and output options', () => {
    const args = ffmpeg('in.mp4')
      .seekInput(5)
      .videoCodec('libx264')
      .audioBitrate(128)
      .videoBitrate('2M')
      .size('1280x?')
      .videoFilters('hflip', { filter: 'eq', options: { brightness: 0.1 } })
      .output('out.mp4')
      .args();
    expect(args).toEqual([
      '-y', '-ss', '5', '-i', 'in.mp4',
      '-c:v', 'libx264', '-b:a', '128k', '-b:v', '2M',
      '-vf', 'scale=1280:-2,hflip,eq=brightness=0.1',
      'out.mp4',
    ]);
  });

  it('splits "-flag value" strings once and accepts arrays and numbers', () => {
    const args = ffmpeg('in.mp4')
      .outputOptions('-crf 23', ['-preset', 'fast'], '-metadata title=My Movie')
      .outputOptions('-threads', 2)
      .output('out.mp4')
      .args();
    expect(args.slice(3, -1)).toEqual([
      '-crf', '23', '-preset', 'fast', '-metadata', 'title=My Movie', '-threads', '2',
    ]);
  });

  it('gives each output its own options', () => {
    const args = ffmpeg('in.mp4')
      .output('a.mp4').size('640x360').videoCodec('libx264')
      .output('b.webm').size('50%').noAudio()
      .args();
    expect(args).toEqual([
      '-y', '-i', 'in.mp4',
      '-c:v', 'libx264', '-vf', 'scale=640:360', 'a.mp4',
      '-an', '-vf', 'scale=trunc(iw*0.5/2)*2:trunc(ih*0.5/2)*2', 'b.webm',
    ]);
  });

  it('builds complex filtergraphs with chains and maps', () => {
    const args = ffmpeg('a.mp4')
      .input('b.mp4')
      .complexFilter(
        [
          [{ filter: 'scale', options: [320, -2], inputs: '0:v' }, { filter: 'hflip', outputs: 'left' }],
          { filter: 'hstack', inputs: ['left', '1:v'], outputs: 'out' },
        ],
        'out',
      )
      .map('0:a')
      .output('o.mp4')
      .args();
    expect(args).toContain('[0:v]scale=320:-2,hflip[left];[left][1:v]hstack[out]');
    expect(args.slice(-5)).toEqual(['-map', '[out]', '-map', '0:a', 'o.mp4']);
  });

  it('pads when autopad is set with an exact size, and honors overwrite(false)', () => {
    const args = ffmpeg('in.mp4').size('640x640').autopad('white').overwrite(false).output('o.mp4').args();
    expect(args[0]).toBe('-n');
    expect(args).toContain(
      'scale=640:640:force_original_aspect_ratio=decrease,pad=640:640:(ow-iw)/2:(oh-ih)/2:white',
    );
  });

  it('rejects misuse with FfmpegUsageError before spawning', async () => {
    expect(() => ffmpeg('in.mp4').size('big')).toThrow(FfmpegUsageError);
    expect(() => ffmpeg().inputOptions('-re')).toThrow(FfmpegUsageError);
    await expect(ffmpeg('in.mp4').run()).rejects.toMatchObject({ code: 'USAGE' });
    await expect(ffmpeg('in.mp4').output(new PassThrough()).run()).rejects.toThrow(/format\(\)/);
  });
});

describe('progress parsing', () => {
  it('parses an ffmpeg 8 status line', () => {
    const line =
      'frame=  125 fps= 25 q=-1.0 Lsize=      12KiB time=00:00:04.96 bitrate=  19.3kbits/s speed=65.8x elapsed=0:00:00.07';
    expect(parseProgressLine(line, 10)).toEqual({
      frames: 125, fps: 25, size: 12 * 1024, time: 4.96, timemark: '00:00:04.96',
      bitrate: 19.3, speed: 65.8, percent: 49.6,
    });
  });

  it('parses audio-only lines, and ignores non-status lines and N/A times', () => {
    expect(parseProgressLine('size=     256kB time=00:01:00.00 bitrate= 128.0kbits/s speed= 30x')).toEqual({
      size: 256 * 1024, time: 60, timemark: '00:01:00.00', bitrate: 128, speed: 30,
    });
    expect(parseProgressLine('  Duration: 00:00:02.00, start: 0.000000, bitrate: 46 kb/s')).toBeUndefined();
    expect(parseProgressLine('frame=    0 fps=0.0 q=0.0 size=       0KiB time=N/A bitrate=N/A speed=N/A')).toBeUndefined();
  });

  it('converts times both ways', () => {
    expect(parseTime('01:02:03.5')).toBe(3723.5);
    expect(parseTime('02:03')).toBe(123);
    expect(parseTime('90')).toBe(90);
    expect(parseTime('1500ms')).toBe(1.5);
    expect(parseTime('nope')).toBeNaN();
    expect(formatTime(3723.5)).toBe('01:02:03.500');
  });
});

describe('running real ffmpeg', () => {
  it('transcodes and resolves with a typed result', async () => {
    const out = fx.path('small.mp4');
    const result = await ffmpeg(fx.mp4)
      .videoCodec('libx264')
      .outputOptions(X264)
      .size('160x?')
      .fps(10)
      .noAudio()
      .output(out)
      .run();

    expect(result.exitCode).toBe(0);
    expect(result.args.at(-1)).toBe(out);
    expect(result.command).toContain('-vf scale=160:-2');
    expect(result.stderr).toContain('Output #0');
    expect(result.progress?.percent).toBeGreaterThan(90);

    const info = await ffprobe(out);
    const video = info.streams.find((s) => s.codec_type === 'video')!;
    expect(info.streams).toHaveLength(1);
    expect(video.codec_name).toBe('h264');
    expect([video.width, video.height]).toEqual([160, 120]);
    expect(video.avg_frame_rate).toBe('10/1');
    expect(info.format.duration).toBeCloseTo(2, 0);
  });

  it('yields progress as an async iterator with time, frames and percent', async () => {
    const out = fx.path('progress.mp4');
    const updates: Progress[] = [];
    // native() reads the 2 s input in realtime, so ffmpeg prints several status lines.
    for await (const p of ffmpeg(fx.mp4).native().videoCodec('libx264').outputOptions(X264).output(out).progress()) {
      updates.push(p);
    }
    expect(updates.length).toBeGreaterThanOrEqual(2);
    const times = updates.map((u) => u.time);
    expect([...times].sort((a, b) => a - b)).toEqual(times);
    const last = updates.at(-1)!;
    expect(last.frames).toBe(50);
    expect(last.percent).toBeGreaterThan(95);
    expect(last.percent).toBeLessThanOrEqual(100);
    expect(updates.every((u) => u.percent !== undefined && u.timemark.includes(':'))).toBe(true);
    expect(existsSync(out)).toBe(true);
  });

  it('computes percent for lavfi inputs from duration()', async () => {
    const seen: Progress[] = [];
    await ffmpeg('testsrc=size=160x120:rate=25')
      .inputFormat('lavfi')
      .duration(1)
      .format('null')
      .output('-')
      .run({ onProgress: (p) => seen.push(p) });
    expect(seen.at(-1)!.percent).toBeGreaterThan(90);
  });

  it('writes several outputs in one run', async () => {
    const a = fx.path('multi-a.mp4');
    const b = fx.path('multi-b.wav');
    await ffmpeg(fx.mp4)
      .output(a).size('?x120').videoCodec('libx264').outputOptions(X264).noAudio()
      .output(b).noVideo().audioChannels(1).audioFrequency(8000)
      .run();
    const [va, ab] = await Promise.all([ffprobe(a), ffprobe(b)]);
    expect(va.streams[0]!.height).toBe(120);
    expect(ab.streams[0]).toMatchObject({ codec_type: 'audio', channels: 1, sample_rate: 8000 });
  });

  it('runs a complex filtergraph across two inputs', async () => {
    const out = fx.path('stacked.mp4');
    await ffmpeg(fx.mp4)
      .input(fx.ts)
      .complexFilter({ filter: 'hstack', inputs: ['0:v', '1:v'], outputs: 'v' }, 'v')
      .videoCodec('libx264')
      .outputOptions(X264)
      .output(out)
      .run();
    const info = await ffprobe(out);
    expect(info.streams[0]!.width).toBe(640);
  });
});

describe('streams and buffers', () => {
  it('reads from a stream and writes to a stream', async () => {
    const out = fx.path('piped.mkv');
    const sink = createWriteStream(out);
    await ffmpeg(createReadStream(fx.ts)).videoCodec('copy').audioCodec('aac').format('matroska').output(sink).run();
    expect(sink.writableFinished).toBe(true);
    const info = await ffprobe(out);
    expect(info.format.format_name).toContain('matroska');
    expect(info.streams).toHaveLength(2);
  });

  it('accepts an in-memory MP4 whose moov atom is at the end, and returns a buffer', async () => {
    const before = readdirSync(tmpdir()).filter((n) => n.startsWith('ffmpeg-fluent-') && !n.includes('test'));
    const png = await ffmpeg(readFileSync(fx.mp4))
      .seek(1)
      .frames(1)
      .videoCodec('png')
      .format('image2pipe')
      .buffer();
    expect(png.subarray(1, 4).toString('latin1')).toBe('PNG');
    const info = await ffprobe(png);
    expect([info.streams[0]!.width, info.streams[0]!.height]).toEqual([320, 240]);
    const after = readdirSync(tmpdir()).filter((n) => n.startsWith('ffmpeg-fluent-') && !n.includes('test'));
    expect(after).toEqual(before); // temp input was cleaned up
  });

  it('extracts audio to an MP3-or-WAV buffer from a stream input', async () => {
    const wav = await ffmpeg(createReadStream(fx.ts)).noVideo().format('wav').buffer();
    expect(wav.subarray(0, 4).toString('latin1')).toBe('RIFF');
    expect(wav.length).toBeGreaterThan(10_000);
  });

  it('stops ffmpeg when the output stream is destroyed', async () => {
    const sink = new PassThrough();
    const run = ffmpeg('testsrc=size=320x240:rate=25').inputFormat('lavfi').native().format('mpegts').output(sink).run();
    sink.once('data', () => sink.destroy());
    await expect(run).rejects.toBeInstanceOf(FfmpegAbortError);
  });
});

describe('typed errors', () => {
  it('rejects with FfmpegExitError and the reason ffmpeg gave', async () => {
    const error = await ffmpeg(fx.path('missing.mp4')).output(fx.path('x.mp4')).run().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FfmpegExitError);
    expect(error).toBeInstanceOf(FfmpegError);
    const exit = error as FfmpegExitError;
    expect(exit.code).toBe('EXIT');
    expect(exit.exitCode).not.toBe(0);
    expect(exit.message).toMatch(/No such file or directory/);
    expect(exit.stderr).toMatch(/missing\.mp4/);
    expect(exit.args).toContain('-i');
  });

  it('reports an unknown encoder through ffmpeg itself (no capability pre-check)', async () => {
    const error = await ffmpeg(fx.mp4).videoCodec('not_a_codec').output(fx.path('x.mp4')).run().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FfmpegExitError);
    expect((error as FfmpegExitError).stderr).toMatch(/Unknown encoder 'not_a_codec'/);
  });

  it('rejects with FfmpegNotFoundError when the binary is missing', async () => {
    const error = await ffmpeg(fx.mp4, { ffmpegPath: '/nonexistent/ffmpeg' }).output(fx.path('x.mp4')).run().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FfmpegNotFoundError);
    expect(error).toMatchObject({ code: 'BINARY_NOT_FOUND', path: '/nonexistent/ffmpeg' });
  });

  it('throws from the progress loop when ffmpeg fails', async () => {
    const loop = async () => {
      for await (const _ of ffmpeg(fx.path('missing.mp4')).output(fx.path('x.mp4')).progress()) void _;
    };
    await expect(loop()).rejects.toBeInstanceOf(FfmpegExitError);
  });

  const endless = () =>
    ffmpeg('testsrc=size=160x120:rate=25').inputFormat('lavfi').native().format('null').output('-');

  it('aborts through an AbortSignal', async () => {
    const controller = new AbortController();
    const run = endless().run({ signal: controller.signal });
    setTimeout(() => controller.abort(), 300);
    const error = await run.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FfmpegAbortError);
    expect(error).toMatchObject({ code: 'ABORTED' });
  });

  it('times out', async () => {
    const error = await endless().run({ timeout: 300 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FfmpegTimeoutError);
    expect(error).toMatchObject({ code: 'TIMEOUT', timeout: 300 });
  });

  it('kills the process when a progress loop is left early', async () => {
    const proc = endless().spawn();
    for await (const p of proc) {
      expect(p.time).toBeGreaterThanOrEqual(0);
      break;
    }
    expect(proc.child.exitCode !== null || proc.child.signalCode !== null).toBe(true);
    await expect(proc.done).rejects.toBeInstanceOf(FfmpegAbortError);
  });

  it('rejects with OUTPUT_EXISTS instead of ffmpeg\'s silent exit 0 when overwrite(false) is set', async () => {
    const out = fx.path('keep.wav');
    await ffmpeg(fx.wav).output(out).run();
    const size = statSync(out).size;
    await expect(ffmpeg(fx.wav).overwrite(false).duration(0.2).output(out).run()).rejects.toMatchObject({
      code: 'OUTPUT_EXISTS',
      message: expect.stringMatching(/already exists/),
    });
    expect(statSync(out).size).toBe(size);
  });
});
