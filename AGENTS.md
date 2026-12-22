> 🔴 **本仓只是工作区的一部分——公共内容在上一层 `~/Projects/`，不在这里。**
>
> **每次对话开始，先读 `~/Projects/AGENTS.md`（工作区红线）。** 其余按场景往上找：
>
> | 我正在做 | 去上层 `~/Projects/` 找 |
> |---|---|
> | commit / push / 发版 / 双推 | `infra/remotes.md` + `scripts/publish.sh` |
> | 部署 / nginx / systemd / 换服务器 | `infra/server.md`（另见 `AGENTS.md` 部署红线） |
> | 建仓 / token / SSH key / 远端地址 | `infra/remotes.md` |
> | 新建项目 / 接入新仓 / 换机器 | `AGENTS.md` §九 |
> | 拿不准某个做法是否被禁止 | `AGENTS.md` |
> | 跨产品规划 / 动到别处 | `docs/` |
> | 做插件 / 插件命名·版本·发版 | `docs/plugin-standard.md` |
> | 建新项目 / 自研项目命名·版本·发布·部署 / 新项目接入 | `docs/app-standard.md` |

# AGENTS.md · notanda-mira（录音笔）

> Mira 插件「录音笔」：本机录制（麦克风 + 系统声音）→ 本地转写（SenseVoice + 说话人分离）→ 会话智能体写纪要。
> 产品规格 [docs/PRD.md](docs/PRD.md)，使用说明 [README.md](README.md)，通用插件规则见 [plugin-standard](../docs/plugin-standard.md)。

## 布局

```text
plugin.json                 插件清单：name=notanda，版本真源；app notanda（session 范围，含 make-minutes prompt，status:true）
.mcp.json                   notanda-core 服务：node pro.mira/service/server.mjs（stdio）
package.json                版本同步 + 脚本（build:native / check / dev / dev:off / pack / smoke）
native/capture.swift        macOS 采集 helper 源码（ScreenCaptureKit 系统音频 + CoreAudio 麦克风，双轨 WAV）
scripts/build-native.mjs    编译 native/capture.swift -> pro.mira/bin/notanda-capture
pro.mira/icon.png           插件图标 256×256
pro.mira/service/           宿主无关的 Node 服务（零 npm 依赖）
  server.mjs                MCP stdio 服务：工具注册、状态推送、任务队列
  paths.mjs                 路径真源（会议目录 / 应用支持目录 / env 覆盖）
  store.mjs                 会议读写（meta.json / transcript.* / minutes.md / .trash）
  capture.mjs               启动/停止 notanda-capture 子进程、落盘状态、权限检测
  asr.mjs                   pyannote 分割 + CAM++ 声纹聚类 + SenseVoice 转写
  wav.mjs                   WAV 读写、混音、重采样辅助
  assets.mjs                运行时与模型清单（固定大小 + SHA-256）
  models.mjs                下载器（系统 curl + 系统代理/续传/重试/校验/解压）
  export.mjs                导出（Markdown / TXT / SRT / 最小 OOXML .docx，零依赖）
pro.mira/ui/app.html        面板页（自包含 HTML，内联 CSS/JS；源码真源，无构建）
pro.mira/bin/notanda-capture     已编译采集 helper（需与 capture.swift 一致）
docs/PRD.md                 需求、数据模型、非目标、技术约束、变更日志
tests/service-smoke.mjs     服务冒烟（不经过 Mira：录制 → 转写 → 改名/纪要/删除）
tests/test-pages.py         无头 Chrome 页面回归（本地 HTTP 桥接真实 MCP 服务）
tests/fixtures/zh.wav       测试音频（178 KB，取自 sherpa-onnx 示例语音）
```

## 本仓专属约束

- **数据全是普通文件**：会议在 `~/Notanda/<id>/`（`meta.json`、`audio/`、`transcript.jsonl`、`transcript.md`、`minutes.md`）；运行时与模型在 `~/Library/Application Support/Notanda/`。🚫 不把会议写进 Mira 私有存储；测试隔离用 env `NOTANDA_DIR` / `NOTANDA_APP_DIR` / `NOTANDA_EXPORT_DIR`（加 `NOTANDA_NO_REVEAL=1` 跳过访达显示）。
- **core 不依赖宿主**：`pro.mira/service/` 只 import Node 标准库，不读 Mira 路径；对外唯一接口是 MCP（`notanda-core`）。新增依赖须先经用户确认。
- **页面沙箱**：`app.html` 里禁止 `localStorage` / `alert` / 外链 / 网络请求；所有数据走 `space.service.call('notanda-core', tool, args)`；用户可见文字走 `t(zh, en)`；CSS 类名统一 `plv-` 前缀；`[hidden]` 全局强制隐藏。
- **前后端契约**：`server.mjs` 工具的入参 / 返回结构与状态推送字段（`assets` / `job` / `recording` / `permissions`）改动时，必须同步改 `app.html` 与 `tests/service-smoke.mjs`、`tests/test-pages.py`。
- **模型下载只用系统 curl**（`models.mjs`）：Node `fetch` 直连 GitHub 在本机超时；代理顺序 `NOTANDA_PROXY` → 环境变量 → `scutil --proxy`。每个文件必须校验大小与 SHA-256 才落正式路径。
- **原生采集仅 macOS**：改 `native/capture.swift` 后跑 `npm run build:native`，并确认 `pro.mira/bin/notanda-capture` 已更新；采集权限由用户在系统设置里授予（麦克风 + 屏幕录制）。
- **版本**：真源 `plugin.json` 的 `version`（同步 `package.json`）；未收到「发布 / 打包」口令不 bump、不打 tag、不 pack 上架。

## 常用命令

```sh
P=~/.mirasim/bin/mirasim-publish
$P plugin check .                          # 清单校验 + 页面打包
$P plugin dev .                            # 热挂载到本机 Mira（重启 Mira 失效）
$P plugin dev --off                        # 卸载
node scripts/build-native.mjs              # 重新编译 notanda-capture
node tests/service-smoke.mjs               # 服务冒烟（需已下载模型，或 ../.tmp 缓存）
python3 tests/test-pages.py                # 无头 Chrome 页面回归（61 项断言，需 Chrome + 已下载模型）
```
