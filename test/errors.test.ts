import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  FfmpegError,
  FfmpegExitError,
  FfmpegNotFoundError,
  FfmpegUsageError,
  ffmpeg,
  ffprobe,
  parseProgressLine,
} from '../src/index.js';
import { createFixtures, type Fixtures } from './helpers.js';

let fx: Fixtures;
beforeAll(async () => {
  fx = await createFixtures();
});
afterAll(() => fx?.cleanup());

const fail = async (promise: Promise<unknown>) => (await promise.catch((e: unknown) => e)) as FfmpegExitError;
const isRoot = process.getuid?.() === 0;
// chmod does not make a file non-executable on Windows, and it has no POSIX permission bits to deny.
const isWindows = process.platform === "win32";

describe('error messages say what went wrong and what to do', () => {
  it('missing binary on PATH, at a path, not executable, and a bad cwd', async () => {
    const onPath = await fail(ffmpeg(fx.wav).output(fx.path('x.wav')).run({ ffmpegPath: 'ffmpeg-does-not-exist' }));
    expect(onPath).toBeInstanceOf(FfmpegNotFoundError);
    expect(onPath.message).toMatch(/"ffmpeg-does-not-exist" was not found on PATH/);
    expect(onPath.message).toMatch(/setFfmpegPath\(\)/);
    expect(onPath.message).toMatch(/FFMPEG_PATH/);
    expect(onPath.hint).toMatch(/Install ffmpeg/);

    const atPath = await fail(ffmpeg(fx.wav).output(fx.path('x.wav')).run({ ffmpegPath: '/opt/nope/ffmpeg' }));
    expect(atPath.message).toMatch(/no file at "\/opt\/nope\/ffmpeg"/);

    if (!isWindows) {
    const notExecutable = fx.path('not-executable');
    writeFileSync(notExecutable, '#!/bin/sh\n');
    chmodSync(notExecutable, 0o644);
    const denied = await fail(ffmpeg(fx.wav).output(fx.path('x.wav')).run({ ffmpegPath: notExecutable }));
    expect(denied).toBeInstanceOf(FfmpegNotFoundError);
    expect(denied.message).toMatch(/is not executable \(EACCES\)/);
    expect(denied.message).toMatch(/chmod \+x/);
    }

    const badCwd = await fail(ffmpeg(fx.wav).output('x.wav').run({ cwd: fx.path('no-such-dir') }));
    expect(badCwd.message).toMatch(/working directory ".*no-such-dir" does not exist/);

    const probe = await fail(ffprobe(fx.wav, { ffprobePath: 'ffprobe-does-not-exist' }));
    expect(probe.message).toMatch(/ffprobe.*not found on PATH.*setFfprobePath\(\).*FFPROBE_PATH/s);
  });

  it('bad codec', async () => {
    const error = await fail(ffmpeg(fx.mp4).videoCodec('libnope').output(fx.path('x.mp4')).run());
    expect(error).toBeInstanceOf(FfmpegExitError);
    expect(error.message.split('\n')[0]).toMatch(/^ffmpeg exited with code \d+: Unknown encoder 'libnope'$/);
    expect(error.hint).toMatch(/ffmpeg -encoders/);
    expect(error.message).toContain(error.hint!);
  });

  it('bad filter', async () => {
    const error = await fail(ffmpeg(fx.mp4).videoFilters('nopefilter').output(fx.path('x.mp4')).run());
    expect(error.message.split('\n')[0]).toMatch(/No such filter: 'nopefilter'/);
    expect(error.hint).toMatch(/ffmpeg -filters/);

    // A bad option on a real filter: the message quotes the filter string that failed.
    const option = await fail(ffmpeg(fx.mp4).videoFilters('scale=nope=1').output(fx.path('x.mp4')).run());
    expect(option.message.split('\n')[0]).toMatch(/filter|scale|nope/i);
    expect(option.hint).toMatch(/ffmpeg -h filter=NAME|ffmpeg -filters/);
  });

  it('bad format and bad option', async () => {
    const format = await fail(ffmpeg(fx.mp4).format('nopeformat').output(fx.path('x.bin')).run());
    expect(format.message.split('\n')[0]).toMatch(/nopeformat/);
    expect(format.hint).toMatch(/ffmpeg -formats/);

    const option = await fail(ffmpeg(fx.mp4).outputOptions('-nopeoption', '1').output(fx.path('x.mp4')).run());
    expect(option.message.split('\n')[0]).toMatch(/nopeoption/);
    expect(option.hint).toMatch(/raw options/);
  });

  it('missing input, missing output directory, input that is not media', async () => {
    const input = await fail(ffmpeg(fx.path('missing.mp4')).output(fx.path('x.mp4')).run());
    expect(input.message.split('\n')[0]).toMatch(/missing\.mp4: No such file or directory/);
    expect(input.hint).toMatch(/Check the path/);

    const dir = await fail(ffmpeg(fx.wav).output(fx.path('no/such/dir/x.wav')).run());
    expect(dir.message.split('\n')[0]).toMatch(/No such file or directory/);
    expect(dir.hint).toMatch(/does not create missing output directories/);

    writeFileSync(fx.path('garbage.bin'), 'this is not a video');
    const garbage = await fail(ffmpeg(fx.path('garbage.bin')).output(fx.path('x.mp4')).run());
    expect(garbage.message.split('\n')[0]).toMatch(/Invalid data found when processing input/);
    expect(garbage.hint).toMatch(/not a media file/);

    // Half an MP4: the index at the end is missing, which is also what a piped MP4 looks like.
    writeFileSync(fx.path('cut.mp4'), readFileSync(fx.mp4).subarray(0, 4000));
    const cut = await fail(ffmpeg(fx.path('cut.mp4')).output(fx.path('x.mp4')).run());
    expect(cut.message.split('\n')[0]).toMatch(/moov atom not found/);
    expect(cut.hint).toMatch(/truncated.*Buffer/s);

    const probe = await fail(ffprobe(fx.path('missing.mp4')));
    expect(probe.message.split('\n')[0]).toMatch(/^ffprobe exited with code 1: .*missing\.mp4: No such file or directory$/);
  });

  it.skipIf(isRoot || isWindows)('permission denied on input and output', async () => {
    const locked = fx.path('locked');
    mkdirSync(locked);
    chmodSync(locked, 0o555);
    const output = await fail(ffmpeg(fx.wav).output(`${locked}/x.wav`).run());
    expect(output.message.split('\n')[0]).toMatch(/Permission denied/);
    expect(output.hint).toMatch(/permissions/);

    const secret = fx.path('secret.wav');
    await ffmpeg(fx.wav).output(secret).run();
    chmodSync(secret, 0o000);
    const input = await fail(ffmpeg(secret).output(fx.path('x.wav')).run());
    expect(input.message.split('\n')[0]).toMatch(/secret\.wav: Permission denied/);
  });

  it('-n refusing to overwrite', async () => {
    const out = fx.path('exists.wav');
    await ffmpeg(fx.wav).output(out).run();
    const error = await fail(ffmpeg(fx.wav).overwrite(false).output(out).run());
    expect(error).toBeInstanceOf(FfmpegError);
    expect(error.code).toBe('OUTPUT_EXISTS');
    expect(error.message).toMatch(/exists\.wav' already exists and overwrite\(false\) is set/);
    expect(error.message).toMatch(/Remove overwrite\(false\)/);
  });

  it('experimental encoder without -strict', async () => {
    const error = await fail(ffmpeg(fx.wav).audioCodec('vorbis').output(fx.path('x.ogg')).run());
    expect(error.message.split('\n')[0]).toMatch(/experimental/);
    expect(error.hint).toMatch(/outputOptions\("-strict", "experimental"\)/);
  });

  it('keeps the message short: the tail of stderr, not all of it', async () => {
    const error = await fail(ffmpeg(fx.mp4).videoCodec('libnope').output(fx.path('x.mp4')).run());
    const lines = error.message.split('\n');
    expect(lines.length).toBeLessThanOrEqual(9);
    // Older ffmpeg prints nothing after the reason; newer ones add a few lines worth showing.
    if (lines.length > 2) expect(lines[2]).toBe('Last lines of stderr:');
    // The banner and input dump stay out of the message but remain on the error object.
    expect(error.message).not.toMatch(/configuration:|Input #0/);
    expect(error.stderr).toMatch(/Input #0/);
    expect(error.stderr.split('\n').length).toBeGreaterThan(lines.length);
    expect(error.args).toContain('libnope');
    // Status lines never leak into the captured log.
    expect(error.stderr).not.toMatch(/^frame=.*bitrate=/m);
  });

  it('builder misuse explains the fix before anything runs', () => {
    expect(() => ffmpeg().output('x.mp4').args()).toThrow(/No input\. Call input\(\) first/);
    expect(() => ffmpeg('a.mp4').args()).toThrow(/No output\. Call output\(\), or use buffer\(\)/);
    expect(() => ffmpeg('a.mp4').size('big')).toThrow(/Invalid size "big"\. Use "640x480"/);
    expect(() => ffmpeg('a.mp4').output(process.stdout).args()).toThrow(FfmpegUsageError);
    expect(() => ffmpeg('a.mp4').output(process.stdout).args()).toThrow(/call format\(\)/);
    expect(() => ffmpeg({ source: 'a.mp4' } as never)).toThrow(/An input must be a path or URL string/);
    expect(() => ffmpeg(new ReadableStream() as never)).toThrow(/Readable\.fromWeb\(\)/);
  });
});

describe('progress lines across ffmpeg versions', () => {
  it('ffmpeg 4 and 5: kB sizes and padded fields', () => {
    const p = parseProgressLine(
      'frame=   50 fps=0.0 q=-1.0 Lsize=      13kB time=00:00:01.92 bitrate=  55.5kbits/s speed=24.9x    ',
      2,
    );
    expect(p).toMatchObject({ frames: 50, fps: 0, size: 13 * 1024, time: 1.92, bitrate: 55.5, speed: 24.9 });
    expect(p!.percent).toBeCloseTo(96, 0);
  });

  it('ffmpeg 6: negative start time and N/A fields before the first packet', () => {
    const p = parseProgressLine(
      'frame=    0 fps=0.0 q=0.0 size=       0kB time=-577014:32:22.77 bitrate=  -0.0kbits/s speed=N/A    ',
      10,
    );
    expect(p).toMatchObject({ frames: 0, time: 0, percent: 0 });
    expect(p!.speed).toBeUndefined();
    expect(p!.bitrate).toBeUndefined();
  });

  it('ffmpeg 7 and 8: KiB sizes, N/A time, dup/drop and elapsed fields', () => {
    expect(parseProgressLine('frame=    0 fps=0.0 q=0.0 size=       0KiB time=N/A bitrate=N/A speed=N/A')).toBeUndefined();
    const p = parseProgressLine(
      'frame=  231 fps= 77 q=31.0 size=    1024KiB time=00:00:09.20 bitrate= 911.6kbits/s dup=1 drop=0 speed=3.06x elapsed=0:00:03.01',
    );
    expect(p).toMatchObject({ frames: 231, fps: 77, size: 1024 * 1024, time: 9.2, bitrate: 911.6, speed: 3.06 });
    expect(p!.percent).toBeUndefined();
  });

  it('audio only, and sizes ffmpeg cannot know', () => {
    expect(parseProgressLine('size=N/A time=00:00:01.00 bitrate=N/A speed= 200x')).toEqual({
      time: 1,
      timemark: '00:00:01.00',
      speed: 200,
    });
    expect(parseProgressLine('size=     256kB time=00:01:02.50 bitrate= 128.0kbits/s speed=1e+03x', 125)).toMatchObject({
      time: 62.5,
      size: 262144,
      speed: 1000,
      percent: 50,
    });
  });
});
