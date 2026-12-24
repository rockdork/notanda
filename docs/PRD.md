# Notanda（录音笔）for Mira · PRD

## 背景

用户从 Obsidian 的小记迁移到 Mira，希望有一款和豆包「会议纪要」同类的插件：**本机采集麦克风 + 系统音频，本地转写并区分说话人，再让会话里的智能体整理纪要**。调研结论：Mira 插件市场与连接器里只有读 Zoom / 飞书 / Granola 等云端现成记录的工具，没有「本地录音 → 转写 → 纪要」的闭环；DSH 有 `@huliux/dsh-asr-plugin`、`dsh-plugin-live-meeting` 可参考。第一版只做 Mira，结构上把宿主无关的服务核心与 Mira 适配壳分开，数据全落普通文件，方便日后迁到 DSH / Obsidian。

## 目标

1. Mira 右侧栏一个面板完成：开始/停止录音 → 本地转写 → 改说话人名 → 写纪要 → 发给智能体。
2. 麦克风 + 系统声音双轨采集（仅 mac），输出标准 WAV，任何工具都能读。
3. 转写在本机完成（sherpa-onnx：SenseVoice + pyannote 分割 + CAM++ 声纹），带时间戳和说话人标签。
4. 纪要由当前会话智能体根据 `transcript.md` 写入 `minutes.md`，面板自动刷新；也支持手写保存。
5. 数据可迁移：每场会议一个文件夹，纯文件存放；核心服务不 import Mira 任何 API，对外只有 MCP。

## 功能状态

