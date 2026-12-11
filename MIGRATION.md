# Migrating from fluent-ffmpeg

Two steps. The first takes a minute and the second can wait.

1. Swap the import for `ffmpeg-fluent/compat`. Existing chains, aliases and events keep working.
2. When you touch a call site, move it to the promise API in `ffmpeg-fluent`.

```diff
- import ffmpeg from 'fluent-ffmpeg';
+ import ffmpeg from 'ffmpeg-fluent/compat';
```

```diff
- const ffmpeg = require('fluent-ffmpeg');
+ const ffmpeg = require('ffmpeg-fluent/compat');
```

Uninstall `fluent-ffmpeg` and `@types/fluent-ffmpeg`. Requires Node 20 or newer.

TypeScript: the types have the same shape as `@types/fluent-ffmpeg`, so whichever import you have keeps type-checking after the swap, including `import ffmpeg = require(...)`, `import * as ffmpeg` and namespace types such as `ffmpeg.FfmpegCommand` and `ffmpeg.FfprobeData`. Checked on 75 files from public repos that import fluent-ffmpeg, under strict and non-strict settings and under `bundler` and classic CommonJS resolution. The one difference is the ffprobe `duration` type (see "ffprobe output" below).

## Method map

"Compat" is `ffmpeg-fluent/compat`. "Core" is the equivalent on the builder from `ffmpeg-fluent`.

### Creating a command

| fluent-ffmpeg | Compat | Core |
| --- | --- | --- |
| `ffmpeg(input)`, `new ffmpeg(input)` | same | `ffmpeg(input)` |
| `ffmpeg({ source })`, `ffmpeg(input, options)` | same | `ffmpeg(input, options)` |
| option `timeout` (seconds) | same, seconds | `run({ timeout })` in milliseconds |
| option `cwd` | same | `cwd` |
| option `stdoutLines` (default 100) | same | `maxStderrLines` (default 500) |
| options `niceness`, `priority` | same, applied with `os.setPriority()` once ffmpeg has started | none |
| options `presets`, `preset` (folder of preset modules) | same; a relative folder resolves against `process.cwd()` | none |
| option `logger` | same; receives the few warnings compat logs | none |
| `clone()` | same (output targets are not copied, as before) | `clone()` (copies outputs too) |
| `cmd instanceof ffmpeg`, `ffmpeg.prototype.x = ...` | same | none |

### Inputs

| fluent-ffmpeg (and aliases) | Compat | Core |
| --- | --- | --- |
| `input`, `addInput`, `mergeAdd` | same | `input(source)` |
| `inputFormat`, `withInputFormat`, `fromFormat` | same | `inputFormat(format)` |
| `inputFPS`, `withInputFps`, `withInputFPS`, `withFpsInput`, `withFPSInput`, `inputFps`, `fpsInput`, `FPSInput` | same | `inputFps(fps)` |
| `native`, `nativeFramerate`, `withNativeFramerate` | same | `native()` |
| `seekInput`, `setStartTime` | same | `seekInput(time)` |
| `loop(duration?)` | same | `loop(duration?)` |
| `inputOptions`, `inputOption`, `addInputOption(s)`, `withInputOption(s)` | same | `inputOptions(...)` |

### Audio

| fluent-ffmpeg (and aliases) | Compat | Core |
| --- | --- | --- |
| `noAudio`, `withNoAudio` | same | `noAudio()` |
| `audioCodec`, `withAudioCodec` | same | `audioCodec(codec)` |
| `audioBitrate`, `withAudioBitrate` | same | `audioBitrate(bitrate)` |
| `audioChannels`, `withAudioChannels` | same | `audioChannels(count)` |
| `audioFrequency`, `withAudioFrequency` | same | `audioFrequency(hz)` |
| `audioQuality`, `withAudioQuality` | same | `audioQuality(quality)` |
| `audioFilters`, `audioFilter`, `withAudioFilter(s)` | same | `audioFilters(...)` |

### Video

