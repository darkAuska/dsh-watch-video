# dsh-watch-video

[中文文档](README.md) | [Full Chinese documentation](README.zh.md)

Subtitle-first video transcription for DeepSeek Harness. It uses subtitles when available, falls back to faster-whisper `large-v3`, and writes transcript, SRT, preview, and metadata artifacts. Harness can save Chinese review notes after reading the entire transcript.

## Features

- HTTP(S) video input through `yt-dlp`.
- Local video and audio through an absolute `filePath`, with same-name SRT/VTT files and embedded text subtitles preferred before Whisper.
- Subtitle-first processing with Whisper fallback.
- Bilibili transcripts with aligned timings also include `transcript.md`. Each sentence links to the start of its caption on the original video page, including the selected part.
- SRT, text, JSON, Markdown preview, and metadata artifacts. Completed review notes are saved separately to `summary.zh.md`.
- Cancellable jobs with status and list tools.
- Windows, Linux, and macOS support with process-tree cleanup.
- No external LLM calls and no original-video retention.
- Stale running jobs become `interrupted` after restart; the default `staleJobAfterMs` is 6 hours, and ambiguous heartbeats are skipped conservatively.

Child-process output is bounded independently per stream: `stdout` keeps a prefix and `stderr` keeps a tail, with limits measured in UTF-8 bytes while both streams continue draining. Timeout, cancellation, and output-limit termination clean the entire process tree and return bounded diagnostics. `maxOutputBytes` takes precedence over the legacy `outputLimitBytes` name.

## Requirements

On Windows 10/11 x64, install the plugin in Harness and submit a URL or local file. The plugin provisions yt-dlp or FFmpeg/FFprobe on demand. Only speech recognition needs the private Python runtime and the approximately 3.1 GB large-v3 model. Task status reports component preparation and per-file download progress. Verified components are cached under the current user's LocalAppData. Set `autoInstallDependencies: false` for manual provisioning or configure explicit executable paths.

For manual installation and other platforms: building from source needs Node.js 20+. Web links need `yt-dlp`, local files need `ffmpeg` and `ffprobe`, and speech recognition needs Python 3.10+ with `faster-whisper`. The first Whisper run downloads the `large-v3` model.

## Quick start

Plugin version `0.1.9` supports DeepSeek Harness **`0.4.0-rc.2`**, `0.4.0-rc.1`, `0.3.0-rc.1` through `0.3.0-rc.5`, and `0.2.2-rc.5`.

**Install from the Git index (recommended).** In **Plugins → Experimental plugins**, turn on **Custom plugin indexes**. Open **Discover → Add index source** and enter `https://raw.githubusercontent.com/darkAuska/dsh-watch-video/plugin-index/index.json`. Opening the URL in a browser only displays the index. Install and enable **Watch Video** version `0.1.9` or later in Harness, then open a chat. To update later, refresh **Discover** and select **Update**. If a newer version is listed but your installation has no Update button, uninstall your old copy and install it once from Discover. **Add plugin** also accepts the Git URL `https://github.com/darkAuska/dsh-watch-video.git` or an absolute path to a local `.tgz` package.

**Install from npm.** Once the [npm package page](https://www.npmjs.com/package/dsh-watch-video) lists a release, open **Plugins → Add plugin**, enter `dsh-watch-video`, then install and enable it. Check for updates under **Plugins → Installed → dsh-watch-video → Versions**. To switch an existing Git or `.tgz` installation to this update path, uninstall it and add the package by name once.

- **Web video.** “Use `dsh_watch_video` to transcribe this link. Read the entire transcript and save Chinese review notes with timestamps.”
- **Local media.** “Use `dsh_watch_video` to transcribe the local file `D:\Courses\lesson.mp4` and generate an SRT when timestamps are available.”

Harness returns the output paths. The default location is `video-understand/jobs/<jobId>/` under the Harness home directory.

If audio is at least 10 minutes and requires the built-in Whisper workflow, the plugin times a two-minute sample from the middle. It adds 25% to the estimate and raises the job's time limit if needed, up to `maxAutoTimeoutMs` (two hours by default). The base `timeoutMs` is 15 minutes by default. Set `maxAutoTimeoutMs: 0` to use the fixed base limit. If a job still times out, try shorter clips or set a longer base limit. The [CPU-only example](README.zh.md#只有-cpu-的电脑) shows how to set one hour.

## Tools

- `dsh_watch_video` accepts one `url` or one local `filePath`.
- `dsh_watch_video_status`
- `dsh_watch_video_list`
- `dsh_watch_video_cancel`
- `dsh_watch_video_read_transcript` reads transcript sections by number and returns a receipt for each. A failed section can be retried by its number.
- `dsh_watch_video_check_summary_coverage` identifies missing sections from the collected receipts. Retry those sections and check again to get a `coverageToken`.
- `dsh_watch_video_save_summary` saves the Chinese Markdown notes after validating full transcript coverage for the current session and transcript.
- `dsh_watch_video_check_requirements` checks local media tools, available memory and storage, CUDA detection, the default model cache, and configured transcription limits.

## Verification

```powershell
npm run verify:pack
```

This clean-package check runs entirely offline: it does not download a Whisper model or access real video sites.

A Stop signal from Harness cancels the current call, including queued transcriptions. Unloading a plugin instance cancels its remaining video jobs and waits for cleanup. Job status and cancellation are process-local. See [README.zh.md](README.zh.md) for full configuration and platform details.
