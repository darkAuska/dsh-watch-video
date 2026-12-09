# dsh-watch-video

[English](README.en.md) | [完整中文文档](README.zh.md)

面向 DeepSeek Harness 的字幕优先视频转录插件。优先读取字幕，字幕不可用时使用 faster-whisper `large-v3`。插件生成逐字稿和 SRT，Harness 可在读完逐字稿后保存中文复习笔记。

## 核心能力

- 支持网页视频链接，也支持电脑上已有的视频和音频文件。
- 优先使用字幕。没有可读字幕时，提取音频并用 Whisper 转录。
- 输出逐字稿 `transcript.txt` 和开头预览 `preview.md`。有时间戳时生成 `transcript.srt`。Harness 逐段读完后可保存 `summary.zh.md`。
- 支持任务取消、状态查询、任务列表和转录并发限制。
- 支持 Windows、Linux、macOS；任务超时会清理整个进程树。
- 只保留转录所需音频与派生产物，不保留原视频。
- DSH 重启后会按 `staleJobAfterMs` 将过期的 running 任务恢复为 `interrupted`，并清理不完整产物。默认阈值为 6 小时，异常心跳会保守跳过。

子进程输出按流独立进行有界保留：`stdout` 保留前缀，`stderr` 保留末尾；限制按 UTF-8 字节计算，并持续 drain 两个流。超时、取消或输出超限会终止整个进程树，并返回有限的诊断信息。`maxOutputBytes` 优先于旧配置名 `outputLimitBytes`。

## 安装与首次使用

此 fork 的 `0.1.4` 适配 DeepSeek Harness `0.2.2-rc.5`。在 Harness 的「添加插件」窗口中粘贴下面的地址并点击安装。

```text
https://github.com/darkAuska/dsh-watch-video.git
```

该窗口也接受本地 `dsh-watch-video-0.1.4.tgz` 的绝对路径。Windows x64（Windows 10/11，系统自带 tar.exe）可直接在 Harness 对话里发送「请用 dsh_watch_video 处理这个视频链接，读完整份逐字稿并总结重点」。插件配置已提供默认输出目录。

首次处理网页链接时，插件按需获取 yt-dlp。处理本地媒体或提取音轨时按需获取 FFmpeg/FFprobe。有可读字幕就直接生成逐字稿；需要语音识别时才下载独立 Python、转写依赖和约 3.1 GB 的 large-v3 模型。下载期间可在 Harness 里要求「列出视频任务」，查看当前文件和百分比。下载完成后会复用当前用户的缓存。

显式配置的工具路径优先。Linux、macOS、Windows 其他架构或关闭自动安装时，请自行准备下述依赖。详见 [完整中文文档](README.zh.md)。

从源码生成安装包时，在仓库目录依次运行 `npm ci`、`npm run build` 和 `npm pack`。修改 TypeScript 源码后，重新构建并提交 `dist/index.js`，使通过 GitHub 安装的版本也能获得改动。

从源码构建需要 Node.js 20+，语音转写需要 Python 3.10+。可以在项目目录运行这几条命令。

```powershell
npm install
python -m pip install -r requirements.txt
powershell -ExecutionPolicy Bypass -File scripts/bootstrap.ps1
npm run doctor
```

首次真正使用 Whisper fallback 时，faster-whisper 会下载 `large-v3` 模型，需要数 GB 磁盘空间。测试和打包检查不会下载模型或访问真实站点。

## 处理本地视频

复制视频的完整路径，在 Harness 对话里发送这句话。

> 请用 `dsh_watch_video` 处理本地文件 `D:\网课\第二讲.mp4`，生成带时间戳的逐字稿。

Windows「复制文件地址」生成的双引号可以保留。插件先读取同目录的同名 `.srt` 或 `.vtt`，再尝试内嵌文字字幕，最后用 Whisper 转写音轨。网页视频填写 `url`，本地文件填写 `filePath`，每次提交一个来源。

## DSH 工具

- `dsh_watch_video`：提交视频转录任务。
- `dsh_watch_video_status`：查询单个任务状态。
- `dsh_watch_video_list`：列出当前进程中的任务。
- `dsh_watch_video_cancel`：取消运行中的任务。
- `dsh_watch_video_read_transcript` 按段号读取逐字稿。每段成功返回后都有一份读取回执。
- `dsh_watch_video_check_summary_coverage` 用回执检查缺段。补读后再次检查，通过时返回保存凭证。
- `dsh_watch_video_save_summary` 校验全文读取凭证并保存中文复习笔记。

任务查询和取消是当前 Node 进程内能力；DSH 重启后，旧 `jobId` 不再可查询。

## 安全边界

网页地址采用 HTTP(S)，且不得含凭证和控制字符。本地输入采用媒体文件的完整路径。外部进程使用参数数组和 `shell: false`。请确认你对内容拥有访问、下载、转录和保存权限。

## 验证

```powershell
npm test
npm run typecheck
npm run pack:check
npm run verify:pack
node scripts/doctor.mjs --files-only
```

完整配置、产物协议、取消语义和平台边界见 [README.zh.md](README.zh.md)。
