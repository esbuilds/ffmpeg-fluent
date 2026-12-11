// Type-checked by dist.test.ts against the built package. Shapes taken from real fluent-ffmpeg
// users (compactd, HaikuTeam/animator, midrender/revideo, n8n-nodes-mediafx): `import x = require()`
// with namespace types and statics.
import ffmpeg = require('ffmpeg-fluent/compat');

ffmpeg.setFfmpegPath('/usr/bin/ffmpeg');
export const make = (): ffmpeg.FfmpegCommand => ffmpeg();
export const cmd: ffmpeg.FfmpegCommand = ffmpeg('in.mp4', {}).videoCodec('libx264');
export const opts: ffmpeg.FfmpegCommandOptions = { timeout: 30 };
ffmpeg.ffprobe('in.mp4', (_err, data: ffmpeg.FfprobeData) => data.streams.length);