| fluent-ffmpeg (and aliases) | Compat | Core |
| --- | --- | --- |
| `noVideo`, `withNoVideo` | same | `noVideo()` |
| `videoCodec`, `withVideoCodec` | same | `videoCodec(codec)` |
| `videoBitrate(bitrate, constant?)`, `withVideoBitrate` | same | `videoBitrate(bitrate)`; for constant add `outputOptions('-maxrate', b, '-minrate', b, '-bufsize', '3M')` |
| `videoFilters`, `videoFilter`, `withVideoFilter(s)` | same | `videoFilters(...)` |
| `fps`, `FPS`, `withFps`, `withFPS`, `outputFps`, `outputFPS`, `withOutputFps`, `withOutputFPS`, `withFpsOutput`, `withFPSOutput`, `fpsOutput`, `FPSOutput` | same | `fps(fps)` |
| `frames`, `takeFrames`, `withFrames` | same | `frames(count)` |
| `size`, `withSize`, `setSize` | same | `size(size)` |
| `aspect`, `aspectRatio`, `withAspect`, `withAspectRatio`, `setAspect`, `setAspectRatio` | same: feeds the size calculation for `'640x?'` sizes and autopad, adds no flag | `aspect(ratio)` adds `-aspect`; compute the missing side yourself |
| `autopad(pad?, color?)`, `autoPad`, `applyAutopad`, `applyAutoPad`, `applyAutopadding`, `applyAutoPadding`, `withAutopad`, `withAutoPad`, `withAutopadding`, `withAutoPadding` | same | `autopad(color)` |
| `keepDAR`, `keepPixelAspect`, `keepDisplayAspect`, `keepDisplayAspectRatio` | same | `videoFilters("scale=w='if(gt(sar,1),iw*sar,iw)':h='if(lt(sar,1),ih/sar,ih)'", 'setsar=1')` |

### Outputs

| fluent-ffmpeg (and aliases) | Compat | Core |
| --- | --- | --- |
| `output`, `addOutput` | same | `output(target, { end? })` |
| `seek`, `seekOutput` | same | `seek(time)` |
| `duration`, `withDuration`, `setDuration` | same | `duration(time)` |
| `format`, `toFormat`, `outputFormat`, `withOutputFormat` | same | `format(format)` |
| `map(spec)` | same, see differences | `map(spec)` |
| `outputOptions`, `outputOption`, `addOutputOption(s)`, `addOption(s)`, `withOutputOption(s)`, `withOption(s)` | same | `outputOptions(...)` |
| `complexFilter(spec, map?)`, `filterGraph` | same | `complexFilter(spec, map?)` |
| `flvmeta`, `updateFlvMetadata` | accepted; flvtool2/flvmeta is not run | none |
| `preset(fn)`, `usingPreset(fn)` | same | call your function with the command |
| `preset('divx')`, `preset('flashvideo')`, `preset('podcast')` | same (built in) | copy the options you need |
| `preset('name')` with the `presets` folder option | same; loads `name.js` with `require` and calls its `load(command)` | none |

### Running

| fluent-ffmpeg (and aliases) | Compat | Core |
| --- | --- | --- |
| `run`, `exec`, `execute` | same; returns the command, throws `No output specified` | `await run()` |
| `save(file)`, `saveToFile` | same | `await output(file).run()` |
| `pipe(stream?, opts?)`, `stream`, `writeToStream` | same; returns the stream | `output(stream).run()` or `await buffer()` |
| `mergeToFile(target, options)`, `concat`, `concatenate` | same (concat filter, re-encodes, as before) | `complexFilter({ filter: 'concat', options: { n, v, a } })` |
| `screenshots(config)`, `screenshot`, `takeScreenshots`, `thumbnail`, `thumbnails` | same, see differences | `seekInput(t).frames(1).output('shot.png').run()` |
| `kill(signal?)` | same; `SIGSTOP` and `SIGCONT` suspend and resume on Linux and macOS (Windows has neither, and they throw there) | `AbortSignal` or `spawn().kill()` |
| `renice(n)` | same, through `os.setPriority()` | `os.setPriority(spawn().child.pid, n)` |
| `command.ffmpegProc` (the child process, e.g. `ffmpegProc.stdin.write('q')`) | same | `spawn().child` |
| `command._getArguments()` | same list, same order | `command.args()` |

### Events

| fluent-ffmpeg | Compat | Core |
| --- | --- | --- |
| `start (commandLine)` | same; fires once ffmpeg has spawned | `spawn().command`, `result.command` |
| `codecData (data, ...moreInputs)` | same, one argument per input | `ffprobe(input)` |
| `progress ({ frames, currentFps, currentKbps, targetSize, timemark, percent })` | same | `progress()` yields `{ frames, fps, bitrate, size, time, timemark, speed, percent }` |
| `stderr (line)` | same | `run({ onStderr })` |
| `error (err, stdout, stderr)` | same | rejected promise; `err.stderr` |
| `end (stdout, stderr)` | same | resolved promise; `result.stdout`, `result.stderr` |
| `filenames (names)` | same | none |

### ffprobe and settings

