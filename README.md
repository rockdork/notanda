# Notanda（录音笔）for Mira

Mira 插件：**本机录制（麦克风 + 系统声音）→ 本地转写（带时间戳、区分说话人）→ 会话里的智能体写纪要**。录音、转写稿、纪要全部落在普通文件夹里，不锁在插件内部，换工具也能直接带走。

## 功能

- **录音**：三屏界面（首页 → 录制页 → 详情页）。首页点「开始录音」按钮直接开始录音，默认同时录制麦克风与电脑声音，不用选来源、不用起标题；每段录音自动命名为 `YYYYMMDD录音文件`，之后在详情页可改名。录制页显示标题 / 日期、圆角控制卡（随音量明暗的蓝色点状进度线、计时、暂停 / 继续圆钮、红色结束钮），支持暂停 / 继续、结束；系统声音靠 macOS ScreenCaptureKit 采集，不需要装虚拟声卡。
- **导入音频转写**：首页「开始录音」旁边有「导入音频」按钮，可直接选择本机已有的 WAV / M4A / MP3 / AAC / AIFF / FLAC / ALAC / MP4 / MOV 等音频（最大 2 GB，视频文件只取音轨）。导入时页面显示上传百分比，服务端用 macOS `afconvert` 转成 16 kHz 单声道 PCM WAV 并保存原始文件；默认用文件名（去掉扩展名）作标题，完成后自动打开详情，本地模型就绪时自动开始转写，模型未下载则先提示下载。
- **历史会议**：首页按时间倒序列出最近录音，只显示标题、日期时长和「录音中 / 待转写 / 已转写 / 有纪要」状态。每行右侧有 `⋯` 操作菜单：重命名、导出、删除（带确认；录音中的会议禁止删除）。列表只在内容变化时重绘，不会定时闪烁；窄屏会自动收紧左右留白、行间距、字号与 `⋯` 按钮尺寸，≤350px 时隐藏左侧装饰图标，保证标题、日期时长、状态和菜单都不被挤掉。点进去是详情页：顶部可改标题、在访达中显示、删除，并显示日期与「共 N 人」；正文上方是一条音频控制条：点击播放时才加载录音（进入详情不会请求播放授权），支持播放 / 暂停、拖动进度、显示当前 / 总时长，以及 1× / 1.25× / 1.5× / 2× 倍速切换；音频由服务端按需转成 32 kbps AAC（`.playback.m4a`）后分块传给页面，插件页无网络也能直接播放。下方是「纪要 / 时间轴」两个互斥切换的 Tab；已有逐字稿时页签行最右侧出现小号描边的「重新转写」按钮。重开会话时有纪要默认停在「纪要」，否则停在「时间轴」。纪要空态只在左侧给出一组紧凑引导「发给智能体生成纪要 / 手动写纪要」（后者与时间轴空态的「开始转写」为同款描边按钮）（未转写时只保留手动写）；有内容时默认按 Markdown 预览，右上角是低干扰的文字操作「交给智能体 / 编辑」，点内容或「编辑」进入编辑，此时才出现「取消 / 保存」，阅读态不再常驻保存按钮；时间轴显示转写进度与完整逐字稿，说话人序号圆点统一跟随宿主主题主色。详情页只有整页一个滚动条（细条、贴窗口右侧），每 6 秒静默比对数据签名，无变化不重绘、不重置滚动、不重放动画。
- **本地转写**：SenseVoice（中英日韩粤，int8 量化）+ pyannote 说话人分割 + CAM++ 声纹聚类。自动给每段标上时间戳和「发言人 1 / 2 …」，多说话人自动区分；点说话人标签可以改名，改名后转写稿 Markdown 同步更新。
- **纪要**：详情页的「纪要」空态点「发给智能体生成纪要」（尚未转写时显示「交给智能体转写并整理」，智能体会先调本地转写再写纪要；已有纪要时点右上角「交给智能体」），把会议编号、目录、标题、时长、转写状态、`transcript.md` 和 `minutes.md` 路径发给当前会话的智能体；智能体写完后自动刷新显示并提示「纪要已更新」。也可以点「手动写纪要」或「编辑」进入编辑，编辑态右上角提供「取消 / 保存」（也支持 Cmd/Ctrl+S）；取消会丢弃未保存草稿，保存后回到 Markdown 预览。
- **导出**：历史列表的 `⋯` 菜单或详情页右上角的导出按钮都能打开导出面板，按内容分组选择：**纪要**（Markdown / Word .docx / 纯文本）、**逐字稿**（Markdown / 纯文本 / SRT 字幕）、**全部**（Markdown，纪要 + 逐字稿）。没有纪要或逐字稿时对应选项会自动置灰，避免导出空文件；文件写到 `~/Downloads/Notanda/`，文件名带 `-纪要` / `-逐字稿` 后缀区分，导出后自动在访达中显示。
- **主题**：颜色从宿主 `--background / --card / --foreground / --border / --primary / --muted-foreground` 读取，浅色 / 深色随 Mira 主题切换。
- **文件可见**：每场会议一个文件夹，「在访达中显示」一键打开；删除会移到 `~/Notanda/.trash/`，可找回。
- **模型下载**：首次使用在面板里一键下载本地运行时和模型（共约 316 MB，逐文件校验 SHA-256）。走系统 curl 与系统代理，GitHub 直连失败自动走 `gh-proxy.com` 镜像，Hugging Face 优先 `hf-mirror.com`；支持断点续传。

