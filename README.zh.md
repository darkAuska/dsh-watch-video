# dsh-watch-video

面向 DeepSeek Harness 的字幕优先视频转录插件。网页视频通过 `yt-dlp` 获取。找不到可用字幕时，由本机的 faster-whisper `large-v3` 转写音轨。Harness 逐段阅读逐字稿后可保存中文复习笔记。

## 本地文件

`dsh_watch_video` 每次接收一个网页 `url` 或本地 `filePath`。本地文件需提供完整路径，支持 MP4、M4V、MOV、MKV、WebM、AVI、MP3、M4A、WAV、FLAC、OGG 和 Opus。插件用 FFprobe 检查时长，从同名 SRT/VTT 文件或内嵌文字字幕读取内容，有需要时再用 FFmpeg 提取首条音轨给 Whisper。可通过 `ffmpegPath`、`ffprobePath` 配置程序路径。转写结果保存在任务目录。

## Windows x64 联网安装

按[安装和更新步骤](README.md#在-harness-中安装和更新)在 Harness 中启用插件，即可在对话中提交视频。Windows 10/11 x64 使用系统自带的 tar.exe 解压已校验的组件。网页字幕只需 yt-dlp，本地媒体和音频提取使用 FFmpeg/FFprobe；可用字幕会跳过整个语音识别环境。首次需要语音识别时，从 Python.org、PyPI 和 Hugging Face 下载独立运行环境与约 3.1 GB 的 large-v3 权重。

组件缓存位于 `%LOCALAPPDATA%\dsh-watch-video\runtime`，独立于任务目录。安装按版本隔离，校验完成后才发布到缓存。可用 status/list 查询 `preparing_dependencies` 阶段；单文件下载显示百分比，安装和解压阶段显示文字。中断或校验失败后重新提交任务即可重试，已完成的组件会复用。第一次转写需预留数 GB 空间。

显式配置的路径优先。媒体工具也会复用 PATH 中的 .exe；设置 `pythonPath` 可指定已有的转写环境。设置 `autoInstallDependencies: false` 可沿用手动模式。

## 其他平台与手动安装

需要 Node.js 20+、Python 3.10+，并确保 `yt-dlp` 与 `ffmpeg` 在 PATH 中。运行 `npm install`，再运行 `python -m pip install -r requirements.txt`。Windows 可使用 `winget install yt-dlp.yt-dlp` 和 `winget install Gyan.FFmpeg`，也可使用系统包管理器。

运行 `powershell -ExecutionPolicy Bypass -File scripts/bootstrap.ps1` 会创建或复用项目 `.venv`、输出实际使用的 Python 可执行文件，并安装 Python 依赖；bootstrap 不会下载 Whisper 模型。运行 `npm run doctor` 可检查 Node.js、Python、`yt-dlp` 和 `ffmpeg`，只输出安装提示，不会泄露环境变量或凭证；`node scripts/doctor.mjs --files-only` 可执行离线的 bootstrap/依赖文件检查。显式配置的 `pythonPath` 始终优先；未配置时，Windows 优先使用 `.venv/Scripts/python.exe`，Unix 优先使用 `.venv/bin/python`，最后回退到 `python`。

## 模型首次下载

第一次真正触发 Whisper 回退时，faster-whisper/CTranslate2 会下载 `large-v3`，需要数 GB 磁盘空间。测试与 `npm run pack:check` 不下载模型，也不访问真实站点。默认优先 CUDA；如果 CUDA 初始化失败，`scripts/transcribe.py` 会自动用 CPU + `int8` 重试同一个 `large-v3` 模型。

## 检查本机配置

在 Harness 里说「用 `dsh_watch_video_check_requirements` 检查这台电脑是否适合转写视频」，即可查看 CPU 线程数、可用内存、输出目录和模型缓存的剩余磁盘空间，还能检查 yt-dlp、FFmpeg、FFprobe、Whisper 环境和可探测的 NVIDIA 显存。Windows x64 上，尚未安装但能按需准备的组件会显示为 `auto_setup`。

检查过程只读取本机状态，使用已有工具做短探测。它分别报告字幕处理和语音转写所需的条件。CUDA 探测只检查本机转写环境能否看到设备并查询支持的计算类型。实际转写的耗时由处理视频时的试转来估算。

## 转写超时

Whisper 的基础时限默认是 **15 分钟**。没有可用字幕、音频至少 **10 分钟**且使用内置 Whisper 时，插件会截取中间 **2 分钟**试转。试转使用本机已有模型。若试转先达到自身时限，插件按这段已用时间粗估整段耗时。只有在样片产出了文字或达到了试转时限时，插件才会调整时限。

预计耗时加 **25% 余量**后如果超过基础时限，插件会为本次任务延时，自动上限 `maxAutoTimeoutMs` 默认 **2 小时**。可在任务状态查看预计耗时和正式时限，完成后工具会返回估算值、正式时限和实际转写耗时。设置 `maxAutoTimeoutMs: 0` 可以关闭估算和自动延时，使用固定的 `timeoutMs`。

若正式转写仍达到时限，插件会结束子进程、记录失败原因并清理半成品。重新提交会创建新任务。

1. **优先用已有字幕。** 本地视频可以把同名的 `.srt` 或 `.vtt` 放在视频同一目录。网页视频有可读取的字幕时也可直接用字幕。
2. **使用可用的 CUDA 显卡。** `device: cuda` 是默认设置。遇到支持回退的 CUDA 初始化错误时，转写会改用 CPU，长视频可能需要更多时间。
3. **延长时限。** 在用户的 `cordis.patch.yml` 中为 `dsh-watch-video` 增加 `timeoutMs`。Windows 桌面版默认路径为 `%USERPROFILE%\.dsh\profiles\desktop\cordis.patch.yml`。已有同名配置项时，把该字段合并到它的 `config` 下。修改后重启 Harness，再提交一次。
4. **分段提交。** 可以把本地长视频切成几个短片段，或按 B 站原有分 P 分开提交。

下面的配置把基础时限调到 30 分钟。它也会延长转写排队的等待上限。自动估算仍可按需要提高本次转写的子进程时限。

```yaml
- id: dsh-watch-video
  config:
    timeoutMs: 1800000
```

### 只有 CPU 的电脑

长视频可以使用内置的自动估算。也可以先单独提交一小段有代表性的音频，查看实际用时。素材较长时，可以按课程章节分开提交。手头有现成字幕时，可以直接走字幕流程。

需要给整段转写更长的基础时限时，可以调到 60 分钟。将下面两个字段加到现有的插件 `config` 下，重启 Harness 后重新提交视频。

```yaml
- id: dsh-watch-video
  config:
    device: cpu
    timeoutMs: 3600000
```

插件会在 CPU 上用 `int8` 运行 `large-v3`。调高时限只会给当前任务更多运行时间，实际速度取决于电脑和音频。有时限压力时，优先按章节提交，每节完成的逐字稿都可以单独使用。

## 配置

配置输出目录，并可选设置 `ytDlpPath`、`pythonPath`、`transcribeScript`、前置参数、`device`、`computeType`、`timeoutMs`（默认 15 分钟）和 `outputLimitBytes`（每个输出流默认 1 MiB）。`staleJobAfterMs` 默认 6 小时，范围为 5 分钟至 7 天，仅据明确过期的 heartbeat 恢复遗留任务；`heartbeatIntervalMs` 默认 30 秒，范围为 1 秒至 1 小时。Whisper 回退使用 host 进程内 FIFO 队列，由 `maxConcurrentTranscriptions` 控制；字幕任务不进入该队列，排队等待会使用任务超时并及时失败释放。产物保留配置 `retentionDays` 默认 30 天（1–3650），`maxTotalBytes` 默认 10 GiB（1–100 GiB）；两者都必须是安全正整数。`run()` 保持 `shell: false`；超时或输出超限时会终止整个进程树：Windows 使用受控的 `taskkill.exe /PID /T /F`，Unix 使用 detached 进程组发送 `SIGKILL`，并保留子进程回退。URL 必须是 HTTP(S)，不得含凭据或控制字符。`maxConcurrentTranscriptions` 默认 1，范围 1–4。

子进程输出以 UTF-8 字节计数，工具会持续读取两个流。超过限额时，诊断保留 `stdout` 的前部和 `stderr` 的尾部。超时、取消或输出超限都会终止整个进程树。`maxOutputBytes` 优先于旧配置名 `outputLimitBytes`。

## 产物

每个任务写入 UUID 目录，包含 `metadata.json`、`transcript.txt` 和 `preview.md`。`preview.md` 是开头摘录。存在有效时间戳时生成 `transcript.srt`，缺少时间戳时在 `metadata.json` 中记录原因。Whisper 路径还保留 `audio.wav` 和 `transcript.json`。主工具返回 `jobId` 和产物路径，正文由阅读工具分段提供。

B 站普通视频页及能解析为普通视频页的 `b23.tv` 短链，可以在正文与时间轴对齐时另存 `transcript.md`。用支持 Markdown 渲染的编辑器打开它，点击每句话前的时间，就会打开 B 站原视频页。有分 P 时链接会带上对应的 `p` 参数。同一字幕段内的句子共用这个字幕段的起始时间。正式复习笔记用普通时间标注。

产物会先在目标目录写入完整 UTF-8 临时文件，再优先使用 `rename` 替换。Unix-like 系统在目标已存在时提供预期的原子替换；Windows 可能因目标已存在而拒绝 `rename`，此时插件使用兼容性的 `copyFile` 回退，但由于 Node 未公开 Windows `ReplaceFileW` 接口，不宣称严格原子覆盖。如果替换失败，插件不会先删除原目标，并会返回原始错误。

每次新任务开始前都会执行保留策略。清理会跳过当前任务、`metadata.json` 状态为 `running` 的任务、metadata 缺失或 jobId 不匹配的目录，以及 outputDir 直接子项中的符号链接。先删除超过 `retentionDays` 的已完成/失败任务；如果剩余产物总大小超过 `maxTotalBytes`，再按任务目录修改时间从旧到新删除可清理任务，直到低于上限。清理只处理 `outputDir` 直接下的任务目录，不跟随符号链接，也不会删除 outputDir 外部目标。

## 生成中文复习笔记

在 Harness 中可以说「用 `dsh_watch_video` 处理这个视频，读完逐字稿并保存中文复习笔记，给每个重点标注对应时间」。

1. `dsh_watch_video` 返回 `jobId`。可通过 `summaryInstruction` 指定要解释的内容。
2. `dsh_watch_video_read_transcript` 从第一段读到 `totalSections`，记录每段的要点、可用时间和读取回执。某一段读取失败时，可以先继续读后面的段落。第一段就失败时，可在提交回执前调用覆盖检查获取全部段号。
3. 用 `dsh_watch_video_check_summary_coverage` 提交已收集的回执。工具返回缺失段号。按段号补读，把新回执加进去，再检查一次。如果还有读不了的段落，在对话中标明「部分总结」和缺失段号。
4. 全文通过检查后，Harness 用返回的 `coverageToken` 调用 `dsh_watch_video_save_summary`，保存 `summary.zh.md`。回执与凭证绑定当前会话和逐字稿内容。会话变化、逐字稿变化或 Harness 重启后，可以重新读取。

凭证校验保证每一段正文都已经由阅读工具返回。总结是否准确、取舍是否合理，由 Harness 的模型输出决定。已经完成的旧转录任务也可以用 `jobId` 重新阅读并保存复习笔记。

## 取消任务

从 0.1.8 起，DSH 发出停止信号时，插件会取消对应的字幕获取、下载或转录任务。停用或热重载插件时，插件会取消该实例仍在运行和排队的任务，等待清理结束。其他实例的任务和已完成的逐字稿不受影响。

也可以使用 `dsh_watch_video_cancel` 并传入运行中任务的 `jobId`。取消能力只在当前 Node 进程内有效：只能取消当前进程注册的任务，`metadata.json` 不保存进程对象。正在运行的 yt-dlp 或 Whisper 会在 Windows 上通过 `taskkill.exe /PID /T /F` 终止进程树，在 Unix 上终止 detached 进程组；等待转录槽位的任务会从 FIFO 队列移除且不占用槽位。取消工具会等待清理完成，metadata 最终记录 `status: cancelled` 和取消来源，并清除媒体、逐字稿、预览、SRT 半成品及临时文件。已完成或已失败任务不会被后续取消请求再次终止。

## 查询任务

使用 `dsh_watch_video_status` 并传入 UUID `jobId` 查询单个任务，或无参数调用 `dsh_watch_video_list`，列出当前 Node.js 进程中的运行任务和保留的终态任务。状态摘要只包含 `jobId`、`status`、`phase`、`createdAt`、`updatedAt`、`method`、`progress`、`message`、`found`，不会包含 transcript、进程句柄、PID、凭证或绝对路径。除非存在可靠的有限进度值，否则 `progress` 为 `null`。不存在或已淘汰的任务返回 `found: false` 与 `status: not_found`。

支持的阶段为 `queued`、`preparing_dependencies`、`probing_subtitles`、`downloading_audio`、`extracting_audio`、`transcribing`、`writing_artifacts`、`completed`、`failed` 和 `cancelled`。当前进程按 FIFO 保留最近 1000 个 completed、failed、cancelled 终态摘要；运行任务在清理完成前单独保留。查询只读，不会启动进程或修改任务目录。先用 status/list 找到 `jobId`，再把它传给 `dsh_watch_video_cancel`；查询不会取消或重新激活任务，取消与完成仍遵守现有终态认领逻辑。

## 版权与责任边界

你必须自行确认对内容的访问、下载、转录和保存拥有许可，并遵守网站条款、访问控制、版权、隐私及适用法律。本插件不授予转载或再分发权，不应被用于绕过登录、付费墙、DRM 或平台限制。

## 验证

`npm test`、`npm run typecheck`、`npm run pack:check` 均不下载模型、不请求真实站点。

DSH 重启后，插件会依据 `staleJobAfterMs` 扫描合法任务目录，将心跳明确过期的 `running`/`cancelling` 任务标记为 `interrupted`，写入 `stale_running_job` 原因并清理不完整产物。默认阈值为 6 小时；心跳缺失、非法或未来时间会保守跳过，不会尝试恢复跨进程的实际运行状态。

子进程输出按流分别进行有界保留：`stdout` 保留前缀，`stderr` 保留末尾；限制以 UTF-8 字节为准，同时继续 drain 两个流。超时、用户取消或输出超限会清理整个进程树，并返回有界诊断信息。`maxOutputBytes` 优先于旧配置名 `outputLimitBytes`。

使用 `npm run verify:pack` 验收干净发布包：它会在临时目录中打包、解压并动态加载 tarball，不依赖源码目录或仓库 `node_modules`，不会下载 Whisper 模型，也不会访问真实视频站点。成功和失败后都会清理临时目录。
