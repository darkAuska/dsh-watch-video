# dsh-watch-video

[English](README.en.md) | [完整中文文档](README.zh.md)

在 DeepSeek Harness 里把网课、讲座和视频变成逐字稿、带时间戳的字幕和中文复习笔记。可以提交网页视频链接，也可以提交电脑上的视频或音频文件。

## 功能

- **转录网页和本地媒体。** 支持 HTTP(S) 视频链接、本地 MP4、MKV、MOV、WebM，以及 MP3、WAV 等音频文件。每次处理一个来源。
- **优先使用现有字幕。** 网页链接通过 `yt-dlp` 获取字幕。本地媒体优先读取同目录的同名 `.srt` 或 `.vtt`，其次读取内嵌文字字幕。分片边界重复的字幕条目会按时间与正文去重。
- **点击 B 站全文的时间戳回看。** 有时间轴时，逐字稿 Markdown 版为字幕里的每句话加上时间链接，打开原视频页并定位到对应分 P 和字幕段。
- **本机语音转写。** 找不到可用字幕时，提取音轨并使用 faster-whisper `large-v3` 转写。
- **中文复习笔记。** Harness 逐段读取全文，检查覆盖范围，按段号补读遗漏或失败的段落，再保存正式总结。
- **查看和取消任务。** 可以列出任务、查询状态和依赖下载进度。收到 DSH 的停止信号后，插件会取消本次任务，清理临时文件并释放转录名额。

## 在 Harness 中安装和更新

插件 `0.1.9` 支持 DeepSeek Harness **`0.4.0-rc.2`**、`0.4.0-rc.1`、`0.3.0-rc.1` 至 `0.3.0-rc.5` 和 `0.2.2-rc.5`。

### 用 Git 索引安装（推荐）

请把下面的索引地址粘贴到 Harness 的「添加索引源」里。在浏览器里打开它只会显示插件清单。

1. 在 **插件 → 实验性插件** 启用 **自定义插件索引**。
2. 打开 **发现 → 添加索引源**，粘贴下面的地址。
3. 找到 **视频转录与笔记**，确认版本为 `0.1.9` 或更新版本，点击 **安装** 并启用。以后在 **发现** 刷新，看到 **更新** 就可以直接点。生成中文笔记需要 Harness 连接可用模型。

```text
https://raw.githubusercontent.com/darkAuska/dsh-watch-video/plugin-index/index.json
```

已有旧版时，先添加索引。若有新版本却没有可点击的 **更新** 按钮，例如原来从本地 `.tgz` 安装，请在 **已安装** 卸载旧插件，再从 **发现** 安装一次。

如果刷新后仍只看到 `0.1.8` 或更早版本，可以在 **插件 → 添加插件 → 安装第三方插件** 的「包名或地址」里粘贴仓库地址 `https://github.com/darkAuska/dsh-watch-video.git`，或输入本地新版 `.tgz` 文件的完整路径。

### 用包名安装

