import { createReadStream } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FfmpegAbortError, FfmpegExitError, FfmpegNotFoundError, ffprobe, parseFrameRate } from '../src/index.js';
import { createFixtures, type Fixtures } from './helpers.js';

let fx: Fixtures;
beforeAll(async () => {
  fx = await createFixtures();
});
afterAll(() => fx?.cleanup());

describe('ffprobe', () => {
  it('returns typed format and stream data with numbers as numbers', async () => {
    const info = await ffprobe(fx.mp4);
    expect(info.format.format_name).toContain('mp4');
    expect(typeof info.format.duration).toBe('number');
    expect(info.format.duration).toBeCloseTo(2, 0);
    expect(typeof info.format.size).toBe('number');
    expect(typeof info.format.bit_rate).toBe('number');
    expect(info.format.nb_streams).toBe(2);
    expect(info.chapters).toEqual([]);

    const video = info.streams.find((s) => s.codec_type === 'video')!;
    expect(video).toMatchObject({ codec_name: 'h264', width: 320, height: 240, pix_fmt: 'yuv420p', nb_frames: 50 });
    expect(video.r_frame_rate).toBe('25/1');
    expect(parseFrameRate(video.r_frame_rate)).toBe(25);
    expect(typeof video.duration).toBe('number');

    const audio = info.streams.find((s) => s.codec_type === 'audio')!;
    expect(audio).toMatchObject({ codec_name: 'aac', sample_rate: 44100, channels: 1 });
    expect(typeof audio.bit_rate).toBe('number');
  });

  it('probes a stream and a lavfi source through extra args', async () => {
    const piped = await ffprobe(createReadStream(fx.ts));
    expect(piped.streams.map((s) => s.codec_type).sort()).toEqual(['audio', 'video']);

    const lavfi = await ffprobe('testsrc=size=64x48:rate=5', { args: ['-f', 'lavfi'] });
    expect(lavfi.streams[0]).toMatchObject({ width: 64, height: 48 });
    expect(lavfi.format.duration).toBeUndefined(); // ffprobe reports N/A
  });

  it('rejects with typed errors', async () => {
    const missing = await ffprobe(fx.path('missing.mp4')).catch((e: unknown) => e);
    expect(missing).toBeInstanceOf(FfmpegExitError);
    expect(missing).toMatchObject({ binary: 'ffprobe', code: 'EXIT' });
    expect((missing as FfmpegExitError).message).toMatch(/No such file or directory/);

    await expect(ffprobe(fx.mp4, { ffprobePath: '/nonexistent/ffprobe' })).rejects.toBeInstanceOf(FfmpegNotFoundError);
    await expect(ffprobe(fx.mp4, { signal: AbortSignal.abort() })).rejects.toBeInstanceOf(FfmpegAbortError);
  });

  it('parses frame rates', () => {
    expect(parseFrameRate('30000/1001')).toBeCloseTo(29.97, 2);
    expect(parseFrameRate('0/0')).toBeUndefined();
    expect(parseFrameRate(undefined)).toBeUndefined();
  });
});
