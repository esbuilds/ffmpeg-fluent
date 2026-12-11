import { execFileSync, spawn as spawnNode, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough, Readable, Writable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import compat from '../src/compat.js';
import { FfmpegAbortError, FfmpegTimeoutError, ffmpeg, ffprobe } from '../src/index.js';
import { X264, createFixtures, type Fixtures } from './helpers.js';

let fx: Fixtures;

// Windows has no catchable SIGTERM for a child, no signals sent to self that stay in-process, and no sh.
const isWindows = process.platform === "win32";
beforeAll(async () => {
  fx = await createFixtures();
});
afterAll(() => fx?.cleanup());

const DIST = fileURLToPath(new URL('../dist/', import.meta.url));

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** PIDs of running processes whose command line contains `marker` (zombies excluded). */
function pidsWith(marker: string): number[] {
  if (process.platform === 'win32') {
    // No `ps` on Windows. Ask CIM for ffmpeg.exe processes whose command line has the marker.
    // A check that always returns [] would pass without looking, so this must be real.
    // The Chocolatey shim is a matching parent of the real ffmpeg.exe. Only the leaf (the real
    // process) is counted, so one running encode is one PID, as on POSIX.
    const script =
      `$m = @(Get-CimInstance Win32_Process -Filter "Name='ffmpeg.exe'" | ` +
      `Where-Object { $_.CommandLine -like '*${marker}*' }); ` +
      `$parents = @($m | ForEach-Object { $_.ParentProcessId }); ` +
      `$m | Where-Object { $parents -notcontains $_.ProcessId } | ForEach-Object { $_.ProcessId }`;
    const out = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' }).stdout ?? '';
    return out.split(/\s+/).filter(Boolean).map((s) => parseInt(s, 10)).filter(Number.isFinite);
  }
  const out = spawnSync('ps', ['-A', '-o', 'pid=,stat=,args='], { encoding: 'utf8' }).stdout ?? '';
  return out
    .split('\n')
    .filter((line) => line.includes(marker) && !/^\s*\d+\s+Z/.test(line))
    .map((line) => parseInt(line, 10));
}

async function waitFor(check: () => boolean, ms = 5000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return check();
}

/** An encode that never ends on its own: a realtime test pattern into the null muxer. */
function endless(marker = randomUUID()) {
  const command = ffmpeg('testsrc=size=160x120:rate=25')
    .inputFormat('lavfi')
    .native()
    .outputOptions('-metadata', `comment=${marker}`)
    .format('null')
    .output('-');
  return { command, marker };
}

describe('no orphaned ffmpeg processes', () => {
  it('abort: the child is gone when the promise rejects', async () => {
    const controller = new AbortController();
    const proc = endless().command.spawn({ signal: controller.signal });
    const pid = proc.child.pid!;
    expect(alive(pid)).toBe(true);
    setTimeout(() => controller.abort(new Error('user cancelled')), 300);
    const error = await proc.done.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FfmpegAbortError);
    expect((error as FfmpegAbortError).cause).toMatchObject({ message: 'user cancelled' });
    expect(alive(pid)).toBe(false);
  });

  it('abort before start: rejects and leaves nothing running', async () => {
    // Windows: a stop this early can land before Chocolatey's shim starts the real ffmpeg.exe,
    // which then outlived taskkill and hung the run (CI run 48842483179). Try it a few times there.
    for (let i = 0; i < (isWindows ? 5 : 1); i++) {
      const { command, marker } = endless();
      await expect(command.run({ signal: AbortSignal.abort() })).rejects.toBeInstanceOf(FfmpegAbortError);
      expect(await waitFor(() => pidsWith(marker).length === 0, 10_000)).toBe(true);
    }
  }, 60_000);

  it('timeout: the child is gone when the promise rejects', async () => {
    const proc = endless().command.spawn({ timeout: 300 });
    const pid = proc.child.pid!;
    await expect(proc.done).rejects.toBeInstanceOf(FfmpegTimeoutError);
    expect(alive(pid)).toBe(false);
  });

  it.skipIf(isWindows)('SIGTERM ignored: SIGKILL follows after killGraceMs', async () => {
    const proc = endless().command.spawn({ killGraceMs: 200 });
    const pid = proc.child.pid!;
    await new Promise((r) => setTimeout(r, 200));
    // A stopped process cannot act on SIGTERM, which stands in for an ffmpeg that hangs on exit.
    proc.child.kill('SIGSTOP');
    const started = Date.now();
    proc.kill();
    await expect(proc.done).rejects.toBeInstanceOf(FfmpegAbortError);
    expect(Date.now() - started).toBeGreaterThanOrEqual(150);
    expect(alive(pid)).toBe(false);
  });

  it('break from progress(): the child is gone when the loop statement completes', async () => {
    const { command, marker } = endless();
    let seen = 0;
    for await (const p of command.progress()) {
      expect(p.time).toBeGreaterThanOrEqual(0);
      expect(pidsWith(marker)).toHaveLength(1);
      if (++seen === 1) break;
    }
    expect(seen).toBe(1);
    expect(pidsWith(marker)).toEqual([]);
  });

  it('throw inside a progress() loop: the error propagates and the child is gone', async () => {
    const { command, marker } = endless();
    const consume = async () => {
      for await (const _ of command.progress()) throw new Error('consumer failed');
    };
    await expect(consume()).rejects.toThrow('consumer failed');
    expect(pidsWith(marker)).toEqual([]);
  });

  it('throw in onProgress or onStderr: the run rejects with that error and the child is gone', async () => {
    for (const hook of ['onProgress', 'onStderr'] as const) {
      const { command, marker } = endless();
      const boom = new Error(`${hook} failed`);
      await expect(
        command.run({
          [hook]: () => {
            throw boom;
          },
        }),
      ).rejects.toBe(boom);
      expect(pidsWith(marker)).toEqual([]);
    }
  });

  it('output stream destroyed (client went away): the child is gone', async () => {
    const sink = new PassThrough();
    const proc = ffmpeg('testsrc=size=160x120:rate=25')
      .inputFormat('lavfi')
      .native()
      .videoCodec('mpeg2video')
      .format('mpegts')
      .output(sink)
      .spawn();
    const pid = proc.child.pid!;
    sink.once('data', () => sink.destroy());
    await expect(proc.done).rejects.toBeInstanceOf(FfmpegAbortError);
    expect(alive(pid)).toBe(false);
  });

  it('output stream that errors, and input stream that errors: the child is gone', async () => {
    const failing = new Writable({
      write(_chunk, _encoding, callback) {
        callback(new Error('disk full'));
      },
    });
    const out = ffmpeg('testsrc=size=160x120:rate=25')
      .inputFormat('lavfi')
      .native()
      .videoCodec('mpeg2video')
      .format('mpegts')
      .output(failing)
      .spawn();
    const outError = (await out.done.catch((e: unknown) => e)) as FfmpegAbortError;
    expect(outError).toBeInstanceOf(FfmpegAbortError);
    expect(outError.cause).toMatchObject({ message: 'disk full' });
    expect(alive(out.child.pid!)).toBe(false);

    const source = new Readable({ read() {} });
    const inp = ffmpeg(source).inputFormat('mpegts').format('null').output('-').spawn();
    setTimeout(() => source.destroy(new Error('upload reset')), 200);
    const inError = (await inp.done.catch((e: unknown) => e)) as FfmpegAbortError;
    expect(inError).toBeInstanceOf(FfmpegAbortError);
    expect(inError.cause).toMatchObject({ message: 'upload reset' });
    expect(alive(inp.child.pid!)).toBe(false);
  });

  it('parent exits or crashes while ffmpeg runs: the child is killed', async () => {
    for (const ending of ['process.exit(0)', 'throw new Error("crash")']) {
      const marker = randomUUID();
      const script = fx.path(`parent-${marker}.mjs`);
      writeFileSync(
        script,
        `import { ffmpeg } from ${JSON.stringify(pathToFileURL(join(DIST, 'index.js')).href)};
         const proc = ffmpeg('testsrc=size=160x120:rate=25').inputFormat('lavfi').native()
           .outputOptions('-metadata', 'comment=${marker}').format('null').output('-').spawn();
         for await (const p of proc) { console.log('PID ' + proc.child.pid); setTimeout(() => { ${ending}; }, 0); await new Promise(() => {}); }`,
      );
      const parent = spawnNode(process.execPath, [script], { stdio: ['ignore', 'pipe', 'ignore'] });
      let stdout = '';
      parent.stdout.on('data', (chunk) => (stdout += chunk));
      await new Promise((resolve) => parent.once('close', resolve));
      const pid = Number(/PID (\d+)/.exec(stdout)?.[1]);
      expect(pid).toBeGreaterThan(0);
      expect(await waitFor(() => !alive(pid))).toBe(true);
      expect(pidsWith(marker)).toEqual([]);
    }
  });

  it.skipIf(isWindows)('parent killed by SIGTERM, SIGINT or SIGHUP: the child is killed and the parent still dies of the signal', async () => {
    for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
      const marker = randomUUID();
      const script = fx.path(`signalled-${marker}.mjs`);
      writeFileSync(
        script,
        `import { ffmpeg } from ${JSON.stringify(pathToFileURL(join(DIST, 'index.js')).href)};
         const proc = ffmpeg('testsrc=size=160x120:rate=25').inputFormat('lavfi').native()
           .outputOptions('-metadata', 'comment=${marker}').format('null').output('-').spawn();
         let told = false;
         for await (const p of proc) { if (!told) { told = true; console.log('PID ' + proc.child.pid); } }`,
      );
      const parent = spawnNode(process.execPath, [script], { stdio: ['ignore', 'pipe', 'ignore'] });
      const pid = await new Promise<number>((resolve) => {
        parent.stdout.on('data', (chunk) => {
          const match = /PID (\d+)/.exec(String(chunk));
          if (match) resolve(Number(match[1]));
        });
      });
      expect(alive(pid)).toBe(true);
      const closed = new Promise<NodeJS.Signals | null>((resolve) => parent.once('close', (_code, sig) => resolve(sig)));
      parent.kill(signal);
      expect(await closed).toBe(signal);
      expect(await waitFor(() => !alive(pid))).toBe(true);
      expect(pidsWith(marker)).toEqual([]);
    }
  });

  it.skipIf(isWindows)('an application with its own SIGTERM handler keeps control of shutdown', async () => {
    const marker = randomUUID();
    const script = fx.path(`graceful-${marker}.mjs`);
    writeFileSync(
      script,
      `import { ffmpeg } from ${JSON.stringify(pathToFileURL(join(DIST, 'index.js')).href)};
       const proc = ffmpeg('testsrc=size=160x120:rate=25').inputFormat('lavfi').native()
         .outputOptions('-metadata', 'comment=${marker}').format('null').output('-').spawn();
       process.on('SIGTERM', () => { console.log('ALIVE ' + (proc.child.exitCode === null && proc.child.signalCode === null)); setTimeout(() => process.exit(7), 300); });
       let told = false;
       for await (const p of proc) { if (!told) { told = true; console.log('PID ' + proc.child.pid); } }`,
    );
    const parent = spawnNode(process.execPath, [script], { stdio: ['ignore', 'pipe', 'ignore'] });
    let stdout = '';
    const pid = await new Promise<number>((resolve) => {
      parent.stdout.on('data', (chunk) => {
        stdout += chunk;
        const match = /PID (\d+)/.exec(stdout);
        if (match) resolve(Number(match[1]));
      });
    });
    const closed = new Promise<number | null>((resolve) => parent.once('close', (code) => resolve(code)));
    parent.kill('SIGTERM');
    expect(await closed).toBe(7);
    // The handler saw ffmpeg still running; it was only killed when the process exited.
    expect(stdout).toContain('ALIVE true');
    expect(await waitFor(() => !alive(pid))).toBe(true);
  });

  it.skipIf(isWindows)('never swallows a signal when another library re-raises only if it is the last listener', async () => {
    // signal-exit (used by many CLIs) works this way. A second listener that also waits for
    // "nobody else is listening" would leave the process deaf to SIGTERM.
    const marker = randomUUID();
    const script = fx.path(`polite-${marker}.mjs`);
    writeFileSync(
      script,
      `import { ffmpeg } from ${JSON.stringify(pathToFileURL(join(DIST, 'index.js')).href)};
       const polite = () => { if (process.listenerCount('SIGTERM') === 1) { process.removeListener('SIGTERM', polite); process.kill(process.pid, 'SIGTERM'); } };
       process.on('SIGTERM', polite);
       const proc = ffmpeg('testsrc=size=160x120:rate=25').inputFormat('lavfi').native()
         .outputOptions('-metadata', 'comment=${marker}').format('null').output('-').spawn();
       let told = false;
       for await (const p of proc) { if (!told) { told = true; console.log('PID ' + proc.child.pid); } }`,
    );
    const parent = spawnNode(process.execPath, [script], { stdio: ['ignore', 'pipe', 'ignore'] });
    const pid = await new Promise<number>((resolve) => {
      parent.stdout.on('data', (chunk) => {
        const match = /PID (\d+)/.exec(String(chunk));
        if (match) resolve(Number(match[1]));
      });
    });
    try {
      const closed = new Promise<NodeJS.Signals | null>((resolve) => parent.once('close', (_code, sig) => resolve(sig)));
      parent.kill('SIGTERM');
      expect(await closed).toBe('SIGTERM');
    } finally {
      // Known limit: when another listener ends the process, ffmpeg is not ours to kill.
      if (alive(pid)) process.kill(pid, 'SIGKILL');
    }
  });

  // Windows: SIGTERM from outside is TerminateProcess, so no handler or exit hook runs and the
  // registry is never exercised. Whether ffmpeg dies then is up to Windows: it passed in some CI
  // runs and in run 48386017657 the real ffmpeg.exe behind the Chocolatey shim outlived the parent
  // by over 10 s. Same limit as SIGKILL on POSIX; documented in README.
  it.skipIf(isWindows)('ESM and CommonJS copies loaded together share one registry: both children die with the parent', async () => {
    const marker = randomUUID();
    const script = fx.path(`dual-${marker}.mjs`);
    writeFileSync(
      script,
      `import { createRequire } from 'node:module';
       import * as esm from ${JSON.stringify(pathToFileURL(join(DIST, 'index.js')).href)};
       const cjs = createRequire(import.meta.url)(${JSON.stringify(join(DIST, 'index.cjs'))});
       const start = (lib) => lib.ffmpeg('testsrc=size=160x120:rate=25').inputFormat('lavfi').native()
         .outputOptions('-metadata', 'comment=${marker}').format('null').output('-').spawn();
       const [a, b] = [start(esm), start(cjs)];
       await Promise.all([a, b].map((proc) => new Promise((resolve) => proc.child.once('spawn', resolve))));
       console.log('PIDS ' + a.child.pid + ' ' + b.child.pid + ' ' + (esm.FfmpegError === cjs.FfmpegError));
       await new Promise(() => {});`,
    );
    const parent = spawnNode(process.execPath, [script], { stdio: ['ignore', 'pipe', 'inherit'] });
    const pids = await new Promise<number[]>((resolve) => {
      parent.stdout.on('data', (chunk) => {
        const match = /PIDS (\d+) (\d+)/.exec(String(chunk));
        if (match) resolve([Number(match[1]), Number(match[2])]);
      });
    });
    expect(pids.every(alive)).toBe(true);
    const closed = new Promise<NodeJS.Signals | null>((resolve) => parent.once('close', (_code, sig) => resolve(sig)));
    parent.kill('SIGTERM');
    expect(await closed).toBe('SIGTERM');
    expect(await waitFor(() => !pids.some(alive))).toBe(true);
    // Windows: the process list is a snapshot taken after the exit, so give it a moment to catch up.
    expect(await waitFor(() => pidsWith(marker).length === 0, 10_000)).toBe(true);
  });

  it('buffer inputs: the temp file is removed after success, failure and abort', async () => {
    const { readFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const leftovers = () => readdirSync(tmpdir()).filter((name) => name.startsWith('ffmpeg-fluent-') && !name.includes('test'));
    const before = leftovers();
    const bytes = readFileSync(fx.mp4);
    await ffmpeg(bytes).noVideo().format('wav').buffer();
    await expect(ffmpeg(bytes).videoCodec('nope').format('null').output('-').run()).rejects.toThrow();
    await expect(
      ffmpeg(bytes).native().format('null').output('-').run({ timeout: 150 }),
    ).rejects.toBeInstanceOf(FfmpegTimeoutError);
    expect(leftovers()).toEqual(before);
  });

  it('compat: kill() and the timeout option leave nothing running', async () => {
    const marker = randomUUID();
    const make = (options?: { timeout: number }) =>
      compat('testsrc=size=160x120:rate=25', options)
        .inputFormat('lavfi')
        .native()
        .outputOptions('-metadata', `comment=${marker}`)
        .format('null');
    const killed = make();
    const killError = await new Promise<Error>((resolve) => {
      killed.on('start', () => setTimeout(() => killed.kill(), 300)).on('error', resolve).save('-');
    });
    expect(killError.message).toBe('ffmpeg was killed with signal SIGKILL');
    expect(killed.ffmpegProc).toBeUndefined();

    const timedOut = await new Promise<Error>((resolve) => {
      make({ timeout: 0.3 }).on('error', resolve).save('-');
    });
    expect(timedOut.message).toBe('process ran into a timeout (0.3s)');
    expect(pidsWith(marker)).toEqual([]);
  });
});