## 安装

需要 Mira 已开启插件功能（Settings › Plugins 里有 Mira plugins 分页），仅支持 macOS。

### 本地试用（开发挂载）

```sh
mirasim-publish plugin check .   # 清单校验 + 页面打包
mirasim-publish plugin dev .     # 热挂载到本机 Mira（重启 Mira 后需重新执行）
mirasim-publish plugin dev --off # 卸载
```

挂载后在会话右侧栏打开「录音笔」页面。

### 打包后安装

```sh
mirasim-publish plugin pack .    # 产出 dist-plugin/
# 然后在 Mira：Settings › Plugins › Mira plugins › Add your own › 从本地文件夹选择 dist-plugin
```

## 权限

| 权限 | 用途 |
|---|---|
| `host:service` | 让页面通过 `space.service.call` 调用本插件自己的 MCP 服务 `notanda-core`（唯一的数据通道） |
| `session:prompt` | 点「发给智能体生成纪要 / 交给智能体」时向当前会话发送固定 prompt 和会议路径 |

首次录音时 macOS 会要求两项系统权限：**麦克风**和**屏幕录制**（系统音频采集用）。缺少权限时页面会弹窗说明，并可一键打开对应的系统设置页（`mic` / `screen`）。

服务端只用 Node 标准库，没有 npm 依赖；转写和说话人分离全部在本机完成，除下载模型外不联网。

## 怎么用

1. 打开 Mira 会话右侧栏的「录音笔」。右上角状态标签显示「本地模型就绪」；若是「模型未下载」，点页面上的下载提示，等进度条走完（约 316 MB，视网速几分钟）。
2. 首页点「开始录音」直接开始录音：默认同时录麦克风和电脑声音，自动命名为 `YYYYMMDD录音文件`。已有录音文件时点旁边的「导入音频」，选文件后会自动转换并进入详情开始转写。
3. 录制页可以暂停 / 继续，结束后点红色「结束」按钮。
4. 结束后自动进入详情页，默认停在「时间轴」；右上角点「开始转写」，进度会依次显示「区分说话人 / 识别文字 / 整理稿子」。需要处理纪要时切到「纪要」Tab，空态可点「手动写纪要」或「发给智能体生成纪要」。转写期间可以返回首页，其他录音照常使用。
5. 转写完成后：直接在「时间轴」检查转写稿，点说话人名字改成真实姓名（只改显示，不重新分段）；标题直接点顶部大字修改。
6. 在「纪要」区点「发给智能体生成纪要」（已有纪要时点「交给智能体」）——当前会话的智能体会读取 `transcript.md`，把纪要写进 `minutes.md`，页面自动刷新。也可以手动写：编辑态点「保存」即可。
7. 需要归档或迁移时，直接拿 `~/Notanda/` 里的文件夹走（纯文本 + WAV）。