| 能力 | 状态 | 说明 |
|---|---|---|
| 录音（双轨 / 仅系统 / 仅麦克风） | ✅ | Swift helper `notanda-capture`：ScreenCaptureKit 系统音频 + CoreAudio 麦克风，16 kHz 单声道 WAV；界面固定默认双轨（不提供来源选择），服务仍支持 `source` 参数；新录音默认命名 `YYYYMMDD录音文件`；经 `service-smoke` 实测系统声音录制并转写 |
| 录音中状态与计时 | ✅ | 状态推送 `recording`（含 `paused`、`elapsedSec`、`level`：双轨 RMS 归一化 0..1）；三屏腾讯会议风格 UI：首页「开始录音」按钮与最近录音列表（无来源选择、无标题输入）→ 录制页（标题/日期 + 圆角控制卡：蓝色点状进度线、计时、暂停/继续、红色结束钮 + 纪要/逐字稿 Tab；逐字稿页只显示「录音中」与结束后转写提示，不做实时识别）→ 详情页（返回、可改名大标题、日期/共 N 人、在访达中显示/删除；正文上方音频控制条含播放/进度/时长/倍速入口，下方为「纪要 / 时间轴」两个互斥 Tab；有纪要默认纪要，否则默认时间轴；纪要空态紧凑引导、Markdown 预览与按需编辑（空态只有生成/手写动作，阅读态右上角为文字操作，编辑态才出现取消/保存），时间轴显示进度与完整逐字稿且说话人序号跟随主题色；整页单滚动容器，数据签名静默刷新不闪烁）；`space.ui.status` 同步 |
| 暂停 / 继续 | ✅ | `pause_recording` / `resume_recording`：向采集 helper 发 SIGSTOP/SIGCONT，暂停期间不计入时长、电平归零；`service-smoke` 实测计时冻结与恢复 |
| 导入已有音频转写 | ✅ | 首页「导入音频」按钮（与「开始录音」并排）选择本机音频文件：页面分块上传并显示进度条；服务端校验格式/大小（≤2 GB）、保存原始文件 `audio/source.<ext>`、用 `afconvert` 转成 16 kHz 单声道标准 PCM WAV `audio/mixed.wav`（兼容 `WAVE_FORMAT_EXTENSIBLE` 并规范化头），默认以文件名去扩展名作标题；完成后自动进入详情，本地模型就绪则自动启动转写，否则提示先下载模型。实测 WAV 与 M4A 导入后均可完成本地转写；取消或转换失败会移入 `.trash`。 |
| 历史会议列表 | ✅ | 倒序、状态徽标、空态；每项 `⋯` 菜单（重命名 / 导出 / 删除，录音中禁删）；数据签名防重绘，无定时闪烁；窄屏紧凑布局（收紧留白与字号、缩小菜单按钮，≤350px 隐藏左侧图标） |
| 本地转写（时间戳 + 说话人） | ✅ | 任务队列 + 进度推送；输出 `transcript.jsonl` / `transcript.md`；用 `zh.wav` 实测通过 |
| 说话人改名 / 会议改名 | ✅ | 写入 `meta.json`；有逐字稿时同步刷新 `transcript.md`，无逐字稿不伪造 `transcript.jsonl` |
| 纪要编辑 / 保存 | ✅ | 空态左侧紧凑引导：已转写且有会话时显示主按钮「发给智能体生成纪要」+ 描边按钮「手动写纪要」（未转写只留手动写，未绑定隐藏智能体）；阅读态按 Markdown 预览，右上角低干扰文字操作「交给智能体 / 编辑」；编辑态才显示「取消 / 保存」（保存初始置灰，保存后提示「已保存」，取消丢弃未保存草稿并回到阅读态或空态），也支持 Cmd/Ctrl+S |
| 发给智能体生成纪要 | ✅ | 空态主按钮「发给智能体生成纪要」（未转写时显示「交给智能体转写并整理」）、阅读态文字入口「交给智能体」均调用 `space.session.send('make-minutes', selection)`；selection 带会议编号与转写状态，manifest prompt 指示智能体在未转写时先调用 notanda-core `transcribe` 再写纪要；发送后隐藏重复操作并显示等待状态，轮询 `minutesUpdatedAt` 刷新并提示 |
| 模型 / 运行时一键下载与校验 | ✅ | 系统 curl、代理探测、断点续传、重试、镜像回退、SHA-256 校验；本机实测 38 秒下完全部资产 |
| 权限检测与跳转系统设置 | ✅ | 麦克风 / 屏幕录制状态；打开系统设置对应页 |
| 在访达中显示 / 删除到 `.trash` | ✅ | 可恢复删除 |
| 导出 | ✅ | `export_meeting` 支持 `scope`：`minutes`（纪要）/ `transcript`（逐字稿）/ `all`（纪要 + 逐字稿），格式 Markdown / Word(.docx) / 纯文本，SRT 仅用于逐字稿；历史列表 `⋯` 菜单和详情页右上角导出按钮都可打开分组导出面板，缺少纪要或逐字稿时对应选项自动置灰；默认写到 `~/Downloads/Notanda/`，文件名区分 `-纪要` / `-逐字稿`，导出后访达定位 |
| 跟随宿主主题 | ✅ | 优先读宿主 CSS 变量，监听宿主主题变化；无宿主变量时用 `prefers-color-scheme` 兜底 |
| 中英双语 | ✅ | `t(zh, en)`，`zh` 前缀跟随宿主语言；中文界面已在无头 Chrome 验证 |
| 多说话人实测 / 英文与方言效果 | ⚠️ | 仅单人中文样例验证；多人聚类阈值、英文准确度未评测 |
| AEC 回声消除 | ❌ | 双轨同录时不消除系统声音回灌 |
| Windows / Linux | ❌ | 仅 macOS |

## 非目标（第一版明确不做）

- 会中实时转写字幕、实时滚动摘要（当前是录完再转写）。
- 入会机器人 / 日历自动检测开会 / 自动开始录音。
- 云端 STT 或云端同步；模型与会议数据都只在本机。
- DSH / Obsidian 适配壳（本轮只做 Mira；core 与数据格式已按可迁移设计）。
- 说话人声纹库跨会议识别固定人名、会议纪要模板自定义。
- 转录稿全文搜索、导出 PDF、批量导出。

