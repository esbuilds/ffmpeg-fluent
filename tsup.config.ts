import { defineConfig, type Options } from 'tsup';

const shared = {
  target: 'node20',
  dts: true,
  // No sourcemaps in the published tarball (decided 2026-12-07). Stack traces point at dist/ files.
  sourcemap: false,
  splitting: false,
} satisfies Options;

/**
 * compat imports the core as './index.js'. Leave that import in place, pointing at the sibling
 * build output, instead of bundling a second copy. Both entries then share the error classes,
 * the configured binary paths and the list of running processes.
 */
const shareCore = (sibling: string): NonNullable<Options['esbuildPlugins']>[number] => ({
  name: 'share-core',
  setup(build) {
    build.onResolve({ filter: /^\.\/index\.js$/ }, () => ({ path: sibling, external: true }));
  },
});

export default defineConfig([
  { ...shared, format: ['esm', 'cjs'], entry: { index: 'src/index.ts' } },
  { ...shared, format: ['esm'], entry: { compat: 'src/compat.ts' }, esbuildPlugins: [shareCore('./index.js')] },
  {
    ...shared,
    format: ['cjs'],
    entry: { compat: 'src/compat.ts' },
    esbuildPlugins: [shareCore('./index.cjs')],
    // Old code does `const ffmpeg = require('fluent-ffmpeg')` and calls the result,
    // so the CJS build has to export the factory itself, not `{ default }`.
    esbuildOptions(options) {
      options.footer = {
        js: 'module.exports = Object.assign(module.exports.default, module.exports);',
      };
    },
  },
]);