describe('arguments never pass through a shell', () => {
  // Windows file names cannot contain " | \ or tab, so those cases only run on POSIX.
  const names = [
    'with space.mp4',
    `it's "quoted".mp4`,
    'semi;colon && touch PWNED-1 #.mp4',
    '$(touch PWNED-2) `touch PWNED-3`.mp4',
    'pipe | touch PWNED-4 > x.mp4',
    'ünïcödé 日本語 🎬.mp4',
    'te[s]t_ video \' _ %.mp4',
    'back\\slash and\ttab.mp4',
  ].filter((name) => !isWindows || !/["|\\\t]/.test(name));

  it.each(names)('reads and writes %j', async (name) => {
    const input = fx.path(`in ${name}`);
    const output = fx.path(`out ${name}`);
    await ffmpeg(fx.mp4).outputOptions('-c', 'copy').output(input).run();
    const result = await ffmpeg(input)
      .videoCodec('libx264')
      .outputOptions(X264)
      .size('160x120')
      .outputOptions('-metadata', `title=${name}`)
      .output(output)
      .run();
    expect(result.args).toContain(input);
    expect(result.args).toContain(output);
    const info = await ffprobe(output);
    expect(info.streams.find((s) => s.codec_type === 'video')).toMatchObject({ width: 160, height: 120 });
    expect(info.format.tags?.title).toBe(name);
    expect(readdirSync(fx.dir).filter((f) => f.startsWith('PWNED'))).toEqual([]);
    expect(readdirSync(process.cwd()).filter((f) => f.startsWith('PWNED'))).toEqual([]);
  });

  it('treats a file name with a leading dash as a file, not an option', async () => {
    const cwd = fx.dir;
    await ffmpeg(fx.mp4).outputOptions('-c', 'copy').output('-in.mp4').run({ cwd });
    expect(existsSync(fx.path('-in.mp4'))).toBe(true);
    const command = ffmpeg('-in.mp4').noVideo().output('-out put.wav');
    expect(command.args().slice(-4)).toEqual(['-i', './-in.mp4', '-vn', './-out put.wav']);
    await command.run({ cwd });
    expect((await ffprobe('-out put.wav', { cwd })).format.format_name).toBe('wav');

    // compat goes through the same guard
    await new Promise<void>((resolve, reject) => {
      compat('-in.mp4', { cwd }).noVideo().on('end', () => resolve()).on('error', reject).save('-compat.wav');
    });
    expect(existsSync(fx.path('-compat.wav'))).toBe(true);
    // "-" alone still means stdout
    expect(ffmpeg('a.mp4').format('null').output('-').args().at(-1)).toBe('-');
  });

  it.skipIf(isWindows)('quotes the display command, and never uses it to run', async () => {
    const out = fx.path("a 'b' $c.wav");
    const result = await ffmpeg(fx.wav).output(out).run();
    expect(result.command).toContain(`'${out.replace(/'/g, "'\\''")}'`);
    // The quoted string is valid POSIX shell: running it by hand gives the same file.
    execFileSync('sh', ['-c', result.command.replace(/^\S+/, 'ffmpeg')], { stdio: 'ignore', env: process.env });
    expect(existsSync(out)).toBe(true);
  });
});