## 入口形态

| 形态 | 清单位置 | 说明 |
|---|---|---|
| 录音笔面板 | `contributes.apps[id=notanda]`，`ui: pro.mira/ui/app.html`，`scope: session`，`surfaces: [desktop, web]`，`status: true` | 三屏：首页（「开始录音」+ 最近录音列表，每项 `⋯` 菜单含重命名/导出/删除；深色随宿主）/ 录制页（标题/日期 + 圆角控制卡：点状进度线、计时、暂停/继续/结束 + 纪要/逐字稿 Tab）/ 详情页（可改名标题、日期/人数、在访达中显示/删除；上方音频控制条在点击播放时才加载，支持播放/暂停、拖动进度、1×/1.25×/1.5×/2× 倍速，下方「纪要 / 时间轴」互斥 Tab；纪要空态/预览/按需编辑与取消保存，时间轴完整逐字稿且说话人序号使用主题强调色；单滚动条 + 签名防闪烁） |
| 服务 | `extensions["pro.mira"].services[id=notanda-core]`，`.mcp.json` 里 `node pro.mira/service/server.mjs` | 页面通过 `space.service.call('notanda-core', tool, args)` 调用，服务 idle 120 秒后由宿主回收 |

清单权限：`host:service`、`session:prompt`；`requires: { host: local, os: [darwin] }`。

## 数据模型

会议根目录 `~/Notanda/<id>/`（env `NOTANDA_DIR` 可覆盖），`id` 为 `YYYYMMDD-HHmmss`（同秒重复加 `-2`）：

```text
<id>/
├── meta.json         { id, title, createdAt, durationSec, source, tracks, status, error, speakers, transcribedAt, minutesUpdatedAt }
├── audio/
│   ├── source.<ext>  导入音频的原始文件（source=import 时存在）
│   ├── mic.wav       麦克风轨（按来源存在）
│   ├── system.wav    系统声音轨（按来源存在）
│   ├── mixed.wav     双轨混音结果（转写时生成，不进 git）
│   ├── .playback.m4a 详情试听用 32 kbps AAC 缓存（首次播放时生成）
│   └── segs/         切给 SenseVoice 的分段 WAV（转写临时产物）
├── transcript.md     人读转写稿
├── transcript.jsonl  每行 {"start":秒, "end":秒, "speaker":"S1", "text":"..."}
└── minutes.md        纪要（用户或智能体写入）
```

- `meta.status`：`recording` → `recorded` → `transcribed`（导入中为 `importing`，失败为 `failed` + `error`）；导入会议的 `source` 为 `import`，`meta.originalName` 记录原文件名。
- `meta.speakers`：`{"S1": "张三"}` 显示名映射；改名不改 `transcript.jsonl` 里的稳定标签，仅影响展示与 `transcript.md`。
- 删除：整个会议目录移到 `~/Notanda/.trash/`。
- 应用支持目录 `~/Library/Application Support/Notanda/`（env `NOTANDA_APP_DIR` 可覆盖）：`runtime/`（sherpa-onnx bin/lib）、`models/`（`model.int8.onnx`、`tokens.txt`、`pyannote/model.int8.onnx`、`campplus.onnx`）、`downloads/`（.part 与归档缓存）、`state/`（录音进程状态）。

## 服务接口（MCP `notanda-core`）

所有工具返回 `{ content: [{ type: 'text', text: '{"ok":true,"data":...}' }] }`，失败为 `{"ok":false,"error":{"code","message"}}`。服务主动推送 `meeting/state` 通知，`params.state = { assets, job, recording, permissions }`；`recording` 活动时字段为 `{ active, meetingId, pid, startedAt, elapsedSec, paused, level, tracks, source }`（`level` 取双轨 RMS 最大值，暂停时为 0；`elapsedSec` 扣除暂停时长）。

