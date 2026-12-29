# Jin

[English](README.md)

**先审意图，再看 diff。**

你的 Coding Agent 刚交给你一份 800 行的 diff，外加一段信心满满的总结。总结里没提它顺手改的两个任务外文件、悄悄跳过的那部分、替你拍的那个板。你还是合并了——因为逐行读完比自己写还慢。

Jin 是一个面向架构的桌面 Coding Agent，就是为了让这一刻不再发生。别的 Agent 回答的是"能不能把活干完"，Jin 回答的是"能不能放心让它动生产代码"。在写下任何一行代码之前，Jin 先提出架构变更：动哪些模块和符号、影响面多大、什么叫"做完了"。你批准这份提案之后，才允许写代码——而且只能写你批准的文件白名单，落盘前还要逐条对照验收标准检查。

[![最新版本](https://img.shields.io/github/v/release/ZYF93/Jin)](https://github.com/ZYF93/Jin/releases)
[![构建与发布](https://github.com/ZYF93/Jin/actions/workflows/release.yml/badge.svg)](https://github.com/ZYF93/Jin/actions/workflows/release.yml)
[![许可证](https://img.shields.io/github/license/ZYF93/Jin)](LICENSE)

```text
描述一个需求
        ↓
Jin 把项目扫描成架构图（L0 模块 → L1 文件 → facet）
        ↓
你审阅建议的架构变更——意图、影响面、验收标准
        ↓  ← 唯一的门：不批准，就不写代码
实现只在批准的文件白名单内进行，在隔离工作区中完成
        ↓
自动跑 test / typecheck / lint → 恰好一轮自修复
        ↓
架构一致性检查 → 版本化 WAL 记录 + Git checkpoint
        ↓
一键撤销，不动 HEAD
```

## 为什么是"架构优先"

大多数 coding agent 都是先写代码、最后甩给你一份 diff——改动越大，你要读的东西越多才敢信任。于是最值得做的改动，恰恰是最不敢批的改动。

Jin 把顺序反过来：你审的是**意图和影响面**，不是 800 行 diff：

- **不用逐行读**：判断"该不该加 `resetAll`、影响 a.ts/b.ts"比读 diff 快一个数量级。
- **不漂移**：实现被限制在批准的文件白名单内，越界编辑在工具层直接拒绝——不是靠提示词让模型"自觉"。
- **不用手动验证**：写完后自动跑项目的 test / typecheck / lint，失败回灌做恰好一轮自修复，再对照批准的架构检查。
- **可逆**：每轮实现都是一个带 Git checkpoint 的 WAL 版本，一键撤销、不动 `HEAD`。

## 亮点

- **看得见的架构**：扫描产出 L0/L1 结构图和方法/字段级 facet，并经过遵循 `AGENTS.md` 的语义精炼；写代码前，每个模块、文件、符号的意图都可以逐条审阅。
- **逐字段审变更**：审阅对话框一打开就是「节点变更」区块，逐字段展示每个架构节点和边的 before→after diff，第一眼就看清到底改了什么。点画布上的节点也能弹出同样的 inspector：facet 变更、意图、字段 diff。
- **AGENTS.md 处处生效**：项目根目录和全局规则文件会注入语义扫描、规划和每一个实现 worker——风格、约定、语言规则（如"永远使用中文回复"）会落实到生成的意图和代码上，直达符号层。
- **受限编辑**：最多三个文件范围互不重叠的任务并行交给独立子代理，在各自独立的工作区里实现；集成时检测同一文件上的并发修改，不会悄悄互相覆盖。
- **验证、自修、一致性**：四道关，按顺序来：项目自己的检查（含自修复）→ 确定性断言 → 常驻约束 → LLM 独立评审每条验收标准；前三关是确定性硬失败，模型无权放行，纯断言计划跳过模型验收。验收发生在代码落盘**之前**，落盘后再做架构一致性检查。
- **是账本，不是黑盒**：批准的决策存在 `.jin/wal.jsonl`——一份适合 Git 协作的追加式日志（ULID + 混合逻辑时钟 + 因果 `parents` + 规范化 SHA-256），可跨分支合并，配有 Git 合并驱动。SQLite 只是可丢弃的物化结果，删库可由 WAL 重建。
- **懂代码库的实现者**：实现 agent 遵循严格工具层级：架构事实与 `lsp_symbols` / `lsp_diagnostics` 优先，其次复用检索，read_file 只读补丁所需的确切行范围，grep/glob 限定范围兜底且须说明 why。工具层强制该顺序：本轮未调用架构或 LSP 工具前，低层查找一律拒绝；shell 读代码命令（cat/grep/find/ls）直接拒绝。
- **失败也能接着干**：实现结果和失败消息都携带结构化工具调用卡片：点开任意一次调用可看参数、结果（diff/终端输出）、耗时与原始记录，失败默认展开且原始报错不藏；失败消息带「重试实现」按钮，不用重新描述任务，也不用猜它停在哪一步。
- **批准不等于实现，Jin 会明说**：实现失败或没跑时，版本会标成 `pending_implementation`（「已批准 · 待实现」），而不是笼统的「已批准」。之后打开项目——或者队友拉了 WAL 接手——Jin 会把这些版本摆出来，带「继续实现」和「取消这一版」按钮；取消会在 WAL 中撤回其架构变更且不动磁盘代码，已实现版本可回滚到检查点。
- **LLM 过程全可见**：流式思考与工具调用状态、可展开的代理活动详情、可在设置中打开的 JSONL 请求/响应日志。
- **一键撤销**：每轮实现都是一个带 Git checkpoint 的 WAL 版本，恢复工作区不动 `HEAD`，输入框还会自动填回你原来的消息。checkpoint 哈希落盘在 `.jin/cache/checkpoints.json`（仅本机，最新 20 个、保留 30 天），重启 Jin 或切换项目后撤销与回滚依然可用。
- **MCP、联网、图片**：可连接 MCP 服务器（tools、resources、prompts，远程 OAuth + PKCE，健康状态与重连），内置 grep / glob / 网页抓取 / 网页搜索 / 待办工具，支持粘贴截图给视觉模型。
- **工作区工具**：把 GitHub Issue/PR 导入为可审阅提案（先预览、Token 存安全存储、导入文本按不可信处理），新建 git worktree 任务并在新窗口打开，检查文档健康（DOCX/PDF/EPUB 提取、断链、术语、大纲 diff）与可解释的架构健康度（耦合、循环、churn 热点、版本趋势），并维护用户级约束、确认后生效的偏好与仅元数据的跨项目索引（默认不共享代码）。架构图可编辑为提案——拖拽改归属、连线加依赖——带节点搜索、Mermaid/Markdown/PNG 导出与版本时间轴。Rust 与 C/C++ 一并扫描，`lsp_rename` 语义重命名进 staged 审阅。
- **只读提问**：把输入区切到**只读提问**，就能就项目——或就正在审阅的提案——提问而不发起变更：agent 只有只读工具（架构事实、LSP 符号/诊断、代码搜索、读文件；没有写/shell/MCP 工具，也不跑项目 hooks），不产生提案、不建 WAL 版本，回答落 chat 历史并标明模式。附件、`@文件` 引用、排队与停止与提变更一致；已排队的消息保留发送时的模式。
- **长对话压缩**：CJK 感知的 token 估算；auto 模式先本地裁剪旧对话，只有裁剪放不下时才让模型总结。
- **五种 Provider 协议，一层收敛**：OpenAI Chat/Responses、Anthropic Messages、Google Gemini、Ollama——远端发现模型列表、内置预设表兜底，图片、推理力度、用量统计、SSE、重试与熔断都在这一层收敛。

## 它和别家怎么比

|                 | 核心思路                | 强项                                  | Jin 的不同                               |
| --------------- | ----------------------- | ------------------------------------- | ---------------------------------------- |
| **Codex**       | 沙箱执行 + 审批策略     | 安全模型、稳定的补丁                  | Jin 在任何代码前多一道"意图层"闸门       |
| **OpenCode**    | 广 provider、工具、会话 | 功能广                                | Jin 把上下文收窄到符号级事实，而非整仓   |
| **Claude Code** | 强模型 + hooks/子代理   | agentic 能力                          | Jin 审的是**意图**不是代码；验证循环内置 |
| **Jin**         | **架构闸门优先**        | 可审的变更 + 受限编辑 + 自修 + 版本化 | 验收前移到意图层                         |

差异的完整讲解见 [docs/overview.zh-CN.md](docs/overview.zh-CN.md)。

## 适合谁——以及不适合谁

**Jin 适合**改动大到 diff 读不下去的场景：跨模块重构、功能开发、改错成本高的生产代码。如果你想在"怎么写"之前先批准"改什么"，这就是你要的工具。

**Jin 不适合**一次性脚本、demo 和快速原型——一个小修补不值得走提案流程。也诚实说明当前局限：目前还没有真正的 OS 沙箱——可选开启的受限执行（环境白名单并剥离疑似密钥变量、尽力而为的禁网络与 workspace 外写入阻止：Linux `unshare` mount namespace/`bwrap` 只读 bind、macOS `sandbox-exec` 写入白名单、Windows 无（只能检测）、执行后区内写入范围检测；读不限制）只是在白名单 + 审计之上的第一步，不是完整隔离，验收裁判目前仍是模型，版本还是 0.3.x。完整情况见 [docs/overview.zh-CN.md](docs/overview.zh-CN.md)。

## Jin 能做什么

- 扫描项目并生成架构图：**L0 模块**和 **L1 文件或组件**。文档为主的项目（提案、标准、小说）用同一张图：Markdown/文本的标题与链接即结构，小节即 facet。语言服务器可补充符号事实和源码跳转信息。
- 根据需求生成 Intent，并描述受影响架构节点在项目中的真实职责；在实施前展示架构变更供用户审阅，只有批准后才开始实现。
- 审批任务同时绑定验收条件和可修改文件。最多三个文件范围互不重叠的任务会并行交给独立工作副本；集成时会检测同一文件上的并发修改，避免覆盖。
- 实现写回前会检查文件范围并逐项复核已批准的验收条件；补丁校验失败或验收不通过时不会修改项目源码。
- 编写代码前检索已有实现供复用，完成后重新扫描并报告架构偏差。实现 agent 可直接查 LSP 符号与诊断（`lsp_symbols` / `lsp_diagnostics`），不用通读整个文件。
- 显式跟踪「已批准未实现」的版本：失败保留完整工具调用日志和重试按钮，待实现版本之后可继续——包括队友刚拉下 WAL 时接手。失败尝试的暂存编辑与失败证据会落盘到本地 `.jin/cache/retained.json`，重启或切换项目后重试/仅重新验收仍可接着干；版本已实现、已取消或已回滚、超过 30 天、或超出最新 20 个保留版本时暂存会被丢弃并明说，超大暂存会降级为只保留证据并明确告知，不会静默消失。
- 将团队共享的架构历史保存在 `.jin/wal.jsonl`，可通过普通 Git 工作流审阅和合并。
- 支持 OpenAI Chat/Responses、Anthropic Messages、Google Gemini、Ollama 与自定义网关。可从 Provider 刷新模型列表，内置预设表会自动带出上下文窗口与价格；列表里没有的模型可手动输入 ID。支持可选的网页搜索端点与每个 Provider 的自定义请求头。
- 遵循 `AGENTS.md`：项目根目录文件与全局文件（在「设置 → 安全与执行」中编辑）会注入语义扫描、规划器和每个实现 worker。facet 级意图由模型判断并对照 LSP 事实校验，约定和语言规则能落实到符号层。
- 可连接 MCP 服务器；其工具与 Jin 内置的 grep / glob / 待办 / 网页抓取 / 网页搜索工具一起暴露给代理，所有工具调用都经过可配置的 hooks。
- 支持在聊天中粘贴或附加图片，规划与实现阶段都能把图像交给视觉模型。
- 长对话自动压缩保持可用：本地裁剪模式无需 LLM，auto 模式只在裁剪放不下预算时才让模型总结。
- 设置是八类全页：模型与 Provider、安全与执行、扫描与预算、工具与 MCP、Git 与身份、外观与语言、数据与账本、约束库；所有控件即时生效，没有保存按钮。Provider 协议/地址/模型/密钥在「模型与 Provider」，全局 `AGENTS.md` 编辑在「安全与执行」。
- Git 页把 Jin 的计划/暂存范围与你自己的未提交改动分开呈现，提交历史与 WAL 版本对照；Jin 不会自动 commit/push——暂存、提交与远端操作（切分支、fetch/pull/push）都只在你点击时发生。普通文件夹可在 Git 页直接初始化；仓库损坏、ownership 拒绝、未装 Git 会分别报告，不再一律报「不是 Git 仓库」。
- 验证不止 typecheck/test/lint：确定性计划断言与常驻约束规则（在「设置 → 约束库」管理，存于 `.jin/constraints.json`；模型只能提议，你批准后才启用）以代码运行，不变量可生成 property 测试草案（认得出的类型 round-trip/有序/幂等/唯一/单调/非负/保长自动生成采样与断言逻辑，可绑定目标导出）、批准后才落盘，可选开启的启动冒烟检查会在隔离 workspace 中短时启动项目的 start/dev 脚本并轮询 HTTP `GET /`（<500 提前通过、只有 5xx 失败、无应答按存活通过）。前端改动还会在同一确定性阶段过浏览器验收：构建/启动后的 UI 在隐藏浏览器窗口中以桌面与移动两档视口加载，console/页面/网络错误、空白 DOM、计划 `browserAssertions` 失败（受限的 click/fill/expect-text/expect-url DSL——无脚本逃逸口、仅同源路由）、响应式/无障碍子集错误（横向溢出、文本裁剪、无标签控件——是子集，不是完整 WCAG）、以及配置的 bundle 预算超限，都是硬失败，截图/console/DOM 证据文件落在 `.jin/cache/frontend-verify/`。项目可在 `.jin/frontend-verify.json` 声明路由、环境 profile、mock seed/start 命令、以环境变量引用注入的登录态（密钥永不落配置文件）与 bundle 预算；没有构建产物或服务器时该阶段明说 skip/fail 而不假装通过，前端证据门（build/smoke/命令断言或浏览器断言通过，或计划中显式豁免）仍然管。截图是给人和修复循环看的证据——本阶段没有视觉模型判图，验收评审也会被明确告知它看不见图。交付指标（一次通过率、验收通过率、修复轮数、平均 Token/任务、扫描、请求修改、撤销）自埋点起本地记录，绝不回填历史；「设置 → 数据与账本」报表同时给出 WAL 派生的批准率与回滚率。
- 实现结果在聊天里带结构化验收卡：流水线四关（项目检查、确定性断言、常驻约束、模型验收——确定性失败是模型无权放行的硬失败，纯断言计划跳过模型验收）、约束拦截（含规则来源/批准状态）、落盘后检查，以及落盘四格账（文件数、增删行、Token、耗时；无实测的格子明示无数据）。失败默认展开证据；没有结构化字段的旧消息仍显示原 details 文本。

## 安装

从 [GitHub Releases](https://github.com/ZYF93/Jin/releases) 下载适用于你操作系统的安装包。

| 平台    | Release 文件                             |
| ------- | ---------------------------------------- |
| Windows | `Jin-Windows-<版本>-Setup.exe`           |
| macOS   | `Jin-Mac-<版本>-Installer.dmg` 或 `.zip` |
| Linux   | `Jin-Linux-<版本>.AppImage` 或 `.deb`    |

macOS Release 同时提供 DMG 和 ZIP。已打包的应用默认从 GitHub Releases 检查更新；也可以在「设置 → 数据与账本」中改用通用更新源。

## 首次使用

1. 启动 Jin，选择**打开项目**或**新建项目**。也可以先打开内置演示项目体验。
2. 在**设置 → 模型与 Provider** 中选择 OpenAI 兼容接口或 Ollama，填写服务地址和模型。刷新模型列表，或直接输入模型 ID。
3. 打开 Git 仓库。对于尚未初始化的项目，Jin 会创建 `.jin/config.yaml`、`.jin/.gitignore` 和 `.jin/wal.jsonl`，然后扫描源码。
4. 在聊天面板描述要实现的功能。审阅 Intent 和架构差异，批准后开始实施。
5. 检查实现结果和架构校验。需要让团队共享已批准的架构历史时，将 `.jin/wal.jsonl` 与代码一起提交。

### Provider 配置示例

连接 OpenAI 兼容服务时，填写服务商提供的 API 地址和密钥：

```text
Provider：  OpenAI-compatible
服务地址：  https://api.openai.com/v1
模型：      gpt-4.1
API 密钥：  服务商提供的密钥
```

连接本地 Ollama 服务前，先启动 Ollama，然后填写本机服务地址。默认本地配置不需要 API 密钥：

```text
Provider：  Ollama
服务地址：  http://localhost:11434
模型：      qwen3:8b
```

Anthropic（Messages API）与 Google Gemini 是一等协议：选择协议、端点和模型即可，Jin 会相应映射对话、工具调用、图片与用量。详见 [Provider 与模型](docs/providers.zh-CN.md)。

不同服务商提供的地址和模型各不相同。如果 Jin 没有发现模型，可以在模型输入框里填写该服务实际使用的 ID。Jin 会在操作系统支持时使用系统安全存储保护 Provider 凭据。

### 需求示例

与其只说"整理一下项目"，不如清楚说明希望实现的行为和约束：

> 为项目列表添加服务端分页。翻页时保留当前筛选条件，显示加载状态和空状态，并为分页控件补上测试。不要更改项目 API 的响应格式。

Jin 会把需求整理成 Intent 和建议的架构变更。批准前请检查受影响节点、节点职责和风险；如果提案涉及的模块不对，可以先补充需求再批准。

## 项目文件

Jin 将项目级、适合团队共享的数据保存在 `.jin/`，并把本地缓存放进忽略目录：

```text
.jin/
  config.yaml       # 项目名称、扫描目录、忽略规则和界面默认值
  wal.jsonl         # 已批准的架构决策和版本历史
  constraints.json  # 常驻约束规则（待批准提案 + 已启用规则）
  .gitignore        # 忽略本地缓存
  cache/            # 本地数据库、LSP 数据、向量索引和临时文件
```

`.jin/config.yaml` 示例：

```yaml
version: 1
project:
  name: sample-app
  languages:
    - typescript
    - react
scan:
  roots:
    - src
    - electron
  ignore:
    - node_modules
    - dist
    - .git
    - .jin/cache
approval:
  mode: single
  required: 1
ui:
  theme: dark
  glass: subtle
```

也可以在当前仓库的命令行中初始化项目：

```bash
pnpm run jin:init --name "sample-app" --languages typescript,react
```

初始化命令可以重复运行：缺少项目文件时会创建它们，但不会截断已有 WAL。使用 `--help` 查看所有参数。

## 文档

| 文档                                       | 内容                                                            |
| ------------------------------------------ | --------------------------------------------------------------- |
| [快速上手](docs/getting-started.zh-CN.md)  | 首次运行、配置 Provider、完成第一个被批准的变更                 |
| [概览：优势与局限](docs/overview.zh-CN.md) | Jin 适合/不适合的场景，以及与 Codex/OpenCode/Claude Code 的对比 |
| [Provider 与模型](docs/providers.zh-CN.md) | 支持的协议、2026 模型预设、自定义请求头、搜索端点               |
| [WAL 格式](docs/wal.zh-CN.md)              | `.jin/wal.jsonl` 架构账本、记录、版本与 Git 合并驱动            |
| [AGENTS.md 规则](docs/agents-md.zh-CN.md)  | 两层规则文件、注入位置，以及语言规则如何落实到生成的意图        |

## 从源码构建

环境要求：Node.js 24、pnpm 12.15.0（仓库配置固定了 pnpm 版本）和 Vite+（`vp`，安装、检查与测试统一走它）。

```bash
vp install
pnpm dev
```

常用命令：

```bash
pnpm typecheck
pnpm lint
pnpm test --run
pnpm build:app          # 编译渲染进程、Electron 主进程和 preload
pnpm pack:dir           # 为当前平台生成未安装的桌面应用目录
pnpm dist               # 生成当前平台的安装包
pnpm verify:electron    # 真 Electron 前端验收（无显示时走 xvfb）
pnpm check:readme-numbers # 校验下方数字/版本与代码树是否漂移
```

仓库带 pre-commit hook（`.vite-hooks/pre-commit`，`vp install` 时经 `prepare` 脚本自动安装）：先对暂存的代码文件自动格式化与自动修复（`vp fmt`、`vp lint --fix`），再以 `--max-warnings 0` 复查，自动修复不了的问题直接拦住提交，不再拖到 CI 才失败。单次绕过用 `git commit --no-verify`；CI 仍是最终门，继续强制零警告。

扫描结构提取在 worker 线程中运行（`dist-electron/scan-worker.cjs`，由 `pnpm build:app` 构建）；bundle 缺失或 worker 失败时回退主进程扫描，并在扫描警告中明说。进度更新以分域 patch 到达渲染层——只发送变化的轻量域（agent/scan 状态、度量），snapshot、proposal 或消息变化仍发送全量状态，节点详情在选中时按需拉取。

基于 LSP 的符号发现依赖用户环境中安装的语言服务器。没有语言服务器时，架构扫描仍可运行，但对应语言的符号跳转和诊断会受限。

`pnpm verify:electron` 会启动仓库自带的 Electron 二进制（无显示环境下经 `xvfb-run`），对夹具项目（或用 `--project <root>` 对真实项目）实跑隐藏窗口前端验收：截图、DOM/console/网络采集、登录态注入、pixel baseline 记录与比对。pixel baseline 默认放在 `.jin/frontend-verify-baselines/`，只在显式更新时写入（`JIN_UPDATE_PIXEL_BASELINES=1` 或 `--update-baselines`），验收运行本身绝不自动生成 baseline。

顺带一提：Electron 主进程、React 渲染层与共享 IPC 层合计约 94,000 行 TypeScript，152 个测试文件、1367 个测试，三平台桌面打包（Windows / macOS / Linux）。

## 发布

推送语义化版本 tag（例如 `v1.2.3`）即可发布 Windows、macOS 和 Linux 安装包：

```bash
git tag v1.2.3
git push origin v1.2.3
```

发布工作流会校验 tag、运行类型检查/lint/测试，在三个操作系统上构建并冒烟测试应用，最后将安装包和自动更新元数据上传到对应 GitHub Release，并自动生成发布说明。工作流使用仓库提供的 `GITHUB_TOKEN`，不需要个人访问令牌。默认没有配置代码签名和公证凭据。

## 许可证

参见 [LICENSE](LICENSE)。
