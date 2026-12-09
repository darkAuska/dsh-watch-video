# Changelog

## 0.1.4

- Provision and cache verified Windows x64 media tools and a private transcription runtime on demand.
- Report dependency preparation and per-file download progress through task status.

## 0.1.3

- Accept an absolute local video or audio path in `dsh_watch_video`.
- Read matching subtitle files or embedded text subtitles before using Whisper for local media.
- Extract local audio with FFmpeg and check the source duration with FFprobe.

## 0.1.2

- Include the compiled plugin entry in the repository for GitHub installs without build-script approval.
- Check in CI that the compiled entry matches the TypeScript source.

## 0.1.1

- Target DeepSeek Harness `0.2.2-rc.5` and its tool SDK.
- Resolve the default job output directory through the Harness home path helper.
- Build the plugin automatically when creating the installable tarball.

## 0.1.0

- Renamed the public package and GitHub repository to `dsh-watch-video`.
- Added SRT export, cancellable jobs, status/list tools, and cross-platform artifact handling.

Initial release.
