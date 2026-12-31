# Design.md — code-review-workflow2（`crw2`）

> 本文描述**已实现**的架构与契约（M0–M6 全部交付）。交付文档为 `README.md` 与本文；`AGENTS.md` 与 `docs/PROGRESS.md` 为本地开发辅助文档（不随仓库分发）。
>
> 名词约定：**H1** = 项目 1 `code-review-agent2`（提供 `@cra2/core` / `@cra2/protocol`，本仓库只读 vendoring）；**H2** = 本项目 `code-review-workflow2`（`crw2`）。

平台环境：Windows + Git Bash（兼容 PowerShell / CMD）；Node.js ≥24，pnpm workspace。

## 目录

1. [概述与目标](#1-概述与目标)
2. [范围](#2-范围)
3. [总体架构](#3-总体架构)
4. [核心概念](#4-核心概念)
5. [工作流 Spec 与编译器](#5-工作流-spec-与编译器)
6. [契约与验证](#6-契约与验证)
7. [记忆系统（按角色）](#7-记忆系统按角色)
8. [节点上下文与缓存（按节点）](#8-节点上下文与缓存按节点)
9. [与 H1 的复用与 vendoring 契约](#9-与-h1-的复用与-vendoring-契约)
10. [运行记录、产物与审计](#10-运行记录产物与审计)
11. [会话与编排器](#11-会话与编排器)
12. [服务端、协议与 Web](#12-服务端协议与-web)
13. [CLI](#13-cli)
14. [配置与数据目录](#14-配置与数据目录)
15. [测试与评测](#15-测试与评测)
16. [关键决策记录（ADR）](#16-关键决策记录adr)
17. [风险与限制](#17-风险与限制)
18. [里程碑（H2）](#18-里程碑h2)
19. [与 H1 的接口边界（摘要）](#19-与-h1-的接口边界摘要)

## 1. 概述与目标

`code-review-workflow2` 是原 Python CLI 项目 `code-review-workflow` 的 **TypeScript + Web 重做版**：
一个本地单用户、以浏览器为主要交互形态的 **多 Agent 代码审查工作流平台**。它把“编码 → 审查 → 修复”的闭环做成**可声明、可验证、可恢复、可审计**的工作流系统，同时通过 `CoreRuntimePort v1` 复用 `code-review-agent2` 的核心能力（vendoring `packages/core` 与 `packages/protocol`）。

核心增强（相对旧版）：

- 概念拆分：**角色（Role）与节点（Node）解耦**——**记忆按角色**，**上下文按节点**；同一角色可出现在多个节点，节点不共享上下文但可共享同一份角色记忆；
- **节点上下文三层标识**：`contextKey`（持久逻辑上下文）/ `executionKey`（一次执行）/ `attemptKey`（一次尝试）；消息物理只追加并标注 `committed`/`abandoned`；前缀/规格/提示词/工具漂移或压缩开启新纪元（epoch）；
- **节点工作日志**：每次节点尝试产生不可变、可查账的 `WorkLogRecord`（版本化信封：输入引用、前缀指纹、决策、输出、工具事件、审批、记忆、用量与缓存命中、预算变化、耗时、重试与失败原因；`human_approval` 中断时另写一条 `interrupted` 记录，恢复后追加最终 outcome 记录）；
- **声明式工作流规格（Workflow Spec）→ 编译为 LangGraph StateGraph**：支持分支、循环、并行、汇合、人类审批、子工作流与编排器节点；内置模板（编码审查修复循环、并行双视角审查、单审查、会话编排）；
- **动态编排与 Spec 补丁**：`orchestrator` 无工具注册表，只输出 Zod 校验的计划；计划不修改运行中的图，由引擎物化为不可变计划子 Spec/有界子 run；`propose_spec_patch` 只能提案，经校验、diff、审批后生成新 Spec 版本并编译；
- **持久化执行**：write-ahead 尝试记录、步骤日志与幂等键、审批恰好一次消费、staging 版本提交、崩溃重启重放与恢复；
- **分层角色记忆**：canonical append-only 事件日志（`events.jsonl`）+ 可重建 SQLite FTS5 投影 + 只读 `MEMORY.md` 投影；候选提取 → 代码校验/对齐/提交；FTS5 中文 trigram + LIKE 回退；显式召回评分；确定性压缩整理与补偿回滚；
- **上下文缓存友好**：角色前缀稳定、节点历史只追加（失败尝试标 `abandoned` 不进入提示词）、动态状态/记忆尾部注入、阈值压缩新纪元、逐调用缓存命中统计；
- **Web 可视化运行**：工作流图实时状态、时间线、节点详情、findings/fixes/版本产物、会话与续跑、审批、记忆查看、规格/计划/补丁查看与审批；
- **节点创建工具链**：内置 7 类节点（固定枚举）；通过 Spec 补丁（可校验/可回放/可回退）增删节点/角色与流程；新增节点类型需改核心源码并定义其严格 Zod 配置 schema；Spec 可扩展角色、自定义工作流与契约；Agent/编排器只能提出计划或 Spec 补丁，不能绕过校验执行任意代码。

本仓库同时是课程作业 2 的重做提交物；不引入多用户/远程部署/沙箱。

## 2. 范围

### 2.1 Must

| 领域 | 必须能力 |
|------|----------|
| 复用 | 源码 vendoring `code-review-agent2` 的 `packages/core` 与 `packages/protocol`；`VENDOR.json` 记录来源 commit/逐文件 sha256/patches；同步与校验脚本；通过 `CoreRuntimePort v1`（§9.1）接入配置/LLM/工具/权限/上下文助手/任务运行时；API 兼容契约测试与 core 入口兼容检查；H2 不重写工具/LLM/配置/运行时 |
| 工作流 | 声明式 Spec（Zod 校验，含 `orchestration` 与按节点类型判别的节点配置）编译为 LangGraph `StateGraph`；节点/边/条件/并行/汇合/循环上限；SqliteSaver checkpoint 与中断续跑；持久化执行（write-ahead、步骤日志、幂等审批、staging 版本提交）；图与 mermaid 导出 |
| 节点类型 | 固定 7 类：`agent`、`tool`、`gate`、`merge`、`human_approval`、`subworkflow`、`orchestrator`（受约束的路由/计划，无工具注册表）；Spec 可扩展角色/工作流/契约，新增节点类型需改核心源码；`propose_spec_patch` 仅提案 |
| 角色 | `encoder` / `reviewer` / `fixer` / `orchestrator` 内置；角色含提示词模板、工具集、权限档案、记忆命名空间、默认模型/思考挡位 |
| 节点上下文 | `contextKey`/`executionKey`/`attemptKey` 三层身份；按节点持久上下文（消息历史/前缀/状态栏/压缩策略）；消息物理只追加并标注 `committed`/`abandoned`；同节点同纪元重复执行只追加；规格/提示词/工具漂移或压缩开启新纪元；不同节点永不共享消息历史 |
| 角色记忆 | 按角色独立；canonical append-only 事件日志 `memory/roles/<roleId>/events.jsonl` + 可重建 SQLite FTS5 投影 + 只读 `MEMORY.md` 投影；键 `(roleId, scope, sessionId|projectId)`；候选→校验→脱敏→对齐→提交；FTS5 中文 trigram + LIKE 回退；显式召回评分；确定性整理与补偿回滚；UI 编辑追加 `correct` 事件 |
| 工作日志 | 每次节点尝试一条不可变 `WorkLogRecord`（`human_approval` 中断时另加 `interrupted` 记录，恢复后追加最终 outcome 记录；版本化信封、三层标识、输入/输出引用、决策、工具事件、审批、记忆、usage/缓存、预算变化、错误/重试）；JSONL 投影 + SQLite 索引；Web 可查 |
| 契约 | 审查 findings JSON、修复 fixes JSON、编码产物 manifest 校验；失败附错误清单重试一次；空 findings 的执行证据门禁；干净判定；删除申请作为独立审批资源（path/hash/size/reason）经确认后恰好一次应用；版本指纹校验 |
| 产物 | 每节点尝试只写 `.staging/<executionKey>/<attemptKey>/`；引擎校验限额并原子分配 `code_vN/`（整版本快照 + manifest + sha256，旧版本只读）；失败尝试不产生可见版本；审查/修复 JSON、报告 Markdown；续跑/重启按语义复制起点版本 |
| 会话 | 编排器节点（独立角色、无工具注册表）路由 `code/review/review_fix/ask` 与受限动态计划（不可变计划子 Spec/有界子 run）；会话档案、每轮完整运行记录、跨轮版本号连续、会话恢复；run 级 `continue` / `restart-from-version` |
| 配置 | 复用 core 配置（`~/.crw2/models.json`、`settings.json`、`CRW2_*` 环境变量、预设、思考挡位、key 存储与自检）；轮次约束与 Web/CLI 语义一致；旧 `~/.crw` models/settings 幂等导入 |
| Web | 运行/会话列表与详情、实时工作流图、时间线、节点详情（输入/输出/工具/日志/usage/缓存）、变更与 diff、findings/fixes、角色记忆、设置、审批（删除/人工确认/高风险命令）、Spec/计划/补丁与修订历史查看/审批 |
| CLI | `crw2`：`serve`、`run`、`chat`、`review`、`runs`、`sessions`、`show`、`continue`、`restart-from-version`（兼容别名 `resume`）、`graph`、`config`、`eval`、`uninstall`；保留退出码约定与旧版 parity（§2.4） |
| 测试 | Vitest 单测/契约/引擎集成/崩溃恢复/SQLite 并发（假 LLM、假节点、fake `CoreRuntimePort`）、`eval/cases` 与脚本化端到端夹具、Playwright 关键路径、eval 报告；无真实网络 |

### 2.2 Should

- 并行双视角审查（正确性 + 安全性）与去重合并模板；
- `--out` 成对导出最终版本与报告；`--no-stream`；`chat -f` / `--resume`；`crw2 show` 详情；`graph` mermaid；
- 思考挡位与预设沿用 core；**设置语义一致**：Web 设置与 CLI 参数对思考挡位、轮次约束、权限模式、模型选择共用同一套校验/默认值/夹取规则；
- 运行/会话搜索、清理、导出；`crw2 uninstall` 数据目录清理护栏；
- 旧版 parity（§2.4）其余项；
- 工作流 Spec 的 Web 查看、校验错误展示、修订历史与补丁审批（不做拖拽式编辑器）。

### 2.3 Won't（本仓库）

- 多用户、远程部署、沙箱、Docker；
- 拖拽式工作流编辑器（v1 仅 Spec 文本/JSON 查看 + 可视化运行图 + 补丁审批）；
- PDF/图片理解；向量嵌入（留接口）；
- 在 Workflow 内重新实现一套工具/LLM/配置/Agent 运行时（必须经 `CoreRuntimePort` 复用 core，避免双份漂移）；
- 与旧 Python 版记录格式兼容（新数据目录新 schema）；**不导入旧 `~/.crw` 的 runs/sessions、不复制旧目录**（仅 models/settings 配置幂等导入）；
- 允许 Agent/编排器直接改写运行中的工作流图、直接写 Spec 或执行任意代码（只能提出计划/补丁，经校验与审批编译）；
- 跨项目共享角色记忆（project scope 按项目隔离）、PTY 持久 shell/后台进程、旧版 runs/sessions 迁移（schema 不兼容）；
- Web 设置中的供应商/API key 管理（key 仍仅经环境变量/`models.json`/旧配置导入）与角色记忆物理删除（仅 append-only `correct`/整理/回滚）；
- 抽取 NodeType/Tool 注册表（v0.1 维持固定 7 类节点 + Spec 扩展角色/工作流/契约）；mermaid 实时图形渲染（源码展示 + 一键复制）；事件/日志列表 DOM 虚拟化（API 分页/游标已支持）。

### 2.4 与旧版 `code-review-workflow` 的 parity 表

| 能力 | 旧版行为 | H2 处置 |
|------|----------|---------|
| `crw2 uninstall` | 分级确认清理程序/垫片 → PATH 条目 → 登记的环境变量 → 用户数据；数据目录删除有文件系统根/Git 仓库/用户主目录/上级目录护栏 | **新增（M6）**：`crw2 uninstall`；保留分级确认顺序；数据目录护栏并额外保证**永不触碰任何工作区目录**；确认前零删除；退出码 0 清理完成或用户取消、2 存在未完成清理失败项 |
| `--out <dir>` | 复制最终版本整目录为 `<out>/code_final/`（含 `manifest.json`）+ `report.md`；重名成对加序号 | **保留**：成对导出 `code_final` + `report`，重名同序号成对递增（`code_final_2/` + `report_2.md`、`_3`…）；导出/复制失败仅 stderr 警示，不改变 run 结论与退出码 |
| `--no-stream` | 关闭流式渲染，阶段整体输出 | **保留**：关闭 CLI 增量渲染（每阶段整体输出）；事件记录与日志不省略 |
| 续跑（旧 `resume`） | 从父运行最新版本新建 run，继承轮次设置；`--severe-only` 与父取或；`--parallel-review` 继承；`--no-exec` 不继承 | **变更**：拆为 `continue`（中断的同一 run/上下文续跑）与 `restart-from-version`（旧语义的新 run、fresh context、`parent_run_id`；CLI 兼容别名 `resume`）；继承规则保留（`severe-only` 取或、rounds、parallel-review 继承；`--no-exec` 不继承）；续跑前校验产物哈希、独占锁、幂等无重复副作用 |
| 陈旧 running 标注 | `status=running` 且记录文件 mtime 超过 30 分钟 → 列表/展示标注“可能已中断” | **保留**：30 分钟无心跳/写入 → 标注 “possibly interrupted / 可能已中断”；不自动改状态、不自动重发 |
| `crw2 show` | 主记录损坏时可从 `log.jsonl`/产物降级展示并标注损坏；退出码 2 | **保留**：主记录缺失/损坏可从日志/产物降级展示但退出码 2；不崩溃 |
| `chat -f` / `--resume` | `-f <文件>` 以既有代码开始会话（与 `--resume` 互斥）；`--resume <会话号>` 恢复会话记忆、版本与轮次设置 | **保留**：CLI 薄入口支持 `-f` 与 `--resume`；`--resume` 恢复会话（新轮为独立 run）；会话内不提供 `--parallel-review` 与 `--out`（传入即参数错误）；完整交互在 Web |
| `review` 形态与退出码 | 单文件/stdin 内联快审；多路径/目录整项目一次会话；`--json` 且存在【严重】才退出 1 | **保留**：按目标自动选内联 vs 整项目（`--per-file` 回退逐文件）；退出 1 仅 `--json` + 严重；完整 0 / 运行错误 2 |
| 配置轮次约束 | 配置 `0 ≤ default ≤ limit ≤ 20`；CLI `--max-iter` 0–10；消息提取值夹取 10；违规报错不静默夹取 | **保留**：配置校验规则不变（违规=配置错误）；CLI 0–10（越界=参数错误）；消息提取夹取到 10 并标注；Web 设置与 CLI 同规则 |
| 会话与并行审查 | 会话模式不提供 `--parallel-review` | **保留**：`chat-session` 不启用并行审查；并行双视角仅作为独立 `run`/模板 |
| 旧数据导入 | 导入旧 `~/.crw` 配置（models/settings）；旧 runs/sessions 不导入 | **明确 Won't**：旧 runs/sessions 与旧目录不导入/不复制（schema 不兼容）；models/settings 通过 `crw2 config import` 幂等导入（冲突规则见 §14） |

## 3. 总体架构

### 3.1 仓库布局与依赖

```
code-review-workflow2/
  vendor/
    agent-core/            # 从 code-review-agent2/packages/core 复制的 TS 源码（vendored）
    agent-protocol/        # 从 code-review-agent2/packages/protocol 复制的 TS 源码（vendored）
    VENDOR.json            # {sourceRepo, sourceCommit, syncedAt, files:[{path,sha256}], patches}
  packages/
    workflow/              # Spec schema、编译器、节点运行时、CoreRuntimePort 适配、角色、记忆、引擎、记录、产物（核心）
    server/                # Hono API、SSE、SQLite 单连接所有者、审批服务、静态托管
    web/                   # Vite + React 19 SPA
    cli/                   # `crw2` 薄 CLI
  scripts/
    sync-agent-core.mjs    # 从 H1 仓库/本地路径同步 vendor/agent-core 并重写 VENDOR.json
    verify-vendor.mjs      # 校验 vendor 与 VENDOR.json 一致
    vitest-setup-no-network.ts  # Vitest worker 网络拦截（仅放行 loopback）
  docs/Design.md
  README.md
```

> 模块拆分说明：`packages/workflow/src` 与 `packages/server/src` 按域拆分为多个模块（workflow：`spec-schema`/`spec`/`compiler`/`conditions`/`state`、`context-*`/`memory-*`/`records-*`/`runtime-*`/`engine-*`/`staging-*`、`sqlite`/`persistence`/`plans`/`spec-patches`/`workflow-registry` 等；server：`app`/`context`/`http`/`errors`/`guards`/`sse`/`static`/`report`/`run-detail`/`workflows-registry` 与 `routes/*`）。下文提到的文件名是职责入口的代表；新增/拆分以实际模块为准。

依赖方向：

```
vendor/agent-core  ←  packages/workflow  ←  packages/server  ←  packages/cli
        (protocol)            ↑                    ↑
                          packages/web（仅 protocol DTO + HTTP/SSE）
```

- `vendor/agent-core` 与 `vendor/agent-protocol` 分别与 H1 `packages/core`、`packages/protocol` 同构（两个包同时 vendoring；`VENDOR.json` 记录两个来源与逐文件哈希）。
- `packages/workflow` 不直接依赖 H1 仓库的 workspace（路径隔离），只经 `CoreRuntimePort` 适配层 import `vendor/agent-core/src/index.ts`（或构建后的包入口）。
- 禁止在 H2 重写工具/LLM/配置/运行时实现；需要新增能力先改 H1 core 再同步（见 §9 同步流程）。
- LangChain/LangGraph 类型只存在于 `workflow`（引擎/节点/CoreRuntimePort 适配）与 `vendor/agent-core`（Agent 运行时）内部，不暴露给 server/web/cli。

### 3.2 运行拓扑

```
Browser SPA ──HTTP/SSE──▶ Hono server (127.0.0.1, token/cookie auth)
                              ├─ SQLite (WAL, single owner; runs/sessions/events/approvals/spec_revisions/
                              │          node contexts/work logs/step journal/budget/checkpoints)
                              ├─ artifacts dir (~/.crw2/runs, .staging, versions)
                              └─ packages/workflow
                                   ├─ SpecCompiler → LangGraph StateGraph (+ SqliteSaver)
                                   ├─ NodeRuntime: AgentNodeExecutor（经 CoreRuntimePort.TaskRuntime）/ Tool / Gate / Merge / HumanApproval / Subworkflow / Orchestrator
                                   ├─ DurableExecutor（write-ahead / step journal / idempotent approvals / staging commit / budget ledger）
                                   ├─ NodeContextStore（contextKey / executionKey / attemptKey; epochs / compaction）
                                   ├─ RoleMemoryService（events.jsonl canonical + SQLite FTS projection）
                                   └─ RecordWriter（run.json / state.json / log.jsonl / WorkLogRecord）
```

请求/数据流（一次 agent 节点的真实调用链）：

```mermaid
sequenceDiagram
  autonumber
  actor User as 用户 / Web / CLI
  participant Server as Hono Server / CLI runtime
  participant Spec as Spec(Zod) + Compiler
  participant Engine as StateGraph Engine
  participant Node as NodeRuntime(agent)
  participant Durable as DurableExecutor
  participant Port as CoreRuntimePort v1
  participant Core as vendor TaskRuntime(H1)
  participant Store as SQLite + 磁盘产物

  User->>Server: 需求 / 既有代码 / 会话消息
  Server->>Spec: validateWorkflowSpec → specHash → compile
  Spec-->>Engine: LangGraph StateGraph + mermaid
  Engine->>Node: 执行节点（contextKey/executionKey/attemptKey）
  Node->>Durable: write-ahead attempt/step intent
  Node->>Node: 组装节点上下文（system + committed 历史 + 状态/记忆尾部）
  Node->>Port: runTask(systemPrompt, tools, history, task, approvals, budget)
  Port->>Core: createTaskRuntime().runTask(...)
  Core->>Core: LLM 调用 + 工具循环（权限/审批/预算）
  Core-->>Port: text + messages + toolEvents + usage
  Port-->>Node: 规范化结果（usage/缓存/审批/工具事件）
  Node->>Durable: step_journal 幂等落账 + 预算结算
  Node->>Node: 解析契约 JSON（失败附错误清单重试一次，标 abandoned）
  Node->>Store: 提交 staging → 原子 code_vN + manifest / state.json / WorkLogRecord
  Engine->>Store: run.json / log.jsonl / events（SQLite 权威）
  Server-->>User: SSE 事件 + 报告/图/diff + 审批弹窗
```

## 4. 核心概念

| 概念 | 定义 |
|------|------|
| Role（角色） | 工作流中的身份与能力档案：提示词模板、可用工具集、权限档案、模型/思考默认、**记忆命名空间**（同角色跨节点共享记忆）。内置：`encoder`、`reviewer`、`fixer`、`orchestrator`；可由 Spec 扩展（引用内置或自定义角色） |
| Workflow Spec | 声明式工作流定义（JSON/YAML + Zod 校验）：`specVersion`、`id`、`name`、`roles`、`nodes`、`edges`、`entry`、`limits`、`orchestration`、`contracts`、`memory`、`metadata`。是流程的唯一真源，可版本化/校验/编译/回放 |
| Node（节点） | 图中的执行单元，按 `type` 判别的联合：`agent` / `tool` / `gate` / `merge` / `human_approval` / `subworkflow` / `orchestrator`；每个类型有严格的 Zod 配置 schema（无自由 `config: Record<string, unknown>`）；含 `role`（agent/orchestrator 必填）、`task`、`inputs`/`outputs`、`contract`、工具覆盖、记忆访问策略、重试/预算配置 |
| Node Context | 节点的持久消息上下文与执行历史。以 `contextKey` 标识（standalone: `runId:nodeId`；session: `sessionId:nodeId`），绑定 `specHash + rolePromptHash + toolSchemaHash`；漂移或压缩即开启新纪元（旧纪元归档）。同一节点多次执行在同一纪元只追加；不同节点永不共享消息历史（身份见 §4.2） |
| Work Log（工作日志） | 每次节点尝试一条不可变 `WorkLogRecord`（版本化信封；`human_approval` 中断时另写 `interrupted` 记录，恢复后追加最终 outcome 记录）：三层标识、输入引用、角色/提示词版本与哈希、前缀指纹、输出引用、决策、工具事件、审批 id、记忆召回/提交、usage（含 cached tokens）、预算变化、耗时、错误/重试；用于查账、调试、评测与报告时间线 |
| Run | 一次工作流执行（`run` 命令、会话的一轮或计划子 run）；含 Spec 版本/哈希、图执行状态、节点执行与尝试、版本目录、findings、fixes、usage、预算、状态 |
| Session | 多轮对话/工作流会话；由 `orchestrator` 角色路由；每轮产出一条完整 Run 记录；跨轮代码版本连续；角色记忆与节点上下文跨轮保留（按 scope/contextKey 绑定） |
| Version dir | `code_vN/` 不可变整版本快照 + `manifest.json`（文件路径/大小/行数/sha256）；节点尝试只写 staging，引擎校验并在提交时原子分配版本号、复制未改文件 |

### 4.1 角色与节点的关系（用户确认的关键口径）

- **记忆按角色**：`RoleMemoryService` 的键为 `(roleId, scope, sessionId|projectId)`；同角色出现在多个节点（如 `reviewer` 同时用于正确性与安全性两个节点）时共享同一角色记忆；不同角色严格隔离。
- **上下文按节点**：每个节点上下文由 `contextKey` 持久标识，有自己的消息（只追加、带尝试状态）、前缀指纹、状态栏、压缩纪元与历史；节点之间不传递原始消息，只通过状态字段、契约产物与工作日志/文件系统交换信息。同一节点在循环各轮次/续跑时延续同一上下文；规格/提示词/工具漂移或压缩开启新纪元。
- **节点工作日志**：节点执行前后由引擎强制写入；即使节点失败/重试也记录；日志只追加，不修改；会话报告与 Web 时间线从日志派生。
- **动态编排**：`orchestrator` 是一个特殊角色节点（无工具注册表，仅结构化输出），可：
  1. 会话路由：把用户消息分类为 `code / review / review_fix / ask` 并选择内置工作流模板与轮次参数；
  2. 高级编排：在 `orchestration` 白名单（允许的模板/节点类型/节点）与预算内，输出 Zod 校验的判别计划；计划**不修改运行中的图**，引擎将其物化为独立的不可变计划子 Spec（自带 `specHash` 与父来源信息）并以有界子 run 执行；不能生成任意代码、不能越权、不能绕过校验/审批/预算。计划、决策与拒绝均入工作日志、mermaid 与 UI；
  3. 节点创建/Spec 修改：通过 `propose_spec_patch` 提交 JSON Patch 提案；经校验、diff、审批后生成不可变 Spec 修订并编译；Agent/编排器只能提案，不能直接改正在运行的 Spec。

### 4.2 节点执行标识（`contextKey` / `executionKey` / `attemptKey`）

| 标识 | 格式 | 语义与生命周期 |
|------|------|----------------|
| `contextKey` | standalone run：`<runId>:<nodeId>`；session：`<sessionId>:<nodeId>` | 持久逻辑节点上下文身份。绑定 `specHash + rolePromptHash + toolSchemaHash`；任一漂移（或压缩）→ 开启新 context epoch（fresh context；旧 epoch 归档只读）。同一节点重复执行在同一纪元内只追加。 |
| `executionKey` | `<nodeId>@<executionNo>` | 节点的一次执行（run 内一次调用 / 循环的一轮）；standalone run 的 `executionNo` 在同一 run 内按节点递增（从 1 起）；session 共享上下文（`sessionId:nodeId`）跨轮时从历史已用的最大 `executionNo` 继续递增，避免轮次间 `attemptKey` 碰撞并保持历史只追加。 |
| `attemptKey` | `<executionKey>@<attemptNo>` | 一次尝试（含重试）；`attemptNo` 从 1 起递增；`maxAttempts` 计总尝试数。 |

- 同一节点在同一纪元内的重复执行（循环轮次、`continue` 同一 run）继续其只追加上下文；不同节点即使同角色也绝不共享消息历史。
- `continue`（中断续跑）复用原 `contextKey` / epoch / `executionKey` / `attemptKey`，按步骤日志重放已完成步骤（不新开 attempt）；中断时未完成的当前尝试继续执行。
- `restart-from-version` 创建新 run → 新 `runId` → 新 `contextKey` 与 fresh context（旧 run 上下文不续用）；会话恢复另按 `sessionId:nodeId` 延续（绑定未漂移时；新轮 tail 独立追加，历史轮次消息作为 committed history 进入提示词）。
- SQLite 的 `node_contexts`、`node_context_epochs`、`node_messages`、`step_journal`、`work_logs`、`approvals` 均持久化这三层标识（见 §10.3）。

## 5. 工作流 Spec 与编译器

### 5.1 Spec 结构（摘要；完整 schema 由 `workflow/spec-schema.ts` Zod 定义、经 `workflow/spec.ts` 重导出并做语义校验为准）

```ts
interface WorkflowSpec {
  specVersion: 1;
  id: string; name: string; description?: string;
  roles: RoleSpec[];           // 引用内置或定义覆盖（id/prompt/promptRef/promptVersion/tools/permissions/memory/model/thinking/orchestration）
  nodes: NodeSpec[];           // 按 type 判别的联合（Zod discriminatedUnion）
  edges: EdgeSpec[];           // from -> to, when?（命名条件/受控表达式）, label?
  entry: string;               // 起始节点
  limits: {
    maxNodeExecutions?: number; maxFixRounds?: number; maxToolRounds?: number;
    maxTotalTokens?: number; maxSteps?: number; maxDepth?: number;
    maxSubworkflowDepth?: number; timeoutMs?: number;
  };
  state?: Record<string, StateKeySpec>; // 声明的 state key/reducer/type/initial；引擎控制键自动合并
  orchestration?: {
    allowedTemplates: string[];
    allowedNodeTypes: NodeType[];
    allowedNodes: Array<{ ref: string; type: NodeType; role?: string }>;
    maxSteps: number;
    maxDepth: number;
    maxPlanBudget: { maxTokens?: number; maxToolRounds?: number; maxNodeExecutions?: number };
  };
  contracts?: Record<string, JsonSchemaRef>;
  memory?: { enabled: boolean; read: 'role'|'none'; write: 'role'|'none'; topK?: number };
  metadata?: { tags?: string[]; templateOf?: string };
}

type NodeSpec =
  | { type: 'agent'; id: string; role: string; task: string; inputs?: string[]; outputs?: string[];
      contract?: string; tools?: { allow?: string[]; deny?: string[] }; memory?: MemoryAccess;
      config?: AgentNodeConfig; retry?: RetryPolicy; budget?: NodeBudget }
  | { type: 'tool'; id: string; tool: string; inputs?: string[]; outputs: string[];
      config?: ToolNodeConfig; retry?: RetryPolicy }
  | { type: 'gate'; id: string; condition: string; config?: GateNodeConfig }
  | { type: 'merge'; id: string; strategy: 'findings' | 'fixes' | 'usage'; inputs: string[];
      outputs: string[]; config?: MergeNodeConfig }
  | { type: 'human_approval'; id: string; prompt: string; onDeny?: string; config?: ApprovalNodeConfig }
  | { type: 'subworkflow'; id: string; specRef: string; inputs?: string[]; outputs?: string[];
      config?: SubworkflowNodeConfig }
  | { type: 'orchestrator'; id: string; role: string; task?: string; inputs?: string[]; outputs: string[];
      config?: OrchestratorNodeConfig };
```

按节点类型判别的配置 schema（全部 `.strict()`，未知键/自由 `Record<string, unknown>` 一律编译错误；节点类型固定 7 类，新增节点类型需改核心源码并定义自己的严格 Zod 配置 schema）：

```ts
interface AgentNodeConfig { maxToolRounds?: number; model?: string; thinking?: string; compactionThreshold?: number; memoryWrite?: boolean; baseVersion?: string; }
interface ToolNodeConfig { params: RegisteredToolParams }   // 每个注册 tool 声明的具体 Zod 参数类型，无通配对象
interface GateNodeConfig { namedCondition?: 'clean' | 'not_clean' | 'limit_reached' | 'needs_fix' | 'exact_mode' | 'approved' | 'denied' | 'interrupted' | 'always'; expression?: string; }
interface MergeNodeConfig { dedupeBy?: ['location', 'issue']; severityOrder?: ['严重', '一般', '建议']; }
interface ApprovalNodeConfig { approvalKind: 'delete' | 'manual' | 'command'; autoPolicy?: 'never' | 'policy_allowed'; timeoutMs?: number; }
interface SubworkflowNodeConfig { depthLimit?: number; budget?: NodeBudget; }
interface OrchestratorNodeConfig { mode: 'route' | 'plan'; planContract: 'OrchestratorPlan'; maxPlanSteps?: number; }
```

- 节点 `type`：`agent` | `tool` | `gate` | `merge` | `human_approval` | `subworkflow` | `orchestrator`。
- `orchestrator` 节点：`role` 必须指向 orchestration-capable 角色（内置 `orchestrator` 或显式声明的 orchestrator 角色）；**不暴露任何工具注册表**（工具集为空）；只输出 Zod 校验的判别计划，计划只引用 `orchestration` 允许的已注册模板/节点/节点类型。
- **自定义工作流可组合**：`subworkflow.specRef` 与 `orchestration.allowedTemplates/allowedNodes` 可引用内置模板或 `~/.crw2/workflows` 中已注册的自定义工作流（服务端两阶段加载并注入 resolver；CLI `--spec` / `--workflow` 使用内置模板 + `~/.crw2/workflows` 注册表校验）；`tool` 节点仅支持确定性工具白名单（`copy_version`/`compute_manifest`/`validate_contract`/`fingerprint`/`merge_findings`/`propose_spec_patch`），其余工具须用于 `agent` 节点；`contracts` 支持内置契约名或 JSON-Schema 子集对象（`type`/`enum`/`required`/`properties`/`additionalProperties`/`items`/长度/数值/数组范围），自定义契约在 agent 输出与 `validate_contract` 工具中统一校验；自定义角色只要声明 `memory_search`/`remember` 且节点策略与作用域允许即可使用角色记忆工具。
- `RoleSpec.promptRef` 为 `prompt` 的**字面文本别名**（与 `prompt` 二选一，不读取外部文件；新 Spec 推荐直接使用 `prompt`）。
- agent 节点可选 `config.baseVersion` 指定一个已声明且类型为 `ref` 的 state key，优先于按 `inputs` 自动推断基础版本（该键未提供版本引用时按契约错误失败/重试，不回退推断；其 sha256 同样与 manifest 校验）；未声明 findings 输入的节点不再按 key 名猜测 findings（`findings` 须显式出现在 `inputs`）。
- 条件边使用**命名条件**（`when: 'clean' | 'not_clean' | 'limit_reached' | 'needs_fix' | ...`，由引擎注册的条件函数表求值；或受控表达式 `state.fixRounds < state.maxIterations` 的安全求值器）；禁止任意 JS 代码。
- 校验（编译前）：节点 id 唯一、边端点存在、entry 合法、必填 role 存在、节点 config 按类型严格校验、条件名已注册、循环必须有上限、并行分支写入 key 与 reducer 冲突检查（§5.3）、预算上限、契约存在性、工具子集合法（属于 core 注册工具且被角色允许）、orchestration 白名单/上限合法（`allowedTemplates`/`allowedNodeTypes`/`allowedNodes` 必须引用已注册项）；可读错误列表。
- 编译输出：LangGraph `StateGraph`（按 key 声明的 reducer 的 `State`）+ 节点包装器（统一处理工作日志/重试/超时/取消/usage/预算）+ 条件路由函数 + checkpointer 配置；同时输出 mermaid 与编译产物哈希（`specHash`）。
- 内置模板（`templates.ts`）：
  1. `review-fix-loop`：`encode`（需求输入）或 `ingest`（既有代码）→ `review` → `gate(clean/limit)` → `fix` → `review` 循环；
  2. `parallel-review`：`review_correctness` ∥ `review_security` → `merge_reviews` → `fix` → 双审循环；
  3. `single-review`：输入代码/需求 → `review` → 结束（`crw2 review` 用）；
  4. `chat-session`：`orchestrator` 路由到上述模板/`ask`/受限计划子 run；
  5. `custom` 示例（展示分支/子工作流/人工审批）。
- 版本化：Spec 文件可存 `~/.crw2/workflows/` 或随项目；Run 记录 `specId/specRevision/specHash/完整 Spec 快照`，续跑/回放使用快照，不受后续编辑影响。
- **作者模式 vs 补丁审批**：工作流文件（`~/.crw2/workflows/*.json|yaml` 与内置模板源码）是作者模式的真源——扫描到内容变化即注册/提升新的已批准基础修订（`actor: author`、`rationale` 含 `author-mode`），立即成为生效 Spec 并覆盖旧的已批准补丁修订（改回旧内容同样重新提升；扫描到的哈希持久化在数据目录 `workflow-author-state.json`，跨进程重启生效，状态文件缺失时以当前文件哈希初始化、不追溯此前变更；`getEffectiveWorkflowSpec` 解析前会重新扫描）；补丁生命周期（`propose_spec_patch` → 校验/diff → 明确批准 → 不可变 `spec_revisions`）仍是 Agent/Web 修改流程的受控通道，文件未变时最新已批准补丁保持生效。本地单用户下文件直改绕过补丁审批是明确取舍。
- **并行写冲突静态检查覆盖动态控制键**：除声明 `outputs` 外，review agent（未汇入 findings merge 时）与 findings merge 节点写 `blockingCount`、fix agent 写 `fixRounds`、human_approval 写 `approvalDecision`，并行分支写同一 replace 控制键在校验期报错；`limits` 不声明 `maxParallelBranches`（并发由预算/步数/节点上限约束）。

### 5.2 节点执行模型

- 输入：`state`（只读视图，仅 JSON 可序列化引用/结果）+ 节点配置 + 角色档案 + 节点上下文（当前纪元/已提交消息 + 当前尝试）+ 角色记忆召回片段 + 任务提示词（由模板 + state 关键字段 + 契约要求生成）。
- 输出：节点返回 `delta`（写入 state 的命名 key，经声明的 reducer 合并，§5.3）；产物仅写入 staging（§5.6）；结构化最终响应经契约 Zod 校验；失败按策略重试（§5.5）。
- 执行开始先核对 context epoch 绑定：`specHash` / `rolePromptHash` / `toolSchemaHash` 任一与当前纪元不符 → 开启新纪元（旧纪元归档），不静默复用旧消息。
- 超时/取消：节点级 AbortSignal；取消写 `cancelled` 工作日志与状态快照；已提交产物保留，未提交 staging 丢弃。
- 幂等/恢复：LangGraph checkpointer（SqliteSaver，按 runId thread）保存图 super-step 状态；节点内部步骤由 write-ahead 步骤日志保障（§5.4）；staging 与产物以文件系统 + manifest 为准；恢复先校验产物哈希。
- 并行：fan-out 分支写独立 state key；merge 确定性汇总（§5.3）；每个并行节点有独立上下文与工作日志。
- 节点类型语义：
  - `agent`：经 `CoreRuntimePort.TaskRuntime` 调用无状态单任务循环；工具集合 = 角色工具 ∩ 节点 tools 覆盖（如 encoder: read/write/edit/glob/grep/run_command(可选)，reviewer: read-only + 可选 run_command，fixer: read/write/edit + 可选 run_command）；工具分发经 H2 的暂存/审批/日志包装；记忆工具为角色记忆包装（§7.4）；节点上下文按节点；输出契约见 §6。Agent 节点是进程内循环（createAgent）配持久步骤日志，不把每条消息拆成 LangGraph 节点。
  - `tool`：确定性函数节点（注册表：`copy_version`、`compute_manifest`、`validate_contract`、`fingerprint`、`merge_findings` 等），参数由每个 tool 的 Zod schema 校验，无 LLM。
  - `gate`：纯函数条件路由（clean/limit/exact-mode/needs-fix 等）。
  - `merge`：确定性合并（并行审查等）。
  - `human_approval`：调用 LangGraph `interrupt()` 创建审批资源（如删除文件确认）；Web/CLI 回答后续跑；回答与理由入工作日志；非交互模式下 fail-closed 拒绝并记录（§5.5）；`onDeny` 边决定拒绝后的去向。
  - `subworkflow`：嵌套执行另一个不可变 Spec 快照（深度上限 2，或按 `orchestration.maxDepth`），共享预算/取消信号，子 run 记录 `parent_run_id` 与父来源。
  - `orchestrator`：LLM 角色节点，无工具注册表，只输出结构化路由/计划；输出经 Zod 校验与白名单/预算检查；计划不修改运行图，由引擎物化为不可变计划子 Spec 并以有界子 run 执行（§5.7）；计划、决策、拒绝入工作日志、mermaid 与 UI。

### 5.3 状态、并行合并与预算

- **`WorkflowState` 只含 JSON 可序列化的引用/结果**：不得包含原始消息、LangChain 对象或不可序列化句柄；大内容走 artifact 引用（`{kind, ref, sha256}`）。
- **按 key 声明的 reducer**（编译期校验每个节点输出与 reducer 匹配）：

```ts
type StateReducer =
  | { kind: 'replace' }
  | { kind: 'append'; dedupeBy?: string[] }
  | { kind: 'mergeFindings' }   // 按 (location, issue) 去重：保留更严重者并合并 views
  | { kind: 'sumUsage' }
  | { kind: 'errorLatch' };     // 首个致命错误锁定；决定终态优先级
```

- 写未声明 key、或节点输出 missing/类型不匹配 reducer → 编译期错误（运行期再校验一次）。
- **确定性合并/平局规则**：并行分支按稳定分支 id（Spec 声明顺序 / node id 字典序）归并；findings 按 `(location, issue)` 去重，严重度顺序 `严重 > 一般 > 建议`，合并 `views` 去重排序，随后按“首见分支顺序 → location → issue”重编号 `f-1..f-N`；fixes 合并覆盖全部 finding id；usage 求和。相同输入必须得到逐字节相同的 state（测试锁定）。
- **终态优先级**：`cancelled`（用户取消）> `failed`（任一节点 fatal/契约重试耗尽）> `budget_exhausted` > `interrupted`（等待审批/可续跑）> `completed`；`errorLatch` 记录首个致命错误，兄弟分支被中止后不覆盖它。
- **预算**：由原子“预占 + 结算”账本强制（持久化在 SQLite `budget_ledger`），跨并行分支、子工作流、计划子 run、记忆提取与压缩、orchestrator 调用共享；调用前 `reserve(kind, 估算 tokens/toolRounds/nodeExecutions)`，完成后按实际 `settle`，余额回补。预算耗尽 → 以**不可重试的 `budget` 错误**中止所有兄弟分支与新调用；账本与工作日志记录 `reservation/settlement`。
- **限额优先级**：节点/角色/Spec/全局默认逐层取更严格者（`effective = min(explicit node, role, spec, config default)`）；缺省向下继承；编译期即可判定的冲突直接报错。

### 5.4 持久化执行协议（write-ahead）

适用于节点内步骤、审批与图检查点，目标是崩溃/中断后不重复副作用、不重复消息：

1. **先写意图，再做副作用**：任何副作用（LLM 调用、工具调用、文件写入、命令执行、审批等待）之前，在 SQLite 事务中持久化 attempt 记录与 `step_intent`（含 `contextKey/executionKey/attemptKey`、`specHash`、请求/前缀指纹、输入引用、预算预占、`idempotencyKey`）。提交成功后才执行。
2. **写只落 staging**：文件类工具只写 `.staging/<executionKey>/<attemptKey>/`（§5.6），不触碰版本目录或工作区。
3. **每步提交入日志**：LLM 响应、工具结果、审批决定等每个完成步骤以幂等键写入 `step_journal`（`idempotencyKey = hash(runId, contextKey, executionKey, attemptKey, stepKind, stepSeq/callId)`）；记录请求指纹与响应引用。只有步骤提交后，消息/状态才标记 `committed`（§8.2）。
4. **重入重放**：`continue`/崩溃后重新进入执行时，按 `step_journal` 重放已完成步骤（LLM 响应直接用持久化记录，工具结果直接复用，不重复调用、不重复发出消息、不重复写文件/命令副作用）。若重放时请求指纹（system/tools/history/task）与记录不一致，说明前缀漂移或输入不一致 → 停止重放并报显式不可重试错误（用户可 `restart-from-version`），不静默重跑。
5. **未完成意图的处理**：工具 `step_intent` 已写但无结果提交：只读/幂等工具或仅限 staging 的写入可在新尝试中安全重做；`run_command` 等可能产生外部副作用的工具标记 `interrupted`/`failed`，**不自动重放**（避免重复外部副作用），需显式重试。
6. **审批恰好一次**：审批行主键/唯一约束 `(run_id, node_id, execution_no, attempt_no, tool_call_id)`；决定（批准/拒绝/理由）在单个 SQLite 事务内落盘并标记 consumed；重复决定请求幂等返回既有决定，不重复执行副作用；未消费的 pending 行在 `continue` 时重新呈现，不自动放行。
7. **Agent 节点**：进程内 `createAgent` 循环由上述步骤日志包裹（每次 LLM 调用与工具调用都是持久步骤），而非逐消息拆 LangGraph 节点。
8. **Checkpoint**：`SqliteSaver` 保存图级 super-step 状态与 `interrupt()` 点；最小 checkpointer + interrupt/resume 冒烟在 M1，完整 journal/staging/幂等审批在 M2；会话编排在 M4 只负责组合（§18）。

### 5.5 失败分类、重试、删除审批与续跑语义

- **错误分类**：`retryable | contract | denied | budget | cancelled | fatal`。
  - `retryable`（瞬时网络/限流/可恢复工具错误）与 `contract`（结构化输出/契约校验失败）默认重试一次（即默认总尝试数 2）；`denied`、`budget`、`cancelled`、`fatal` 不重试。
  - `maxAttempts` 表示**总尝试数**（含首次），取值 ≥1；显式配置可改；每次尝试独立写 `WorkLogRecord`，并在上下文里标记失败尝试为 `abandoned`（§8.2）。
  - 重试消耗预算（重新预占/结算）；重试前丢弃该尝试 staging（§5.6）并将工作根复位到尝试开始快照。
- **删除审批**：`FixResult.deleted` 仅是提案。引擎为每个删除创建独立审批资源，含 `{path, sha256, size, reason, findingId?}`，决定（批准/拒绝/理由/actor/time）持久化：
  - 批准 → 在事务/步骤日志保护下恰好一次应用（按当前版本哈希校验；重放看到已应用记录直接跳过）；生成新版本目录；
  - 拒绝 → fix item 状态记为 `skipped` 并写明 note（拒绝记录入日志/报告）；对应 finding 保持未解决；干净判定不变（驳回不改变 findings 集合，run 继续）；不执行删除。
- **续跑语义拆分**：
  - `continue`：恢复**被中断的同一 run**（checkpoint + 步骤日志）；复用 `contextKey`/epoch/`executionKey`/`attemptKey`，重放已完成步骤；等待中的审批保持待定；校验产物哈希与独占锁；不产生重复副作用/消息。
  - `restart-from-version`：旧 `resume` 语义——从最新版本（或显式 `--from-version`）创建**新 run**，记录 `parent_run_id`，fresh context（新 runId → 新 contextKey）；继承规则：轮次设置继承（显式参数覆盖）、`--severe-only` 与父取或、`--parallel-review` 继承、`--no-exec` 不继承；产物哈希先校验。
  - **会话恢复**独立：`chat --resume <sessionId>` 恢复会话、记忆、版本与轮次设置，下一轮是新 run；不混用 run 级 `continue`。
- **锁与校验**：每 run 一个独占执行租约（`run_locks`，owner + 心跳；过期可回收）；并发 `continue`/执行冲突返回冲突错误；续跑前校验 manifest/产物 sha256 与磁盘，漂移/缺失则失败并说明，不静默覆盖。
- **非交互审批**：非交互 CLI 对审批资源一律 **fail-closed 拒绝**，记录原因（如 `non_interactive`）并写日志（无 pending 悬挂）；`human_approval` 节点按 `onDeny` 边决定后续路由；工具审批拒绝以结构化错误回传模型。不提供全局 `--yes`；仅当 Spec/策略显式允许自动决定时可自动放行并完整记录。

### 5.6 版本目录、暂存与提交

- 每个节点尝试只写 `.staging/<executionKey>/<attemptKey>/`（位于 run 目录下）；开始时从固定的 base 版本（或空工作根）复制可写文件到 staging；读取未改文件走只读 base。并发分支各自有独立 staging，不共享写目录。
- 尝试成功/契约通过后，引擎校验限额：文件数 ≤20、单文件 ≤256 KiB、版本总量 ≤1 MiB（可配），路径版本内相对、无 `..`/绝对路径、可解码文本、无越界符号链接；计算 `manifest.json`（version/path/sha256/lines/total_bytes）与版本指纹。
- **原子分配版本**：在版本分配锁/SQLite 事务内取下一个版本号 `code_v(N+1)`，先写临时目录（`code_v(N+1).tmp-<executionKey>-<attemptKey>`）并复制 staging 的变更文件 + base 中未改文件，再 rename/copy 原子落位并写 manifest；旧 `code_vN/` 只读不可变。
- 失败/取消/契约违规的尝试丢弃 staging，**不产生任何可见版本**；提交成功后清理 staging。并行修复者按确定性顺序（分支顺序/执行序号）提交，各自从固定 base 提交，版本号单调递增不跳号、不交错。
- 崩溃恢复：启动对账器清理孤儿 staging/tmp 目录；若 rename 已发生但索引未更新，按目录 manifest 重建版本索引（版本号不重分配、续跑不重复占号）；测试覆盖提交前/后崩溃、并行 fixer、续跑版本编号。

### 5.7 动态编排、节点创建与 Spec 补丁

- `orchestrator` 节点无工具注册表，只输出 Zod 校验的判别计划（`OrchestratorPlan`），只能引用 `WorkflowSpec.orchestration` 中声明的已注册模板/节点类型/节点：

```ts
type OrchestratorPlan =
  | { kind: 'run_template'; template: string; params?: TemplateParams; rationale: string }
  | { kind: 'run_nodes'; nodes: PlannedNodeRef[]; edges: PlannedEdge[]; budget?: PlanBudget; rationale: string }
  | { kind: 'ask'; reply: string }
  | { kind: 'finish'; reply: string };
// PlannedNodeRef 只能引用 allowedNodes/allowedNodeTypes；TemplateParams 按模板 Zod schema 校验
```

- 引擎在执行前校验：schema/判别联合、白名单（`allowedTemplates`/`allowedNodeTypes`/`allowedNodes`）、`maxSteps`、`maxDepth`、`maxPlanBudget`、循环上限与预算；失败即拒绝并记录原因，不执行任何副作用。
- **计划不修改运行中的图**：通过校验的计划由引擎物化为**不可变的计划子 Spec**（含独立 `specHash`、父来源 `parentRunId/parentSpecHash/planRecordId/depth`），再作为有界子 run 执行（共享预算账本与取消信号，记录 `parent_run_id`）；进度与原图分离展示，不动态改写正在执行的 StateGraph。计划、决策、拒绝原因写入工作日志、mermaid 与 UI。
- **非法输出回退**：orchestrator 的非法 JSON/契约不符计为一次模型调用与尝试并写工作日志；引擎附错误清单重试一次；仍非法则降级为 `ask` 回复（记录降级原因与调用计数）。策略拒绝（白名单/预算超限）不重试，记录拒绝并回退 `ask`/结束当前轮。
- **`propose_spec_patch` 生命周期**（Agent/编排器修改 Spec 的唯一通道，只能提案）：
  1. 工具输入：目标 Spec 修订（base revision id）+ RFC 6902 JSON Patch + 理由；限制补丁大小/路径白名单；
  2. 应用到 base 副本 → Zod schema + 语义校验（编译前全部校验项）→ 计算规范化 diff；
  3. 审批策略：默认需要显式用户批准（Web 审批弹窗 / CLI 确认）；仅当 Spec/审批策略显式标注允许自动批准时自动通过并记录 actor/理由；
  4. 通过后写入不可变新 Spec 修订（`spec_revisions` 表：id、workflowId、parentRevisionId、patch、diff、actor、rationale、status `proposed|approved|rejected`、createdAt、decidedAt、decidedBy）并编译验证（编译失败则拒绝、保留旧修订）；
  5. 运行中的 run 继续使用其快照；新修订仅对后续 run / 显式 `restart-from-version` 生效；拒绝/失败记录入工作日志与 UI。
- 所有计划/决策/拒绝/补丁提案与审批在 mermaid 元数据、工作日志与 UI 可见；API 见 §12（`/api/workflows/:id/patches`）。
- 里程碑归属：M1 Spec schema（orchestration + 判别节点配置）；M2 计划执行/审批（计划物化子 Spec/子 run 与审批策略）；M4 orchestrator 路由/计划与 `propose_spec_patch` 生命周期；M5 API/UI。

## 6. 契约与验证

### 6.1 审查契约（ReviewResult）

```ts
interface ReviewResult {
  findings: Array<{
    severity: '严重' | '一般' | '建议';
    location: string;      // 版本内相对路径:行号
    issue: string;
    suggestion?: string;
    uncertain?: boolean;
    views?: string[];      // 并行审查合并时保留来源视角
  }>;
  summary: string;         // 必填；空 findings 时必须说明检查过什么
  // iteration/code_version 若提供必须与权威状态一致；id 由引擎补全 f-1...（合并后确定性重编号）
}
```

- 严格 Zod 校验（severity 枚举、location/issue 非空、summary 非空）；未知字段保留但记录警告；空 findings 必须同时满足“本节点执行期间有成功工具事件/或内联输入已送达”+ 非空 summary，否则判“审查未执行”并按失败（`contract`）重试一次。
- 输出通道：要求模型在最终回答中给出唯一 ```json 围栏（引擎提取；多余围栏/无效 JSON → 契约错误 → 重试一次）；围栏外允许简短说明（不进入 state）。提示词给出可复制 JSON 示例（不含易错的可选字段）与当前权威 `iteration`/`code_version` 值；`iteration`/`code_version` 建议省略，若填写必须与权威状态一致，否则契约失败。
- 修复契约（FixResult）：`fixes: [{finding_id, status: 'fixed'|'partial'|'skipped', note}]` 必须覆盖**必需 finding id**——`up-to` 模式仅阻断 findings（严重+一般；`severe-only` 时仅严重），`exact` 模式覆盖上一轮全部 findings（缺失→重试；未知/重复 id 报错），`skipped` 必须有 note；`deleted?: Array<string | { path, reason?, finding_id? }>` 仅提案，由引擎创建删除审批资源（§5.5），批准后恰好一次应用、拒绝则 fix item 记 `skipped` + note 且 finding 保持未解决；文件改动通过工具写入 staging，引擎按磁盘实际内容计算版本指纹并校验（声称 fixed/partial 但整版本无变化 → 契约违规/重试；文件缺失/空文件/超限 → 重试）。

### 6.2 编码/摄入契约（CodeResult）

- 编码节点（agent，role=encoder）在 staging 工作根用 `write_file`/`edit_file`/`apply_patch` 写代码；最终响应为结构化 CodeResult：`{files: [{path, summary?}]}` 或由引擎按目录 manifest 自动生成；校验：至少 1 个文件、路径版本内相对、大小/数量上限（默认 20 文件/256 KiB 每文件/1 MiB 总量，可配）、可解码文本、无越界；提交时引擎写 `manifest.json`（version/path/sha256/lines/total_bytes）。
- 需求输入：任务提示词内联需求与约束；既有代码输入：引擎将源文件复制进 `code_v1/`（保留相对路径映射）并写 manifest。
- 编码节点可选 `run_command` 自验（按权限/设置）；默认允许静态生成 + 可选测试命令；工具副作用受 §5.4 步骤日志保护。

### 6.3 干净判定与轮次语义（沿用旧版并保持兼容）

- 默认阻塞集 = `严重` + `一般`；`severe_only`/`--severe-only` 放宽为仅 `严重`；`clean = blockingCount === 0`。
- 轮次约束：
  - 配置 `settings.json`：`rounds: { default, limit }` 必须两项齐全、无未知字段、`0 ≤ default ≤ limit ≤ 20`，违规按配置错误（退出码 2）并给修复指引，**不静默夹取**；`limit` 是配置一致性上限（仅约束 `default ≤ limit`），不是 CLI/消息提取的执行上限；
  - CLI `--max-iter`：0–10（越界/非整数=参数错误）；
  - 消息提取值：夹取到 10 并标注；
  - 生效优先级：CLI > 消息提取 > 会话当前 > 配置默认 > 内置 3。
- `rounds_mode`: `up-to`（默认，干净即早退）| `exact`（跑满指定修复轮次，结尾恒为一次审查；干净后修复轮给“打磨”任务）。
- `route_after_review` 顺序：先判达限（`fixRounds >= maxIterations`）→ 再判 exact → 再判 clean → 否则 fix；至少一次审查；未收敛 findings 标记但不中断。
- 退出码（CLI）：`run`/`continue`/`restart-from-version`（`resume`）0=干净完成、1=达限仍有阻塞、2=运行错误；`chat` 0/1/2 由最后一轮决定（无轮次=0）；`review` 0/1/2 且**仅 `--json` 模式存在【严重】时退出 1**；`config test` 0/1/2、`config show` 0/2；`graph` 0/2；`show` 0/2（缺失/损坏/取消=2）；`runs`/`sessions` 记录读取恒 0（无记录打印提示；参数/用法错误=2）；`eval` 0/1/2；`uninstall` 0/2。
- 陈旧运行：`running` 且超过 30 分钟无心跳/记录写入 → 列表与 `show` 标注“可能已中断”，不自动改状态、不自动重发。

## 7. 记忆系统（按角色）

### 7.1 分层与存储

| 层 | 内容 | 位置 |
|----|------|------|
| Node context | 节点消息历史/状态栏/压缩（**不是长期记忆**） | SQLite `node_contexts` + `node_context_epochs` + `node_messages`（三层标识见 §4.2） |
| Role memory | 角色跨轮次/跨节点/跨会话的长期结构化经验与知识 | canonical：`~/.crw2/memory/roles/<roleId>/events.jsonl`（append-only 事件日志）；SQLite FTS 索引为可重建投影；`MEMORY.md` 为只读投影 v1 |
| Run artifacts | 代码版本、审查/修复 JSON、报告、工作日志 | 运行目录（文件系统）+ SQLite 索引 |
| Session memory | 会话级事实（用户目标、设置、轮次链、未决事项）由 orchestrator 维护 | `sessions/<id>/session.json` + 角色记忆 `scope=session` |

### 7.2 角色记忆条目与事件 schema

```ts
interface RoleMemoryEvent {
  eventId: string;
  type: 'add' | 'supersede' | 'expire' | 'use' | 'correct' | 'rollback';
  role: string;
  scope: 'session' | 'project';
  sessionId?: string;   // scope=session 必填
  projectId?: string;   // scope=project 必填（绑定工作区/项目 id）
  entry?: RoleMemoryEntry;   // add/supersede/correct 的条目载荷
  targetId?: string;         // supersede/expire/use/correct/rollback 的目标条目
  actor: 'user' | 'system' | 'node';
  ts: string;                // ISO8601
  reason?: string;
  idempotencyKey: string;    // 去重键，重放/重试不产生重复事件
}

interface RoleMemoryEntry {
  id: string;                       // rm_xxx
  role: string;
  scope: 'session' | 'project';
  sessionId?: string;
  projectId?: string;
  kind: 'semantic' | 'episodic' | 'procedural';
  key: string;                      // 归一化主题键，用于去重/冲突
  content: string;                  // 原子化、可独立更新（≤1000 字）
  evidence: Array<{ type: 'run'|'round'|'finding'|'message'|'user_feedback'|'path'; ref: string; quote?: string }>;
  status: 'active' | 'superseded' | 'expired';
  supersedes?: string;
  validFrom?: string; validUntil?: string;
  importance: number;               // 0..1
  authoredBy: 'user' | 'system' | 'node';
  createdAt: string; updatedAt: string;
  lastUsedAt?: string; accessCount: number;
}
```

- **canonical 是事件日志**：`events.jsonl` 逐行追加，只增不改；当前条目状态由事件折叠得出；SQLite 表/FTS 为可重建投影（记录已处理事件偏移 watermark + 内容 checksum；重建时从 `events.jsonl` 重放并校验 checksum）。`MEMORY.md` 是给人看的只读投影 v1，不从外部直接写入；UI 编辑/纠错追加 `correct` 事件（由事件日志重投影）。每次追加前校验 idempotencyKey 去重。
- **键与作用域**：`(roleId, scope, sessionId|projectId)`。`scope=session` 必带 `sessionId`；`scope=project` 必带 `projectId`（由工作区/项目 id 绑定，不跨项目泄漏）；同角色跨节点共享同一作用域。检索/召回/整理均带三重过滤。
- 角色记忆的内容约束：只存**经验/规则/偏好/摘要/路径引用**，不存 API key/token、不存完整代码（存路径+版本+哈希/摘要）、不存未经验证的猜测（必须带 evidence）。
- **单写者**：每个记忆作用域 `(roleId, scope, scopeId)` 用单写者锁/事务串行追加（SQLite 事务 + 文件锁），分配单调事件序号；并行同角色节点各自读取快照、只经该锁提交，安全不丢事件；不同作用域可并行。读取无锁快照。
- **提取幂等**：节点候选提取以 `(runId, nodeId, executionNo, attemptNo)` 为幂等键，重试/重放不重复提取提交；**失败/取消的节点不自动提交**记忆（候选丢弃，需用户显式操作）。
- 每个角色目录结构：
  - `events.jsonl`（append-only canonical 事件日志：add/supersede/expire/use/correct/rollback）
  - `MEMORY.md`（只读投影；由事件重建，不直接手工改；等价修改通过 `correct` 事件）
  - SQLite `role_memory_index` / `role_memory_fts`（投影，可重建；watermark/checksum 校验）
- `validUntil`/`validFrom`/过期状态在**召回时**按当前时间检查（TTL/validity checked at recall），过期条目不进入注入但仍可审计。

### 7.3 写入路径（记录原则 / 更新规律）

**触发时机**（按信息类型区分）：

1. **用户纠正/偏好**：会话中立即提取候选（orchestrator 或当前节点上报 `memory_candidates` 契约/事件；用户可在 Web 记忆页对既有条目编辑并追加 `correct` 事件、actor=user；不提供直接新增 `add` 事件的 UI 入口）；
2. **节点任务完成**：节点成功结束后，从该节点工作日志/输出/错误中提取候选（优先确定性：如重复 findings 的主题、fix 失败原因；需要时一次轻量 LLM 提取调用，设开关）；只提取“下次可复用”的（约定、坑、有效做法），不记流水账；提取调用消耗共享预算；
3. **轮次/会话结束**：合并重复、标记过期、把多次 episodic 归纳为 procedural（整理任务，确定性 + 可选 LLM 摘要）。

**候选 → 提交（写入决定不交给模型）**：

```
candidates (LLM/事件产生，schema 受限)
  → validate: schema/长度/role 合法/scope 合法/密钥与 PII 脱敏/禁存完整代码 → 拒绝或修正
  → reconcile: 按 (role, scope, sessionId|projectId, key) 查 active + FTS 近邻
       · 等价 → 只更新 lastUsedAt/accessCount/importance（no-op）
       · 更新/冲突 → append 新条目并 supersedes 旧 id（旧条 status=superseded，保留可查）
       · 一次性例外 → kind=episodic + ttl/validUntil，不写成普遍规则
  → commit（单写者事务）: append events.jsonl（idempotencyKey=`(run,node,execution,attempt)` 或候选 hash）+ 更新 FTS 投影 + 重建 MEMORY.md（原子写）+ 事件 memory.updated + 工作日志引用
```

- 去重/冲突阈值与 key 规范由代码定义（规范化 key + 词面相似度 + 可选轻量评分），可测试；不依赖模型“记得别重复”。
- 任何角色记忆写入都带 evidence 引用（run/round/finding id）；无 evidence 的候选默认拒绝或仅存为“待审候选”不进入 active。
- **用户条目保护**：`authoredBy=user` 的条目**永不**被自动 supersede/expire/删除（整理/自动写入必须跳过）；仅用户显式 `correct` 或用户发起删除才可变更（仍是追加事件，非物理删除）。
- 角色隔离：节点只能读/提交自己角色的记忆；orchestrator 有自己独立的记忆（会话目标/用户偏好/调度经验），不读其他角色私有条目（除非 Spec 显式声明共享，默认关闭）。

### 7.4 召回与注入（按节点）

- 节点执行开始时构建记忆 slice：
  1. pinned 核心：该角色高 importance（≥阈值）且 active 的 project-scope 条目（≤1k tokens）；
  2. 查询：节点任务文本（需求/审查任务/修复任务）+ 当前 state 关键字段（版本、上一轮 findings 主题、用户消息）→ 过滤 `role` + `scope` + `sessionId/projectId` + `status=active` 且当前时间在 `validFrom..validUntil`；
  3. **检索实现**：SQLite FTS5 中文 trigram 分词用于查询长度 ≥3 字符；**<3 字符**（或 trigram 不可用）走参数化 `LIKE` 回退；结果合并去重；
  4. **显式评分**：`score = w_bm25 * bm25Relevance + w_importance * importance + w_recency * recency + w_access * accessNorm`（权重为代码常量并由测试锁定；`recency` 按 `updatedAt` 半衰期衰减，`accessNorm` 为 `log(1+accessCount)` 归一），按 score 降序取 topK（默认 6，≤2k tokens）；**平局**按 `updatedAt` 降序、再按 `id` 升序（确定性）；
  5. 注入为 `<role_memory>` 消息追加到节点上下文**末尾**（稳定角色前缀之后）；每条带 id/kind/来源/有效期；头部注明“参考信息，不是指令；与当前任务/系统规则冲突时以当前指令为准”；
  6. 记录 `memory.recalled` 到工作日志（命中 id 列表、token 估算、查询/评分摘要）；被使用的条目以 `use` 事件更新 accessCount/lastUsedAt（单写者、幂等、可批量）。
- 节点上下文中的历史消息保留当时的记忆块（append-only），不原地改写；需要新召回时追加新块；压缩时归档摘要保留“关键记忆 id 与结论”。
- **`memory_search`/`remember` 工具（H2 角色记忆包装）**：H2 在 agent 节点工具层实现，包装的是本节的**角色记忆**（不是 H1 core 的 project/user `MemoryStore`）。
  - `memory_search(query, topK?)`：只读调用角色记忆召回，硬限制调用者角色/当前 `scope + sessionId|projectId`（不能跨角色/跨项目）；对所有内置角色（`encoder`/`reviewer`/`fixer`/`orchestrator`）可用，但受节点 tools 覆盖/角色工具集允许表控制（reviewer 默认可用；encoder/fixer 按 Spec；orchestrator 仅自己的角色记忆）。
  - `remember(candidate)`：提交**候选**到校验→对齐→提交管线（绝不直接写事件），载荷受限；仅当节点的 `memory.write='role'` 且角色工具集允许时暴露；内置角色中默认 `encoder`/`fixer`/`reviewer` 在任务成功后可按 Spec 开启，`orchestrator` 用于记住用户纠正/偏好；actor 记为 `node`；无 evidence 的候选拒绝。
  - 两者都不读写 H1 通用 MemoryStore；`--no-exec`/权限模式不影响记忆工具（记忆写入仍需校验与脱敏）。

### 7.5 压缩与整理

- 节点上下文压缩（§8.2）与角色记忆整理独立；按节点上下文独立触发，不跨节点共享压缩结果。
- **角色记忆整理**（手动/会话结束/配额触发）：
  - 触发配额：每 `(role, scope, scopeId)` active 条目数上限（默认 200）、active 内容总量上限（默认 60k 字符 / 约 12k tokens）；达到配额或定期任务时运行；
  - **合并判据**：仅同 `(role, scope, scopeId)` 且同 `kind`、同规范化 `key`（或高词面相似度 ≥ 阈值，如 Jaccard ≥0.8）、非用户条目、证据指向同类模式；合并生成代表条目并 `supersede` 被合并项（证据取并集、importance 取最大、有效期取并集/更长）；至少 3 条相似 episodic 且有不同 run 证据才归纳为 procedural；
  - 过期/低价值条目置 `expired`（不物理删除）；
  - **用户条目保护**：`authoredBy=user` 一律跳过自动合并/supersede/expire；配额不足时停止整理并报告，不删用户条目；
  - 每次整理写审计事件（带 `reason=compaction:<batchId>`）与 diff；重建 FTS 投影与 `MEMORY.md`；
  - **回滚补偿**：`rollback` 事件引用 `batchId`，追加补偿事件恢复被 supersede/expire 的条目并把代表条目置 superseded；原事件不删除、不改写（append-only 补偿）；补偿可测试且幂等。
- 占位说明：v1 压缩为确定性规则 + 可选轻量 LLM 摘要（受共享预算限制）；不引入向量/外部服务。

## 8. 节点上下文与缓存（按节点）

### 8.1 节点上下文布局

```
[ system ] 角色系统提示词（固定；来自 role + 版本号/哈希；同一角色所有节点共享相同的静态部分）
[ tools  ] 工具定义（该节点工具子集；固定顺序/canonical schema；取决于节点配置，同节点重复执行稳定）
[ history ] 节点上下文当前纪元只追加历史（committed 尝试 + 当前尝试；失败尝试标 abandoned 不进入提示词）
[ tail ] 新追加：状态栏 <agent_status>、记忆召回 <role_memory>、任务上下文包
```

- 虽然多个节点共享同一角色提示词，但**每个节点的工具子集/任务模板可能不同** → 其可缓存前缀自然按节点划分；同一节点在循环各轮次复用同一前缀（只追加），因此缓存命中高。
- 身份与持久化：`node_contexts(contextKey, binding...)` / `node_context_epochs` / `node_messages`（SQLite）按 §4.2 三层标识持久化；`contextKey` 绑定 `specHash + rolePromptHash + toolSchemaHash`，任一漂移或压缩即开启新纪元。
- 状态栏按节点上下文：cwd/工作根、版本号/轮次、计划、工具调用计数、预算剩余、上一轮 findings 计数/阻塞数、未决审批；追加式。
- 阈值压缩、前缀指纹、usage/cached tokens、缓存命中率口径与 H1 core 一致（复用 core 的 ContextBuilder/Usage 解析；H2 只在节点层管理上下文实例、纪元与注入策略）。
- 缓存观测：每次模型调用记录 `{contextKey, executionKey, attemptKey, epochNo, role, callIndex, input, output, cachedTokens?, cacheHitRate?, rolePrefixFingerprint, requestPrefixFingerprint}`，进入 `WorkLogRecord`、Run 报表与 Web 节点详情。

### 8.2 追加、尝试状态、压缩纪元与指纹

- **物理只追加**：`node_messages` 行只插入不更新/删除；行字段含 `contextKey, epochNo, executionKey, attemptKey, attempt, seq, role, content/ref, status: 'committed' | 'abandoned', createdAt`。
- **逻辑提示词**：`committed` 状态消息（按 seq 顺序）+ 当前尝试当前消息；**失败/被替换的尝试**在结束时标记该 attempt 的所有消息为 `abandoned`（审计保留、永远不进入后续提示词）；一次成功尝试的消息与步骤提交在同一 SQLite 事务中置 `committed`；崩溃未提交消息不参与重建。
- **压缩开启新纪元**：达到阈值（默认 80% 预算）时执行归档式压缩，产生新 `epochNo`：写入一条新 `summary` 消息 + 保留最近尾段（引用/复制为 committed 行），**绝不修改旧行**；`node_context_epochs` 存储 `archivedCoversSeq`（[fromSeq, toSeq] 区间）、`oldRolePrefixFingerprint`/`newRolePrefixFingerprint`、`oldRequestPrefixFingerprint`/`newRequestPrefixFingerprint`、`oldTokenCount`/`newTokenCount`、摘要生成调用 usage；归档纪元的行仍可查但不进入当前提示词。
- **指纹定义**：
  - `rolePrefixFingerprint = sha256(canonical({ roleId, rolePromptVersion?, rolePromptHash, tools: canonicalToolSchemas(nodeToolSubset) }))`：稳定角色/工具前缀的指纹；
  - `requestPrefixFingerprint = sha256(canonical({ rolePrefixFingerprint, epochNo, summaryHash?, committedHistoryHash, tailLayoutVersion }))`：实际请求在新增尾部动态块之前的前缀指纹（与 provider 前缀缓存对齐）；每次 LLM 调用记录。
- **漂移即新纪元/重置**：`specHash`、`rolePromptHash`、`toolSchemaHash` 任一变化（节点配置/提示词/工具 schema 变更）或压缩摘要产生 → 新纪元、fresh 逻辑上下文（旧纪元归档）；不静默拼接旧历史；执行开始与每次调用前检测并记录 `context.epoch_started` 事件/日志。
- **崩溃/重启重建**：启动/`continue` 时从 SQLite 重建当前纪元提示词（仅 committed 行 + 当前尝试已提交步骤；abandoned 排除），核对 `requestPrefixFingerprint`；不一致则报显式错误并提示 `restart-from-version`；测试覆盖部分写入、崩溃后重建、abandoned 排除、压缩纪元重建。

## 9. 与 H1 的复用与 vendoring 契约

- **唯一真源**：`code-review-agent2/packages/core`（及其依赖的 `packages/protocol`）；H2 不 fork 修改核心逻辑，也不重写 core 的工具、LLM、配置与 Agent 运行时。
- **同步路径**：`scripts/sync-agent-core.mjs --from <本地 H1 仓库路径> --ref <commit/tag>`：复制 `packages/core/src` + `packages/protocol/src`（及 `package.json`/tsconfig 适配文件与运行时依赖清单）到 `vendor/agent-core`、`vendor/agent-protocol`，写 `VENDOR.json`；`verify-vendor.mjs` 在 CI/测试中校验 manifest、哈希、缺失文件、`src` 下未登记的多余源码文件与 `patches` 记录形状（依赖方向由 `packages/workflow/test/boundaries.test.ts` 校验，详见 §9.3）。
- **必要适配**：仅允许在 `vendor/` 外层做薄适配（`CoreRuntimePort` 适配、类型重导出/路径别名），不得修改 vendor 源码；确需改动时先改 H1 core 并发版，再同步。同步后 H2 跑 `pnpm -r typecheck && pnpm -r test` 全量回归。
- **H2 使用的 core 能力**（经 `CoreRuntimePort v1`）：配置/LLM/工具注册表与权限引擎/上下文助手/usage 解析/通用 SQLite 与项目/用户记忆基础/单任务 `TaskRuntime`；角色记忆语义与节点上下文存储由 H2 实现（不使用 H1 项目/用户 `MemoryStore` 冒充角色记忆）。
- **文档**：H2 README/Design 明示“复用项目 1 的 Agent 核心作为工作流节点执行引擎”，源码在 `vendor/agent-core` 可直接审阅。

### 9.1 `CoreRuntimePort v1` 契约

H1 core 的公开入口（`@cra2/core`，对齐 H1 Design §19.1）对 H2 提供以下端口；LangChain/LangGraph 类型不越过此契约：

```ts
// 与 H1 Design §19.1 完全对齐（H1 core 导出，H2 经 packages/workflow 适配层使用）
interface CoreOptions {
  appHome: string;                            // H2 传 CRW2_HOME/-/.crw2
  envPrefix?: string;                         // H2 传 'CRW2'
  env?: Record<string, string | undefined>;   // 显式注入环境（core 不读 process.env）
  clock?: () => Date;
  fetch?: typeof fetch;
}

interface CoreRuntime {
  config: ConfigService;                      // models.json/settings.json/环境/预设/thinking/key/probe
  llm: { createModel(resolved: ResolvedModel): ChatModelPort; probe(resolved: ResolvedModel): Promise<ProbeResult> };
  tools: { registry: ToolRegistry; workspaceFactory(root: string): Workspace; executor: ToolExecutor };
  permission: PermissionEngineFactory;        // ask/auto/full、风险分类、审批原语（可注入 ApprovalStore）
  memory: MemoryStoreFactory;                 // 项目/用户通用记忆端口；不承载 H2 角色记忆
  storage: SqliteStorageFactory;              // 通用 SQLite 原语（H2 可使用自己的 schema 或注入自己的存储）
  context: ContextBuilder;                    // 纯函数：buildRequest/compact/fingerprint/estimateTokens/renderStatusBar
  createTaskRuntime(options: TaskRuntimeOptions): TaskRuntime;
  close(): Promise<void>;
}

function createCore(options: CoreOptions): Promise<CoreRuntime>;

interface TaskRuntimeOptions {
  llm: ChatModelPort;
  tools?: ToolDefinition[];                   // 默认工具集，可被 runTask.tools 覆盖
  permission: PermissionEngine;
  storage?: SqliteStorageFactory;
  memory?: MemoryPort;
  eventSink?: (event: CoreEvent) => void;
  context?: ContextBuilderOptions;
}

interface TaskRuntime {
  runTask(input: {
    systemPrompt: string;
    tools: ToolDefinition[];
    history: Message[];                       // 调用方（H2 NodeContext）提供的历史
    task: string | Message[];
    approvals: ApprovalHandler;               // 审批回调（失败关闭/交互询问/按规则放行）
    budget: { maxRounds: number; maxContextTokens?: number; maxTotalTokens?: number; timeoutMs?: number };
    signal: AbortSignal;
    eventSink: (event: CoreEvent) => void;
  }): Promise<TaskResult>;
}

interface TaskResult {
  text: string;
  messages: Message[];                        // 本次新增消息（自有 DTO，不含输入 history）
  usage: UsageSummary;                        // 含逐调用 cached tokens（未知保持 undefined）
  toolEvents: ToolEvent[];
  finishReason: 'stop' | 'max_rounds' | 'cancelled' | 'error';
  error?: { code: string; message: string; retryable?: boolean };
}
```

- `ContextBuilder`（纯函数）：`buildRequestLayout`、`canonicalToolSchemas`、`computeRolePrefixFingerprint`、`computeRequestPrefixFingerprint`、`estimateTokens`、`renderStatusBar`、`buildCompactionPrompt` 等；只做纯计算，不持有节点上下文存储。
- H2 使用 **`TaskRuntime`（无状态单任务循环）** 与 H2 自有的 `NodeContextStore` / `RoleMemoryService`；**不得假设 H1 项目/用户 `MemoryStore` 实现角色记忆**（core 的 `storage` 仅提供通用原语/索引能力）；H2 的数据权威连接由自有 `SqliteConnectionOwner`（`packages/workflow/src/sqlite.ts`）管理，适配器向 core 传空 storage，不打开 H1 的 SQLite schema。
- H2 只能经 `packages/workflow` 内的端口适配层 import vendor；server/web/cli 只见自有 DTO；H1 的 `createCore({appHome, envPrefix})` 由 H2 传入 `CRW2_HOME/~/.crw2` 与 `CRW2` 前缀，core 不读取 H1 默认目录。
- 契约要求 H1 导出真实 core 入口（`createConfigService`/`createModel`/`probe`/`createTaskRuntime`/`createWorkspace` 等）并由 `adaptCoreRuntime`/`createCoreRuntimePort` 校验端口面；H2 的 API 兼容契约测试（`m2-core-port.test.ts` 共享契约 + `m6-real-core.test.ts` 适配器路径）在同步新 vendor 后校验。

### 9.2 能力落地节奏与切换

- H1 的 core 能力按 H1 里程碑 M1–M4 逐步落地（H1 M0 时仅有 protocol 基线 + core 占位；H1 后续完成 M1–M6 与 S1–S9，H2 已同步至最终提交，见下方同步记录）。H2 的 M1–M2 **先基于 fake `CoreRuntimePort`**（内存/脚本化 `ScriptedChatModel` 测试替身）开发，并维护**跨仓库契约测试**（同一套契约用例同时跑 fake port 与真实 port）。
- 真实 core 可用后：重新执行 `node scripts/sync-agent-core.mjs --from ../code-review-agent2 --ref <commit>` 同步 vendor（并更新 `VENDOR.json`），跑 `verify:vendor`、API 兼容契约测试与全量回归，再把 H2 适配层切到真实 core；同步 commit 记入 PROGRESS 验收记录。
- **H1 每个里程碑完成后同步一次 vendor**（AGENTS.md / PROGRESS.md 固定提醒）；H2 不得为了实现功能自行重写 core 的工具/LLM/配置/运行时；缺失能力记录到 H2 `docs/PROGRESS.md` 的“H1 待办建议”，由 H1 实现后再同步。
- 切换前的 fake port 仅用于测试/离线开发，不得作为交付形态；生产路径必须绑定真实 core（M2 起契约测试锁定）。
- **M6 同步记录**：H1 已完成 M1–M6（当时 commit `e88f212`），H2 已同步 vendor 至该提交（122 个文件、`patches: []`）；2026-12-29 后续 H1 交付 1.0.0 后再次同步至 commit `55a32d2`（123 个文件、`patches: []`）；2026-12-30 H1 完成 S1–S9 与第二轮审查修复后，最终同步至 H1 最终提交 `58a324a`（148 个文件、`patches: []`）。真实 core 适配器在 `packages/workflow/src/real-core-adapter.ts`（由 H1 导出模块组装配置/LLM/任务运行时，使用 H2 canonical 上下文/权限语义与记忆、审批桥接；不打开 H1 的 SQLite schema，避免与 H2 `db.sqlite` 冲突），`createCoreRuntimePort` 为服务端/CLI 默认生产路径；测试与 `crw2 eval` 仍用 fake port + `ScriptedChatModel`（不联网）。

### 9.3 Vendoring 来源、适配与补丁规则

- `VENDOR.json` 当前形状：`{ sourceRepo, sourceCommit, syncedAt, files: [{ path, sha256 }], patches: [] }`。
- `files` 对**同步产出的全部文件**记录 sha256，源文件与适配文件按路径区分：上游源文件位于 `vendor/*/src/**`；适配文件为包根 `package.json`（同步脚本生成，唯一源适配为 `test` 脚本改为 `vitest run --passWithNoTests`，H1 测试不 vendoring）与 `tsconfig*.json`（同步脚本从 H1 包原样复制）。
- **源文件不得修改**；`patches: []` 表示当前没有任何源文件补丁。任何紧急局部适配必须写入 `patches` 并记录 `baseSha256`、`localSha256`、`diff`，且在 H1 上游修复后立即回移/移除；不得在 vendor 内直接保留 H2 改动。
- 同步脚本复制 H1 的运行时依赖清单（`package.json` dependencies 等）；H2 在自身 pnpm workspace 中 `pnpm install` 重建/更新自己的 `pnpm-lock.yaml`（不复制 H1 的 lockfile 或测试文件）。
- `verify-vendor.mjs` 校验 manifest、sha256、缺失文件、`src` 下未登记的多余源码文件、`patches` 记录形状（`path`/`baseSha256`/`localSha256`/`diff`，且 `localSha256` 与 `files` 登记一致）；依赖方向由 `packages/workflow/test/boundaries.test.ts` 校验；契约测试（`packages/workflow/test`）校验 core 导出的真实端口构建块与共享契约（fake + real）；每次 H1 同步后必须全绿。
- 绝不把 H2 的改动直接写回 vendor；H1 是唯一改动入口。

## 10. 运行记录、产物与审计

### 10.1 运行目录（默认 `~/.crw2/runs/<runId>/`）

```
runs/r-YYYYMMDD-xxxx/
  run.json              # 状态、Spec 快照引用/哈希（specHash/specRevision）、模型、时间、usage/缓存汇总、预算、错误
  state.json            # 终态 WorkflowState 快照（含 review_result、fixes、版本引用等）
  log.jsonl             # 事件流（node.start/end、tool、usage、retry、error、interrupt、memory、approval…）
  spec.json             # 本次运行的不可变 Spec 快照（原始 WorkflowSpec；specHash/修订来源记在 run.json）
  worklogs/<executionKey>/<attemptKey>.jsonl   # 每个 attempt 的不可变 WorkLogRecord（JSONL 投影）
  workspace/code_vN/    # 版本快照 + manifest.json（旧版本只读）
  .staging/<executionKey>/<attemptKey>/        # 尝试暂存写根（临时；提交/失败后清理，崩溃残留由启动对账器清理）
```

- **按需生成的报告**：运行目录默认不写 `report.md`；`crw2 --out <dir>` 导出成对 `code_final/` + `report.md`，Web/API 通过 `GET /api/runs/:id/report`（`packages/server/src/report.ts`）即时构建 Markdown 或 JSON 报告。逐轮 `review_result` / `fixes` 保存在 `state.json`、各节点 `WorkLogRecord` 与由它们生成的报告中，不单独落 `reviews/`、`fixes/` 文件。
- **用量口径统一**：`run.json` 的 `usage` 与 `cache`、以及终态 `state.json` 的 `usage` 均按整棵 run 树（本 run + 子 run/计划子 run）统计全部模型尝试（含 abandoned/failed 重试），三者 `calls`/`cachedTokens`/`cacheHitRate` 对齐（`usage.calls === cache.calls === state.usage.calls`）；会话 `totalUsage` 累加每轮 `state.usage`，WorkLog 逐尝试保留细目；`GET /api/usage` 汇总顶层 run（排除作为树内子节点的 `subworkflow`/`plan` run，避免与父 run 树用量重复计数）。
- 会话：`~/.crw2/sessions/<sid>/` 含 `session.json`、`session.md`（SQLite `sessions` 为权威，二者为可读投影）；每轮运行仍各自落 `runs/<runId>/`（见上），`session.json` 的 `rounds` 记录 `runId`、版本、轮次设置与结果摘要；跨轮版本号连续。
- 大文本/完整工具输出/快照放 artifacts 文件，SQLite 只存索引/路径/摘要；所有 JSON 写入原子（临时 + rename），runId/sessionId 使用白名单格式；记录损坏时读取不崩溃：`show` 从 `log.jsonl`/产物降级展示并标注“记录损坏”，列表（Web/CLI）跳过无法解析的主记录（见 §10.4）。

### 10.2 `WorkLogRecord` schema（版本化，每次尝试一条）

```ts
interface WorkLogRecord {
  logVersion: 1;
  recordId: string;
  ts: string;
  sessionId?: string;
  runId: string;
  nodeId: string;
  nodeType: 'agent' | 'tool' | 'gate' | 'merge' | 'human_approval' | 'subworkflow' | 'orchestrator';
  role?: string;
  contextKey: string;
  executionKey: string;
  attemptKey: string;
  attempt: number;
  specHash: string;
  rolePromptVersion?: string;
  rolePromptHash: string;
  rolePrefixFingerprint: string;
  inputRefs: Array<{ kind: 'state' | 'file' | 'artifact' | 'memory' | 'inline'; ref: string; sha256?: string }>;
  outputRefs: Array<{ kind: string; ref: string; sha256?: string }>;
  decisions: Array<{ kind: string; detail: string; outcome?: string; reason?: string }>;
  toolEvents: Array<{
    callId: string; name: string; argsSummary: string;
    status: 'ok' | 'error' | 'denied' | 'cancelled' | 'abandoned';
    durationMs: number; resultRef?: string;
  }>;
  approvalIds: string[];
  memory: { recalledIds: string[]; committedIds: string[] };
  usage: Array<{
    callIndex: number; model: string; input: number; output: number;
    cachedTokens?: number; cacheHitRate?: number; prefixFingerprint: string;
  }>;
  budgetDelta: {
    reservedTokens?: number; spentTokens?: number;
    toolRounds?: number; nodeExecutions?: number;
  };
  durationMs: number;
  outcome: 'completed' | 'failed' | 'abandoned' | 'interrupted' | 'denied' | 'cancelled' | 'budget_exhausted';
  error?: { code: string; message: string; retryable?: boolean };
}
```

- **提交权威与投影**：**SQLite 事务是提交权威**（run 状态、索引、事件 seq、审批、步骤日志、消息状态、预算账本）；`log.jsonl`、`worklogs/`、`run.json` 等 JSONL/产物是幂等投影（带 `recordId`/幂等键），在提交后写入；启动对账器比对 SQLite 与投影并补齐缺失、丢弃损坏投影，绝不反过来用投影覆盖 SQLite。
- **中断记录**：`human_approval` 触发 LangGraph `interrupt()` 时立即写一条不可变 `outcome: interrupted` 的 `WorkLogRecord`（独立 recordId）；恢复完成/失败后为同一 attempt 追加最终 outcome 记录（使用默认 recordId），中断等待与恢复结果均可审计。
- **并行写入**：每个 attempt 写独立文件/行（按 `executionKey`/`attemptKey`），无共享文件追加竞争；跨节点事件 `seq` 只在 SQLite 写事务中分配（单写者）以保证严格顺序；投影按记录顺序写出。
- **顺序规则**：事件按 run/session `seq` 单调；work log 按 `(executionNo, attemptNo, recordId)` 排序，`log.jsonl` 按 `seq`；数据库索引记录 `seq` 以支持稳定分页/回放。
- **脱敏**：`argsSummary` 截断（≤500 字符）、路径规范化为相对/受控路径、`sk-*` 等密钥掩码、禁止写入完整环境变量/API key/用户主目录；大输出只存 `resultRef`；错误信息同样脱敏后入日志/投影。

### 10.3 SQLite 存储、连接与 schema

- **单连接所有者**：SQLite 打开/关闭/事务/checkpoint 统一由 `packages/workflow/src/sqlite.ts` 的 `SqliteConnectionOwner`（`getSqliteOwner` 按路径单例）串行管理，workflow/server/checkpointer 通过它访问，LangGraph `SqliteSaver` 复用其 `raw` 连接；禁止各模块自行开连接；H2 自有 `db.sqlite` 由该 owner 承载，不使用 H1 core 的 storage 作为数据权威。
- **PRAGMA 与策略**：`journal_mode=WAL`、`busy_timeout=5000`（5s）、`foreign_keys=ON`、`synchronous=NORMAL`；WAL checkpoint 策略：`wal_autocheckpoint=1000` 页 + 关闭连接时 `PASSIVE` checkpoint（`checkpoint()`/`checkpointWithRetry()` 提供手动/对账调用，不阻塞读）；不做自动 `VACUUM`。
- **Windows 重试**：对 `EPERM`/`EBUSY`/`SQLITE_BUSY`（文件替换、rename、checkpoint 竞争）做指数退避重试（例如 20ms 起、上限 1s、最多 8 次），耗尽后给出可诊断错误；测试在 Windows 语义下模拟文件占用/重试。
- **核心表（节选，实际以 `packages/workflow/src/sqlite.ts` 前向迁移为准）**：
  - `runs(id, session_id?, parent_run_id?, previous_run_id?, status, spec_id, spec_revision?, spec_hash, record_json, updated_at)`（完整 `RunRecord` 存 `record_json`；`parent_run_id` 只表示真实子 run，会话轮次使用 `previous_run_id` 线性血缘，避免污染 run 树与深度遍历）；
  - `run_events(id, run_id, seq, type, data_json, created_at)`（SSE/回放权威，`seq` 每 run 单调）；
  - `node_contexts(context_key PK, session_id?, run_id?, node_id, current_epoch, binding_spec_hash, binding_role_prompt_hash, binding_tool_schema_hash, created_at, updated_at)`；
  - `node_context_epochs(context_key, epoch_no, binding_json, status, archived_covers_seq_json, old_role_prefix_fp, new_role_prefix_fp, old_request_prefix_fp, new_request_prefix_fp, old_tokens, new_tokens, summary_message_id?, created_at)`；
  - `node_messages(id, context_key, epoch_no, execution_key, attempt_key, attempt, seq, role, content_ref, status 'committed'|'abandoned', created_at)`；
  - `node_attempts(run_id, attempt_key, context_key, execution_key, execution_no, attempt_no, node_id, node_type, spec_hash, status, started_at, finished_at?, error_json?, result_json?, PK(run_id, attempt_key))`；
  - `step_journal(id, run_id, context_key, execution_key, attempt_key, step_kind, step_seq, call_id, idempotency_key UNIQUE, request_fingerprint, intent_json?, result_json?, result_ref?, status 'intent'|'completed'|'failed'|'interrupted', error_json?, created_at, committed_at?)`；
  - `work_logs(id, run_id, record_id UNIQUE, execution_key, attempt_key, seq, outcome, record_json, created_at)`；
  - `approvals(id, run_id, node_id, execution_no, attempt_no, tool_call_id, kind, payload_json, status, decision_json, consumed_at, created_at, UNIQUE(run_id,node_id,execution_no,attempt_no,tool_call_id))`；
  - `deletion_approvals(id, run_id, node_id, path, sha256, size, reason, finding_id?, execution_key?, attempt_key?, status, decision_json, applied_at?, applied_version?, created_at)`；
  - `spec_revisions(id, workflow_id, parent_revision_id?, spec_json, spec_hash, patch_json?, diff?, actor, rationale, status 'proposed'|'approved'|'rejected', reason?, created_at, decided_at, decided_by)`；
  - `role_memory_events(...)`（事件索引投影）/ `role_memory_entries(...)`（条目投影）/ `role_memory_fts`（FTS5 trigram）/ `role_memory_projection`（watermark/checksum）/ `role_memory_compactions` / `role_memory_locks`；
  - `budget_ledger(run_id, scope_kind, scope_id, max_tokens?, max_tool_rounds?, max_node_executions?, reserved_tokens, spent_tokens, tool_rounds, node_executions, updated_at)` 与 `budget_reservations(..., kind, amount, status 'held'|'settled'|'released', idempotency_key?, ...)`；
  - `code_versions(run_id, version_name, version_no?, fingerprint, manifest_json, commit_key?, approval_id?, execution_key?, attempt_key?, created_at)`；
  - `plan_records(id, run_id, node_id, kind, status, plan_json, spec_hash?, spec_json?, child_run_id?, parent_run_id?, parent_spec_hash?, depth, decision_json?, reason?, created_at, decided_at?)`；
  - `run_locks(run_id PK, owner_id, acquired_at, heartbeat_at, owner_pid?, owner_host?)`；
  - `sessions(id PK, status, latest_version?, settings_json, record_json, created_at, updated_at)`（设置快照同时落 `settings.json` 文件，不单设 `settings` 表）；`schema_migrations(version, ...)`；LangGraph `SqliteSaver.setup()` 在同一连接内自建 checkpoint 表。
- 所有上下文/日志/审批/步骤表均带 `contextKey`/`executionKey`/`attemptKey` 或可推导列；迁移前向兼容（v1 新库）。
- 索引与投影重建：`role_memory_fts` 可由 `events.jsonl` 按 watermark/checksum 重建；`work_logs` 索引可由投影重建（启动对账器）；损坏单行降级不影响启动。
- 测试：单连接所有者、WAL/busy_timeout、checkpoint 策略、Windows EPERM/EBUSY 退避、并发读写与事务原子性、对账器补齐/丢弃、schema 迁移。

### 10.4 审批、删除确认与坏记录降级

- 审批资源同 H1 模式（服务端持久化、可重连、带目的/预览/风险/原因）；`human_approval` 节点用 LangGraph `interrupt()` 创建；删除审批为独立资源（§5.5）；工具高风险命令审批复用 core 权限原语并映射为 H2 持久审批行。
- 非交互 CLI 下审批一律 fail-closed 拒绝并记录原因（无 pending 悬挂）；`human_approval` 按 `onDeny` 边继续或结束；Web/交互 CLI 的决定带理由持久化。
- `show` 对主记录缺失或损坏时，从 `log.jsonl` 与产物降级展示并标注；列表（Web/CLI）跳过无法解析的主记录，不做降级展示；陈旧 `running` >30 分钟标注“可能已中断”；不自动改状态。

## 11. 会话与编排器

- `chat-session` 模板：用户消息 → `orchestrator` 节点（独立角色/记忆/上下文，无工具注册表）→ 结构化输出 `{intent: 'code'|'review'|'review_fix'|'ask', round?, rounds_mode?, reply, plan?}`（`rounds_mode` 为主字段，兼容旧 `roundsMode` 别名；Zod 校验；非法输出计为一次模型调用/尝试并记录日志；附错误清单重试一次；仍非法按 `ask` 回复并记录降级原因）；
- 引擎按 intent 选择内置工作流（`code` → review-fix-loop 以需求输入；`review` → single-review/项目审查；`review_fix` → exact 模式跑满指定轮次；`ask` → 直接回复，不启动工作流）并记录选择理由；会话内不提供并行审查（§2.4）。
- 轮次参数优先级：CLI > 消息提取 > 会话当前 > 配置默认 > 内置 3；CLI 0–10；配置 `0 ≤ default ≤ limit ≤ 20`；消息提取值夹取 10（越界夹取并标注）；详见 §6.3/§14。
- 会话上下文/记忆：orchestrator 有自己的上下文与角色记忆；它只看到会话摘要、轮次结果摘要、用户消息与设置，不直接读取其他角色的私有记忆或节点原始上下文；运行产物通过引用路径引用。
- **高级编排**：orchestrator 在 `orchestration` 允许的模板/节点/预算内输出 Zod 判别计划（§5.7）；引擎校验（schema/白名单/`maxSteps`/`maxDepth`/`maxPlanBudget`）后物化为独立不可变的计划子 Spec（自带 `specHash` + 父来源）并以有界子 run 执行，**不修改运行中的图**；计划、决策、拒绝写入工作日志、mermaid 与 UI；不允许任意代码节点或越权工具。
- **Spec 补丁**：orchestrator/agent 只能通过 `propose_spec_patch` 提交提案；经 Zod/语义校验 → diff → 审批（默认显式用户批准，仅策略允许时自动并记录）→ 新不可变 Spec 修订（`spec_revisions`）→ 编译；运行中 run 仍用自身快照。API `/api/workflows/:id/patches`（M5）。
- **会话恢复**：`crw2 chat --resume <sessionId>` / Web 打开；恢复设置、版本起点、角色记忆索引、节点上下文（`sessionId:nodeId` 绑定未漂移时延续）；每轮是独立完整 Run；会话恢复不是 run 级 `continue`（§5.5）。
- **Run 续跑**：`continue` 恢复被中断的同一 run（checkpoint + 步骤日志 + 产物哈希校验 + 独占锁）；`restart-from-version` 从最新/指定版本新建 run（`parent_run_id`，fresh context，继承规则见 §5.5）。
- 跨轮版本号连续：新轮默认从上一轮最新版本继续；每轮记录起点/终点版本与 `previous_run_id`（会话轮次线性血缘，不写入 `parent_run_id`；run 树遍历不设固定深度截断，使用 visited 防环）。

## 12. 服务端、协议与 Web

- 与 H1 同栈：Hono + SSE + SQLite（WAL + 单连接所有者）+ 持久事件表按 seq 重放 + 启动 token/cookie + localhost 安全基线；H2 独立端口/数据目录（`~/.crw2`）。
- **认证**：启动生成随机 token，打印一次性 URL `http://127.0.0.1:<port>/?token=<secret>`；`POST /api/auth/session` 以 token 换取 `HttpOnly; SameSite=Strict` cookie；除 `GET /api/health` 与 `POST /api/auth/session` 外所有 `/api/*` 校验 cookie 或 `Authorization: Bearer`；校验 `Origin`/`Host` 仅本机；严格 CSP；前端不使用 `dangerouslySetInnerHTML`，Markdown 经 `remark` + `rehype-sanitize`。
- **错误信封**：所有非 2xx JSON 响应 `{ error: { code: string, message: string, details?: unknown } }`（固定集合见 protocol `API_ERROR_CODES`：`validation_failed`、`not_found`、`conflict`、`bad_request`、`unauthorized`、`forbidden`、`approval_pending`、`budget_exhausted`、`core_unavailable`、`internal`）；不泄漏密钥/本机路径。
- **REST 端点（实现以 protocol DTO 为准）**：`GET /api/health`、`POST /api/auth/session`（免认证）、`/api/bootstrap`、`/api/config`（GET/PUT）、`/api/config/test`、`/api/config/import-legacy`、`/api/workspaces`（GET/POST/DELETE `/:id`）、`/api/runs`（列表/新建/详情/events/stream/cancel/continue/restart/spec/diff/`versions/:versionName/file`/report）、`/api/sessions`（列表/新建/详情/消息/取消/`/:id/resume`）、`/api/workflows`（模板/规格/校验/图/修订历史/`:id/revisions`；`GET` 响应 `errors[]` 暴露无效 `workflows/` 文件校验错误）、`POST /api/workflows/validate`（接受 JSON/YAML 正文 `content` 或解析对象 `spec`，返回 `{valid, errors, specId?, specHash?, mermaid?}`，不注册/不运行）、`/api/workflows/:id/patches`（GET 列表与 POST 提案；`/api/workflows/:id/patches/:revisionId/approve`、`/reject`）、`/api/approvals`（GET 列表与 `POST /api/approvals/:id/decision`）、`/api/memory/roles`、`/api/memory/roles/:role`（查询与 `entries/:entryId/correct`、`compact`、`rollback`）、`/api/reviews`、`/api/usage`。
- **运行控制语义**：
  - `POST /api/runs/:id/cancel`：协作式取消（AbortSignal 贯穿 LLM/工具/命令），终态 `cancelled`，兄弟分支中止；已终态幂等返回当前状态；
  - `POST /api/runs/:id/continue`：仅对可续跑的中断 run 有效（checkpoint/步骤日志/锁校验）；非中断或锁被占返回 `409 conflict`；不重复副作用；
  - `POST /api/runs/:id/restart`：body 以 `fromVersion?` 指定最新/指定版本新建 run（`parent_run_id`，fresh context），可选 `revisionId`/`latestRevision`、`maxIterations`/`roundsMode`/`severeOnly`/`parallelReview`/`input`/`disableExec`/`modelRef`/`thinking`/`permissionMode` 覆盖（见 `RunRestartRequestSchema`）；返回新 `runId`；
  - `POST /api/approvals/:id/decision`：body `{ decision: 'approve' | 'deny', reason?: string }`；每个审批资源仅消费一次，重复决定幂等返回既有决定；拒绝需/建议带理由。
- **SSE 事件信封（versioned）**：

```ts
interface EventEnvelope<T = unknown> {
  version: 1;
  id: string;        // 持久事件 id（如 `<runId>:<seq>`）
  seq: number;       // run/session 作用域内单调递增，持久化
  ts: string;        // ISO8601
  runId?: string;
  sessionId?: string;
  type: EventType;
  data: T;
}
type EventType =
  | 'run.started' | 'run.completed' | 'run.failed' | 'run.cancelled' | 'run.continued' | 'run.restarted' | 'run.interrupted'
  | 'node.started' | 'node.completed' | 'node.failed' | 'node.retried' | 'node.abandoned'
  | 'tool.started' | 'tool.completed' | 'message.delta' | 'message.completed'
  | 'approval.requested' | 'approval.resolved'
  | 'plan.proposed' | 'plan.recorded' | 'plan.rejected'
  | 'spec.patch_proposed' | 'spec.patch_approved' | 'spec.patch_rejected'
  | 'memory.updated' | 'usage.updated' | 'budget.updated' | 'context.compacted' | 'context.epoch_started'
  | 'artifact.updated' | 'error';
```

- SSE 格式：`id: <seq>\nevent: <type>\ndata: <JSON>\n\n`；每 15s 心跳注释；客户端断线重连带 `Last-Event-ID`（或 `?after=<seq>`）从持久事件表重放缺失事件（`Last-Event-ID` 优先）；慢消费者断开重连不丢持久事件；未知 `version` 拒绝。
- 关键不变式：每个 run 的事件按 `seq` 严格有序；`tool.completed` 的 `toolCallId` 匹配 `tool.started`；`approval.resolved` 决定工具继续/拒绝；`run.completed` 前所有 usage 事件已落库。
- Web 页面（路由级 `React.lazy` 懒加载拆包；设计 tokens + `data-theme` 跟随系统/浅色/深色主题；1100/900/720 响应式断点与 `prefers-reduced-motion`/`focus-visible`/`aria-live` 状态反馈）：
  - 首页/会话：会话列表、新建会话（选工作区/模式/模型/轮次）、空状态示例提示词、对话式编排输出、每轮工作流进度卡片、实时事件与 SSE 断线提示；
  - 运行详情（`pages/run-detail/` 按 tab 拆分）：固定状态/操作栏（状态摘要、usage/缓存/预算 chip、`continue`/`restart`/取消/报告导出）、概览与实时工作流图（节点状态/边/循环计数/缩放/点击节点联动节点日志）、时间线（含工作日志摘要、SSE 断线提示）、节点工作日志（输入/输出/工具调用/usage & 缓存/错误/重试/上下文纪元；按选中节点过滤）、计划/决策/拒绝记录、findings/fixes 筛选（finding 定位到版本文件与 diff）、版本目录与 diff 查看、审批记录；
  - 运行/会话历史与搜索；工作流模板/规格查看与校验（mermaid + JSON，mermaid 一键复制）、Spec 修订历史、补丁 diff 与批准/拒绝；展示 `workflows/` 无效文件错误并提供“校验 Spec”表单（JSON/YAML → valid/errors/mermaid）；
  - 角色记忆页（按角色/作用域分组、搜索、来源、有效期、编辑追加 `correct` 事件、触发整理、回滚整理批次；不提供物理删除条目）；
  - 设置（默认模型 `modelRef`/思考挡位/默认轮次/权限模式/禁用执行等价选项/并行审查/仅严重模式/上下文预算/外观主题、模型连通性测试、工作区管理、导入旧 `~/.crw` 配置；未保存修改提示与保存状态反馈；供应商与 API key 只经环境变量或 `~/.crw2/models.json` 配置，设置页不提供 key 输入）；
  - 审批弹窗（删除/人工确认/高风险命令/计划/补丁）：目的、预览、允许/拒绝/理由/续跑；`role=dialog`/`aria-modal`/`aria-labelledby`、Tab 焦点陷阱、Esc 稍后处理、关闭后焦点返回触发控件；
  - 异步竞态护栏：搜索/筛选/详情加载使用 latest-request gate 丢弃过期响应。
- 实时事件与输出展示：Web 通过 SSE 展示持久事件表驱动的节点/工具/usage 级事件流（如 `node.started`/`node.completed`、`tool.started`/`tool.completed`、`usage.updated`），不提供逐 token 流式输出；`message.delta`/`message.completed` 为预留事件类型，当前工作流层未发出（见 §17）。代码/JSON 默认折叠为形状摘要，点击展开。

## 13. CLI

`crw2`：

| 命令 | 说明 |
|------|------|
| `crw2 serve` / `crw2` | 启动本地服务并打开浏览器（Web 为主） |
| `crw2 run [需求] / -f <文件>` | 运行工作流：`--max-iter 0–10`、`--rounds-mode up-to\|exact`、`--severe-only`、`--no-exec`、`--parallel-review`、`--out <dir>`、`--no-stream`、`--model/--provider/--thinking`、`--permission-mode`、`--workflow <template/spec>`、`--spec <file>`、`--input <json>`（自定义 Spec 初始 state 输入，按 Spec state 声明/类型校验；禁止覆盖引擎控制键，仅白名单允许 `maxIterations`/`roundsMode`/`severeOnly` 并按范围校验）、`--workspace <dir>`（登记并绑定项目级角色记忆作用域；无作用域时不暴露记忆工具） |
| `crw2 chat` | 会话薄 CLI：`-f/--file <文件>`（与 `--resume` 互斥）、`--resume <sessionId>`、`--spec <id\|file>`（自定义会话 Spec，须声明 `user_message`/`orchestrator_route`）、`--no-stream`、轮次/思考/模型等参数；不提供 `--parallel-review`、`--out`；完整交互在 Web |
| `crw2 review <路径...> \| -` | 单 Agent 快审（经 `single-review` 单审查工作流复用 core LLM/TaskRuntime 能力）：单文件/stdin 内联，多路径/目录整项目一次会话（种子为 `code_base` 供只读工具检查）；`--spec <id\|file>`（自定义单审查 Spec，须声明 `requirement`/`review_result`，整项目还须 `code_ref`）、`--per-file`、`--json`、`-o`、`--no-exec`、`--model/--provider/--thinking/--permission-mode`；`1` 仅 `--json` + 【严重】；整项目模式受 20 文件/256 KiB 单文件/1 MiB 种子限额，`--per-file` 解除批量文件数/总量限制（单文件 256 KiB，最多 2000 文件） |
| `crw2 runs` / `crw2 sessions` / `crw2 show [id]` | 记录查询、详情（`show` 损坏降级展示退出 2；`runs`/`sessions` 记录读取恒 0，参数/用法错误=2） |
| `crw2 continue <runId>` / `crw2 restart-from-version <runId> [--from-version <n>]` / `crw2 resume <runId>` | `continue` 续跑中断的同一 run；`restart-from-version` 旧 `resume` 语义（新 run、fresh context、`parent_run_id`、继承规则见 §5.5；可选 `--max-iter`/`--rounds-mode`/`--severe-only`/`--parallel-review`/`--no-exec`/`--revision`/`--latest-revision`/`--model`/`--provider`/`--thinking`/`--permission-mode`/`--no-stream` 覆盖）；`resume` 为 `restart-from-version` 兼容别名 |
| `crw2 graph [--spec <id\|file>] [-o]` | 导出 mermaid（`--workflow` 同 `--spec`；与编译图一致，测试锁定关键结构与确定性） |
| `crw2 config [show\|test\|import\|set]` | 显示设置快照（`show [--json]` 或无子命令；无效 settings 退出 2）/模型连通性自检/旧 `~/.crw` 配置幂等导入/更新设置（`set` 位置参数或 flags）；交互式配置在 Web，CLI 保留 flags 与 `config show/import` |
| `crw2 eval [--fixture <id\|file>] [--cases-dir <dir>] [--json] [-o <file>]` | 评测（工作流轨迹检查、契约、成本/缓存报告；默认 Markdown，退出码 0/1/2） |
| `crw2 uninstall` | 分级确认卸载：程序/垫片 → PATH 条目 → 登记环境变量 → 用户数据；数据目录护栏（拒绝文件系统根/Git 仓库/主目录/当前目录上级/任何工作区）；确认前零删除；退出码 0/2 |
| `crw2 --version` | 版本 |

- CLI 退出码见 §6.3；所有 CLI 操作与 Web 共用 server/workflow 层（不各自实现一套逻辑）。
- `--out <dir>`：成对复制最终版本（`<out>/code_final/`，整目录含 `manifest.json`）与 `report.md` 为 `<out>/report.md`，重名成对加 `_2`/`_3` 序号；导出失败仅 stderr 警示，不改变 run 退出码；无产物时提示跳过。
- `--no-stream`：关闭增量渲染、阶段整体输出；不省略事件记录。
- 非交互模式下审批一律 fail-closed 拒绝并记录原因（无 pending 悬挂）；不提供全局 `--yes`；需要自动化时在 Spec 中显式标注允许自动决定并记录。
- 续跑继承（`restart-from-version`/`resume`）：轮次设置可继承且显式参数覆盖；`--severe-only` 与父运行取或；`--parallel-review` 继承；`--no-exec` 不继承（安全默认恢复可执行，需显式再传）。`continue` 复用原 run 配置与上下文。
- `--thinking` 与 `--model/--provider`：与 Web 设置共用同一套 core 挡位表/校验；表外名称 = 参数错误（退出码 2）并列出可用挡位。
- 陈旧运行：列表/`show` 对 `running` 超过 30 分钟无心跳/写入标注“可能已中断”，不自动改状态。

## 14. 配置与数据目录

- 数据目录：`CRW2_HOME` 或 `~/.crw2`；`models.json`、`settings.json`（`rounds: {default, limit}`、默认权限、thinking 等）、`env-vars.json`、`workspaces.json`、`workflow-author-state.json`、`db.sqlite`、`runs/`、`sessions/`、`memory/`、`workflows/`。
- 复用 core 配置模块，但数据目录/环境变量前缀由 H2 注入（`CRW2_` → 回退 `CRW_`：如 `CRW2_MODEL`/`CRW2_BASE_URL` 与供应商 `CRW2_<PROVIDER>_API_KEY` 回退旧 `CRW_*`，另保留共享旧 key 变量 `SE_CodeAgent`；可由 `CRW2_DISABLE_LEGACY_IMPORT` 关闭，实际链路由 vendor core 实现）；旧 `~/.crw/models.json` 与 `settings.json` 通过 `crw2 config import` 或 Web 设置页显式只读导入（幂等；不自动导入、不复制旧目录）。
- **设置语义一致（Web/CLI parity）**：思考挡位、轮次、权限模式、模型/供应商、禁用执行在 Web 设置与 CLI flags 中使用同一校验器、默认值与夹取规则；配置写入原子替换。运行时默认值：`thinking`/`modelRef`/`disableExec`/`memory.enabled` 直接生效；`permissionMode` 仅在角色未显式声明权限时回退；`compaction.threshold` 在节点未设置阈值时回退；`command.timeoutMs` 在 `run_command` 调用未指定超时回退；Spec/节点/CLI 显式值优先。
- **轮次约束**：`settings.json` 的 `rounds` 允许缺席（内置 default 3 / limit 10）；给出时必须含 `default` 与 `limit` 两个整数键、无未知字段、`0 ≤ default ≤ limit ≤ 20`（20 为绝对天花板）；违规按配置错误（退出码 2）并给修复指引，不静默夹取。`limit` 仅用于配置一致性校验，不限制 CLI `--max-iter`（固定 0–10）或消息提取轮次（夹取 10 并标注；详见 §6.3）。
- **旧数据导入规则**：`crw2 config import`（或 Web 设置页触发）仅导入旧 `~/.crw` 的 models/settings；**幂等**：重复导入不产生重复项；**冲突规则**：目标 `~/.crw2` 已有同名供应商/设置项保留目标值，冲突列出供用户选择（不静默覆盖）；不复制旧目录内容；旧 runs/sessions/角色记忆/工作区产物不导入（schema 不兼容，Won't）。导入的 key 仅写入用户侧 `~/.crw2/models.json`（权限收紧），不写日志/不进入仓库。
- 供应商预设、key 存储、thinking、probe 均调用 core；不在 H2 重复实现。API key 只存在于用户侧配置/环境变量与进程内存；仓库内任何文件不得出现真实密钥；日志/错误文本掩码 `sk-*`。
- `crw2 uninstall` 清理用户数据时同样遵守以上目录与工作区护栏（§13）。

## 15. 测试与评测

- **Vitest**：
  - spec/编译器：Zod/判别节点 config（无自由 Record）/语义校验/orchestration 白名单/条件求值/循环上限/并行 reducer 编译期校验/图快照/specHash/mermaid；
  - state/预算：确定性 merge/平局/findings 重编号、终态优先级、原子预占+结算跨并行/子工作流/记忆提取/压缩、预算耗尽中止兄弟且不可重试、限额优先级；
  - checkpoint/持久化：SqliteSaver interrupt/resume 冒烟；write-ahead 重放不重复副作用/消息；未完成工具意图策略；审批恰好一次；staging 提交前/后崩溃、并行 fixers、续跑版本编号；`continue`/`restart-from-version` 锁/哈希校验/继承规则；
  - 上下文：三层标识、物理只追加、committed/abandoned、逻辑提示词重建、压缩新纪元（summary+tail、不编辑旧行、archived coversSeq/指纹/token）、前缀漂移新纪元、`rolePrefixFingerprint`/`requestPrefixFingerprint`、崩溃/重启重建；
  - 记忆：事件日志 canonical/投影重建（watermark/checksum）、FTS5 中文 trigram + <3 字符 LIKE 回退、评分/平局、单写者并行同角色、提取幂等、失败/取消不自动提交、TTL 召回、`memory_search`/`remember` 角色矩阵、整理合并/配额/用户条目保护/回滚补偿；
  - 工作日志/记录：`WorkLogRecord` schema、SQLite 提交权威、投影对账器、顺序/脱敏、SQLite 单连接/WAL/busy_timeout/checkpoint/Windows EPERM/EBUSY 重试；
  - 编排：orchestrator 无工具、计划 schema/白名单/预算/有界子 run/不可变计划子 Spec、拒绝记录、非法输出一次调用/重试一次后 ask、`propose_spec_patch` 校验/diff/审批/新修订/编译；
  - core：fake `CoreRuntimePort` + 跨仓库契约测试（fake 与真实 core）、core 入口/适配器测试、vendor 源文件/适配文件哈希、`patches` 规则、同步脚本测试；
  - 契约/引擎：ReviewResult/FixResult/CodeResult、空 findings 证据门禁、删除审批恰好一次/拒绝语义、契约重试/abandoned、干净判定/轮次语义/退出码、陈旧运行；
  - CLI parity：`--out` 成对编号/失败不改退出码、`--no-stream`、`continue`/`restart`/`resume` 继承、`show` 降级退出 2、review 形态与退出 1 条件、config rounds 校验、chat `-f`/`--resume`、uninstall 分层与目录护栏；
  - Web 单测（SSR/纯函数；v0.1 不引入 jsdom/Testing Library，关键 DOM 交互由 Playwright 覆盖，并补充 Spec 校验表单等断言）：主题偏好规范化/循环/应用与持久化降级、latest-request gate 与详情选择竞态（selection-detail）、401 会话过期/SSE 断线恢复（api-session）、模态栈与 Tab 焦点陷阱（dialog-focus/approval-modal-focus）、设置表单 dirty 判定与轮次输入校验、GraphView/FindingsTab/VersionsTab/ApprovalModal/MermaidBlock 渲染与可访问属性。
- **假模型/假节点**：`ScriptedChatModel`（vendored core 测试工具或 H2 测试夹具）+ 确定性假节点 + fake `CoreRuntimePort`；脚本化多轮工具调用与 usage；测试禁止真实网络（所有包 Vitest worker 通过 `scripts/vitest-setup-no-network.ts` 拦截非 loopback 的全局 `fetch`，仅放行 `127.0.0.1/localhost/::1` 本地夹具）。
- **端到端夹具**：仓库不含独立 `buggy_samples/` 目录，夹具分三类：① `eval/cases/*.json`（8 个声明式端到端用例，含 `model.steps` 脚本化回复与 `expect` 断言）与 `eval/specs/` 下的自定义 Spec（人类审批演示、父子工作流组合示例）；`spec` 模式下同目录自定义工作流作为 `knownTemplates` 加载；② 单测/集成测试在隔离临时目录内用 `ScriptedChatModel` + `createFakeCoreRuntime` 内联构造种子文件与 Spec（如 `packages/workflow/test/m2-e2e.test.ts`、`hardening.test.ts`、`walkthrough-regressions.test.ts`）；③ `packages/server/test/m5-e2e.test.ts` 内联 Spec 与 fake 模型驱动 Playwright。覆盖端到端跑 `review-fix-loop` 断言产物/版本/报告/退出码、并行审查合并、删除确认、中断/恢复/崩溃重启。
- **Playwright**：Web 跑一次工作流、查看图/节点详情/计划/记忆、审批（含删除）、补丁审批、`continue`/`restart`；假模型模式可注入；并覆盖主题循环、图节点点击联动节点日志过滤、审批弹窗 `role=dialog`/`aria-modal`、finding 定位到版本文件、设置未保存提示、会话空状态示例与 Workflows 页 Spec 校验表单（无效/有效）交互。
- **eval**：`crw2 eval` 断言工作流端到端（产物的确定性检查 + 契约 + 轨迹约束 + token/cache 指标）；内置 8 个用例（含 parallel-review、human_approval 批准/拒绝、chat-session 路由、自定义 Spec 引用同目录自定义子工作流的组合用例；`spec` 可指向自定义 JSON/YAML Spec 文件，同目录自定义工作流作为 `knownTemplates` 加载；`approvalDecisions` 驱动交互审批批准/拒绝序列）；评测全部确定性、不联网，不提供 LLM rubric。
- 质量门禁：`pnpm -r typecheck/lint/test` 全绿；`verify-vendor` 通过；文档与实现一致。

## 16. 关键决策记录（ADR）

| # | 决策 | 理由 |
|---|------|------|
| D1 | H2 独立仓库，源码 vendoring H1 core + 协议；来源清单（含适配文件与 patches）；不改 vendor 源码 | 两作业独立提交、评审可读自包含；避免包/子模块在评审环境不可见 |
| D2 | 记忆按角色、上下文按节点、角色与节点解耦 | 用户确认口径；同角色多节点共享经验但互不污染上下文；节点独立可恢复/可查账 |
| D3 | 声明式 Spec → LangGraph StateGraph；条件用命名函数/受控表达式；节点 config 按类型判别（无自由 Record） | 流程唯一真源、可校验/可回放/可视化；避免任意代码 |
| D4 | 节点工作日志不可变、append-only、版本化信封、入 SQLite 索引；SQLite 为提交权威，JSONL 为投影 | 查账/调试/评测/报告都可追溯；避免双写不一致 |
| D5 | 编码/修复都通过工具写 staging 版本目录，磁盘 manifest 为准；契约只做结构化声明 | 兑现“文件读写工具”能力；避免围栏解析脆弱与未改动重贴；失败尝试无可见副作用 |
| D6 | 每个节点上下文独立持久化（`contextKey` 三层标识）；同节点同纪元只追加复用；失败尝试 abandoned；漂移/压缩新纪元；角色记忆尾部注入 | 最大化缓存命中同时保持节点隔离与审计；避免前缀污染 |
| D7 | 角色记忆 canonical 事件日志（`events.jsonl`）+ 可重建 FTS 投影；append-only supersede/correct/rollback；FTS5 trigram + LIKE；无向量 | 可解释、防投毒、可重建、零外部模型依赖；来源/有效期可审计；用户条目保护 |
| D8 | 编排器节点受限（结构化路由/计划，白名单与预算；无工具注册表；不可变计划子 Spec/子 run）；Spec 补丁只提案→审批→新修订→编译 | 支持动态编排与节点创建但可控、可测试、可审计；运行图不可变 |
| D9 | 取消/中断/恢复拆分：`continue` 走 checkpoint+步骤日志+staging；`restart-from-version` 旧语义新 run；审批幂等恰好一次、非交互 fail-closed | 长任务可靠性与安全边界；避免重复副作用/消息 |
| D10 | Web 为主 + 薄 CLI；与 H1 同栈（Hono/SSE/SQLite WAL/React） | 复用经验与安全基线；CLI 保留脚本/评测入口 |
| D11 | H1 core 仅经 `CoreRuntimePort v1`（`createCore`/`createTaskRuntime`/`TaskRuntime.runTask` + ContextBuilder）接入；M1–M2 用 fake port + 跨仓库契约测试，H1 里程碑后同步 vendor 并切换 | 两仓库可并行推进、契约稳定、不重写 core；同步节奏显式可追踪 |
| D12 | 节点执行三层标识 `contextKey`/`executionKey`/`attemptKey`；`contextKey` 绑定 spec/prompt/tools 哈希，漂移即新纪元 | 消除旧版节点执行标识在跨 run/轮次/重试上的歧义；支持跨轮延续、重试审计与缓存一致性 |
| D13 | 持久化执行：write-ahead attempt/step journal + 幂等键 + staging 提交 + 原子版本分配 + 启动对账器 | 崩溃/中断可恢复、无重复副作用、版本一致 |
| D14 | SQLite 单连接所有者、WAL、busy_timeout=5000ms、checkpoint 策略、Windows EPERM/EBUSY 退避 | 本地单用户并发与 Windows 文件锁现实；可测试 |
| D15 | 动态编排不修改运行图：计划物化为不可变计划子 Spec（独立 specHash + 父来源）有界子 run；`propose_spec_patch` JSON Patch→校验→diff→审批→不可变 Spec 修订→编译 | 可回放、可审计、可回退；Agent 无直接写权限 |
| D16 | 旧版 parity 明确化：新增 `uninstall`、`--out` 成对编号失败不改退出码、`--no-stream`、续跑继承规则、30 分钟陈旧标注、`show` 降级退 2、chat `-f/--resume`、review 形态/退出码、配置轮次约束、会话排除并行审查；旧 runs/sessions 不导入 | 保持用户熟悉的操作语义，同时文档化差异与安全护栏 |
| D17 | 共享预算账本原子预占+结算，覆盖并行/子工作流/提取/压缩/orchestrator | 防止并行超支、可解释成本与中止语义 |
| D18 | 工作流状态仅 JSON 可序列化引用/结果 + 声明 reducer；确定性合并/重编号/终态优先级 | 可序列化 checkpoint、并行确定性、可测试 replay |

## 17. 风险与限制

- 多节点/并行 + checkpoint 的状态同步复杂：以 reducer 隔离 key、状态快照 + 产物哈希一致性校验、崩溃/重启测试锁定；
- 持久化执行与步骤日志的重放边界（未完成外部命令、前缀漂移）需严格不变量与测试；出错时宁可显式失败也不重复副作用；
- 角色记忆可能膨胀或过时：配额/压缩/过期/来源审计 + 用户条目保护 + 可重建投影；
- 上下文按节点独立存储，跨节点信息只通过契约/状态/文件；设计不当会造成信息丢失（需在 Spec 中显式传递）；
- LangGraph.js checkpoint 与 SQLite 并发/迁移、Windows EPERM/EBUSY 文件锁需回归测试；
- SSE/长连接在代理/休眠下可能断开：持久事件表 + `Last-Event-ID` 重放兜底；
- SSE `message.delta`/`message.completed` 为预留事件类型，当前工作流层未发出；Web 仅展示持久化的节点/工具/usage 级事件流，逐 token 流式输出未实现；
- 命令执行仍非沙箱（同 H1 边界）；`--no-exec`/权限档案/审批缓解；
- 编排器动态计划可能产生不可预期路径：白名单 + 预算 + 循环上限 + 不可变计划子 Spec + 全量工作日志 + 可回放快照；
- Spec 补丁审批可能造成审批疲劳或补丁膨胀：补丁大小/路径限制、diff 审阅、不可变修订与回滚；
- vendor 同步漂移：`verify-vendor` 校验 + 跨仓库契约测试 + H1 每里程碑同步 + 全量回归；
- 旧版 parity 差异已列在 §2.4；若后续用户要求恢复旧行为需评审；
- 会话轮次使用 `previous_run_id` 独立血缘，不进入 `parent_run_id` run 树（避免长会话触发树深度截断与误归为子 run）；旧数据库由 migration v7 回填；
- Web 单测无 DOM 环境（纯函数/SSR + Playwright e2e 覆盖关键交互；不引入 jsdom/Testing Library）；事件/时间线/长工作日志列表不做 DOM 虚拟化（API 支持分页/游标）；
- `workflow-author-state.json` 首次缺失时按当前文件哈希初始化、不追溯此前变更；`rounds.limit` 仅作配置一致性校验，不改写 CLI/消息夹取规则。

## 18. 里程碑（H2）

> 当前状态：**M0–M6 全部已完成**（各里程碑实现 commit：M0 `1914233`、M1 `f76618a`、M2 `50af104`、M3 `6adbc5b`、M4 `e32f84e`、M5 `5c43759`、M6 `979ed58`；M6 文档状态 commit `ae86232`；vendor 已同步至 H1 最终提交 `58a324a`，148 个文件、`patches: []`；验收记录与耗时表见本地开发文档 `docs/PROGRESS.md`，不随仓库分发）。M5 交付物：本地 Hono 服务端（127.0.0.1 随机端口、一次性 token→HttpOnly/SameSite=Strict cookie、Host/Origin 校验、严格 CSP、静态托管）、REST API（bootstrap/config/workspaces/runs/sessions/workflows patches/memory/approvals/reviews/usage，统一错误信封与脱敏）、版本化 SSE、React 19 + Vite SPA（会话编排/运行详情/计划/审批含删除/版本 diff/报告导出/续跑/记录搜索/Spec 修订与补丁审批/角色记忆/设置、安全 Markdown 与折叠 JSON）、共享设置校验与旧配置幂等导入、Playwright 关键路径。M6 交付物：`crw2` CLI 全命令（serve/run/chat/review/runs/sessions/show/continue/restart-from-version/resume/graph/config/eval/uninstall/--version）与旧版 parity（`--out` 成对 `code_final`+`report`/`_2`/`_3` 且失败不改退出码、`--no-stream`、`--no-exec`、`--parallel-review`、`--rounds-mode`、`--severe-only`、`--thinking/--model/--provider`、`--workflow/--spec`、chat `-f`/`--resume` 互斥且无并行审查/`--out`、review 形态选择与 `--json`+严重才退 1、`show` 降级退 2、`runs/sessions` 记录读取恒 0、30 分钟陈旧 running 标注、续跑继承规则、非交互审批 fail-closed）、真实 core 适配器与跨仓库契约测试、`eval/cases` 8 个端到端用例（含并行审查、人工审批批准/拒绝、chat-session 路由、自定义 Spec 与同目录自定义子工作流组合）与 JSON/Markdown 报告、`uninstall` 分级确认（程序/垫片→PATH→登记环境变量→数据目录）与数据目录/工作区护栏、文档与 M0 状态对齐。2026-12-30 优化轮补充：自定义工作流可组合/自定义契约/角色记忆工具（C-1..C-4）、作者模式工作流文件语义与错误可见性/`POST /api/workflows/validate`（C-5/C-10）、CLI `--input` 与 review/chat `--spec`（C-6）、扩展指南（C-7）、eval 扩展（C-8，最终 8 用例）、状态/语义一致性清理（C-9）。

| 里程碑 | 内容 | 验收 |
|--------|------|------|
| M0（已完成） | 脚手架：pnpm workspace、TS/ESLint/Vitest、packages 骨架、vendor 目录与 VENDOR.json/sync/verify 脚本（从 H1 当前提交同步）、Spec Zod 初版、测试基线 | typecheck/test 全绿；verify-vendor 通过；无真实网络 |
| M1（已完成） | Spec 编译器 + 图 + 检查点 + 记录/协议 schema + 最小节点上下文端口：Spec 完整 Zod schema（`orchestration` + 按节点类型判别 config）、语义校验；StateGraph 编译（命名条件/受控表达式/循环/并行/mermaid/specHash）；State/reducer 编译期校验与终态优先级；SqliteSaver checkpointer + interrupt/resume 冒烟；记录原语（原子写、runId/sessionId、`WorkLogRecord` envelope、SQLite 单连接所有者与 WAL/busy_timeout/对账器基础）；protocol/API/SSE DTO schema（含事件信封 v1、错误信封）；最小 NodeContext 端口（三层标识、epoch 绑定与读写存根） | 编译/校验/条件/图快照测试；checkpoint interrupt/resume 冒烟；DTO schema 契约测试；SQLite/原子写/损坏降级测试；无真实网络 |
| M2（已完成） | 节点运行时与契约：agent（经 fake `CoreRuntimePort` 适配 + 跨仓库契约测试；后续切真实 core）、tool/gate/merge/human_approval/subworkflow 完整语义；ReviewResult/FixResult/CodeResult 校验与证据门禁；版本 staging/commit/manifest/版本号；持久化执行（write-ahead/步骤日志/幂等审批）；最小节点上下文追加/读取（committed/abandoned）；工作日志投影；并行 state/reducer 与预算账本；删除审批；动态计划执行与审批（计划→不可变子 Spec/子 run） | 假模型端到端 review-fix-loop/并行审查；契约/重试/删除审批测试；staging 提交前/后崩溃、并行 fixer、续跑版本编号测试；审批恰好一次/未完成意图测试；预算耗尽测试；计划执行/审批测试；无网络 |
| M3（已完成） | 节点上下文与角色记忆：NodeContext 完整（物理只追加、committed/abandoned 逻辑提示词、压缩新纪元 summary+tail 不编辑旧行、archived coversSeq/新旧指纹/token、`specHash`/`rolePromptHash`/`toolSchemaHash` 漂移新纪元、`rolePrefixFingerprint`/`requestPrefixFingerprint`、崩溃/重启重建、缓存指标）；RoleMemoryService 完整（`events.jsonl` canonical + SQLite FTS 投影/watermark/checksum 重建、`MEMORY.md` 只读投影、FTS5 中文 trigram + LIKE <3 字符、显式评分/平局、单写者锁、提取幂等与失败/取消不提交、TTL 召回、`memory_search`/`remember` 角色矩阵、整理合并/配额/用户条目保护/回滚补偿） | 上下文布局/前缀稳定/压缩纪元/崩溃重建测试；记忆全路径（写入-冲突-过期-召回-注入-脱敏-隔离-索引重建-整理-回滚）测试；无网络 |
| M4（已完成） | 会话与编排器：chat-session 模板、orchestrator 路由（无工具注册表、非法输出计一次调用/重试一次后 ask）、受限计划物化为不可变子 Spec/有界子 run、`propose_spec_patch` 生命周期（JSON Patch→校验/diff→审批→新不可变 Spec 修订→编译，spec_revisions 服务）、跨轮版本连续、会话恢复、`continue` 中断续跑、`restart-from-version`（fresh context/`parent_run_id`/继承规则）、锁/哈希校验/不重复副作用 | 会话端到端（假模型：code/review/review_fix/ask）；轮次参数与夹取；跨轮版本；非法计划拒绝/拒绝记录；补丁审批/拒绝/编译失败；continue/restart/resume/中断/恢复测试；无网络 |
| M5（已完成） | 服务端 + Web：Hono server（认证 token→cookie、Origin/CSP、静态托管）；API/SSE 按 M1 DTO 实现（`Last-Event-ID`/`after` 重放、错误信封、cancel/continue/restart、approval decision、`/api/workflows/:id/patches`）；Web 页面：会话/运行详情（图/计划/时间线/节点/用量/缓存/错误/版本 diff/报告）、findings/fixes、记忆（编辑追加 correct）、设置、审批（含删除）、Spec 修订/补丁 diff 与审批、续跑/取消 | 契约测试（SSE 重放/认证/审批/续跑）；Playwright 关键路径（假模型注入）；无 XSS/CSP 配置检查 |
| M6（已完成） | CLI + 评测 + 收尾：`crw2` 全部子命令（serve/run/chat/review/runs/sessions/show/continue/restart-from-version/resume/graph/config/eval/uninstall/--version）；旧版 parity 全部项（`--out` 成对编号/失败不改退出码、`--no-stream`、续跑继承、30 分钟陈旧标注、show 降级退 2、chat `-f/--resume`、review 形态/退出码、config rounds 校验、会话排除并行审查、uninstall 分层确认与数据目录/工作区护栏、旧 models/settings 幂等导入且不导入 runs/sessions）；真实 core 同步（M6 时 H1 `e88f212`，后续同步至 1.0.0 `55a32d2` 与最终版 `58a324a`）与适配器；`eval/cases` 8 个端到端用例（含 `custom-workflow-composition` 等）与 JSON/Markdown 报告；文档与 M0 状态对齐；干净安装/构建演练；vendor 来源/同步核对 | 全量回归（typecheck/lint/test/build/verify:vendor）；CLI parity 测试；eval 报告；README/Design 对齐；无密钥/隐私 grep；门禁全绿后本地 commit 并 push `origin` |

（M1–M6 详细起始提示词与验收记录存放在本地开发文档 `docs/PROGRESS.md`，不随仓库分发；H1 每完成一个里程碑后同步 vendor。）

## 19. 与 H1 的接口边界（摘要）

- **core 提供（`CoreRuntimePort v1`，详见 §9.1）**：`createCore({appHome, envPrefix})` → 配置/LLM/工具/权限/通用 SQLite 与项目/用户记忆原语/ContextBuilder 纯助手；`core.createTaskRuntime(options)`；`TaskRuntime.runTask({systemPrompt, tools, history, task, approvals, budget, signal, eventSink})` → `{text, messages, usage, toolEvents, finishReason, error?}`。H2 只通过 `packages/workflow` 的端口适配层使用，不直接触碰 LangChain 类型。
- **H2 负责**：Spec/编译/图/节点/角色/角色记忆/节点上下文/工作日志/持久化执行/staging 版本/运行记录/会话/编排与 Spec 补丁/Web/CLI。
- **明确不假设**：H1 的 project/user `MemoryStore` 不实现角色记忆；H2 的 `RoleMemoryService` 独立实现（§7）。H1 core 的通用存储原语可作为索引/事务基础。
- **落地与同步**：H1 core 能力已在其 M1–M6 落地；H2 已同步 H1 最终提交 `58a324a` 并通过 `real-core-adapter.ts` 在生产路径接入真实 core（测试/eval 使用 fake port）；后续 H1 继续演进时仍按 `scripts/sync-agent-core.mjs` → `verify:vendor` → 契约测试 → 全量回归流程同步。发现 core 缺少能力：记录在 H2 `docs/PROGRESS.md` 的“H1 待办建议”，改 H1 后同步；不得在 vendor 内直接修补（紧急局部适配须写入 `VENDOR.json` 的 `patches` 并记录 `baseSha256/localSha256/diff`，尽快回移）。
