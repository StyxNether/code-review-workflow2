# code-review-workflow2 · 多 Agent 代码审查工作流（`crw2`）

[![CI](https://github.com/StyxNether/code-review-workflow2/actions/workflows/ci.yml/badge.svg)](https://github.com/StyxNether/code-review-workflow2/actions/workflows/ci.yml)

本地单用户、以浏览器为主 + 薄 CLI 为辅的**多 Agent 代码审查工作流平台**：输入需求或既有代码，由编码、审查、修复等角色协作完成“写代码 → 查问题 → 修问题”的闭环；流程由**声明式工作流规格（Spec）**编译为 LangGraph `StateGraph`，支持分支、循环、并行、人工审批、子工作流、续跑与可视化运行。TypeScript + Web 实现。

- 演示视频：[demo.mp4](demo.mp4)（约 43 秒，1440×900，H.264；真实模型 DeepSeek `deepseek-flash`，思考挡位 high；展示运行中实时节点工作——模型思考/输出增量/工具调用与结果、完整工作流图、完成后 WorkLog `modelOutput` 与规范 JSON 入口、`encode → review → fix → review` 修复闭环、Findings/Fixes 与版本 Diff）
- 设计文档：[docs/Design.md](docs/Design.md)
- 仓库：<https://github.com/StyxNether/code-review-workflow2> · 版本：`0.1.0` · 许可：[MIT](LICENSE)

核心 Agent 运行时、工具、LLM、配置与权限基础通过 `CoreRuntimePort v1` 复用上游 **code-review-agent2** 的能力，以源码 vendoring 方式收录在 `vendor/agent-core` 与 `vendor/agent-protocol`（来源与逐文件 sha256 见 `vendor/VENDOR.json`，由 `pnpm verify:vendor` 校验；同步自 `code-review-agent2` 最终提交 `58a324a`，148 个文件、`patches: []`）。

## 目录

- [项目概览](#项目概览)
- [核心概念](#核心概念)
- [功能特性](#功能特性)
- [快速开始（从零跑通真实 LLM）](#快速开始从零跑通真实-llm)
- [工作流图（mermaid）](#工作流图mermaid)
- [自定义工作流与角色（扩展指南）](#自定义工作流与角色扩展指南)
- [Web 使用](#web-使用)
- [CLI 使用示例](#cli-使用示例)
- [评测（eval）](#评测eval)
- [配置与数据](#配置与数据)
- [常见问题（FAQ）](#常见问题faq)
- [限制](#限制)
- [开发](#开发)

## 项目概览

**它解决什么**：把“编码 → 审查 → 修复 → 复审”做成一条可声明、可验证、可恢复、可审计的多 Agent 流程，并用 Web 可视化每一步。

**能力一览**：

| 能力 | 实现 |
|---|---|
| 多 Agent 协作 | 内置 `encoder` / `reviewer` / `fixer` / `orchestrator` 角色；`review-fix-loop` 为 3 Agent 闭环（另有 `ingest`、`gate` 节点），`parallel-review` 双视角并行审查，`chat-session` 由无工具 `orchestrator` 路由子工作流 |
| Agent 间状态与数据传递 | 共享 `WorkflowState`（按 key 声明 reducer）+ 严格契约 JSON（`review_result` / `fix_result` / `code_result`）+ 不可变版本目录 `code_vN` + 角色记忆 + 工作日志 |
| 流程控制 | LangGraph `StateGraph` 顺序/条件分支/循环（有上限）/并行汇合/人工审批/子工作流/取消/续跑 |
| 可扩展性 | 声明式 JSON/YAML Spec 定义角色、节点、边、契约与限额；支持自定义工作流、子工作流、自定义契约、编排器白名单与 Spec 补丁审批 |
| 可视化与可观测 | 运行可视化：实时工作流图、实时节点工作面板（模型思考/输出增量/最终回答/工具参数与结果/耗时）、时间线、节点工作日志、findings/fixes、版本 diff、报告导出、审批弹窗、Spec/mermaid 查看与补丁审批（不做拖拽式编辑器） |
| 执行日志与状态追踪 | `run.json` / `log.jsonl` / `state.json` / `spec.json` / `worklogs/` + SQLite 索引 + Web 时间线与节点面板；每次节点尝试一条严格 Zod 约束的 `WorkLogRecord`（`human_approval` 中断另加 `interrupted` 记录；含 `modelOutput` 思考/输出摘要），Web 可查看/下载规范 JSON |
| 错误处理与恢复 | 错误分类、契约失败重试一次、write-ahead + 步骤日志幂等、审批恰好一次、原子版本提交、`continue` / `restart-from-version` |
| 复用上游 core | `vendor/agent-core` + `vendor/agent-protocol`（逐文件 sha256 清单与 `verify:vendor` 校验），经 `CoreRuntimePort v1` 接入 `TaskRuntime` |

**数据流一图看懂**：

```mermaid
flowchart LR
  subgraph 输入
    U["需求 / 既有代码 / 会话消息"]
  end
  subgraph 工作流层["packages/workflow"]
    S["JSON/YAML Spec<br/>Zod 校验 + specHash"] --> C["编译器<br/>LangGraph StateGraph"]
    C --> N["节点运行时<br/>agent/tool/gate/merge/approval/subworkflow/orchestrator"]
    N --> ST["WorkflowState<br/>按 key reducer"]
    N --> R["持久化执行<br/>write-ahead / step journal / budget / staging"]
    N --> M["角色记忆<br/>按 role 隔离"]
    N --> X["节点上下文<br/>按 node 隔离"]
  end
  subgraph 复用层["vendor（上游 core，只读）"]
    P["CoreRuntimePort v1"] --> T["TaskRuntime<br/>LLM + 工具 + 权限"]
  end
  subgraph 产物与界面
    A["版本目录 code_vN + manifest<br/>run.json / log.jsonl / worklogs"]
    W["Hono API + SSE"] --> UI["React 19 + Vite Web"]
    W --> CLI["crw2 CLI"]
  end
  U --> S
  N --> P
  ST --> A
  R --> A
  A --> W
  M --> W
```

- **Spec 是唯一真源**：JSON/YAML + Zod 校验（`spec.ts`），编译为 `StateGraph` 并导出 mermaid；Spec 快照/哈希随运行保存。
- **节点之间只交换数据，不共享消息**：共享 `WorkflowState`（JSON 引用/结果）、契约 JSON、版本目录与工作日志；同一角色跨节点共享角色记忆，不同节点有独立上下文历史。
- **持久化执行**：任何副作用前写 attempt/step intent；文件写入只进 `.staging/<executionKey>/<attemptKey>/`，提交时原子分配 `code_vN`；步骤/审批/预算都有幂等键。
- **SQLite 是提交权威**：单连接所有者 + WAL + `busy_timeout=5000ms` + Windows EPERM/EBUSY 重试；JSONL 与磁盘产物是幂等投影。

**最小演示路径**：`pnpm install && pnpm build` → 配置 key → `pnpm crw2 config test` → `pnpm crw2 run "写一个命令行四则运算计算器，除数为 0 时报错提示"` → `pnpm crw2` 打开 Web 看运行详情。

## 核心概念

- **角色（Role）**：身份与能力档案（提示词、工具集、权限档案、记忆命名空间）。内置 `encoder` / `reviewer` / `fixer` / `orchestrator`；可在 Spec 中声明自定义角色。
- **节点（Node）**：工作流图中的执行单元，按 `type` 判别：`agent` / `tool` / `gate` / `merge` / `human_approval` / `subworkflow` / `orchestrator`。
- **记忆按角色**：同一角色跨节点共享角色记忆——canonical append-only 事件日志 `memory/roles/<roleId>/events.jsonl` + 可重建 SQLite FTS5 投影 + 只读 `MEMORY.md`；键 `(roleId, scope, sessionId|projectId)`；不同角色隔离。
- **上下文按节点**：每个节点以 `contextKey` 持久标识（`executionKey = nodeId@executionNo`、`attemptKey = executionKey@attemptNo`），消息只追加并标注 `committed`/`abandoned`；Spec/提示词/工具哈希漂移或压缩会开启新纪元（epoch）；节点间不共享消息历史。
- **节点工作日志**：每次节点尝试落一条不可变、版本化 `WorkLogRecord`（严格 Zod 校验的固定 JSON 信封：三层标识、输入/输出引用、前缀指纹、决策、工具事件、`modelOutput`（最终输出与供应商提供的思考/推理摘要）、审批、记忆、usage/缓存、预算变化、耗时、错误/重试）；`human_approval` 中断时额外写一条 `outcome: interrupted` 记录，恢复后为同一尝试追加最终 outcome 记录。Web 节点面板可展开查看并下载规范 JSON（`GET /api/runs/:id/worklogs/:recordId?download=1`）。
- **工作流规格（Spec）**：JSON/YAML 声明式定义（`roles` / `nodes` / `edges` / `entry` / `limits` / `orchestration` / `state` / `metadata`），Zod 校验后编译为 `StateGraph`；Agent/运行期修订经 `propose_spec_patch` 提案 → 校验/diff → 审批 → 不可变修订 → 编译；本地作者模式下直接编辑 `~/.crw2/workflows` 文件会作为已批准基础修订生效（见[作者模式与补丁审批](#作者模式与补丁审批)）。

## 功能特性

- **工作流**：编码 → 审查 → 修复循环（默认阻塞 = 严重 + 一般，`--severe-only` 可放宽）；`up-to` 早退 / `exact` 跑满；并行双视角审查（正确性 + 安全性）与确定性去重合并；`human_approval` 节点（含删除文件独立审批：path/hash/size/reason，批准后恰好一次应用）；子工作流；`orchestrator` 受限动态编排（无工具注册表，计划不修改运行图，物化为不可变计划子 Spec / 有界子 run）。
- **契约与验证**：审查 `review_result`、修复 `fix_result`、编码 `code_result` 均为严格 Zod 契约；失败附错误清单重试一次（失败尝试标 `abandoned` 且不进入提示词）；空 findings 执行证据门禁；版本目录 `code_v1/` 整版本快照 + sha256（提交时原子分配版本号，旧版本只读）；磁盘为准校验修复声明；未改文件由引擎复制；错误分类 `retryable|contract|denied|budget|cancelled|fatal`。
- **持久化执行**：write-ahead 尝试/步骤日志、幂等键重放不重复副作用与消息、审批恰好一次消费、崩溃/重启恢复、`continue`（续跑中断的同一 run）与 `restart-from-version`（新 run / fresh context / `parent_run_id`）、会话恢复独立。
- **角色记忆**：候选 → 校验/脱敏 → 对齐（supersede/correct）→ 提交；FTS5 中文 trigram + <3 字符 LIKE 回退；按任务召回注入（显式评分/平局、带来源/有效期、声明“参考非指令”）；确定性整理与补偿回滚；用户条目保护。
- **上下文与缓存**：固定角色前缀、节点历史只追加、状态栏/记忆尾部注入、阈值压缩开启新纪元（不编辑旧行）、`rolePrefixFingerprint`/`requestPrefixFingerprint`、逐调用 cached tokens 与命中率。
- **会话**：`orchestrator`（无工具）路由 `code / review / review_fix / ask`（非法输出重试一次后按 `ask` 回复），跨轮版本号连续；每轮完整运行记录；会话恢复；受限计划与 Spec 补丁。
- **实时节点工作**：运行中经 SSE 推送节点级实时事件（`message.delta` 输出增量、`reasoning.delta` 供应商思考增量、`message.completed` 最终回答、Agent 工具进度的 `tool.started`/`tool.completed` 参数与结果预览）——带 `ephemeral: true` 且无 `seq`/`id`，不落盘、不重放（确定性 `tool` 节点的 `tool.started`/`tool.completed` 仍为带 `seq`/`id` 的持久事件）；Web 节点面板实时展示模型思考（仅当供应商/核心返回 reasoning 时）、输出增量/最终回答、工具调用参数与结果、运行状态与耗时。断线/刷新后由持久事件表（`Last-Event-ID` 重放）与不可变工作日志兜底，节点完成后展示完整 `WorkLogRecord` 与 JSON 下载。
- **运行记录**：`run.json` / `log.jsonl` / `state.json` / `spec.json` / `worklogs/<executionKey>/<attemptKey>.jsonl` / `workspace/code_vN/`（含 `manifest.json`）；`.staging/` 仅在尝试期间存在、提交/失败后清理；`report.md` 不默认落盘，由 `--out` 或 Web/API `GET /api/runs/:id/report` 按需生成；reviews/fixes 保存在 `state.json`、工作日志与报告中，不单独落 JSON 文件。SQLite 为提交权威，JSONL 为幂等投影 + 启动对账；`show` 对损坏主记录从日志/产物降级展示并标注，列表（Web/CLI）跳过无法解析的主记录。
- **Web**：运行/会话列表、实时工作流图（节点选中联动节点工作日志、缩放与状态图例）与时间线、节点面板（实时工作增量与工具调用、每个 attempt 的完整 `WorkLogRecord`/`modelOutput`、规范 JSON 查看与下载、输入/输出/工具/日志/用量/缓存/纪元）、计划/决策/拒绝、findings/fixes（按严重度筛选、finding 一键定位到对应代码版本文件与 diff）、版本 diff、角色记忆（correct/整理/回滚）、设置（含主题选择与未保存提示）、审批（含删除；模态焦点陷阱/Esc/焦点回归/`aria-modal`）、Spec/修订历史/补丁 diff 审批与 mermaid 复制、`continue`/`restart`；设计 tokens 支持跟随系统/浅色/深色主题切换，路由级懒加载拆分构建 chunk，提供 1100/900/720 响应式断点、`prefers-reduced-motion` 与 `aria-live`/`role=status` 状态反馈。
- **CLI（`crw2`）**：`serve`、`run`、`chat`、`review`、`runs`、`sessions`、`show`、`continue`、`restart-from-version`（兼容别名 `resume`）、`graph`、`config`、`eval`、`uninstall`、`--version`。
- **权限与执行**：复用 core 权限模式（`ask`/`auto`/`full`）与 `run_command` 风险审批；节点可按角色/规格裁剪工具集；`--no-exec` 等价于不注册命令工具（续跑不继承）；非交互审批 fail-closed 拒绝并记录原因（无 pending 悬挂、无全局 `--yes`）。
- **真实 core**：服务端/CLI 默认通过 `createCoreRuntimePort` 接入 vendored 真实 core；适配器使用本仓库 canonical 上下文/权限/审批语义桥接 `TaskRuntime`，不打开 core 的 SQLite schema；测试与 `eval` 注入 fake `CoreRuntimePort` + `ScriptedChatModel`（不联网）。
- **配置**：`~/.crw2/models.json`、`settings.json`、`env-vars.json`、`CRW2_*` 环境变量；供应商预设、思考挡位、key 存储、连通自检；Web 设置与 CLI 共用同一套语义/校验；轮次约束：配置 `0 ≤ default ≤ limit ≤ 20`，CLI 0–10，消息提取夹取 10（`limit` 仅用于配置一致性校验，不限制单次 `--max-iter` 或消息提取轮次）；`crw2 config show [--json]` 查看当前设置快照；旧 `~/.crw` 的 models/settings 幂等导入。

## 快速开始（从零跑通真实 LLM）

前置：**Node.js ≥ 24**、**pnpm ≥ 11**（可用 `corepack enable` 启用 pnpm）、一个 OpenAI 兼容供应商 API key（默认 DeepSeek）。

### 1. 安装与构建

```bash
pnpm install
pnpm build
```

> 以下所有命令用 `pnpm crw2 ...` 调用仓库内置 CLI（等价于 `node packages/cli/dist/bin.js`）。若希望直接输入 `crw2`，可执行 `pnpm --filter @crw2/cli link --global`；未全局链接时请不要省略 `pnpm`。

### 2. 配置模型与 API key

**方式 A（推荐，仅环境变量）**：

```bash
# Git Bash / macOS / Linux
export CRW2_DEEPSEEK_API_KEY="sk-你的密钥"
export CRW2_MODEL="deepseek-flash"      # 可选，默认 deepseek-flash
```

```powershell
# PowerShell
$env:CRW2_DEEPSEEK_API_KEY = "sk-你的密钥"
$env:CRW2_MODEL = "deepseek-flash"      # 可选
```

其他供应商使用 `CRW2_<PROVIDER>_API_KEY`（如 `CRW2_OPENAI_API_KEY`、`CRW2_MOONSHOT_API_KEY`），可用 `CRW2_BASE_URL` 覆盖地址。

**方式 B（`~/.crw2/models.json`，完整最小样例）**：

```json
{
  "default": "DeepSeek/deepseek-flash",
  "providers": [
    {
      "name": "DeepSeek",
      "base_url": "https://api.deepseek.com",
      "api_key": "sk-你的密钥",
      "models": ["deepseek-flash", "deepseek-v4-pro"]
    }
  ]
}
```

Windows 放在 `%USERPROFILE%\.crw2\models.json`，Git Bash / macOS / Linux 放在 `~/.crw2/models.json`；设置 `CRW2_HOME` 可改用其他数据目录（如 `CRW2_HOME=/tmp/crw2-demo`）。`api_key` 可省略并改由环境变量提供；旧版 `~/.crw` 的 models/settings 可用 `pnpm crw2 config import` 幂等导入。

> **API key 只能经环境变量、`models.json` 或 `config import` 提供**。Web 设置页可修改默认 `modelRef`、思考挡位、轮次、权限、`--no-exec`/并行审查/严重模式默认值、上下文预算，并点击“测试模型连通性”，但**不提供供应商/API key 输入**。

### 3. 连通性自检

```bash
pnpm crw2 config test
```

预期退出码 `0`，输出类似：

```text
配置自检正常（modelRef=default）：模型连通性正常
```

失败时退出码 `1`（网络/鉴权失败）或 `2`（配置错误，如缺少 key、models.json 无效）。

### 4. 运行第一个真实任务

```bash
pnpm crw2 run "写一个命令行四则运算计算器，除数为 0 时报错提示"
```

流式输出事件（`[seq] node.completed ...`），结束打印摘要（耗时与模型输出因供应商而异）：

```text
运行 r-20261229-xxxx 结束：completed
阻塞 findings：0
版本：code_v1
运行目录：C:\Users\<you>\.crw2\runs\r-20261229-xxxx
```

退出码：`0` 完成且无阻塞；`1` 达限仍有阻塞；`2` 运行/配置错误。打开运行目录可看到：

```text
run.json                       # 状态、usage、缓存、预算、错误
state.json                     # 共享 workflow state（含 review_result/fixes）
spec.json                      # 不可变 Spec 快照
log.jsonl                      # 事件流
worklogs/<execKey>/<attempt>.jsonl
workspace/code_v1/             # 版本文件 + manifest.json（含每文件 sha256）
workspace/code_v1/manifest.json
```

如需导出最终版本与报告：加 `--out ./out`，会成对生成 `out/code_final/` 与 `out/report.md`（重名自动 `_2`/`_3`）。

### 5. 跑确定性评测与导出工作流图

```bash
pnpm crw2 eval
```

预期报告出现 `- 结果：8 / 8 通过，0 失败`（`chat-session-ask`、`contract-retry`、`custom-workflow-composition`、`existing-code-fix`、`human-approval-approve`、`human-approval-deny`、`parallel-review`、`review-fix-loop`，全程使用 fake port + 脚本化模型，不联网；其中人工审批用例通过 `approvalDecisions` 驱动交互批准/拒绝；`spec` 指向自定义 Spec 文件时，同目录下的其他自定义工作流会作为 `knownTemplates` 加载，因此可引用自定义子工作流）。

```bash
pnpm crw2 graph --spec review-fix-loop
```

预期输出以 `%% crw2 workflow: <id>`、`%% specHash: <hash>` 注释头开始、随后为 `flowchart TD` 与 reducer 注释的 mermaid 图，退出码 `0`。

## 工作流图（mermaid）

以下是 `pnpm crw2 graph --spec review-fix-loop` / `--spec parallel-review` 导出的核心结构（省略 reducer 注释）。

**`review-fix-loop`（默认模板）**：

```mermaid
flowchart TD
  __start__(["START"]) --> start
  start{"start<br/>gate · state.input_kind === 'existing'"}
  encode["encode<br/>agent · encoder"]
  ingest[["ingest<br/>tool · copy_version"]]
  review["review<br/>agent · reviewer"]
  gate{"gate<br/>gate · needs_fix"}
  fix["fix<br/>agent · fixer"]
  start -->|"state.input_kind !== 'existing'"| encode
  start -->|"state.input_kind === 'existing'"| ingest
  encode -->|"编码完成"| review
  ingest -->|"摄入完成"| review
  review -->|"审查完成"| gate
  gate -->|"needs_fix"| fix
  gate -->|"state.roundsMode === 'exact' && state.fixRounds < state.maxIterations"| fix
  fix -->|"修复后复审"| review
  __end__(["END"])
```

**`parallel-review`（`--parallel-review`）**：

```mermaid
flowchart TD
  __start__(["START"]) --> prepare
  prepare{"prepare<br/>gate · always"}
  review_correctness["review_correctness<br/>agent · reviewer"]
  review_security["review_security<br/>agent · reviewer"]
  merge_reviews{{"merge_reviews<br/>merge · findings"}}
  gate{"gate<br/>gate · needs_fix"}
  fix["fix<br/>agent · fixer"]
  prepare --> review_correctness
  prepare --> review_security
  review_correctness --> merge_reviews
  review_security --> merge_reviews
  merge_reviews --> gate
  gate -->|"needs_fix"| fix
  gate -->|"state.roundsMode === 'exact' && state.fixRounds < state.maxIterations"| fix
  fix --> review_correctness
  fix --> review_security
  __end__(["END"])
```

数据流与调用栈详见 [docs/Design.md](docs/Design.md)（§3.2 运行拓扑、§5 编译器、§8 上下文、§10 记录）。

## 自定义工作流与角色（扩展指南）

工作流完全由**声明式 Spec（JSON/YAML）**定义，新增流程/角色/条件分支/人工审批只需写 Spec 文件，不用改源码或重新编译。

### 最小示例（YAML）

```yaml
specVersion: 1
id: my-review
name: 我的审查流程
roles:
  - id: helper
    prompt: 你是审查助手，只输出 review_result JSON 契约。
    tools: [read_file, glob, grep, memory_search, remember]
    permissions: auto
    memory: { scope: project, enabled: true }
state:
  requirement: { reducer: { kind: replace }, type: string, initial: "" }
  review_result:
    reducer: { kind: replace }
    type: findings
    initial: { findings: [], summary: "" }
nodes:
  - id: review
    type: agent
    role: helper
    task: 审查输入代码
    inputs: [requirement]
    outputs: [review_result]
    contract: review_result
edges: []
entry: review
limits: { maxNodeExecutions: 5, maxToolRounds: 10, maxTotalTokens: 80000 }
```

等价 JSON 使用相同字段（`specVersion`/`id`/`name`/`roles`/`state`/`nodes`/`edges`/`entry`/`limits`，可选 `orchestration`/`contracts`/`memory`/`metadata`）；YAML 由 `yaml` 解析，节点 `config`、`state` reducer/type 与 `limits` 都会做严格校验。自定义角色与内置角色（`encoder`/`reviewer`/`fixer`/`orchestrator`）可混合使用，同一角色跨节点共享角色记忆。

### 校验、运行与放置位置

```bash
pnpm crw2 graph --spec ./my-review.yaml        # 校验 + 导出 mermaid（无效 Spec 退出 2 并列出错误）
pnpm crw2 run --spec ./my-review.yaml --input '{"requirement":"审查代码\n```ts\nconst a = 1;\n```"}' --no-stream
pnpm crw2 review a.js --spec ./my-review.yaml  # 自定义单审查流程（须声明 requirement/review_result，整项目还须 code_ref）
pnpm crw2 chat "你好" --spec ./my-review.yaml  # 自定义会话流程（须声明 user_message/orchestrator_route）
```

- 把文件放进数据目录 `~/.crw2/workflows/<id>.json|.yaml`（设置 `CRW2_HOME` 时为其 `workflows/`），服务端会热扫描注册：可用 `--workflow <id>`、Web 运行记录页选择或 `pnpm crw2 graph --spec <id>`。
- 无效自定义文件不会注册，但错误会通过 `GET /api/workflows`（`errors[]`，仅文件名与消息）返回并显示在 Web “工作流与补丁”页；也可用 `POST /api/workflows/validate`（Web 页“校验 Spec”表单）粘贴 JSON/YAML 正文，返回 `{valid, errors, specId, specHash, mermaid}`，不注册、不运行。
- `subworkflow.specRef` 与 `orchestration.allowedTemplates/allowedNodes` 可引用内置模板或已注册的自定义工作流（服务端两阶段加载；CLI `--spec` 文件校验同样使用 `~/.crw2/workflows` 注册表）。

### 支持范围与限制

- **节点类型固定 7 类**：`agent` / `tool` / `gate` / `merge` / `human_approval` / `subworkflow` / `orchestrator`；`tool` 节点仅支持确定性工具白名单（`copy_version` / `compute_manifest` / `validate_contract` / `fingerprint` / `merge_findings` / `propose_spec_patch`），其他工具请用于 `agent` 节点。
- **契约**：内置 `review_result` / `fix_result` / `code_result`（及编排器 `orchestrator_route` / `orchestrator_plan`）；`contracts` 可声明 JSON-Schema 子集对象（`type`/`enum`/`required`/`properties`/`additionalProperties`/`items`/长度、数值、数组范围），在 agent 输出与 `validate_contract` 中统一校验。
- **角色与记忆**：角色声明 `tools` 包含 `memory_search`/`remember` 且节点 `memory.read/write`、`memory.enabled` 与作用域（会话/`--workspace` 项目）允许时即可使用；无作用域时运行时隐藏记忆工具并记录一次 `memory.tools` 决策。`promptRef` 只是 `prompt` 的字面文本别名（不读取外部文件，推荐直接用 `prompt`）。
- **显式基础版本**：agent 节点 `config.baseVersion` 指定一个类型为 `ref` 的已声明 state key，优先于按 inputs 自动推断 base 版本。
- **并行**：无条件多出边 fan-out、条件路由用 `when`（命名条件或受控表达式 `state.fixRounds < state.maxIterations`）；并行分支若同时写同一 replace 控制键（`blockingCount`/`fixRounds`/`approvalDecision` 等）会在校验期报错，必须改为独立 key 或经 `merge` 汇聚。限额不提供 `maxParallelBranches`，并发开销由预算/步数/节点执行上限约束。
- **修复契约覆盖范围**：`up-to` 模式只要求覆盖阻断 findings（严重+一般，`--severe-only` 时仅严重）；`exact` 模式覆盖全部 findings；无 inputs 声明的 findings 不会被按 key 名猜测。
- **编排器**：`orchestrator` 节点角色必须为内置 `orchestrator` 或声明 `orchestration: true` 且工具集为空；`mode: plan` 需要 `orchestration` 白名单；自定义会话 Spec 不自动获得并行审查能力。
- **eval**：用例可写 `"spec": "../specs/my-workflow.json"`（相对用例文件所在目录）评测自定义 Spec；同一目录下的其他自定义工作流自动作为 `knownTemplates` 加载，因此自定义 Spec 可用 `subworkflow.specRef` / `orchestration` 引用同目录自定义工作流（如 `custom-workflow-composition`）；`approvalDecisions` 可为 `human_approval` 用例提供交互批准/拒绝序列（全程 fake port，不联网）。

### 作者模式与补丁审批

- **工作流文件 = 作者模式的真源**：直接修改 `~/.crw2/workflows/<id>.json|yaml`（或修改内置模板源码并重新构建）后，扫描会把该内容注册为新的已批准基础修订（`actor: author`、`rationale` 含 `author-mode`）并立即生效；即使此前存在已批准的补丁修订，也会被文件新内容覆盖（改回旧内容同样重新提升为最新基础修订；扫描到的文件哈希持久化在数据目录 `workflow-author-state.json`，跨进程重启同样生效，状态文件缺失时以当前文件初始化）。
- **补丁生命周期**仍是 Agent/Web 修改流程的受控通道：`propose_spec_patch`/Web 补丁提案 → 校验/diff → 明确批准 → 不可变 `spec_revisions` → 编译；文件未变时最新已批准补丁修订保持生效；运行中的 run 始终使用自身 `spec.json` 快照，新修订只影响后续 run 或显式 `restart`。本地单用户下文件直改绕过补丁审批是明确的设计取舍（作者可信）。

## Web 使用

![Web 运行详情页（实时工作流图、用量缓存与预算）](docs/images/run-detail.png)

![运行中的实时节点工作（模型思考、输出增量、工具调用参数与结果）](docs/images/run-live.png)

![节点工作日志与规范 JSON 入口（modelOutput、输入/输出引用、预算）](docs/images/run-worklog-json.png)

![Findings / Fixes 与版本 Diff](docs/images/run-findings.png)

![版本目录与 Diff](docs/images/run-versions.png)

▶ 演示视频：[demo.mp4](demo.mp4)（约 43 秒，1440×900；真实模型 `deepseek-flash`，思考挡位 high）

> 演示使用与内置 `review-fix-loop` 同结构的自定义 Spec（`limits.maxToolRounds=80`）：视频前段的实时节点片段来自录制时启动的演示运行 `r-20261231-3140`；完成视图来自真实模型运行 `r-20261231-222a`：`encode → review（首审 3 项 findings：严重 1、建议 2，其中 1 项阻塞）→ fix → review（复审通过，仅 2 项建议）`，产出 `code_v1 → code_v2`（14 次模型调用，缓存命中 75.4%）。视频依次展示运行中实时节点面板（模型思考、输出增量、工具调用与结果）、约 6 秒完整工作流图（全部节点状态与回边）、完成后 WorkLog `modelOutput` 与规范 JSON 入口、Findings/Fixes 与版本 Diff。为便于稳定展示修复闭环，该演示 Spec 的编码角色第一轮保留 TODO 缺陷交由审查发现并修复。

1. 启动服务并自动打开浏览器：

   ```bash
   pnpm crw2                     # 等价于 pnpm crw2 serve
   # 不自动打开浏览器 / 指定端口：
   pnpm crw2 serve --no-open --port 4517
   ```

   终端会打印 `crw2 服务已启动：http://127.0.0.1:<port>/?token=<一次性 token>`。页面用 token 换取 HttpOnly cookie；token 会立即从地址栏移除。

2. **设置页**：确认默认模型（`modelRef`，留空使用环境变量/默认模型）、思考挡位、默认轮次/配置校验上限 limit（仅参与 `default ≤ limit` 一致性校验，不限制单次 `--max-iter` 或消息提取轮次）、权限模式、`--no-exec`/并行审查/仅严重等默认值；可点“测试模型连通性”和“导入旧 ~/.crw 配置”。API key 不在此页，按上一节方式配置。
3. **运行记录页**：选择工作流（`review-fix-loop` / `parallel-review` / 自定义模板）并输入需求启动运行（既有代码文件用 CLI `-f`）；点进运行详情：
   - **顶部**：运行标题（状态/可能已中断）、用量/缓存/预算摘要 chip、固定操作栏（`continue` 续跑中断运行、`restart` 从版本新建运行、取消、导出 Markdown/JSON 报告）；
   - **概览与工作流图**：实时节点状态、图例与缩放，点击节点联动到节点面板并按节点过滤工作日志；Mermaid 源码可展开；
   - **时间线 / 节点**：运行中在节点面板“实时工作”区查看模型思考（供应商提供的 reasoning）、流式输出增量与最终回答、工具调用参数/结果、状态与耗时；节点结束后展示该尝试的不可变工作日志（含 `modelOutput`、工具调用、usage 与缓存命中、错误/重试、上下文纪元，SSE 断线时显示自动重连提示）。“查看规范 JSON”可展开完整 `WorkLogRecord`，“下载 JSON”经 `GET /api/runs/:id/worklogs/:recordId?download=1` 保存（实时增量不落盘不重放，刷新/重连由持久事件与工作日志兜底）；
   - **计划与决策 / 审批记录**：动态计划、拒绝原因、审批历史（含删除审批 path/hash/size/reason）；
   - **findings / fixes**：按严重级别筛选，点击“查看版本”跳转到包含该文件的最新版本并加载文件内容与版本 diff；
   - **版本**：查看 `code_v1` → `code_v2` diff 与文件内容；
   - **外观与可访问性**：顶栏/设置页可切换主题（跟随系统 / 浅色 / 深色，本地持久化）；审批弹窗支持 Tab 焦点陷阱、Esc 关闭/稍后处理；响应式断点：≤1100px 紧凑布局、≤900px 侧栏转为顶部导航、≤720px 表格横向滚动与弹窗自适应。
4. **会话页**：新建会话（可绑定工作区启用项目级角色记忆），空状态给出示例提示词；输入消息由 `orchestrator` 路由到 `code` / `review` / `review_fix` / `ask`；每轮生成独立运行记录，跨轮版本连续；运行中显示实时事件与 SSE 断线提示；可恢复历史会话。
5. **工作流与补丁页**：查看内置/自定义 Spec、mermaid（支持一键复制）、修订历史；提交 JSON Patch 提案并审批/拒绝；查看无效 `workflows/` 文件错误，并用“校验 Spec”表单粘贴 JSON/YAML 校验并返回 mermaid。
6. **角色记忆页**：按角色/作用域查看条目、搜索、追加 `correct` 编辑、触发整理、回滚整理批次。

安全边界：服务只绑定 `127.0.0.1`；所有 `/api/*` 需要 cookie（或 `Authorization: Bearer <token>`），仅 `GET /api/health` 与 `POST /api/auth/session` 免认证；静态资源带严格 CSP；默认非交互 CLI 的所有审批请求 fail-closed 拒绝并记录原因。

## CLI 使用示例

```bash
pnpm crw2 run "写一个命令行四则运算计算器，除数为 0 时报错提示"
pnpm crw2 run -f path/to/source.py
pnpm crw2 run "需求…" --max-iter 2 --rounds-mode exact --parallel-review --out ./out --no-stream
pnpm crw2 run "需求…" --no-exec --permission-mode ask --thinking high --model <name> --provider <provider>
pnpm crw2 run "需求…" --workspace .      # 绑定工作区（项目级角色记忆作用域）
pnpm crw2 run --spec ./my-workflow.yaml --input '{"requirement":"审查…","topic":"自定义 key"}'  # 自定义 Spec 初始 state（按声明校验）
pnpm crw2 review src/                       # 整项目一次会话审查
pnpm crw2 review a.py --json                # 内联快审 + 结构化输出（严重才退出 1）
pnpm crw2 review a.py --spec ./single.yaml  # 自定义单审查工作流（须声明 review_result 等）
pnpm crw2 review a.py b.py --per-file -o r.md
pnpm crw2 chat -f path/to/source.py         # 以既有代码开始会话
pnpm crw2 chat "你好" --spec ./chat.yaml    # 自定义会话工作流（须声明 user_message/orchestrator_route）
pnpm crw2 chat --resume <sessionId> "继续"  # 恢复会话（新轮为独立 run）
pnpm crw2 sessions / pnpm crw2 runs / pnpm crw2 show <id>
pnpm crw2 continue <runId>                  # 续跑被中断的同一 run（checkpoint + 步骤日志）
pnpm crw2 restart-from-version <runId> [--from-version <n>]   # 从版本新建 run（fresh context / parent_run_id）
pnpm crw2 resume <runId>                    # restart-from-version 兼容别名（旧语义）
pnpm crw2 graph --spec review-fix-loop      # 导出 mermaid
pnpm crw2 config show [--json] | config test | config set ... | config import
pnpm crw2 eval [--json] [--fixture <id>]    # 确定性工作流端到端评测（不联网）
pnpm crw2 uninstall                         # 分级确认卸载（数据目录/工作区护栏）
pnpm crw2 serve                             # 本地 Web 服务
```

退出码：`run`/`continue`/`restart-from-version`（`resume`）`0` 干净、`1` 达限仍有阻塞、`2` 运行错误；`chat` `0/1/2` 由最后一轮决定（无轮次为 `0`）；`review` `0/1/2`，**仅 `--json` 模式且存在【严重】时退出 `1`**；`config test` `0/1/2`；`config show` `0/2`；`graph` `0/2`；`show` `0/2`（记录缺失/损坏/取消=`2`，主记录损坏时从日志/产物降级展示并标注）；`runs`/`sessions` 记录读取恒 `0`（参数/用法错误=`2`）；`uninstall` `0/2`；`eval` `0/1/2`。

`--out <dir>` 成对复制最终版本（`<out>/code_final/` 含 `manifest.json`）与 `report.md`，重名成对加 `_2`/`_3`；导出失败仅 stderr 警示，不改变 run 退出码；无版本产物时提示跳过。`--no-stream` 关闭增量渲染。续跑继承：`severe-only`（与父取或）、轮次设置与 `--parallel-review` 继承，`--no-exec` 不继承。非交互审批一律 fail-closed 拒绝并记录原因。

`uninstall` 依次确认并清理：程序/垫片 → 用户 PATH 条目 → `env-vars.json` 登记的 `CRW2_*` 环境变量 → 数据目录；确认前零删除；护栏拒绝文件系统根、Git 仓库、用户主目录、当前目录上级、符号链接/联接点，以及与任何已登记工作区互相包含的数据目录；永不触碰工作区；仅交互式终端，不提供 `--yes`；退出码 `0` 完成/取消、`2` 存在未完成清理或护栏拒绝。

## 评测（eval）

`eval/cases/*.json` 是声明式端到端用例（工作流 + 输入/种子文件 + 脚本化模型步骤 + 断言），`pnpm crw2 eval` 使用 fake `CoreRuntimePort` 与 `ScriptedChatModel` 在隔离临时目录运行（不发起网络请求），断言：

- **产物**：版本列表、manifest/指纹一致性、版本内文件存在/内容包含/排除；
- **契约**：`review_result` / `fix_result` 契约校验、终态状态/state 子集、findings/fixes 数量；
- **轨迹约束**：模型调用次数上下限、必需/允许/禁用工具、工具事件数、节点工作日志数、单次执行最大尝试数、相邻重复请求检测、拒绝审批决策数；
- **成本与缓存**：模型调用次数、输入/输出/缓存 token、缓存命中率上下限。

报告支持 Markdown（默认）与 JSON（`--json`），也可用 `-o` 写文件。仓库内置 8 个用例：`review-fix-loop`、`existing-code-fix`、`contract-retry`、`parallel-review`（并行 fan-out + 去重 merge + fix）、`human-approval-approve` / `human-approval-deny`（自定义 Spec 文件 + 交互审批批准/拒绝分支）、`chat-session-ask`（orchestrator 路由）、`custom-workflow-composition`（自定义 Spec 引用同目录自定义子工作流）。用例字段：`workflow`（内置模板 id）或 `spec`（相对用例文件目录的 JSON/YAML Spec 路径）二选一，可选 `approvalDecisions: [{decision, reason?}]` 为 `human_approval` 节点提供交互决定序列；`spec` 模式下同目录其他自定义工作流作为 `knownTemplates` 可用。

## 配置与数据

- 数据目录：`CRW2_HOME` 或 `~/.crw2/`（`models.json`、`settings.json`、`env-vars.json`、`workspaces.json`、`workflow-author-state.json`、`runs/`、`sessions/`、`memory/`、`workflows/`、`db.sqlite`）
- 环境变量：`CRW2_HOME`、`CRW2_<PROVIDER>_API_KEY`、`CRW2_MODEL`、`CRW2_BASE_URL`、`CRW2_EXEC_TIMEOUT`、`CRW2_MAX_CONTEXT_TOKENS` 等
- 运行目录（`runs/<runId>/`）：`run.json`、`state.json`、`spec.json`、`log.jsonl`、`worklogs/<executionKey>/<attemptKey>.jsonl`、`workspace/code_vN/` + `manifest.json`、`.staging/<executionKey>/<attemptKey>/`（尝试期间临时存在）
- 设置语义：Web 设置页与 CLI 参数共用同一套校验（思考挡位、轮次、权限模式、模型/供应商）。轮次约束：配置 `rounds: {default, limit}` 满足 `0 ≤ default ≤ limit ≤ 20`；CLI `--max-iter` 0–10；消息提取值夹取 10 并标注；违规报错不静默夹取。`limit` 是配置一致性上限（仅约束 `default ≤ limit`），不限制单次 `--max-iter` 或消息提取轮次
- `thinking`/`modelRef`/`disableExec`/`memory.enabled` 已接入运行路径；`permissionMode`（角色未显式声明权限时的回退）、`compaction.threshold`（节点未设置阈值时的回退）、`command.timeoutMs`（`run_command` 未传超时时的回退）也作为默认值接入运行路径；Spec/节点/CLI 显式值优先
- 旧版导入：仅 `~/.crw` 的 models/settings 配置经 `pnpm crw2 config import` 幂等导入（冲突保留目标值并列出、不复制旧目录）；旧 `runs/`/`sessions/` schema 不兼容，不导入（Won't）
- API key 只存在于用户侧配置/环境变量与进程内存；仓库内不得出现真实密钥，日志/错误文本掩码 `sk-*`

## 常见问题（FAQ）

- **`pnpm crw2 config test` 报“未配置可用模型或 API key”**：未设置 `CRW2_DEEPSEEK_API_KEY`（或对应供应商变量），或 `models.json` 里没有可用 `api_key`/环境变量；按“快速开始”第 2 步配置后重试。
- **报 `unknown_provider` / `unknown_model`**：`models.json` 的 `default` 必须是 `Provider/model` 且供应商/模型在该文件 `providers` 中声明；环境变量模式下模型名需匹配内置预设或设置 `CRW2_MODEL`。
- **Windows PowerShell 环境变量不持久**：`$env:...` 只影响当前窗口；可写入 `models.json` 或用户环境变量。
- **`crw2` 命令找不到**：未全局链接时请用 `pnpm crw2 ...`；或执行 `pnpm --filter @crw2/cli link --global`。
- **端口被占用 / 浏览器没弹窗**：`pnpm crw2 serve --port <n>` 指定端口；`--no-open` 不自动打开，手动访问终端打印的带 token URL。
- **Web 里没有 API key 输入框**：按设计 key 只在环境变量/`models.json`；Web 设置页可改默认模型与运行参数并测试连通性。旧配置可点“导入旧 ~/.crw 配置”。
- **`pnpm crw2 run` 报 `budget_exhausted`（工具轮次预算耗尽）**：内置模板 `limits.maxToolRounds` 默认 20，复杂需求或真实模型多次工具探索可能达限；可复制内置 Spec 调高 `limits.maxToolRounds`/`maxTotalTokens` 放入 `~/.crw2/workflows/<id>.json` 后用 `--workflow <id>` 运行（演示视频即使用同结构高预算自定义 Spec，可在 Web 工作流页查看其 Spec 与 mermaid）。
- **`pnpm crw2 run` 为什么有时出现 `node.retried` / 审批拒绝？** 契约校验严格，模型首次输出不合契约会附错误清单重试一次（失败尝试标 `abandoned`）；`ask` 权限下高风险命令在非交互 CLI 会被 fail-closed 拒绝并记录原因——需要自动执行可用 `--permission-mode auto/full`，不需要命令执行用 `--no-exec`（ reviewer 等角色工具集也可由 Spec 裁剪）。
- **`review` 整项目为何提示文件过多**：整项目模式受版本种子限额（20 文件 / 单文件 256 KiB / 总量 1 MiB）；可用 `--per-file` 逐文件隔离审查（不限制文件数/总量，仍限单文件 256 KiB 与最多 2000 个文件/任务）。
- **`continue` 后为什么仍是 `interrupted`**：存在待定审批时 `continue` 不消费审批，保持 `interrupted`；请在 Web 或交互模式处理审批。非交互 CLI 审批一律 fail-closed 拒绝。
- **运行中节点面板为什么没有“思考过程”？** 思考过程只在供应商/核心实际返回 reasoning（例如开启思考挡位且模型支持）时展示，不伪造；否则只显示输出增量/最终回答与工具调用。实时增量不落盘不重放，节点结束后以不可变工作日志为准（`modelOutput` 记录最终输出与供应商提供的思考摘要）。
- **角色记忆为什么单次 `run` 不生效**：角色记忆需要作用域（会话/项目）；单次 `run` 加 `--workspace <dir>`（登记到 `workspaces.json` 并作为项目作用域）即可启用记忆工具；未绑定作用域时运行时会隐藏 `memory_search`/`remember` 工具，避免模型白调报错。Web 会话绑定工作区或 `chat` 会话同样可用。
- **Windows 路径/换行问题**：仓库使用 `.gitattributes` 统一 LF；运行目录路径会出现在 `show` 输出中，请使用引号包裹含空格的路径。

## 限制

- 命令执行非沙箱（复用 core 边界）；敏感代码请用 `--no-exec` 或 `ask` 权限模式
- 不支持多用户/远程部署/沙箱/Docker/PDF/图片理解/向量/语义记忆
- 明确 Won't（v0.1 不做）：拖拽式工作流编辑器（仅 Spec 查看/校验/补丁审批）、跨项目共享角色记忆（project scope 按项目隔离）、PTY 持久 shell/后台进程、旧版 runs/sessions 迁移（schema 不兼容；仅 models/settings 配置幂等导入）、Web 设置中的供应商/API key 管理（key 仅经环境变量/`models.json`/旧配置导入；Web 不提供记忆物理删除）、抽取 NodeType/Tool 注册表（固定 7 类节点 + Spec 扩展角色/工作流/契约）、mermaid 实时图形渲染（源码展示 + 一键复制）
- 事件/时间线/长工作日志列表不提供 DOM 虚拟化（API 支持分页/游标；当前本地单用户与演示规模下直接渲染；关键 Web 交互由 Playwright e2e 覆盖，单测为纯函数/SSR，不引入 jsdom/Testing Library）
- `workflow-author-state.json` 首次缺失时按当前文件哈希初始化，不追溯此前文件变更；如需严格追溯需增加扫描状态表（v0.1 Won't）
- 会话轮次血缘使用 `previous_run_id`（不进入 `parent_run_id` run 树）；`parent_run_id` 仅表示真实子 run（子工作流/计划/重启）
- CLI `continue` 遇待定审批保持 `interrupted`（不消费审批；需在 Web/交互模式处理审批）；非交互审批 fail-closed 拒绝
- `pnpm crw2 review` 整项目模式受版本种子限额约束（20 文件 / 单文件 256 KiB / 总量 1 MiB）；`--per-file` 逐文件隔离审查不受批量文件数/总量上限约束（仍受单文件 256 KiB 与最多 2000 个文件/任务限制）
- 实时增量事件（`message.delta` / `reasoning.delta` / `message.completed` / Agent 的 `tool.started` / `tool.completed`）为 best-effort：无 `seq`/`id`、不落盘、断线重连不重放，重连后以持久事件表与不可变工作日志为准；`tool` 节点的工具事件仍为持久事件。思考过程仅在供应商/核心返回 reasoning 时展示，不伪造
- Web `continue`/`restart` HTTP 请求同步等待运行终态；`/api/reviews` limit 上限 200（默认 50，支持 offset 分页）
- `pnpm crw2 uninstall` 仅交互式终端；POSIX 下只清理 crw2 托管配置块中的 PATH/环境变量条目，托管块外条目需手动处理
- 工作流行为依赖模型能力；审查结论仅供参考，不能替代人工评审

## 开发

当前版本 `0.1.0`；vendor 同步 `code-review-agent2` 最终提交 `58a324a`（148 文件、`patches: []`）。

```bash
pnpm install --frozen-lockfile
pnpm -r typecheck
pnpm -r lint
pnpm -r test
pnpm -r build
pnpm verify:vendor        # 校验 vendor/agent-core 与 VENDOR.json 一致
pnpm crw2 eval            # 运行确定性评测用例（8 个，不联网）
node scripts/sync-agent-core.mjs --from ../code-review-agent2 --ref <commit>  # 从上游 code-review-agent2 同步 vendor
```

测试内禁止真实网络（LLM 一律 mock/fake port）。各包测试（Vitest）覆盖 workflow / server / web / cli；当前共 754 个测试（workflow 510 / server 61 / web 108 / cli 75），`packages/server/test/m5-e2e.test.ts` 使用 Playwright 覆盖 Web 关键路径（含运行中实时节点流与工作日志 JSON 下载），`pnpm crw2 eval` 8/8 通过。
