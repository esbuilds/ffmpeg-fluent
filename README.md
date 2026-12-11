# ffmpeg-fluent

Run ffmpeg from Node with progress as an async iterator. Typed, promise-based, zero dependencies, and a compat entry that runs existing fluent-ffmpeg code.

```ts
import { ffmpeg } from 'ffmpeg-fluent';

for await (const p of ffmpeg('in.mp4').videoCodec('libx264').size('1280x?').output('out.mp4').progress()) {
  console.log(`${p.percent?.toFixed(1)}%  ${p.timemark}  ${p.fps} fps  ${p.speed}x`);
}
```

```
2.8%  00:00:00.56  19 fps  0.562x
13.2%  00:00:02.63  54 fps  1.74x
28.5%  00:00:05.70  86 fps  2.83x
45.5%  00:00:09.10  109 fps  3.61x
62.8%  00:00:12.56  125 fps  4.16x
76.5%  00:00:15.30  131 fps  4.35x
85.0%  00:00:17.00  127 fps  4.22x
100.0%  00:00:19.93  137 fps  4.57x
```

The loop ends when ffmpeg exits and throws if it failed. `break` out of it and ffmpeg is killed before the next statement runs.

When something goes wrong, the error says what and what to try:

```
FfmpegExitError: ffmpeg exited with code 8: Unknown encoder 'libx265x'
This ffmpeg build has no such encoder. Run "ffmpeg -encoders" to list what it supports (builds differ: libx264, libmp3lame and libfdk_aac are optional).
Last lines of stderr:
  [vost#0:0 @ 0xa21188000] Error selecting an encoder
  Error opening output file out.mkv.
  Error opening output files: Encoder not found
```