[npm 包页面](https://www.npmjs.com/package/dsh-watch-video)显示已发布版本后，在 Harness 的 **插件 → 添加插件** 输入 `dsh-watch-video`，点击 **安装** 并启用。以后打开 **插件 → 已安装 → dsh-watch-video → 版本**，检查并安装更新。以前通过 Git 或 `.tgz` 安装的用户，如需改用这个更新入口，请卸载旧副本，再用包名安装一次。

### 运行环境

Windows 10/11 x64 会按需准备媒体工具。首次自动准备语音转写环境时，会获取独立 Python 和约 3.1 GB 的模型权重，之后复用缓存。Linux、macOS 和其他 Windows 架构可按[手动安装说明](README.zh.md#其他平台与手动安装)准备依赖。

## 在 Harness 对话里怎么用

### 网页视频

可以用这条公开 TED 视频试跑。把下面两行一起发给 Harness。

```text
请用 dsh_watch_video 处理下面的视频。读完逐字稿，保存中文复习笔记，给重点标注时间，并返回逐字稿、字幕和笔记的路径。
https://www.ted.com/talks/derek_sivers_how_to_start_a_movement
```

YouTube、哔哩哔哩等站点的视频链接可用同样方式提交，能否处理取决于 `yt-dlp` 能否获取对应视频的字幕或音频。

### 本地视频或音频

用 Windows 的「复制文件地址」获取完整路径，再替换下面的例子。复制出来的双引号可以保留。

```text
请用 dsh_watch_video 处理本地文件 "D:\网课\第二讲.mp4"。读完整份逐字稿，把本章概念和例题整理成中文复习笔记，有时间戳的重点请标出时间。
```

如果只需要转录，可以说「生成逐字稿和可用的 SRT 字幕」。网页链接对应工具参数 `url`，本地文件对应 `filePath`。

### 继续生成或补读笔记

已有逐字稿时，可以把工具返回的 `jobId` 发给 Harness，并让它检查全文覆盖情况、补读缺失段落，再保存笔记。每段成功读取后会返回回执，检查通过才能写入正式笔记。遇到始终读不到的段落，工具会提示 Harness 标明「部分总结」和缺失段号。详见[全文阅读与补读流程](README.zh.md#生成中文复习笔记)。

## 产物在哪里

工具会返回文件路径。默认目录是 Harness 数据目录下的 `video-understand/jobs/<jobId>/`。

| 文件 | 用途 |
| --- | --- |
| `transcript.txt` | 完整逐字稿，保留转录语言 |
| `transcript.md` | 有时间轴的 B 站视频全文，点击句首时间可打开原视频对应位置 |
| `transcript.srt` | 有有效时间戳时生成的字幕文件，用于播放和定位 |
| `preview.md` | 逐字稿开头的摘录 |
| `summary.zh.md` | 通过全文覆盖检查后保存的中文复习笔记 |
| `metadata.json` | 任务状态、来源和转录方式 |
| `audio.wav`、`transcript.json` | Whisper 路径产生的音轨和结构化转写结果 |

默认保留期限为 30 天，总容量阈值为 10 GiB。可以把要长期保留的笔记复制到自己的学习目录。详见[保留策略](README.zh.md#产物)。

## 查看任务

在 Harness 里说「列出视频任务」即可查看阶段和可用进度。也可以使用下列工具。

| 工具 | 用途 |
| --- | --- |
| `dsh_watch_video` | 转录一个网页链接或本地媒体文件 |
| `dsh_watch_video_status` | 用 `jobId` 查看单个任务状态 |
| `dsh_watch_video_list` | 列出当前进程的任务 |
| `dsh_watch_video_cancel` | 用 `jobId` 取消运行中的任务 |
| `dsh_watch_video_read_transcript` | 按段号读取逐字稿，取得读取回执 |
| `dsh_watch_video_check_summary_coverage` | 检查已读范围，返回缺失段号 |
| `dsh_watch_video_save_summary` | 校验全文覆盖凭证并保存中文复习笔记 |
| `dsh_watch_video_check_requirements` | 检查本机工具、内存、磁盘、CUDA 和模型缓存 |

状态查询和取消针对当前 Harness 进程。对磁盘上仍保留的已完成任务，可以用 `jobId` 重新阅读逐字稿。请确认你对所处理内容拥有访问、下载、转录和保存权限。

### 长视频估算与超时

可以先在 Harness 里说「检查我的电脑能不能转写长视频」。插件会报告本机依赖与模型缓存是否就绪。详见[检查本机配置](README.zh.md#检查本机配置)。

没有可用字幕且音频至少 **10 分钟**时，内置 Whisper 会自动从中间取 **2 分钟**试转，再估算整段耗时。算上 25% 余量后若超过基础时限（默认 **15 分钟**），插件会延长本次任务的时限，默认最多延长至 **2 小时**。可在任务状态里查看当前时限，完成后也会返回估算和实际耗时。

超过调整后的时限，任务会清理半成品并提示重试方法。只有 CPU 时，可以按章节提交，或通过 `timeoutMs` 给整段转写更多时间。详见[仅使用 CPU 的配置示例](README.zh.md#只有-cpu-的电脑)。

## 从源码构建和验证

使用 Node.js 20 或更高版本。在仓库根目录执行以下命令，最后一步会生成可在 Harness 安装的 `.tgz`。

```powershell
npm ci
npm test
npm run typecheck
npm run verify:pack
npm pack
```

`npm test` 会构建插件并执行测试。修改 TypeScript 后，应提交重新生成的 `dist/` 文件，供 GitHub 安装使用。更多依赖、配置和故障排查说明见[完整中文文档](README.zh.md)。

## 发布新版本

用 `npm version patch --no-git-tag-version` 更新 `package.json` 和 `package-lock.json`，例如从 `0.1.8` 升到 `0.1.9`。将版本文件和构建产物提交并推送到 `main`。CI 通过后会更新 Git 索引，并通过 npm Trusted Publishing 发布尚未发布的版本。预发布版本使用 npm 的 `next` 标签。同版本号的后续提交可在下一个版本中一起发布。

首次发布由 npm 包所有者完成一次。打开 GitHub Actions 中最新一次 `main` 的 CI，从 **Artifacts** 下载 `dsh-watch-video-npm` 并解压。在 `.tgz` 所在目录用自己的 npm 账号执行以下命令，并按提示完成双重验证。版本号以下载的文件名为准。

```powershell
npm login
npm publish ./dsh-watch-video-0.1.9.tgz --access public
```

发布完成后，到 npm 包的 **Settings → Trusted publishing** 添加 **GitHub Actions**，填写 `darkAuska`、`dsh-watch-video`、`ci.yml`，Environment 留空，允许 `npm publish`。配置后第一次自动发布需在两天内成功，后续版本由 CI 发布。[npm Trusted Publishing 文档](https://docs.npmjs.com/trusted-publishers/)