| fluent-ffmpeg | Compat | Core |
| --- | --- | --- |
| `ffmpeg.ffprobe(file, [index], [options], cb)` | same; returns a promise if `cb` is omitted | `await ffprobe(file, { args })` |
| `command.ffprobe([index], [options], cb)` | same | `await ffprobe(file)` |
| `setFfmpegPath`, `setFfprobePath` (static and instance) | same | `setFfmpegPath()`, `setFfprobePath()`, or per-call options |
| `setFlvtoolPath` | no-op | none |
| `FFMPEG_PATH`, `FFPROBE_PATH` env | same | same |
| `getAvailableFormats`, `getAvailableCodecs`, `getAvailableEncoders`, `getAvailableFilters` (and `available*`), static and instance | same result shapes, parsed from the real binary, cached per binary | run and catch `FfmpegExitError`; its `hint` names the listing command |

## Differences to check

These apply to the compat entry. Each one was found by running real fluent-ffmpeg code against it (see "How this was checked" below).

- **No capability pre-check.** fluent-ffmpeg queried ffmpeg's formats and encoders before every run and refused some valid commands (issues #1282 and #1262). ffmpeg now validates the command itself. An unknown codec surfaces as an `error` event with ffmpeg's message. The private `_checkCapabilities()` is gone.
- **Experimental encoders: `-strict experimental` is OFF in compat (decided 2026-12-07).** fluent-ffmpeg added `-strict experimental` when you picked an experimental encoder (`vorbis`, `opus`, `dca`), after an `ffmpeg -encoders` call. Compat does not, so a command with `.audioCodec('vorbis')` or `'opus'` may fail where fluent-ffmpeg worked. The one-line workaround: `.outputOptions('-strict', 'experimental')`. Or switch to `libvorbis` / `libopus`, which need no flag. The error you get says so.
- **`map()`.** `map('0:a')` produces `-map 0:a`. fluent-ffmpeg produced `-map [0:a]`, which fails. Filtergraph labels still get brackets: `map('out')` gives `-map [out]`.
- **Raw options.** Same rule as fluent-ffmpeg (a single string or array item with exactly one space is split in two; several arguments are never split), plus one addition: an item that starts with `-` and has more than one space is split at the first space, so `'-metadata title=My Movie'` works instead of failing. An array passed among several arguments, as in `outputOptions(['-movflags', '+faststart'], '-crf', '23')` or `videoFilters('fade=in:0:30', ['hflip'])`, is flattened. fluent-ffmpeg turned it into one broken argument.
- **Bitrates.** A bare number or a `k` value gets a `k` suffix as before. A value with another unit passes through, so `'2M'` is no longer rewritten to `'2Mk'`.
- **Errors.** Errors are `FfmpegError` subclasses with `code`, `args`, `stderr` and sometimes `hint`. These messages match fluent-ffmpeg: `ffmpeg exited with code N: ...`, `ffmpeg was killed with signal SIGKILL`, `process ran into a timeout (30s)`, `Input stream error: ...` (with `inputStreamError`), `Output stream error: ...` (with `outputStreamError`), `Output stream closed`, `No input specified`, `No output specified`, `Invalid input`, `Only one input stream is supported`. A missing binary reads `Cannot find ffmpeg: ...` followed by what to do. After `ffmpeg exited with code N:`, the text is the reason picked from stderr, a hint and the last few stderr lines, where fluent-ffmpeg appended the trailing block of stderr.
- **When `error` fires.** For a timeout or `kill()`, `error` is emitted after ffmpeg has exited. fluent-ffmpeg emitted the timeout error first and killed the process afterwards, so code that listens to `ffmpegProc.on('exit')` and expects `error` to have fired already will see the opposite order. A timeout sends SIGTERM, then SIGKILL two seconds later if ffmpeg is still there (fluent-ffmpeg sent SIGTERM only).
- **Binary lookup.** An invalid `FFMPEG_PATH` or `setFfmpegPath()` value is an error. fluent-ffmpeg fell back to searching `PATH`. The private helpers `_getFfmpegPath()`, `_getFfprobePath()`, `_getFlvtoolPath()` and `_forgetPaths()` are gone.
- **ffprobe output.** Parsed from ffprobe's JSON. As before, plain numeric values outside `tags` are numbers. A field ffprobe reports as `N/A` is absent (fluent-ffmpeg returned the string `'N/A'`), so compare with `undefined`. `chapters` is always an array. Types follow the runtime: `stream.duration` and `format.duration` are typed `number`, which is what both libraries return. `@types/fluent-ffmpeg` typed `stream.duration` as `string`, so code like `parseFloat(stream.duration || '0')` stops type-checking; use `stream.duration ?? 0`. ffprobe failures read `ffprobe exited with code 1: <reason>`.
- **Screenshots.** Each screenshot is a separate ffmpeg run that seeks on the input, which avoids the long single-pass filter graph fluent-ffmpeg built. `start` fires once per run, and `progress`, `stderr` and `codecData` do not fire. Filename tokens `%i`, `%0i`, `%s`, `%b`, `%f`, `%r`, `%w`, `%h` are supported. `%s` is rounded to three decimals. The folder is created recursively.
- **Presets.** The three shipped presets are built in. With the `presets` option, modules are loaded with `require`, and a relative folder resolves against `process.cwd()` (fluent-ffmpeg resolved it against its own `lib/options` folder).
- **`flvmeta()`.** Accepted, and the flag is ignored. flvtool2 and flvmeta are not run after the encode.
- **File names that start with `-`.** A relative input or output such as `-clip.mp4` is passed as `./-clip.mp4`, in `_getArguments()` too. fluent-ffmpeg passed it as is and ffmpeg read it as an option.
- **Windows.** Stopping a run ends the whole process tree with `taskkill /T /F`. Chocolatey's ffmpeg is a shim that starts the real `ffmpeg.exe` as a child; ending only the shim used to leave ffmpeg running with its output pipes open, so runs hung. `SIGSTOP` and `SIGCONT` are not available on Windows. Upstream call sites that pass `-vsync` fail on ffmpeg 9, which removed that option; use `-fps_mode` there.
- **Process cleanup.** If the Node process exits, or dies from a SIGINT, SIGTERM or SIGHUP that nothing else listens for, while ffmpeg runs, ffmpeg is killed. fluent-ffmpeg left it running. While ffmpeg runs, the package holds a listener for those three signals and removes it when the last process ends.
- **Listener errors.** An exception thrown inside your `end`, `error` or ffprobe callback is rethrown on the next tick as an uncaught exception, as it was with fluent-ffmpeg.

