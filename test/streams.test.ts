import { createReadStream, createWriteStream, rmSync, statSync } from 'node:fs';
import { Readable, Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ffmpeg, ffprobe, type Progress } from '../src/index.js';
import { createFixtures, type Fixtures } from './helpers.js';

let fx: Fixtures;
beforeAll(async () => {
  fx = await createFixtures();
});
afterAll(() => fx?.cleanup());

// 160x120 yuv420p frames are exactly 28800 bytes, so the expected output size is known.
const FRAME = 160 * 120 * 1.5;
const rawFrames = (count: number) =>
  ffmpeg(`testsrc=size=160x120:rate=25:duration=${count / 25}`)
    .inputFormat('lavfi')
    .outputOptions('-pix_fmt', 'yuv420p')
    .videoCodec('rawvideo')
    .format('rawvideo');

describe('streams under pressure', () => {
  it('a slow consumer gets every byte, and ffmpeg waits for it (backpressure)', async () => {
    const frames = 250; // 7.2 MB, far more than the pipe and stream buffers can hold
    const total = frames * FRAME;
    let received = 0;
    let maxChunk = 0;
    let runningAtHalf: boolean | undefined;
    let proc: ReturnType<ReturnType<typeof rawFrames>['spawn']> | undefined;
    const slow = new Writable({
      highWaterMark: 16 * 1024,
      write(chunk: Buffer, _encoding, callback) {
        received += chunk.length;
        maxChunk = Math.max(maxChunk, chunk.length);
        if (runningAtHalf === undefined && received >= total / 2) {
          runningAtHalf = proc!.child.exitCode === null && proc!.child.signalCode === null;
        }
        setTimeout(callback, 2);
      },
    });
    proc = rawFrames(frames).output(slow).spawn();
    const result = await proc.done;
    expect(received).toBe(total);
    // If output were buffered in memory, ffmpeg would have exited long before the halfway mark.
    expect(runningAtHalf).toBe(true);
    expect(slow.writableFinished).toBe(true);
    expect(result.stdout).toBe('');
    expect(maxChunk).toBeLessThanOrEqual(1024 * 1024);
  });

  it('a slow, chunked input stream is read to the end', async () => {
    const source = createReadStream(fx.ts, { highWaterMark: 4096 });
    const slowSource = Readable.from(
      (async function* () {
        for await (const chunk of source) {
          await new Promise((r) => setTimeout(r, 1));
          yield chunk as Buffer;
        }
      })(),
    );
    const out = fx.path('slow-in.mkv');
    await ffmpeg(slowSource).inputFormat('mpegts').outputOptions('-c', 'copy').output(out).run();
    const info = await ffprobe(out);
    expect(info.format.duration).toBeCloseTo(2, 0);
    expect(info.streams.map((s) => s.codec_type).sort()).toEqual(['audio', 'video']);
  });

  it('stream in and stream out at once, with end: false leaving the destination open', async () => {
    const out = fx.path('piped.ts');
    const sink = createWriteStream(out);
    await ffmpeg(createReadStream(fx.ts))
      .inputFormat('mpegts')
      .outputOptions('-c', 'copy')
      .format('mpegts')
      .output(sink, { end: false })
      .run();
    expect(sink.writableEnded).toBe(false);
    await new Promise<void>((resolve) => sink.end(resolve));
    expect((await ffprobe(out)).format.duration).toBeCloseTo(2, 0);
  });

  it('buffer() returns exactly what ffmpeg wrote, for a multi-megabyte output', async () => {
    const bytes = await rawFrames(100).buffer();
    expect(bytes.length).toBe(100 * FRAME);
  });

});

describe('progress on a large input', () => {
  // 318 MB by default: 1280x720 raw frames at 25 fps for 9.2 seconds.
  const seconds = Number(process.env.FFMPEG_FLUENT_BIG_SECONDS ?? 9.2);
  let big: string;

  beforeAll(async () => {
    big = fx.path('big.nut');
    await ffmpeg(`testsrc2=size=1280x720:rate=25:duration=${seconds}`)
      .inputFormat('lavfi')
      .outputOptions('-pix_fmt', 'yuv420p')
      .videoCodec('rawvideo')
      .output(big)
      .run();
  }, 120_000);
  afterAll(() => big && rmSync(big, { force: true }));

  // Slow enough on purpose: the encode has to outlast several progress reports.
  const SLOW = ['-preset', 'medium', '-pix_fmt', 'yuv420p'];

  const collect = async (command: ReturnType<typeof ffmpeg>) => {
    const updates: Progress[] = [];
    // -stats_period makes ffmpeg report often enough to judge accuracy on a fast machine.
    for await (const p of command.globalOptions('-stats_period', '0.1').progress()) updates.push(p);
    return updates;
  };

  it('reports monotonic, accurate percent from 0 to 100', async () => {
    expect(statSync(big).size).toBeGreaterThan(seconds * 25 * 1280 * 720 * 1.5 * 0.99);
    const out = fx.path('big-out.mkv');
    const updates = await collect(
      ffmpeg(big).videoCodec('libx264').outputOptions(SLOW).output(out),
    );
    expect(updates.length).toBeGreaterThanOrEqual(2);
    for (let i = 1; i < updates.length; i++) {
      expect(updates[i]!.time).toBeGreaterThanOrEqual(updates[i - 1]!.time);
      expect(updates[i]!.percent!).toBeGreaterThanOrEqual(updates[i - 1]!.percent!);
    }
    for (const p of updates.slice(0, -1)) {
      expect(p.percent).toBeGreaterThanOrEqual(0);
      expect(p.percent).toBeLessThanOrEqual(100);
      // percent is the output position over the real duration, within a frame.
      expect(Math.abs(p.percent! - Math.min(100, (p.time / seconds) * 100))).toBeLessThan(0.5);
    }
    const last = updates.at(-1)!;
    // The closing status line always reports 100.
    expect(last.percent).toBe(100);
    expect(last.time).toBeCloseTo(seconds, 0);
    expect(last.frames).toBe(Math.round(seconds * 25));
    expect(last.size).toBeGreaterThan(0);
    expect((await ffprobe(out)).format.duration).toBeCloseTo(seconds, 0);
  }, 120_000);

  it('accounts for seekInput() and duration(), so percent still ends at 100', async () => {
    // native() reads at playback speed, so each run lasts long enough to see mid-run updates.
    const skip = 6;
    const left = seconds - skip;
    const base = () => ffmpeg(big).native().seekInput(skip).videoCodec('mpeg4').size('320x?').format('null');
    const accurate = (updates: Progress[], total: number) => {
      const midRun = updates.slice(0, -1);
      expect(midRun.length).toBeGreaterThanOrEqual(3);
      // within 1.5 points: ffmpeg prints times and durations to 1/100 s, and these runs are short
      for (const p of midRun) expect(Math.abs(p.percent! - Math.min(100, (p.time / total) * 100))).toBeLessThan(1.5);
      // Mid-run values really are mid-run: without the seek offset they would top out near 35%.
      expect(midRun.some((p) => p.percent! > 50 && p.percent! < 100)).toBe(true);
      expect(updates.at(-1)!.percent).toBe(100);
    };

    const seeked = await collect(base().output('-'));
    expect(seeked.at(-1)!.time).toBeCloseTo(left, 0);
    accurate(seeked, left);

    const clipped = await collect(base().duration(2).output('-'));
    expect(clipped.at(-1)!.time).toBeCloseTo(2, 0);
    accurate(clipped, 2);

    // duration() longer than what is left of the input: the input wins.
    accurate(await collect(base().duration(60).output('-')), left);
  }, 120_000);
});