| 工具 | 入参 | 返回 / 作用 |
|---|---|---|
| `status` | — | 当前 `assets` / `job` / `recording` / `permissions` |
| `start_recording` | `{ title?, source?: both\|mic\|system }` | 创建会议目录并启动 `notanda-capture`；`title` 缺省或为空时命名为 `YYYYMMDD录音文件`，`source` 缺省 `both`；返回 `{ meetingId, title, tracks, startedAt }` |
| `pause_recording` | — | 暂停录制（SIGSTOP 采集 helper），计时冻结；暂停态下重复调用幂等 |
| `resume_recording` | — | 继续录制（SIGCONT），计时从暂停处接着走 |
| `stop_recording` | — | 结束录制并收敛音频、时长、状态；暂停中停止会先恢复再收尾 |
| `list_meetings` | — | 会议摘要列表（含 `hasTranscript` / `hasMinutes` / `status` 等） |
| `get_meeting` | `{ id }` | `{ meta, dir, transcript, transcriptMarkdown, minutes }` |
| `get_audio` | `{ id }` | 返回试听音频元信息 `{ mime, size, durationSec, chunkSize, format }`；优先复用 `audio/mixed.wav`，否则把已有单轨/双轨转成 32 kbps AAC `.playback.m4a` 缓存（失败回退原始 WAV）；录音进行中返回 `recording_active` |
| `get_audio_chunk` | `{ id, offset, length? }` | 按字节偏移分块读取试听音频，返回 `{ offset, next, done, size, base64 }`；页面拼成 Blob 交给 `<audio>` 播放 |
| `transcribe` | `{ id }` | 启动后台任务（分割 → 聚类 → 识别）；进度经 `job` 推送；已有任务在跑时返回冲突 |
| `import_audio_begin` | `{ filename, size, mime?, title? }` | 创建导入会议（`status=importing`），返回 `{ id, title, chunkSize, size }`；格式白名单与 2 GB 上限在此校验 |
| `import_audio_chunk` | `{ id, offset, base64 }` | 按顺序追加分块（`offset` 必须等于已接收字节数），返回 `{ received, size, done }` |
| `import_audio_finish` | `{ id }` | 校验上传完整，`afconvert` 转 16 kHz 单声道 PCM WAV 并规范化头，更新 `meta`；模型就绪且无其他任务时自动启动转写，返回 `{ id, meta, durationSec, started, jobId, reason? }`；转换失败会清理并移入 `.trash` |
| `cancel_import` | `{ id }` | 取消未完成的导入，会议目录移入 `.trash` |
| `update_meeting` | `{ id, title?, speakers? }` | 改标题 / 说话人显示名 |
| `save_minutes` | `{ id, markdown }` | 写 `minutes.md`，更新 `minutesUpdatedAt` |
| `delete_meeting` | `{ id }` | 移到 `.trash/` |
| `reveal_meeting` | `{ id }` | 访达中打开会议目录 |
| `export_meeting` | `{ id, format?: md\|docx\|txt\|srt, scope?: all\|minutes\|transcript }` | 按范围导出到 `NOTANDA_EXPORT_DIR`（默认 `~/Downloads/Notanda/`），返回 `{ filename, path, format, scope }`；缺纪要返回 `no_minutes`，缺逐字稿返回 `no_transcript`，纪要不能导出 SRT（`bad_format`）；`scope` 缺省 `all` |
| `prepare_models` | — | 后台下载并校验运行时与模型（约 316 MB） |
| `open_permission_settings` | `{ target: mic\|screen }` | 打开 macOS 隐私设置对应页 |

## 技术约束

