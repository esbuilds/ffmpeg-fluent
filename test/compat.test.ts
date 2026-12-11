import { existsSync, statSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import ffmpeg, {
  ALIASES,
  FfmpegCommand,
  type CompatCodecData,
  type CompatEncoder,
  type CompatFilter,
  type CompatProgress,
} from '../src/compat.js';
import { ffprobe } from '../src/index.js';
import { X264, createFixtures, type Fixtures } from './helpers.js';

let fx: Fixtures;
beforeAll(async () => {
  fx = await createFixtures();
});
afterAll(() => fx?.cleanup());

/** Wait for the fluent-ffmpeg style end/error events. */
function finished(
  command: ffmpeg.FfmpegCommand,
): Promise<{ stdout?: string | null; stderr?: string | null }> {
  return new Promise((resolve, reject) => {
    command.on('end', (stdout, stderr) => resolve({ stdout, stderr }));
    command.on('error', (err) => reject(err));
  });
}

describe('compat: construction and aliases', () => {
  it('works with and without new, and with an options object', () => {
    const Ctor = ffmpeg as unknown as new (input: string) => ffmpeg.FfmpegCommand;
    expect(new Ctor('a.mp4')).toBeInstanceOf(FfmpegCommand);
    expect(ffmpeg('a.mp4')).toBeInstanceOf(FfmpegCommand);
    const command = ffmpeg({ source: 'a.mp4', timeout: 30 });
    expect(command.options.timeout).toBe(30);
  });

  it('exposes every fluent-ffmpeg alias as the same function', () => {
    const proto = FfmpegCommand.prototype as unknown as Record<string, unknown>;
    let count = 0;
    for (const [name, aliases] of Object.entries(ALIASES)) {
      expect(typeof proto[name], name).toBe('function');
      for (const alias of aliases) {
        expect(proto[alias], alias).toBe(proto[name]);
        count++;
      }
    }
    expect(count).toBeGreaterThan(80);
  });

  it('chains the classic method names', () => {
    const command = ffmpeg('in.avi')
      .withVideoCodec('libx264')
      .withAudioCodec('aac')
      .withVideoBitrate(1000, true)
      .withSize('640x?')
      .withFps(24)
      .addOptions(['-preset fast', '-crf 23'])
      .toFormat('mp4')
      .setStartTime(3)
      .setDuration('00:00:10');
    expect(command).toBeInstanceOf(FfmpegCommand);
  });
});

describe('compat: running real ffmpeg', () => {
  it('save() emits start, codecData, progress and end', async () => {
    const out = fx.path('compat-save.mp4');
    const starts: string[] = [];
    const codec: CompatCodecData[] = [];
    const progress: CompatProgress[] = [];
    const lines: string[] = [];
    const command = ffmpeg(fx.mp4)
      .videoCodec('libx264')
      .addOutputOptions(X264)
      .size('160x120')
      .audioBitrate('64k')
      .on('start', (cmd) => starts.push(cmd))
      .on('codecData', (data) => codec.push(data))
      .on('progress', (p) => progress.push(p))
      .on('stderr', (line) => lines.push(line));
    const done = finished(command);
    expect(command.save(out)).toBe(command);
    const { stderr } = await done;

    expect(starts).toHaveLength(1);
    // Same layout as fluent-ffmpeg: inputs, -y, then each output's audio, video and other options.
    expect(starts[0]).toMatch(/^ffmpeg -i .*sample\.mp4 -y -b:a 64k -vcodec libx264 -filter:v scale=w=160:h=120 /);
    expect(codec).toHaveLength(1);
    // fluent-ffmpeg reports the whole first segment ("h264 (High) (avc1 / 0x31637661)"), not the bare name.
    expect(codec[0]).toMatchObject({
      format: 'mov,mp4,m4a,3gp,3g2,mj2',
      duration: '00:00:02.00',
      video: expect.stringMatching(/^h264 /),
      audio: expect.stringMatching(/^aac /),
    });
    expect(codec[0]!.video_details!.length).toBeGreaterThan(2);
    expect(progress.length).toBeGreaterThanOrEqual(1);
    expect(progress.at(-1)).toMatchObject({ frames: 50, timemark: expect.stringMatching(/^00:00:0[12]/) });
    expect(progress.at(-1)!.percent).toBeGreaterThan(90);
    expect(typeof progress.at(-1)!.targetSize).toBe('number');
    expect(lines.some((l) => l.startsWith('Input #0'))).toBe(true);
    expect(stderr).toContain('Output #0');
    const info = await ffprobe(out);
    expect(info.streams.find((s) => s.codec_type === 'video')).toMatchObject({ width: 160, height: 120 });
  });

  it('accepts lavfi inputs without a capability pre-check (fluent-ffmpeg #1282)', async () => {
    const out = fx.path('compat-lavfi.mp4');
    const command = ffmpeg('testsrc=duration=1:size=160x120:rate=10')
      .inputFormat('lavfi')
      .videoCodec('libx264')
      .outputOptions(X264);
    const done = finished(command);
    command.save(out);
    await done;
    expect((await ffprobe(out)).streams[0]!.nb_frames).toBe(10);
  });

  it('emits error with (err, stdout, stderr) when ffmpeg fails', async () => {
    const result = await new Promise<[Error, string | null | undefined, string | null | undefined]>((resolve) => {
      ffmpeg(fx.path('missing.mp4'))
        .on('error', (err, stdout, stderr) => resolve([err, stdout, stderr]))
        .on('end', () => resolve([new Error('unexpected end'), null, null]))
        .save(fx.path('never.mp4'));
    });
    expect(result[0].message).toMatch(/ffmpeg exited with code \d+: .*No such file or directory/);
    expect(result[2]).toMatch(/missing\.mp4/);
  });

  it('throws from run() when there is no output and emits error when there is no input, like fluent-ffmpeg', async () => {
    expect(() => ffmpeg(fx.mp4).run()).toThrow('No output specified');
    const error = await new Promise<Error>((resolve) => {
      ffmpeg().on('error', (err) => resolve(err)).save(fx.path('never.mp4'));
    });
    expect(error.message).toBe('No input specified');
  });

  it('pipe() returns a stream carrying the output', async () => {
    const stream = ffmpeg(fx.mp4).noVideo().format('wav').on('error', () => {}).pipe();
    expect(stream).toBeInstanceOf(PassThrough);
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(chunk as Buffer);
    const wav = Buffer.concat(chunks);
    expect(wav.subarray(0, 4).toString('latin1')).toBe('RIFF');
    expect(wav.length).toBeGreaterThan(50_000);
  });

  it('kill() stops the run and reports the signal like fluent-ffmpeg', async () => {
    const command = ffmpeg('testsrc=size=160x120:rate=25').inputFormat('lavfi').native().format('null').output('-');
    const error = new Promise<Error>((resolve) => command.on('error', (err) => resolve(err)));
    command.on('progress', () => command.kill());
    command.run();
    expect((await error).message).toBe('ffmpeg was killed with signal SIGKILL');
  });

  it('treats the timeout option as seconds', async () => {
    const command = ffmpeg('testsrc=size=160x120:rate=25', { timeout: 1 }).inputFormat('lavfi').native().format('null').output('-');
    const error = new Promise<Error>((resolve) => command.on('error', (err) => resolve(err)));
    const started = Date.now();
    command.run();
    expect((await error).message).toBe('process ran into a timeout (1s)');
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
  });

  it('takes screenshots and emits filenames', async () => {
    const folder = fx.path('shots');
    const command = ffmpeg(fx.mp4);
    let names: string[] = [];
    command.on('filenames', (f) => (names = f));
    const done = finished(command);
    command.screenshots({ count: 2, folder, filename: 'thumb-%i-at-%s-%r.png', size: '80x60' });
    await done;
    expect(names).toEqual(['thumb-1-at-0.667-80x60.png', 'thumb-2-at-1.333-80x60.png']);
    for (const name of names) {
      const info = await ffprobe(`${folder}/${name}`);
      expect(info.streams[0]).toMatchObject({ codec_name: 'png', width: 80, height: 60 });
    }
  });

  it('takes a single screenshot at a timemark with the default name', async () => {
    const folder = fx.path('one-shot');
    const command = ffmpeg(fx.mp4);
    const done = finished(command);
    command.takeScreenshots({ timemarks: ['00:00:01.000'], folder });
    await done;
    expect(statSync(`${folder}/tn.png`).size).toBeGreaterThan(100);
  });

  it('mergeToFile() concatenates inputs', async () => {
    const out = fx.path('merged.mp4');
    const command = ffmpeg(fx.mp4).input(fx.mp4).videoCodec('libx264').outputOptions(X264);
    const done = finished(command);
    command.mergeToFile(out, fx.dir);
    await done;
    const info = await ffprobe(out);
    expect(info.format.duration).toBeCloseTo(4, 0);
    expect(info.streams).toHaveLength(2);
  });

  it('writes multiple outputs with per-output options', async () => {
    const a = fx.path('compat-a.wav');
    const b = fx.path('compat-b.mp4');
    const command = ffmpeg(fx.mp4)
      .output(a).noVideo().audioFrequency(8000)
      .output(b).noAudio().size('50%').videoCodec('libx264').outputOptions(X264);
    const done = finished(command);
    command.run();
    await done;
    expect((await ffprobe(a)).streams[0]!.sample_rate).toBe(8000);
    expect((await ffprobe(b)).streams[0]).toMatchObject({ width: 160, height: 120 });
  });
});

describe('compat: ffprobe and statics', () => {
  it('ffmpeg.ffprobe(file, callback) returns numeric fields', async () => {
    const data = await new Promise<ffmpeg.FfprobeData>((resolve, reject) => {
      ffmpeg.ffprobe(fx.mp4, (err, metadata) => (err ? reject(err) : resolve(metadata)));
    });
    expect(data.format.duration).toBeCloseTo(2, 0);
    expect(data.streams.map((s) => s.codec_type).sort()).toEqual(['audio', 'video']);
  });

  it('ffprobe passes errors to the callback, supports extra options and the instance form', async () => {
    const err = await new Promise<Error | null>((resolve) => ffmpeg.ffprobe(fx.path('missing.mp4'), (e) => resolve(e)));
    expect(err?.message).toMatch(/No such file or directory/);

    const counted = await ffmpeg.ffprobe(fx.mp4, ['-count_frames']);
    expect(counted.streams.find((s) => s.codec_type === 'video')!.nb_read_frames).toBe(50);

    const viaInstance = await new Promise<ffmpeg.FfprobeData>((resolve, reject) => {
      ffmpeg(fx.wav).input(fx.mp4).ffprobe(0, (e, d) => (e ? reject(e) : resolve(d)));
    });
    expect(viaInstance.format.format_name).toBe('wav');
  });

  it('setFfmpegPath changes the binary for later commands', async () => {
    ffmpeg.setFfmpegPath('/nonexistent/ffmpeg');
    try {
      const error = await new Promise<Error & { code?: string }>((resolve) => {
        ffmpeg(fx.wav).on('error', (e) => resolve(e)).save(fx.path('nope.wav'));
      });
      expect(error.code).toBe('BINARY_NOT_FOUND');
    } finally {
      ffmpeg.setFfmpegPath('');
    }
    expect(existsSync(fx.path('nope.wav'))).toBe(false);
  });

  it('supports keepDAR, built-in and function presets', () => {
    expect(ffmpeg('a.mp4').keepDAR()._getArguments().join(' ')).toContain(
      "-filter:v scale=w='if(gt(sar,1),iw*sar,iw)':h='if(lt(sar,1),ih/sar,ih)',setsar=1",
    );
    expect(ffmpeg('a.mp4').preset('flashvideo')._getArguments().join(' ')).toBe(
      '-i a.mp4 -b:a 96k -acodec aac -ar 22050 -ac 2 -b:v 512k -vcodec libx264 -r 24 ' +
        '-filter:v scale=w=320:h=trunc(ow/a/2)*2 -f flv',
    );
    expect(() => ffmpeg('a.mp4').preset('nope')).toThrow(/preset nope could not be loaded/);
    const seen: string[] = [];
    ffmpeg('a.mp4').preset((c) => seen.push(typeof c.videoCodec));
    expect(seen).toEqual(['function']);
  });

  it('lists formats, codecs, encoders and filters from the real binary', async () => {
    const ask = <T>(fn: (cb: (err: Error | null, data: T) => void) => void) =>
      new Promise<T>((resolve, reject) => fn((err, data) => (err ? reject(err) : resolve(data))));
    const formats = await ask(ffmpeg.getAvailableFormats);
    expect(formats.mp4).toMatchObject({ canMux: true, canDemux: true });
    expect(formats.wav!.description).toMatch(/WAV/);
    const codecs = await ask(ffmpeg.getAvailableCodecs);
    expect(codecs.h264).toMatchObject({ type: 'video', canDecode: true });
    expect(codecs.aac).toMatchObject({ type: 'audio', canEncode: true });
    const encoders = await ask<Record<string, CompatEncoder>>((cb) => ffmpeg('a.mp4').getAvailableEncoders(cb));
    expect(encoders.aac).toMatchObject({ type: 'audio', experimental: false });
    expect(encoders.png!.type).toBe('video');
    const filters = await ask<Record<string, CompatFilter>>((cb) => ffmpeg('a.mp4').availableFilters(cb));
    expect(filters.scale).toMatchObject({ input: 'video', output: 'video', multipleInputs: false });
    expect(filters.volume).toMatchObject({ input: 'audio', output: 'audio' });
    expect(filters.amix!.multipleInputs).toBe(true);
    expect(Object.keys(filters).length).toBeGreaterThan(100);
  });
});
