# Security

## Reporting

Please report vulnerabilities privately through GitHub's "Report a vulnerability" button on the Security tab of this repository. Don't open a public issue. You'll get an answer within a week.

## In scope

Bugs in this package, for example: an argument that reaches ffmpeg as something other than what the caller passed, a path where a shell gets involved, the package deleting or overwriting a file the caller didn't name, an ffmpeg process left running in a case the README says is covered, or unbounded memory use from ffmpeg's output.

## Out of scope

- Vulnerabilities in ffmpeg or ffprobe themselves. Report those to the FFmpeg project.
- What ffmpeg does with a hostile input file or with options you pass. See "Untrusted input" in the README for how to limit that.

## Supported versions

The latest minor release gets fixes.