- **零 npm 依赖**：`pro.mira/service/*.mjs` 只用 Node 标准库；页面是自包含单文件 HTML（内联 CSS/JS），无构建步骤、无外链资源。
- **服务与宿主解耦**：服务只认 `PLUGIN_ROOT`、`NOTANDA_DIR`、`NOTANDA_APP_DIR`、`NOTANDA_PROXY`、`NOTANDA_EXPORT_DIR`、`NOTANDA_NO_REVEAL` 这些 env；不读 Mira 路径。日后做 DSH / Obsidian 壳时复用同一服务与数据布局。
- **页面沙箱**：禁止 `localStorage` / `alert` / 外链 / 直接网络；唯一通道是 `space.service.call('notanda-core', ...)`；推送用 `space.service.onStream('notanda-core', cb)`（事件取 `evt.state || evt.params.state`），失败靠定时轮询兜底；音频导入使用页面内隐藏 `<input type="file">` + `FileReader` 分块（256 KB base64）上传；`space.ui.status(short, line)` 只在录音时输出计时。所有 `hidden` 元素依赖全局 `[hidden]{display:none !important}` 保证生效。
- **状态轮询**：首页历史每 8 秒刷新；详情每 6 秒静默拉 `get_meeting` 并比对内容签名，只有标题/转写/纪要/说话人变化才更新对应区域，未变化不重绘、不重置滚动；编辑或保存纪要期间暂停轮询；转写/纪要 DOM 按各自签名增量更新，逐字稿无入场动画；任务运行中或等待写入时每 1.5 秒拉 `status`。
- **音频参数**：16 kHz 单声道 16-bit PCM WAV；双轨录音的麦克风轨与系统轨**分别**做说话人区分（外放时串入麦克风的系统声音按双轨能量比过滤掉，系统轨一侧负责远端语音），导入/单轨走同一条链路：pyannote 分割 → `notanda-embed`（CAM++ 声纹，192 维）→ 本地层次聚类（时长加权质心余弦，相似度阈值 0.6；碎片簇并到最接近的主说话人或时间最近的主说话人）→ 每段 SenseVoice（语言 auto）。
- **模型下载**：`curl -f -L --connect-timeout 20 --speed-limit 2000 --speed-time 30`，有 `.part` 时 `-C -` 续传；每个 URL 最多试 2 次；先校验大小与 SHA-256 再原子改名；归档用 `tar -xjf` 解出目标文件并二次校验。代理优先级：`NOTANDA_PROXY` → 环境变量 → `scutil --proxy`。资产清单与固定校验值在 `assets.mjs`（sherpa-onnx v1.12.14 universal2、SenseVoice 2024-07-17 int8、pyannote segmentation 3.0、CAM++ zh-cn 16k）。
- **原生采集**：`native/capture.swift` 由 `scripts/build-native.mjs` 编译为 `pro.mira/bin/notanda-capture`；`--check` 返回麦克风授权状态与屏幕录制是否开启，`--out` + `--tracks` + `--watch-stdin` 录音，stdin 关闭即收敛文件退出。`native/embed.c` 由同一脚本编译为 `pro.mira/bin/notanda-embed`（依赖已下载运行时里的 `include/` 与 `lib/libsherpa-onnx-c-api.dylib`），从 stdin 读 `start end` 秒数、按段输出 CAM++ 声纹向量（JSON 行）；缺失或失败时 `asr.mjs` 退回 CLI 自带聚类标签。
- **模型下载代理/网络限制**：本机实测 Node `fetch` 直连 GitHub 超时，因此下载统一走系统 curl；Mira 启动服务的 env 里没有代理变量，所以必须自己解析系统代理。

## 变更日志

