#!/usr/bin/env bash
# Packs the package, installs the tarball into a fresh temp project, and runs one real
# transcode through the ESM entry, the CJS entry and the compat entry. Runs on Linux, macOS
# and Windows (Git Bash).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

# Pack into the temp dir so no tarball is left in the repo.
cd "$ROOT"
TGZ_NAME="$(npm pack --pack-destination "$WORK" --silent | tail -n 1)"
TGZ="$WORK/$TGZ_NAME"
echo "packed: $TGZ_NAME ($(wc -c < "$TGZ") bytes)"

CONSUMER="$WORK/consumer"
mkdir -p "$CONSUMER"
cd "$CONSUMER"
echo '{"name":"consumer","version":"1.0.0","private":true}' > package.json

# On Windows Git Bash, npm needs a native path, not /d/a/...
INSTALL_PATH="$TGZ"
if command -v cygpath >/dev/null 2>&1; then INSTALL_PATH="$(cygpath -m "$TGZ")"; fi
npm install --no-audit --no-fund "$INSTALL_PATH" >/dev/null

OUT="$CONSUMER/out.webm"

cat > esm.mjs <<'EOF'
import { ffmpeg, ffprobe } from 'ffmpeg-fluent';
const out = process.argv[2];
let last = 0;
for await (const p of ffmpeg('testsrc=duration=1:size=64x48:rate=10').inputFormat('lavfi').output(out).progress()) {
  last = p.percent ?? last;
}
const info = await ffprobe(out);
if (!info.streams.some((s) => s.codec_type === 'video')) throw new Error('no video stream in output');
console.log('esm ok, duration', info.format.duration);
EOF

cat > cjs.cjs <<'EOF'
const { ffmpeg } = require('ffmpeg-fluent');
const out = process.argv[2].replace('.webm', '-cjs.webm');
ffmpeg('testsrc=duration=1:size=64x48:rate=10').inputFormat('lavfi').output(out).run()
  .then(() => console.log('cjs ok'))
  .catch((err) => { console.error(err); process.exit(1); });
EOF

cat > compat.mjs <<'EOF'
import ffmpeg from 'ffmpeg-fluent/compat';
const out = process.argv[2].replace('.webm', '-compat.mp4');
await new Promise((resolve, reject) => {
  ffmpeg('testsrc=duration=1:size=64x48:rate=10')
    .inputFormat('lavfi')
    .videoCodec('libx264')
    .outputOptions('-pix_fmt', 'yuv420p')
    .on('error', reject)
    .on('end', resolve)
    .save(out);
});
console.log('compat ok');
EOF

node esm.mjs "$OUT"
node cjs.cjs "$OUT"
node compat.mjs "$OUT"