## 数据在哪

```text
~/Notanda/
├── <YYYYMMDD-HHmmss>/
│   ├── meta.json          标题、时间、时长、来源、状态、说话人名字
│   ├── audio/             mic.wav / system.wav / mixed.wav / segs/；导入的录音另存 source.<原扩展名>
│   ├── transcript.jsonl   每行 {start, end, speaker, text}
│   ├── transcript.md      人读转写稿（带时间戳和说话人）
│   └── minutes.md         纪要（用户或智能体写入）
└── .trash/                删除的会议移到这里，可手动找回

~/Library/Application Support/Notanda/
├── runtime/               sherpa-onnx 运行时（bin / lib）
├── models/                SenseVoice / pyannote / CAM++
├── downloads/             下载缓存（.part 断点文件与归档）
└── state/                 录音进程状态（崩溃恢复用）
```

测试隔离可用环境变量 `NOTANDA_DIR` 和 `NOTANDA_APP_DIR` 覆盖上述两个目录，`NOTANDA_EXPORT_DIR` 覆盖导出目录（测试里再加 `NOTANDA_NO_REVEAL=1` 跳过访达显示）；下载代理可用 `NOTANDA_PROXY` 指定，未设置时依次读环境变量和 `scutil --proxy`。

## 开发与测试

```sh
node scripts/build-native.mjs          # 重新编译 native/capture.swift -> pro.mira/bin/notanda-capture
node tests/service-smoke.mjs           # 服务冒烟：真实录系统声音 → 暂停/继续（校验计时冻结与电平）→ 转写 → 改名/纪要/删除
python3 tests/test-pages.py            # 无头 Chrome 页面回归：146 项断言（含导入 m4a/wav 与分项导出），桥接真实 MCP 服务
```

- `tests/service-smoke.mjs` 会优先复用 `~/Library/Application Support/Notanda/` 里已下载的运行时与模型；也可以 `--play <wav>` 指定要播放的测试语音（默认 `tests/fixtures/zh.wav`）。
- `tests/test-pages.py` 需要本机已安装 Google Chrome；临时数据全部写在仓根 `.tmp/` 下。未下载模型时显示「模型未下载」的用例仍然会跑，依赖模型的转写用例会自动跳过。
- 服务通过 stdio 讲 MCP JSON-RPC，工具列表见 `docs/PRD.md`。

## 已知限制

- 仅 macOS（采集用 ScreenCaptureKit + CoreAudio，运行时是 darwin universal2）；Windows / Linux 未做。
- 导入格式依赖 macOS 自带的 `afconvert`：WAV / M4A / MP3 / AAC / AIFF / CAF / FLAC / ALAC / MP4 / MOV 等；OGG / Opus / WebM 未支持。导入会把音频转成 16 kHz 单声道 WAV，同时在会议目录保留一份原始文件，因此大文件会占用两份空间。
- 同时录麦克风和系统声音时不做回声消除：外放开会时系统声音会被麦克风再收一遍，可能重复一段文字；建议戴耳机。
- 同一天录多段时默认标题都是 `YYYYMMDD录音文件`，需要区分请到详情页改标题。
- 说话人分离用聚类阈值区分「谁在说」，样本少时可能把同一人分成两个、或把多人并成一个；改名可以修正显示，但不会重新分段。
- 转写只用一段真实中文单人语音（`tests/fixtures/zh.wav`）和本机系统音频录制作过端到端验证；多人会议的实际准确度、英文/方言效果未系统评测。
- 模型下载依赖本机能访问 `hf-mirror.com` / `gh-proxy.com` / GitHub / Hugging Face 中至少一条路径；全部不可达时下载会失败并在面板报错，重试会断点续传。
- 纪要质量取决于当前会话智能体与模型，插件本身只负责发 prompt 和读写 `minutes.md`。

## 许可

MIT（见 [LICENSE](LICENSE)）。语音模型与 sherpa-onnx 运行时由各自上游项目提供（SenseVoice / pyannote / CAM++ / sherpa-onnx），本仓库只写下载清单与校验值，不打包分发模型文件。