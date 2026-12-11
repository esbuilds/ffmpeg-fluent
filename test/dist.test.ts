import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const run = (args: string[]) => execFileSync(process.execPath, args, { cwd: root, encoding: 'utf8' }).trim();

// `npm test` builds first (pretest). These tests load the published entry points the way users do.
describe.skipIf(!existsSync(join(root, 'dist/index.cjs')))('built package', () => {
  it('loads from CommonJS, where the compat entry is the callable factory', () => {
    const out = run([
      '-e',
      `const { ffmpeg, ffprobe, FfmpegExitError } = require('ffmpeg-fluent');
       const compat = require('ffmpeg-fluent/compat');
       const cmd = compat('in.mp4').videoCodec('libx264');
       console.log([typeof ffmpeg, typeof ffprobe, typeof FfmpegExitError, typeof compat, typeof compat.ffprobe,
         typeof compat.setFfmpegPath, typeof cmd.saveToFile, compat.default === compat,
         ffmpeg('a.mp4').size('640x?').output('b.mp4').args().join(' ')].join('|'));`,
    ]);
    expect(out).toBe('function|function|function|function|function|function|function|true|-y -i a.mp4 -vf scale=640:-2 b.mp4');
  });

  it('shares one copy of the core between both entries (errors, paths), in CommonJS and ESM', () => {
    const body = `
      core.setFfmpegPath('/nonexistent/ffmpeg-from-core');
      const error = await new Promise((resolve) => compat('a.mp4').on('error', resolve).save('b.mp4'));
      core.setFfmpegPath('');
      console.log([error instanceof core.FfmpegNotFoundError, error instanceof core.FfmpegError, error.path].join('|'));`;
    const expected = 'true|true|/nonexistent/ffmpeg-from-core';
    expect(
      run(['-e', `const core = require('ffmpeg-fluent'); const compat = require('ffmpeg-fluent/compat'); (async () => {${body}})();`]),
    ).toBe(expected);
    expect(
      run(['--input-type=module', '-e', `import * as core from 'ffmpeg-fluent'; import compat from 'ffmpeg-fluent/compat';${body}`]),
    ).toBe(expected);
  });

  it('type-checks `import ffmpeg = require()` with namespace types, like @types/fluent-ffmpeg', () => {
    const tsc = join(root, 'node_modules/typescript/bin/tsc');
    const args = [tsc, '--noEmit', '--strict', '--module', 'node16', '--moduleResolution', 'node16', '--types', 'node'];
    // Throws with the compiler output if the file does not type-check.
    execFileSync(process.execPath, [...args, 'test/types/cjs-consumer.cts'], { cwd: root, encoding: 'utf8' });
  });

  it('loads from ESM and runs real ffmpeg end to end', () => {
    const out = run([
      '--input-type=module',
      '-e',
      `import { ffmpeg, ffprobe } from 'ffmpeg-fluent';
       import compat from 'ffmpeg-fluent/compat';
       const png = await ffmpeg('testsrc=size=64x48:rate=1').inputFormat('lavfi').frames(1).videoCodec('png').format('image2pipe').buffer();
       const info = await ffprobe(png);
       console.log([typeof compat, typeof compat.ffprobe, info.streams[0].width, info.streams[0].height].join('|'));`,
    ]);
    expect(out).toBe('function|function|64|48');
  });
});