The core API differs in a few more places, by design: `aspect()` adds `-aspect`, `complexFilter()` appends instead of replacing, `clone()` copies outputs, `timeout` is in milliseconds, raw options that start with `-` are split at the first space in every position, `-y` is always added unless you call `overwrite(false)`, and `Buffer` inputs are accepted (written to a temp file, which makes in-memory MP4 input work, issue #932).

## How this was checked

fluent-ffmpeg 2.1.3's own mocha suite was run unmodified against `ffmpeg-fluent/compat` (one test helper that reads a private field was adapted), on macOS with ffmpeg 8.1. For comparison, the original library was run against the same suite on the same machine.

| Suite | compat | fluent-ffmpeg 2.1.3 itself |
| --- | --- | --- |
| aliases | 96 of 96 | 96 of 96 |
| args | 67 of 68 | 68 of 68 |
| metadata (ffprobe) | 9 of 9 | 9 of 9 |
| processor (real runs) | 38 or 39 of 47, varies by run | 39 of 47 |
| capabilities | 5 of 25 | 17 of 25 |

What fails in compat, and why: the relative `presets` path test (args); experimental `vorbis` without `-strict`, and a test that expects `error` before the process exits (processor); the private path helpers, the capability pre-check and flvtool lookup (capabilities, 20 tests). The remaining processor failures are timing assumptions: the tests kill or time out a five-minute sample after one second, and on a fast machine the encode is already done. The original fails those too. The original's own capability failures include `getAvailableFilters`, which returns nothing on ffmpeg 8; compat parses the current format.

The examples from fluent-ffmpeg's `examples/` folder and README, and call sites from whatsapp-web.js, ffmpeg-extract-frames and videoshow, run in this package's test suite (`test/compat-legacy.test.ts`) on every platform listed in the README.

`test/differential.test.ts` builds the same commands with both libraries (fluent-ffmpeg 2.1.3 is a dev dependency) and compares the argument lists `_getArguments()` returns. Every difference it finds is listed above.

## One-prompt migration for a coding agent

> Replace `fluent-ffmpeg` with `ffmpeg-fluent` in this repo. Read `node_modules/ffmpeg-fluent/llms.txt` and `MIGRATION.md` first. Change each `fluent-ffmpeg` import to `ffmpeg-fluent/compat`, remove `fluent-ffmpeg` and `@types/fluent-ffmpeg` from package.json, and check each call site against the "Differences to check" list. Then run the tests.