- **0.1.0**（2026-12-21）：首个版本；中文名「录音笔」，英文名 Notanda（曾用名 Palaver）；平台 id `notanda`、服务 `notanda-core`、会议目录 `~/Notanda/`、应用支持目录 `~/Library/Application Support/Notanda/`、采集 helper `notanda-capture`。录音（双轨/系统/麦克风）、暂停/继续与真实电平波形、本地转写与说话人区分、说话人改名、纪要编辑保存、发给智能体生成纪要、模型下载与校验、权限检测、访达显示、可恢复删除、中英双语。界面为三屏腾讯会议风格 UI（固定浅灰底白卡 + `plv-` 前缀：首页「开始录音」+ 最近录音列表 → 录制页标题日期 + 圆角控制卡点状进度线/计时/暂停结束 + 纪要/逐字稿 Tab → 详情页可改名标题 + 白底单列纪要区与音频/时间轴完整逐字稿，纪要 Markdown 预览与点击编辑，试听按钮占位）；新录音默认标题 `YYYYMMDD录音文件`；72 项无头 Chrome 页面回归（empty-models / flow / unbound）通过；端到端服务冒烟含暂停计时冻结断言与默认标题断言（本机需授予屏幕录制权限）。
  - 同日追加：首页历史每项新增 `⋯` 菜单（重命名 / 导出 / 删除并确认）；新增 `export.mjs` 与 `export_meeting`（Markdown / Word .docx / TXT / SRT，默认 `~/Downloads/Notanda/`，支持 `NOTANDA_EXPORT_DIR` 与 `NOTANDA_NO_REVEAL`）；修复列表每 8 秒重绘闪烁（列表签名 + 移除逐项入场动画）；整页 CSS 改为优先使用宿主主题变量并监听主题变化；修复改标题时对无逐字稿会议误写空 `transcript.jsonl`；页面回归扩到 90 项（新增 history 套件：主题跟随、菜单、改名、导出、删除）。
  - 同日再追加：详情页重做为「上方音频条 + 下方纪要 / 时间轴 Tab」，纪要改为清爽的空态引导 / Markdown 文档预览 / 自动增高编辑框，移除旧卡片与蓝点装饰；滚动收敛为整页单容器且细滚动条贴窗口右侧，正文限宽 860px；修复详情每 6 秒轮询重写逐字稿与纪要造成的持续闪烁（`detailSig` / `transcriptSig` / `minutesViewSig` 增量更新，移除逐字稿入场动画，编辑期间暂停轮询，保持滚动位置）；页面回归扩到 104 项（新增 Tab 互斥切换、单滚动容器、6 秒保活无重绘与滚动保持等断言）。
  - 同日再追加：历史列表窄屏适配（≤520px 收紧留白/字号/按钮，≤350px 隐藏装饰图标）；纪要操作重排为空态紧凑引导、阅读态低干扰文字入口、编辑态「取消 / 保存」按需出现，去掉重复入口与常驻置灰保存；时间轴说话人序号移除硬编码六色，改用主题强调色；回归测试更新到 109 项（新增空态无无效入口、取消恢复草稿、阅读态/编辑态按钮切换、头像跟随主题色等断言）。
  - 同日再追加：历史列表窄屏适配——≤520px 收紧页面/列表留白、字号、图标与 `⋯` 按钮，≤350px 隐藏左侧装饰图标，320px 下默认标题与完整日期时长不再截断。
  - 同日再追加：详情页试听与倍速真正接入——新增 `get_audio` / `get_audio_chunk`，按需用 `afconvert` 生成 32 kbps AAC 缓存并分块传给页面；详情打开自动预加载，播放/暂停、进度拖动、1×/1.25×/1.5×/2× 倍速与当前/总时长全部生效；离开详情/删除/关闭页面时释放对象 URL。回归测试更新到 119 项（新增音频服务转码与分块断言、自动预加载、真实播放/暂停、倍速切换、拖动进度，并让测试 Chrome 启用自动播放策略）。
  - 同日再追加：修复切换录音时时间轴串台——切换到无逐字稿的录音时旧转写 DOM 因签名空串相等未重绘，现切换会议强制重置转写签名并清空列表；`openMeeting` 增加请求序号丢弃过期响应，防止快速切换或轮询回包覆盖当前会议；回归测试扩到 123 项（新增 switch 套件：A→B→A 时间轴隔离、慢响应不覆盖新会议）。
  - 同日再追加：录制页移除误导性的「实时逐字稿」占位标签与打字动画，改为「录音中」和录音结束后自动转写提示；回归测试扩到 124 项。
  - 同日再追加：详情页时间轴空态的「开始转写」按钮从顶部工具条移到底部空态操作区，与纪要空态「手动写纪要」位置一致；有逐字稿后才显示顶部「重新转写」；回归断言同步更新（总数仍为 124 项）。
  - 同日再追加：纪要空态恢复「交给智能体」入口——未转写时显示「交给智能体转写并整理」，selection 带会议编号与转写状态，prompt 让智能体先调 notanda-core `transcribe` 再写纪要；已有逐字稿时仍显示「发给智能体生成纪要」；回归测试扩到 127 项。
  - 同日再追加：修复试听不可用——移除页面常驻的服务流订阅，页面隐藏时暂停轮询，让 `notanda-core` 服务按 `idleSec`（改为 120 秒）空闲回收，避免热更新后继续调用旧服务进程；播放被浏览器拦截时提示「音频已就绪，再点一次播放」。
  - 同日再追加：详情页页签行右侧收纳「重新转写」（小号描边胶囊，仅已有逐字稿时出现，不再单独占一行）；时间轴空态「开始转写」与纪要空态「手动写纪要」统一为同款小号描边按钮；回归断言同步更新（总数仍为 127 项）。

