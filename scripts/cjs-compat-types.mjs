// The CJS compat build exports the factory itself (see the footer in tsup.config.ts), but tsup
// writes its types as `export default`. Old code does `import ffmpeg = require('fluent-ffmpeg')`
// and uses `ffmpeg.FfmpegCommand`, which needs `export =`, the shape @types/fluent-ffmpeg has.
import { renameSync, writeFileSync } from 'node:fs';

renameSync('dist/compat.d.cts', 'dist/compat-impl.d.cts');
writeFileSync(
  'dist/compat.d.cts',
  "import compat = require('./compat-impl.cjs');\nexport = compat.default;\n",
);
