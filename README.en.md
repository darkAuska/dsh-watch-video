# dsh-watch-video

[中文文档](README.md) | [Full Chinese documentation](README.zh.md)

Subtitle-first video transcription for DeepSeek Harness. It uses subtitles when available, falls back to faster-whisper `large-v3`, and writes transcript, SRT, preview, and metadata artifacts. Harness can save Chinese review notes after reading the entire transcript.

## Features

- HTTP(S) video input through `yt-dlp`.
- Local video and audio through an absolute `filePath`, with same-name SRT/VTT files and embedded text subtitles preferred before Whisper.
- Subtitle-first processing with Whisper fallback.
- SRT, text, JSON, Markdown preview, and metadata artifacts. Completed review notes are saved separately to `summary.zh.md`.
- Cancellable jobs with status and list tools.
- Windows, Linux, and macOS support with process-tree cleanup.
- No external LLM calls and no original-video retention.
- Stale running jobs become `interrupted` after restart; the default `staleJobAfterMs` is 6 hours, and ambiguous heartbeats are skipped conservatively.

Child-process output is bounded independently per stream: `stdout` keeps a prefix and `stderr` keeps a tail, with limits measured in UTF-8 bytes while both streams continue draining. Timeout, cancellation, and output-limit termination clean the entire process tree and return bounded diagnostics. `maxOutputBytes` takes precedence over the legacy `outputLimitBytes` name.

## Requirements

On Windows 10/11 x64, install the Git URL in Harness and submit a URL or local file. The plugin provisions yt-dlp or FFmpeg/FFprobe on demand. Only speech recognition needs the private Python runtime and the approximately 3.1 GB large-v3 model. Task status reports component preparation and per-file download progress. Verified components are cached under the current user's LocalAppData. Set `autoInstallDependencies: false` for manual provisioning or configure explicit executable paths.

For manual installation and other platforms: building from source needs Node.js 20+. Web links need `yt-dlp`, local files need `ffmpeg` and `ffprobe`, and speech recognition needs Python 3.10+ with `faster-whisper`. The first Whisper run downloads the `large-v3` model.

## Quick start

In Harness, open **Plugins**, select **Add plugin**, and install from `https://github.com/darkAuska/dsh-watch-video.git` or an absolute path to a local `.tgz` package. Enable the plugin and open a chat.

- **Web video.** “Use `dsh_watch_video` to transcribe this link. Read the entire transcript and save Chinese review notes with timestamps.”
- **Local media.** “Use `dsh_watch_video` to transcribe the local file `D:\Courses\lesson.mp4` and generate an SRT when timestamps are available.”

Harness returns the output paths. The default location is `video-understand/jobs/<jobId>/` under the Harness home directory.

## Tools

- `dsh_watch_video` accepts one `url` or one local `filePath`.
- `dsh_watch_video_status`
- `dsh_watch_video_list`
- `dsh_watch_video_cancel`
- `dsh_watch_video_read_transcript` reads transcript sections by number and returns a receipt for each. A failed section can be retried by its number.
- `dsh_watch_video_check_summary_coverage` identifies missing sections from the collected receipts. Retry those sections and check again to get a `coverageToken`.
- `dsh_watch_video_save_summary` saves the Chinese Markdown notes after validating full transcript coverage for the current session and transcript.

## Verification

```powershell
npm run verify:pack
```

This clean-package check runs entirely offline: it does not download a Whisper model or access real video sites.

Job status and cancellation are process-local. See [README.zh.md](README.zh.md) for full configuration and platform details.