- **2026-12-22**：恢复插件可用（Mira 上午重启导致 `plugin dev` 挂载丢失，重新 `plugin dev .`）；新增「导入音频转写」（首页按钮 + 分块上传 + 进度条 + `afconvert` 转换 + 自动转写，WAV/M4A 实测转写通过）；导出升级为按「纪要 / 逐字稿 / 全部」分组选择，详情页新增导出按钮，缺内容时选项置灰，文件名带 `-纪要` / `-逐字稿` 后缀；`wavInfo` 兼容 `WAVE_FORMAT_EXTENSIBLE` 并在导入时规范化标准 PCM 头；页面回归扩到 146 项（新增 import 套件 18 项、导出分组断言；empty-models 16 / flow 83 / history 21 / switch 6 / unbound 2）。

- **2026-12-22（试听按需加载）**：进入详情页不再自动调用 `get_audio`，避免未点击播放就弹出 Mira 写权限授权；音频仅在点击播放时由播放入口按需加载，首次加载仍按 `get_audio` 的写工具属性请求授权。页面回归更新为 147 项（新增「进详情不加载、不请求授权，点击播放后再加载并播放」断言）。

- **2026-12-22（命名迁移）**：英文名定为 **Notanda**（曾用名 Palaver），中文名「录音笔」不变；平台 id `palaver` → `notanda`，MCP 服务 `palaver-core` → `notanda-core`，会议目录 `~/Palaver` → `~/Notanda`，应用支持与模型目录 `~/Library/Application Support/Palaver` → `.../Notanda`，导出目录 `~/Downloads/Palaver` → `~/Downloads/Notanda`，采集 helper `palaver-capture` → `notanda-capture`，项目目录 `notanda-mira`。旧目录数据与模型已原样复制到新路径并校验一致，旧目录已移入废纸篓；测试与页面调用同步改用 `NOTANDA_*` 环境变量和 `notanda-core`。另修复插件打包后 `notanda-capture` 丢失可执行位导致权限检测 `EACCES` 的问题（服务启动时自动恢复 755）。
- **0.1.1**（2026-12-22）：上架 Mira 市场前的仓库规范修正：AGENTS.md 公开仓脱敏，版本号升至 0.1.1（对应 `v0.1.1` 标签）。

