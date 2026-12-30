# Changelog

## 0.1.9

- 修复 DSH `0.4.0-rc.2` 因兼容版本声明缺失而拒绝安装或启用插件的问题。保留对原有七个版本的支持。
- 使用 `0.4.0-rc.2` 工具 SDK 构建和测试。已添加插件索引的用户可在「发现」中刷新并更新「视频转录与笔记」。

## 0.1.8

- 修复 DSH 停止工具调用后字幕获取、下载或语音转录仍可能继续运行的问题。取消排队任务不会占用转录名额。
- 停用或热重载插件时，只取消当前实例的转录任务，等子进程结束并清理临时文件后再卸载。保留旧版 Cordis 兼容处理。

## 0.1.7

- 新增对 DeepSeek Harness `0.4.0-rc.1`、`0.3.0-rc.4` 和 `0.3.0-rc.5` 的支持，保留原有四个兼容版本。已添加索引的用户可在「发现」中刷新并更新。
- 使用 `0.4.0-rc.1` 工具 SDK 构建和测试，同步更新 Cordis 和 Schemastery 的兼容范围。

## 0.1.6

- 新增 DeepSeek Harness `0.3.0-rc.2` 和 `0.3.0-rc.3` 支持，保留对 `0.2.2-rc.5` 和 `0.3.0-rc.1` 的兼容。已添加插件索引的用户可在「发现」中刷新并更新。

## 0.1.5

- 支持 DeepSeek Harness `0.3.0-rc.1`，同时兼容 `0.2.2-rc.5`。

- 音频至少 **10 分钟**且没有可用字幕时，内置 Whisper 会从中间取 **2 分钟**试转并估算整段耗时。如果估算值加 **25% 余量**后超过基础时限（默认 **15 分钟**），插件会延长本次转写的时限，默认最多给到 **2 小时**。任务结果会记录估算值、正式时限和实际耗时。
- 在 Harness 里说「请用 `dsh_watch_video_check_requirements` 检查我的电脑能不能转写长视频」，可查看媒体工具、Whisper、CUDA 和模型缓存是否就绪，以及当前可用的内存、显存和磁盘空间。
- 带时间轴的 B 站逐字稿可输出为 `transcript.md`。点击每句话前的时间戳可打开原视频，跳到对应分 P 和字幕片段。

如果正式转写仍超时，可以按章节提交，或调高 `timeoutMs`。要使用固定时限，可设定 `maxAutoTimeoutMs: 0`。详见[中文使用说明](README.zh.md#转写超时)。

在 RTX 4060 Laptop GPU 上实测一段 10 分钟课程，将起始时限设为 30 秒后，插件估算整段需 2 分 3 秒，自动延长至 2 分 33 秒，实际用 2 分 2 秒完成转写。64 项测试全部通过。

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