fluent-ffmpeg was archived in May 2025 and npm marks it deprecated. This package does the same job with a smaller core: build an argument list, spawn ffmpeg without a shell, parse progress from stderr, fail with typed errors, and kill ffmpeg when your code stops waiting for it or Node exits (the limits are under [Process safety](#process-safety)). ESM and CommonJS builds, types included.

Status: v0.1. Tested in CI on Linux and Windows with Node 20 and 22, and on macOS with Node 20 (plus Node 23 locally), against ffmpeg 4.4 through 9.1.

## Install

```sh
npm install ffmpeg-fluent
```

You need `ffmpeg` and `ffprobe` installed (Node 20 or newer). The binaries are looked up in this order: the `ffmpegPath` / `ffprobePath` option, `setFfmpegPath()` / `setFfprobePath()`, the `FFMPEG_PATH` / `FFPROBE_PATH` environment variables, then `PATH`. To use a bundled binary:

```ts
import { setFfmpegPath } from 'ffmpeg-fluent';
import ffmpegStatic from 'ffmpeg-static';
setFfmpegPath(ffmpegStatic);
```

## Migrating from fluent-ffmpeg

Change one line. Existing chains, aliases, events, presets and `ffprobe` callbacks keep working:

```diff
- const ffmpeg = require('fluent-ffmpeg');
+ const ffmpeg = require('ffmpeg-fluent/compat');
```

```diff
- import ffmpeg from 'fluent-ffmpeg';
+ import ffmpeg from 'ffmpeg-fluent/compat';
```

You can remove `@types/fluent-ffmpeg`; types are included, and `ffmpeg.FfmpegCommand` and `ffmpeg.FfprobeData` still resolve.

Then, when you touch a call site, move it to the promise API. Before:

```js
const ffmpeg = require('fluent-ffmpeg');

function transcode(input, output, onPercent) {
  return new Promise((resolve, reject) => {
    ffmpeg(input)
      .videoCodec('libx264')
      .audioCodec('aac')
      .size('1280x?')
      .outputOptions(['-preset fast', '-crf 23'])
      .on('progress', (p) => onPercent(p.percent))
      .on('end', () => resolve())
      .on('error', (err) => reject(err))
      .save(output);
  });
}
```

After:

```js
const { ffmpeg } = require('ffmpeg-fluent');

async function transcode(input, output, onPercent) {
  const command = ffmpeg(input)
    .videoCodec('libx264')
    .audioCodec('aac')
    .size('1280x?')
    .outputOptions('-preset fast', '-crf 23')
    .output(output);
  for await (const p of command.progress()) onPercent(p.percent);
}
```

| fluent-ffmpeg | ffmpeg-fluent |
| --- | --- |
| `.on('end') / .on('error')` + `.save(file)` | `await cmd.output(file).run()` in try/catch |
| `.on('progress', fn)` | `for await (const p of cmd.progress())` or `run({ onProgress })` |
| `.pipe(stream)` | `cmd.format(f).output(stream).run()` |
| `.kill()` | `AbortSignal`, or `spawn().kill()` |
| `ffmpeg.ffprobe(file, cb)` | `await ffprobe(file)` |
| `{ timeout: 30 }` (seconds) | `run({ timeout: 30_000 })` (milliseconds) |

The compat entry was checked against fluent-ffmpeg's own test suite, its examples, and call sites from whatsapp-web.js, ffmpeg-extract-frames and videoshow. It builds the same argument list as fluent-ffmpeg 2.1.3 (`_getArguments()` matches). What differs on purpose:

- No capability pre-check. fluent-ffmpeg ran `ffmpeg -formats` and `-encoders` before every run and rejected things ffmpeg supports ("Input format lavfi is not available"). Here ffmpeg decides. One side effect: `-strict experimental` is off in the compat entry, so experimental encoders such as `vorbis` and `opus` no longer get it added for you. If old code needs it, add it yourself with one line: `.outputOptions('-strict', 'experimental')`. Prefer `libvorbis` or `libopus`, which need no flag.
- `map('0:a')` passes stream specifiers through. fluent-ffmpeg turned them into `[0:a]`, which ffmpeg rejects.
- `videoBitrate('2M')` stays `2M` (it used to become `2Mk`).
- `screenshots()` runs ffmpeg once per screenshot with input seeking.
- `error` for a timeout or `kill()` is emitted once ffmpeg has exited, so the process is gone by the time your handler runs.
- `flvmeta()` is accepted and does nothing (flvtool2 is not run).

[MIGRATION.md](./MIGRATION.md) maps every fluent-ffmpeg method, alias, option and event, and lists every difference found.

## Usage

```ts
import { ffmpeg, ffprobe } from 'ffmpeg-fluent';

// Run to completion
const result = await ffmpeg('in.mp4')
  .videoCodec('libx264')
  .size('1280x?')
  .output('out.mp4')
  .run();
console.log(result.command, result.elapsedMs);

// Progress as an async iterator
for await (const p of ffmpeg('in.mp4').output('out.webm').progress()) {
  console.log(p.percent, p.timemark, p.fps);
}

// Probe
const info = await ffprobe('in.mp4');
console.log(info.format.duration, info.streams[0]?.width);
```

Nothing runs until you call `run()`, `progress()`, `buffer()` or `spawn()`. `command.args()` returns the exact argument list, which is useful for logging and tests.

### Builder

Input methods apply to the most recent `input()`. Output methods apply to the most recent `output()`; if you call them before the first `output()`, they apply to it.

| Method | ffmpeg |
| --- | --- |
| `input(source)` | `-i`. A path or URL, a `Readable` (stdin), or a `Buffer`/`Uint8Array` (temp file) |
| `inputFormat(f)`, `inputFps(n)`, `seekInput(t)`, `loop(t?)`, `native()` | `-f`, `-r`, `-ss`, `-loop 1`, `-re` before `-i` |
| `inputOptions(...opts)` | raw options before `-i` |
| `output(target, { end? })` | output path, URL, or a `Writable` (stdout) |
| `format(f)` | `-f` |
| `videoCodec(c)`, `audioCodec(c)` | `-c:v`, `-c:a` |
| `videoBitrate(b)`, `audioBitrate(b)` | `-b:v`, `-b:a`. A bare number means kbit/s |
| `fps(n)`, `frames(n)`, `aspect(r)` | `-r`, `-frames:v`, `-aspect` |
| `size(s)` | scale filter: `'1280x720'`, `'1280x?'`, `'?x720'`, `'50%'` |
| `autopad(color?)` | with an exact size, keep aspect and pad |
| `audioChannels(n)`, `audioFrequency(hz)`, `audioQuality(q)` | `-ac`, `-ar`, `-q:a` |
| `noAudio()`, `noVideo()` | `-an`, `-vn` |
| `seek(t)`, `duration(t)` | `-ss`, `-t` on the output |
| `videoFilters(...f)`, `audioFilters(...f)` | `-vf`, `-af` |
| `complexFilter(spec, map?)` | `-filter_complex`, plus `-map` for the labels in `map` |
| `map(spec)` | `-map`. `'0:a'` stays as is, `'out'` becomes `[out]` |
| `outputOptions(...opts)`, `globalOptions(...opts)` | raw options |
| `overwrite(false)` | `-n` instead of the default `-y` |
| `clone()` | copy the command |

Raw options accept any mix of `'-crf 23'`, `['-crf', '23']` and `('-crf', 23)`. A string that starts with `-` and contains a space is split once, so `'-metadata title=My Movie'` works.

Filters are strings or objects:

```ts
ffmpeg('a.mp4')
  .input('b.mp4')
  .complexFilter(
    [
      // a nested array is one chain: [0:v]scale=640:-2,hflip[left]
      [{ filter: 'scale', options: [640, -2], inputs: '0:v' }, { filter: 'hflip', outputs: 'left' }],
      { filter: 'hstack', inputs: ['left', '1:v'], outputs: 'out' },
    ],
    'out',
  )
  .output('side-by-side.mp4');
```

### Running

```ts
const controller = new AbortController();
await command.run({
  signal: controller.signal, // SIGTERM, then SIGKILL after killGraceMs (default 2000)
  timeout: 60_000,           // milliseconds
  onProgress: (p) => {},
  onStderr: (line) => {},
  totalDuration: 120,        // seconds, when ffmpeg cannot know the duration
});
```

`run()` resolves with `{ args, command, stderr, stdout, exitCode, elapsedMs, progress }`.

`progress()` yields `{ time, timemark, frames?, fps?, size?, bitrate?, speed?, percent? }`. `percent` is present when the total duration is known: from the input's `Duration:` header, from `.duration()`, or from `totalDuration`. With a single input, `seekInput()` and `seek()` are subtracted, and ffmpeg's closing status line always reports 100. Filters that change the length (`setpts`, `atempo`, `-shortest` across inputs) are not modelled; pass `totalDuration` for those. `percent` is `undefined` for live sources and lavfi inputs without a duration.

`spawn()` returns a handle with `.done` (the result promise), `.kill()`, `.child`, and async iteration for progress.

### Process safety

ffmpeg is spawned directly with an argument array, never through a shell, so file names with spaces, quotes, `;`, `$()` or unicode are passed as they are. A relative file name that starts with `-` gets a `./` prefix so ffmpeg does not read it as an option.

The ffmpeg process is gone before your code continues in every one of these cases: an aborted `AbortSignal`, a `timeout`, `kill()`, `break` or `throw` inside a `progress()` loop, an exception thrown from `onProgress` or `onStderr` (the run rejects with that exception), an input stream that errors, and an output stream that closes or errors. Stopping sends SIGTERM, then SIGKILL after `killGraceMs`.

If the Node process itself exits while ffmpeg is running (`process.exit()`, an uncaught exception, or SIGINT, SIGTERM or SIGHUP that nothing else listens for), running ffmpeg processes are killed first. If your code or another library listens for the signal, shutdown is theirs: ffmpeg keeps running until the process exits through `process.exit()` or by finishing. Two cases cannot be covered: a parent killed with SIGKILL, and another listener that ends the process by re-raising the signal.

### Untrusted input

Skipping the shell protects the command line. It does not make ffmpeg safe to point at a file someone uploaded. ffmpeg decides what a file is from its contents, and some formats are instructions to open other files. An HLS playlist or a concat list can tell ffmpeg to read another file on the machine, and that file's contents end up in the output. Tested on ffmpeg 8.1: an uploaded `.m3u8` read a local file by absolute path. ffmpeg 8.1 refused the same playlist renamed to `.mp4`, but older versions may not, and an app that keeps the uploader's file name lets them pick the extension.

When the input comes from someone you don't trust:

- Name the format you expect with `inputFormat()`, for example `inputFormat('mov')` for MP4 and MOV, so a playlist in disguise fails to open instead of being followed.
- Limit protocols with `inputOptions('-protocol_whitelist', 'file')`, or `'pipe'` for a `Readable` input.
- Never put user text into `inputOptions()`, `outputOptions()` or filter strings. Those are code. Some filters (`movie`, `amovie`, `drawtext` with `textfile`) read files themselves.
- Set a `timeout` and run ffmpeg with low privileges, no network and a size-limited working folder, such as in a container. ffmpeg has had decoder vulnerabilities, and only the operating system can contain those.
- Errors carry `args` and the end of `stderr`. If an input URL has credentials in it, they will show up there, so scrub before logging.

Report a vulnerability in this package as described in [SECURITY.md](SECURITY.md).

### Windows

Windows has no process groups and no catchable SIGTERM for a child. On Windows, stopping a run runs `taskkill /T /F` on the ffmpeg process, which ends the whole process tree. This matters for Chocolatey's ffmpeg: the `ffmpeg.exe` it puts on PATH is a shim that starts the real binary as a child. Ending only the shim would leave ffmpeg running with its output pipes open. A stop that lands while the shim is still starting the real binary can miss it, so if the run has not closed after `killGraceMs`, any `ffmpeg.exe` started by that shim is found by its parent's process ID and ended too. Signals other than kill and the termination signals are not available: `SIGSTOP` and `SIGCONT` throw on Windows. If another process terminates the Node process from outside (Task Manager, `taskkill` without `/T`, or a `process.kill()` that Windows turns into TerminateProcess), no exit hook runs, so this package cannot kill running ffmpeg processes. Windows sometimes ends them along with the parent, but not reliably: in CI, the real `ffmpeg.exe` behind Chocolatey's shim outlived its parent by more than 10 seconds. On Windows this is the same limit as SIGKILL on POSIX.
### Streams and buffers

```ts
// stream in, stream out (a stream output needs an explicit container)
await ffmpeg(readable).audioCodec('libmp3lame').format('mp3').output(writable).run();

// buffer in, buffer out
const png = await ffmpeg(mp4Buffer).seek(1).frames(1).videoCodec('png').format('image2pipe').buffer();
```

A `Buffer` input is written to a temp file and removed afterwards, so MP4 files with the index at the end work. A `Readable` input goes through stdin, where ffmpeg cannot seek; that is fine for MPEG-TS, Matroska, WAV, MP3 and fragmented MP4, but not for ordinary MP4. For MP4 to a stream output, add `.outputOptions('-movflags frag_keyframe+empty_moov')`.

Stream outputs are piped with backpressure: a slow consumer slows ffmpeg down, and nothing accumulates in memory. `buffer()` is the exception, since it collects the whole output.

If the output stream is destroyed (for example an HTTP response that closed), ffmpeg is killed and the run rejects with `FfmpegAbortError`.

### Errors

Every failure is an `FfmpegError` with a `code`, the `args`, the captured `stderr` (the last `maxStderrLines` lines, 500 by default) and, when the cause is a known one, a `hint`. The `message` has the reason ffmpeg gave, the hint, and the last few lines of stderr:

```
FfmpegNotFoundError: Could not start ffmpeg: "ffmpeg" was not found on PATH. Install ffmpeg (brew install ffmpeg, apt-get install ffmpeg, or https://ffmpeg.org/download.html), or point to the binary with setFfmpegPath() or the FFMPEG_PATH environment variable.
```

| Class | `code` | When |
| --- | --- | --- |
| `FfmpegNotFoundError` | `BINARY_NOT_FOUND` | the binary is missing or not executable, or `cwd` does not exist |
| `FfmpegExitError` | `EXIT` | non-zero exit; has `exitCode`, `signal`, and the reason from stderr in `message`. Hints cover unknown encoders, filters, formats and options, missing files, permissions, truncated input |
| `FfmpegAbortError` | `ABORTED` | `AbortSignal`, `kill()`, or leaving a progress loop |
| `FfmpegTimeoutError` | `TIMEOUT` | the `timeout` option fired |
| `FfmpegUsageError` | `USAGE` | builder misuse, before anything is spawned |
| `FfmpegError` | `OUTPUT_EXISTS` | `overwrite(false)` and the file exists (ffmpeg itself exits 0 or 1 here, depending on the version) |
| `FfmpegError` | `PROBE_PARSE` | ffprobe printed something that is not JSON |

### ffprobe

```ts
const info = await ffprobe('in.mp4', { timeout: 10_000 });
info.format.duration;         // number, seconds
info.streams[0]?.codec_type;  // 'video' | 'audio' | ...
parseFrameRate(info.streams[0]?.r_frame_rate); // 29.97
```

`ffprobe()` accepts a path, URL, `Readable` or `Buffer`, and options `{ args, signal, timeout, ffprobePath }`. Fields that ffprobe prints as numeric strings (`duration`, `bit_rate`, `size`, `sample_rate`, `nb_frames`, `start_time`) are numbers; values reported as `N/A` are `undefined`. A `Readable` or `Buffer` is piped to ffprobe's stdin, so an MP4 with its index at the end may not probe that way; use a path for those.

## For coding agents

[llms.txt](./llms.txt) is a short plain-text guide to the whole API, including the fluent-ffmpeg mapping.

## Development

```sh
npm install
npm test        # builds, then runs the suite against the real ffmpeg binary
npm run typecheck
```

Tests generate their inputs with ffmpeg's `lavfi` sources. Nothing is mocked. One test writes a 318 MB file to the temp directory and deletes it; set `FFMPEG_FLUENT_BIG_SECONDS=1` to shrink it.