- **2026-12-22（市场封面与界面细节）**：新增 Mira 市场封面 `pro.mira/cover.png`（1200×675，暖米底 + 深松绿 + 琥珀金点 + 宋体标题）并在 `plugin.json` 的 `extensions["pro.mira"].cover` 引用；界面细节统一封面视觉语言：首页顶栏改为透明底 N 字声波线性标记 + 「录音笔 / NOTANDA」副标，空态加入 N 标记与宋体标题，最近录音状态改为浅染胶囊，列表音波图标与详情/录制关键标题统一主题色与宋体；详情页音频控制条改为轻量白卡、播放按钮与进度条描边收细，顶部次级操作从黑底胶囊降为描边胶囊，说话人序号保留主题色并加柔光环；弹窗、导出面板、菜单与滚动条同步收敛圆角、留白与阴影。页面回归 147 项全部通过（`npm run check` 页面 hash `43f86645882040c5`）。
- **2026-12-22（字体回归宿主）**：移除界面内自定义宋体标题，正文与标题统一使用宿主 `--font-sans` 默认字体，不再覆盖宿主的字体体系；同步更新 README 的图标与字体说明。
- **2026-12-22（Logo 定稿与封面更新）**：图标定稿为极简三柱声波（深松绿双柱 + 琥珀金主柱，透明底线性），同步重做 1200×675 市场封面，将品牌角标与右侧主视觉中的 N 字声波全部替换为三柱声波，其余暖米底、宋体标题与卖点文案保持不变；插件页面左上角品牌标记、首页空态与录制页顶栏的旧 N 字标记也一并替换为同一套三柱声波 logo。



- **2026-12-23（长录音转写内存上限）**：90 分钟以上录音转写失败（`exit null`）——`sherpa-onnx-offline` 每多一个输入文件约多吃 60 MB 不释放，上千段一次性传入撑爆 16 GB 内存被系统杀掉。改为每批 20 段起一次进程（峰值 ≤ 2.6 GB），进度按已完成段数合并；`runTool` 记录子进程 `signal`，报错显示 `killed SIGKILL` 之类的原因而非 `exit null`。97 分钟会议实测 26 分钟转写完成。
- **2026-12-23（说话人过度分裂）**：97 分钟会议被 CLI 默认阈值（0.5）分成 371 个说话人。原因：阈值过严 + 混音里本地/远端重叠语音互相污染声纹 + 长录音聚类不稳定。改法：双轨分别做 pyannote 分割（并行，阈值 0.9 只取分段边界）；新增 `native/embed.c` → `pro.mira/bin/notanda-embed` 输出每段 CAM++ 声纹；`asr.mjs` 自己按「时长加权质心余弦 ≥ 0.6」层次聚类，碎片簇并到最接近的主说话人（或时间最近者）；麦克风轨里系统轨更响的串音段丢弃交由系统轨；每段从各自音轨切片送 SenseVoice。同一场会议重跑：4 个说话人（本地 1 + 远端 3），全程 26 分钟。
- **0.1.2**（2026-12-24）：上架 Mira 市场前的修复版本，版本号 0.1.1 → 0.1.2（`plugin.json` / `package.json` / `server.mjs`）。包含 2026-12-23 的两项修复：长录音转写分批识别（`ASR_BATCH_SIZE = 20`）与说话人声纹重聚类（`native/embed.c`、`notanda-embed`、双轨分离 + 串音过滤）。验证：97 分钟双轨会议声纹重跑 4 个说话人（S1 本地 1 人 458 段 / S2 远端 394 段 / S4 305 秒 / S3 101 秒，共 976 段、0 空行，耗时 1383 秒）；10 分钟双轨片段 2 个说话人；`node scripts/build-native.mjs` 重编译产物与仓库内 `notanda-capture` / `notanda-embed` 字节一致；`node tests/service-smoke.mjs` 通过；`python3 tests/test-pages.py` 147 项全部通过；`npm run check` 通过（1 个 UI 页面打包成功，页面 hash `f3d9650a209706b0`）。另修复打包后 `notanda-embed` 丢失可执行位导致声纹聚类静默退回 CLI 标签的问题（`asr.mjs` 首次调用前恢复 755，同 `notanda-capture`）。
- **0.1.3**（2026-12-24）：市场卡片的插件描述改为中文（此前 `plugin.json` 的 `description` 为英文，市场直接读取该字段显示）；版本号 0.1.2 → 0.1.3。
