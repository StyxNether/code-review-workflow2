# Design.md — code-review-workflow2（`crw2`）

> 本文描述目标形态与实现契约。交付文档为 `README.md` 与本文；`AGENTS.md` 与 `docs/PROGRESS.md` 为本地开发辅助文档（不入库）。

平台环境：Windows + Git Bash（兼容 PowerShell / CMD）；Node.js ≥24，pnpm workspace。

## 1. 概述与目标

`code-review-workflow2` 是原 Python CLI 项目 `code-review-workflow` 的 **TypeScript + Web 重做版**：
一个本地单用户、以浏览器为主要交互形态的 **多 Agent 代码审查工作流平台**。它把“编码 → 审查 → 修复”的闭环做成**可声明、可验证、可恢复、可审计**的工作流系统，同时复用 `code-review-agent2` 的核心能力（vendoring `packages/core`）。

核心增强（相对旧版）：

- 概念拆分：**角色（Role）与节点（Node）解耦**——**记忆按角色**，**上下文按节点**；同一角色可出现在多个节点，节点不共享上下文但可共享同一份角色记忆；
- **节点工作日志**：每次节点执行产生不可变、可查账的工作日志（输入引用、提示词/前缀指纹、决策、输出、工具事件、用量与缓存命中、耗时、重试与失败原因）；
- **声明式工作流规格（Workflow Spec）→ 编译为 LangGraph StateGraph**：支持分支、循环、并行、汇合、人类审批、子工作流与编排器节点；内置模板（编码审查修复循环、并行双视角审查、单审查、会话编排）；
- **分层角色记忆**：候选提取 → 代码校验/对齐/提交；FTS5 + 作用域/时间/重要性召回；注入带来源与有效期并声明“参考非指令”；确定性压缩整理；
- **上下文缓存友好**：角色前缀稳定、节点历史只追加、动态状态/记忆尾部注入、阈值压缩、逐调用缓存命中统计；
- **Web 可视化运行**：工作流图实时状态、时间线、节点详情、findings/fixes/版本产物、会话与续跑、审批、记忆查看、规格查看；
- **节点创建工具链**：注册节点类型 + 通过 Spec 增删节点（可校验/可回放/可回退），Agent/编排器只能提出 Spec 补丁或选择已注册节点，不能绕过校验执行任意代码。

本仓库同时是课程作业 2 的重做提交物；不引入多用户/远程部署/沙箱。

## 2. 范围

### 2.1 Must

| 领域 | 必须能力 |
|------|----------|
| 复用 | 源码 vendoring `code-review-agent2` 的 `packages/core`；`VENDOR.json` 记录来源 commit/sha256；同步脚本；核心能力（LLM/工具/权限/上下文/记忆基础/Agent 运行时）可用 |
| 工作流 | 声明式 Spec（Zod 校验）编译为 LangGraph `StateGraph`；节点/边/条件/并行/汇合/循环上限；checkpoint（SqliteSaver）与中断续跑；图与 mermaid 导出 |
| 节点类型 | `agent`、`tool`、`gate`、`merge`、`human_approval`、`subworkflow`、`orchestrator`（受约束的下一步/子流程选择）；可注册扩展 |
| 角色 | `encoder` / `reviewer` / `fixer` / `orchestrator` 内置；角色含提示词模板、工具集、权限档案、记忆命名空间、默认模型/思考挡位 |
| 节点上下文 | 每节点独立上下文（消息历史/前缀/状态栏/压缩策略），持久化到节点实例；同一节点多次执行（循环轮次）保持只追加历史以利缓存 |
| 角色记忆 | 按角色独立存储；结构化条目（semantic/episodic/procedural）；scope/来源/有效期/状态；候选→校验→脱敏→对齐→提交；FTS5 检索；召回注入；确定性压缩；UI 查看/编辑 |
| 工作日志 | 每个节点尝试一条不可变记录（开始/结束、输入引用、输出引用、决策、工具事件、usage/cache、错误/重试）；运行日志 JSONL + SQLite 索引；Web 可查 |
| 契约 | 审查 findings JSON、修复 fixes JSON、编码产物 manifest 校验；失败附错误清单重试一次；空 findings 的执行证据门禁；干净判定；删除申请/确认；版本指纹校验 |
| 产物 | 版本目录 `code_vN/`（整版本快照 + manifest + sha256）；审查/修复 JSON；报告 Markdown；续跑复制起点版本 |
| 会话 | 编排器节点（独立角色）理解多轮意图并路由到 `code/review/review_fix/ask` 或子工作流；会话档案、每轮完整运行记录、跨轮版本号连续、恢复与续跑 |
| 配置 | 复用 core 配置（`~/.crw2/models.json`、`settings.json`、`CRW2_*` 环境变量、预设、思考挡位、key 存储与自检）；旧 `~/.crw` 导入 |
| Web | 运行/会话列表与详情、实时工作流图、时间线、节点详情（输入/输出/工具/日志/usage/缓存）、变更与 diff、findings/fixes、角色记忆、设置、审批（删除/人工确认）、Spec 查看 |
| CLI | `crw2`：`serve`、`run`、`chat`（可选薄封装）、`review`、`runs`、`sessions`、`show`、`resume`、`graph`、`config`、`eval`；保留退出码约定 |
| 测试 | Vitest 单测/契约/引擎集成（假 LLM、假节点）、fixture 黄金用例、Playwright 关键路径、eval 报告；无真实网络 |

### 2.2 Should

- 并行双视角审查（正确性 + 安全性）与去重合并模板；
- `--out` 导出最终版本与报告；`crw2 show` 详情；`graph` mermaid；
- 思考挡位与预设沿用 core；
- 运行/会话搜索、清理、导出；
- 工作流 Spec 的 Web 只读查看与校验错误展示（可视化编辑放后续）。

### 2.3 Won't（本仓库）

- 多用户、远程部署、沙箱、Docker；
- 拖拽式工作流编辑器（v1 仅 Spec 文本/JSON 查看 + 可视化运行图）；
- PDF/图片理解；向量嵌入（留接口）；
- 在 Workflow 内重新实现一套工具/LLM/配置（必须复用 core，避免双份漂移）；
- 与旧 Python 版记录格式兼容（新数据目录新 schema）。

## 3. 总体架构

### 3.1 仓库布局与依赖

```
code-review-workflow2/
  vendor/
    agent-core/            # 从 code-review-agent2/packages/core 复制的 TS 源码（vendored）
    agent-protocol/        # 从 code-review-agent2/packages/protocol 复制的 TS 源码（vendored）
    VENDOR.json            # {sourceRepo, sourceCommit, syncedAt, files:[{path,sha256}], patches}
  packages/
    workflow/              # Spec schema、编译器、节点运行时、角色、记忆、引擎、记录、产物（核心）
    server/                # Hono API、SSE、SQLite、审批服务、静态托管
    web/                   # Vite + React 19 SPA
    cli/                   # `crw2` 薄 CLI
  scripts/
    sync-agent-core.mjs    # 从 H1 仓库/本地路径同步 vendor/agent-core 并重写 VENDOR.json
    verify-vendor.mjs      # 校验 vendor 与 VENDOR.json 一致
  docs/Design.md
  README.md
```

依赖方向：

```
vendor/agent-core  ←  packages/workflow  ←  packages/server  ←  packages/cli
        (protocol)            ↑                    ↑
                          packages/web（仅 protocol DTO + HTTP/SSE）
```

- `vendor/agent-core` 保持与 H1 `packages/core` 同构（含其 protocol 依赖：H1 的 `protocol` 包一并 vendoring 到 `vendor/agent-protocol` 或在 vendor 内保持可解析目录；`VENDOR.json` 记录两个来源目录）。
- `packages/workflow` 不直接依赖 H1 仓库的 workspace（路径隔离），只 import `vendor/agent-core/src/index.ts`（或构建后的包入口）。
- 禁止在 H2 重写工具/LLM/配置实现；需要新增能力先改 H1 core 再同步（见 §9 同步流程）。
- LangChain/LangGraph 类型只存在于 `workflow`（引擎/节点）与 `vendor/agent-core`（Agent 运行时）内部，不暴露给 server/web/cli。

### 3.2 运行拓扑

```
Browser SPA ──HTTP/SSE──▶ Hono server (127.0.0.1, token auth)
                              ├─ SQLite (runs/sessions/events/approvals/memories/usage/checkpoints)
                              ├─ artifacts dir (~/.crw2/artifacts or data dir)
                              └─ packages/workflow
                                   ├─ SpecCompiler → LangGraph StateGraph (+ SqliteSaver)
                                   ├─ NodeRuntime: AgentNodeExecutor（调 vendored core AgentRuntime）/ ToolNode / Gate / Merge / HumanApproval / Subworkflow / Orchestrator
                                   ├─ RoleMemoryService（按角色）
                                   ├─ NodeContextStore（按节点实例）
                                   └─ RecordWriter（state.json / log.jsonl / work logs / report.md）
```

## 4. 核心概念

| 概念 | 定义 |
|------|------|
| Role（角色） | 工作流中的身份与能力档案：提示词模板、可用工具集、权限档案、模型/思考默认、**记忆命名空间**（同角色跨节点共享记忆）。内置：`encoder`、`reviewer`、`fixer`、`orchestrator`；可由 Spec 扩展（引用内置或自定义角色） |
| Workflow Spec | 声明式工作流定义（JSON/YAML + Zod 校验）：`specVersion`、`id`、`name`、`roles`、`nodes`、`edges`、`limits`、`contracts`、`memory`、`artifacts`、`metadata`。是流程的唯一真源，可版本化/校验/编译/回放 |
| Node（节点） | 图中的执行单元：`id`、`type`、`role`（agent/orchestrator 必填）、`task`（任务模板）、`inputs`/`outputs`、`contract`、`tools` 覆盖、`memory` 访问策略、重试/预算配置 |
| Node Instance / Node Context | 节点的一次执行实例（循环轮次为不同实例，`nodeId@runId@round`）；**上下文按节点实例隔离**：每个实例拥有独立消息历史/前缀/状态栏/压缩；同一节点的后续轮次可延续该节点的上下文（追加式）以利缓存；不同节点即使同角色也不共享消息历史 |
| Work Log（工作日志） | 每次节点尝试落一条不可变记录（JSONL + SQLite 索引）：attempt、输入引用（state/artifact 路径与哈希）、角色/提示词版本与前缀指纹、消息引用、工具事件、输出引用、决策/校验结果、usage（含 cached tokens）、耗时、错误/重试；用于查账、调试、评测与报告时间线 |
| Run | 一次工作流执行（`run` 命令/会话的一轮）；含 Spec 版本、图执行状态、节点实例、版本目录、findings、fixes、usage、状态 |
| Session | 多轮对话/工作流会话；由 `orchestrator` 角色路由；每轮产出一条完整 Run 记录；跨轮代码版本连续；角色记忆与节点上下文跨轮保留（按 scope） |
| Version dir | `code_vN/` 不可变整版本快照 + `manifest.json`（文件路径/大小/行数/sha256）；任何节点对文件的写入先在节点工作根（版本目录副本）上发生，引擎计算/校验 |

### 4.1 角色与节点的关系（用户确认的关键口径）

- **记忆按角色**：`RoleMemoryService` 的 key 为 `(roleId, scope)`；同角色出现在多个节点（如 `reviewer` 同时用于正确性与安全性两个节点）时共享同一记忆库；不同角色严格隔离。
- **上下文按节点**：每个节点实例有自己的 `NodeContext`（消息数组/前缀指纹/状态栏/压缩状态/历史），存储在 SQLite；节点之间不传递原始消息，只通过状态字段、契约产物与工作日志/文件系统交换信息。
- **节点工作日志**：节点执行前后由引擎强制写入；即使节点失败/重试也记录；日志只追加，不修改；会话报告与 Web 时间线从日志派生。
- **动态编排**：`orchestrator` 是一个特殊角色节点（默认无文件/命令工具，仅结构化输出），可：
  1. 会话路由：把用户消息分类为 `code / review / review_fix / ask` 并选择内置工作流模板与轮次参数；
  2. 高级编排：在允许的节点类型/模板集合与预算内，输出“下一步节点/子工作流”计划（`orchestrate` 契约），由引擎校验后执行；不能生成任意代码、不能越权、不能绕过校验/审批/预算。计划与执行结果均入工作日志。

## 5. 工作流 Spec 与编译器

### 5.1 Spec 结构（摘要；完整 schema 由 `workflow/spec.ts` Zod 定义为准）

```ts
interface WorkflowSpec {
  specVersion: 1;
  id: string; name: string; description?: string;
  roles: RoleSpec[];           // 引用内置或定义覆盖（promptId/tools/permission/memoryScope/model）
  nodes: NodeSpec[];
  edges: EdgeSpec[];           // from -> to, when? (Zod 表达式/命名条件), label?
  entry: string;               // 起始节点
  limits: { maxNodeExecutions?: number; maxFixRounds?: number; maxToolRounds?: number; maxTotalTokens?: number };
  contracts?: Record<string, JsonSchemaRef>;
  memory?: { enabled: boolean; read: 'role'|'none'; write: 'role'|'none'; topK?: number };
  metadata?: { tags?: string[]; templateOf?: string };
}
```

- 节点 `type`：`agent` | `tool` | `gate` | `merge` | `human_approval` | `subworkflow` | `orchestrator`。
- 条件边使用**命名条件**（`when: 'clean' | 'not_clean' | 'limit_reached' | 'needs_fix' | ...`，由引擎注册的条件函数表求值；或受控表达式 `state.fixRounds < state.maxIterations` 的安全求值器）；禁止任意 JS 代码。
- 校验（编译前）：节点 id 唯一、边端点存在、entry 合法、必填 role 存在、条件名已注册、循环必须有上限、并行分支写入 key 冲突检查、预算上限、契约存在性、工具子集合法（属于 core 注册工具且被角色允许）。
- 编译输出：LangGraph `StateGraph`（`Annotation`/`MessagesValue` 或自定义 reducer 的 `State`）+ 节点包装器（统一处理工作日志/重试/超时/取消/usage 采集）+ 条件路由函数 + checkpointer 配置；同时输出 mermaid 与编译产物哈希（`specHash`）。
- 内置模板（`templates/`）：
  1. `review-fix-loop`：`encode`（需求输入）或 `ingest`（既有代码）→ `review` → `gate(clean/limit)` → `fix` → `review` 循环；
  2. `parallel-review`：`review_correctness` ∥ `review_security` → `merge_reviews` → `fix` → 双审循环；
  3. `single-review`：输入代码/需求 → `review` → 结束（`crw2 review` 用）；
  4. `chat-session`：`orchestrator` 路由到上述模板/`ask`；
  5. `custom` 示例（展示分支/子工作流/人工审批）。
- 版本化：Spec 文件可存 `~/.crw2/workflows/` 或随项目；Run 记录 `specId/specVersion/specHash/完整 Spec 快照`，续跑/回放使用快照，不受后续编辑影响。

### 5.2 节点执行模型

- 输入：`state`（只读视图）+ 节点配置 + 角色档案 + 节点上下文（自己的历史）+ 角色记忆召回片段 + 任务提示词（由模板 + state 关键字段 + 契约要求生成）。
- 输出：节点返回 `delta`（写入 state 的命名 key，reducer 合并）；产物写入节点工作根（版本目录等）；结构化最终响应经契约 Zod 校验；失败按策略重试（默认 1 次，附错误清单；重试前复位节点工作根到快照，防止半写）。
- 超时/取消：节点级 AbortSignal；取消时写 `interrupted` 工作日志与状态快照；不丢失已完成节点产物。
- 幂等/恢复：LangGraph checkpointer（SQLite，按 runId thread）保存每 super-step 状态；节点工作目录与产物以文件系统为准；恢复时先校验产物哈希；未完成节点从节点上下文与 state 恢复（不重复副作用：节点若已有完整产物且校验通过可跳过或按配置重跑）。
- 并行：fan-out 分支写独立 state key；merge 节点确定性汇总（如 findings 去重按 `(location, issue)` 保留更严重并合并 views；fixes 合并覆盖全部 finding id）；每个并行节点有独立上下文与工作日志。
- 节点类型语义：
  - `agent`：使用角色（默认 encoder/reviewer/fixer）调用 core `AgentRuntime`；工具集合 = 角色工具 ∩ 节点 tools 覆盖（如 encoder: read/write/edit/glob/grep/run_command(可选)，reviewer: read-only + 可选 run_command，fixer: read/write/edit + 可选 run_command）；节点上下文按实例；输出契约（见 §6）。
  - `tool`：确定性函数节点（注册表：`copy_version`、`compute_manifest`、`validate_contract`、`fingerprint`、`merge_findings` 等），无 LLM。
  - `gate`：纯函数条件路由（clean/limit/exact-mode/needs-fix 等）。
  - `merge`：确定性合并（并行审查等）。
  - `human_approval`：调用 LangGraph `interrupt()` 创建审批资源（如删除文件确认）；Web/CLI 回答后续跑；回答与理由入工作日志。
  - `subworkflow`：嵌套执行另一个 Spec（深度上限 2），共享预算/取消信号，子 run 记录关联父 run。
  - `orchestrator`：LLM 角色节点，输出结构化路由/计划；无副作用工具；结果由引擎校验（节点类型白名单、预算、循环上限）后执行或转入对应模板；计划与结果入日志。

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
  // iteration/code_version 若提供必须与权威状态一致；id 由引擎补全 f-1...
}
```

- 严格 Zod 校验（severity 枚举、location/issue 非空、summary 非空）；未知字段保留但记录警告；空 findings 必须同时满足“本节点执行期间有成功工具事件/或内联输入已送达”+ 非空 summary，否则判“审查未执行”并按失败重试一次。
- 输出通道：要求模型在最终回答中给出唯一 ```json 围栏（引擎提取；多余围栏/无效 JSON → 契约错误 → 重试一次）；围栏外允许简短说明（不进入 state）。
- 修复契约（FixResult）：`fixes: [{finding_id, status: 'fixed'|'partial'|'skipped', note}]` 覆盖上一轮全部 finding id（缺失→重试），`skipped` 必须有 note；`deleted?: string[]` 仅提案，由引擎/人工确认后执行；文件改动通过工具写入版本目录，引擎按磁盘实际内容计算版本指纹并校验（声称 fixed/partial 但整版本无变化 → 契约违规/重试；文件缺失/空文件/超限 → 重试）。

### 6.2 编码/摄入契约（CodeResult）

- 编码节点（agent，role=encoder）在工作根（新版本目录）用 `write_file`/`edit_file`/`apply_patch` 写代码；最终响应为结构化 CodeResult：`{files: [{path, summary?}]}` 或由引擎按目录 manifest 自动生成；校验：至少 1 个文件、路径版本内相对、大小/数量上限（默认 20 文件/256 KiB 每文件/1 MiB 总量，可配）、可解码文本、无越界；引擎写 `manifest.json`（version/path/sha256/lines/total_bytes）。
- 需求输入：任务提示词内联需求与约束；既有代码输入：引擎将源文件复制进 `code_v1/`（保留相对路径映射）并写 manifest。
- 编码节点可选 `run_command` 自验（按权限/设置）；默认允许静态生成 + 可选测试命令。

### 6.3 干净判定与轮次语义（沿用旧版并保持兼容）

- 默认阻塞集 = `严重` + `一般`；`severe_only`/`--severe-only` 放宽为仅 `严重`；`clean = blockingCount === 0`。
- `maxIterations` 默认 3（0–10，CLI 越界 = 参数错误；配置越界 = 配置错误；消息提取越界 = 夹取并标注）；`rounds_mode`: `up-to`（默认，干净即早退）| `exact`（跑满指定修复轮次，结尾恒为一次审查；干净后修复轮给“打磨”任务）。
- `route_after_review` 顺序：先判达限（`fixRounds >= maxIterations`）→ 再判 exact → 再判 clean → 否则 fix；至少一次审查；未收敛 findings 标记但不中断。
- 退出码（CLI）：`run`/`resume` 0=干净完成、1=达限仍有阻塞、2=运行错误；`chat` 0/1/2 由最后一轮决定（无轮次=0）；`review` 0/1/2；`config test` 0/1/2；`graph` 0/2；`show` 0/2。

## 7. 记忆系统（按角色）

### 7.1 分层与存储

| 层 | 内容 | 位置 |
|----|------|------|
| Node context | 节点实例的消息历史/状态栏/压缩（**不是长期记忆**） | SQLite `node_contexts` + 消息表 |
| Role memory | 角色跨轮次/跨节点/跨会话的长期结构化经验与知识 | `~/.crw2/memory/roles/<roleId>/` 的 JSONL（append-only）+ 可读 Markdown 视图 + SQLite FTS5 索引 |
| Run artifacts | 代码版本、审查/修复 JSON、报告、工作日志 | 运行目录（文件系统）+ SQLite 索引 |
| Session memory | 会话级事实（用户目标、设置、轮次链、未决事项）由 orchestrator 维护 | `sessions/<id>/session.json` + 角色记忆 scope=session |

### 7.2 角色记忆条目 schema

```ts
interface RoleMemoryEntry {
  id: string;                       // rm_xxx
  role: 'encoder' | 'reviewer' | 'fixer' | 'orchestrator' | string;
  scope: 'session' | 'project';     // session 随会话；project 跨会话（按工作区/项目 id）
  projectId?: string;
  kind: 'semantic' | 'episodic' | 'procedural';
  key: string;                      // 归一化主题键，用于去重/冲突，如 "review.recurring:python.none_guard"
  content: string;                  // 原子化、可独立更新（≤1000 字）
  evidence: Array<{ type: 'run'|'round'|'finding'|'message'|'user_feedback'|'path'; ref: string; quote?: string }>;
  status: 'active' | 'superseded' | 'expired';
  supersedes?: string;
  validFrom?: string; validUntil?: string;
  importance: number;               // 0..1
  createdAt: string; updatedAt: string;
  lastUsedAt?: string; accessCount: number;
}
```

- 角色记忆的内容约束：只存**经验/规则/偏好/摘要/路径引用**，不存 API key/token、不存完整代码（存路径+版本+哈希/摘要）、不存未经验证的猜测（必须带 evidence）。
- 每个角色目录结构：
  - `entries.jsonl`（append-only，每行一个提交事件：add/supersede/expire/use；可由它重建状态）
  - `MEMORY.md`（给人看的当前 active 目录索引；由服务从 entries 重建/维护，可手工编辑并产生 supersede/correction 事件）
  - SQLite FTS5 `role_memory_fts(role, scope, projectId, kind, status, key, content)` 同步更新。

### 7.3 写入路径（记录原则 / 更新规律）

**触发时机**（按信息类型区分）：

1. **用户纠正/偏好**：会话中立即提取候选（orchestrator 或当前节点上报 `memory_candidates` 契约/事件；用户也可在 UI 标记“记住这条”）；
2. **节点任务完成**：每个 agent 节点结束时，从该节点工作日志/输出/错误中提取候选（优先确定性：如重复 findings 的主题、fix 失败原因；需要时一次轻量 LLM 提取调用，设开关）；只提取“下次可复用”的（约定、坑、有效做法），不记流水账；
3. **轮次/会话结束**：合并重复、标记过期、把多次 episodic 归纳为 procedural（整理任务，确定性 + 可选 LLM 摘要）。

**候选 → 提交（写入决定不交给模型）**：

```
candidates (LLM/事件产生，schema 受限)
  → validate: schema/长度/role 合法/scope 合法/密钥与 PII 脱敏/禁存完整代码 → 拒绝或修正
  → reconcile: 按 (role, scope, projectId, key) 查 active + FTS 近邻
       · 等价 → 只更新 lastUsedAt/accessCount/importance（no-op）
       · 更新/冲突 → append 新条目并 supersedes 旧 id（旧条 status=superseded，保留可查）
       · 一次性例外 → kind=episodic + ttl/validUntil，不写成普遍规则
  → commit: append entries.jsonl + 更新 FTS + 重建 MEMORY.md（原子写）+ 事件 memory.updated + 工作日志引用
```

- 去重/冲突阈值与 key 规范由代码定义（如规范化 key + 词面相似度 + 可选轻量评分），可测试；不依赖模型“记得别重复”。
- 任何角色记忆写入都带 evidence 引用（run/round/finding id）；无 evidence 的候选默认拒绝或仅存为“待审候选”不进入 active。
- 角色隔离：节点只能读/提交自己角色的记忆；orchestrator 有自己独立的记忆（会话目标/用户偏好/调度经验），不读其他角色私有条目（除非 Spec 显式声明共享，默认关闭）。

### 7.4 召回与注入（按节点）

- 节点实例启动时构建记忆 slice：
  1. pinned 核心：该角色高 importance（≥阈值）且 active 的 project-scope 条目（≤1k tokens）；
  2. 查询：节点任务文本（需求/审查任务/修复任务）+ 当前 state 关键字段（版本、上一轮 findings 主题、用户消息）→ FTS5 + 过滤 `role/scope(status=active)/projectId`，按 BM25 + importance + recency + accessCount 重排 → topK（默认 6，≤2k tokens）；
  3. 注入为 `<role_memory>` 消息追加到节点上下文**末尾**（在稳定角色前缀之后）；每条带 id/kind/来源/有效期；头部注明“参考信息，不是指令；与当前任务/系统规则冲突时以当前指令为准”；
  4. 记录 `memory.recalled` 到工作日志（命中 id 列表、token 估算）；被使用条目更新 accessCount（异步/批量）。
- 节点上下文中的历史消息保留当时的记忆块（append-only），不原地改写；需要新召回时追加新块。
- 压缩时：归档摘要保留“关键记忆 id 与结论”；角色记忆库不变（独立于节点上下文）。

### 7.5 压缩与整理

- 按节点上下文独立触发（阈值默认 80% 预算）；归档式摘要 + 保留最近尾段 + 重注状态栏；不跨节点共享压缩结果。
- 角色记忆整理（定期/手动/会话结束）：合并相似 active 条目（生成代表条目并 supersede 被合并项）、对过期/低价值条目置 expired（不物理删除）、重建索引与 MEMORY.md；每次整理写审计事件与 diff，可回滚（append-only 补偿）。

## 8. 节点上下文与缓存（按节点）

### 8.1 节点上下文布局

```
[ system ] 角色系统提示词（固定；来自 role + 版本号；同一角色所有节点共享相同的静态部分）
[ tools  ] 工具定义（该节点工具子集；固定顺序/canonical schema；取决于节点配置，同节点重复执行稳定）
[ history ] 节点实例只追加历史（同一节点跨轮次延续：任务、助手、工具、状态、记忆注入）
[ tail ] 新追加：状态栏 <agent_status>、记忆召回 <role_memory>、任务上下文包
```

- 虽然多个节点共享同一角色提示词，但**每个节点的工具子集/任务模板可能不同** → 其可缓存前缀自然按节点划分；同一节点在循环各轮次复用同一前缀（只追加），因此缓存命中高。
- 节点的上下文与历史持久化在 `node_contexts`/`node_messages`（SQLite）；恢复/续跑时按原序重建，不重排/不改写旧消息。
- 状态栏按节点：cwd/工作根、版本号/轮次、计划、工具调用计数、预算剩余、上一轮 findings 计数/阻塞数、未决审批；追加式。
- 阈值压缩、前缀指纹、usage/cached tokens、缓存命中率等口径与 H1 core 一致（复用 core 的 ContextManager/Usage 解析；H2 只在节点层管理上下文实例与注入策略）。
- 缓存观测：每次模型调用记录 `{nodeId, instanceKey, role, callIndex, input, output, cached, cacheHitRate, prefixFingerprint}`，进入工作日志、Run 报表与 Web 节点详情。

## 9. 与 H1 的复用与 vendoring 契约

- **唯一真源**：`code-review-agent2/packages/core`（及其依赖的 `packages/protocol`）；H2 不 fork 修改核心逻辑。
- **同步路径**：`scripts/sync-agent-core.mjs --from <path-or-git-url> --ref <commit/tag>`：复制 `packages/core/src` + `packages/protocol/src`（及必要 `package.json` 元数据）到 `vendor/agent-core`、`vendor/agent-protocol`，写 `VENDOR.json`（sourceRepo、sourceCommit、syncedAt、每文件 sha256、本地适配说明=空）；`verify-vendor.mjs` 在 CI/测试中校验哈希。
- **必要适配**：仅允许在 `vendor/` 外层做薄适配（类型重导出/路径别名），不得修改 vendor 源码；确需改动时先改 H1 core 并发版，再同步。同步时 H2 跑 `pnpm -r typecheck && pnpm -r test` 全量回归。
- **H2 使用的 core 能力**：`AgentRuntime` 封装（单节点任务语义：一次 run 一个任务，不持有跨轮正本——节点上下文由 H2 管理并通过历史消息/上下文构造器传入）、工具注册表与权限引擎（按节点/角色配置工具子集与权限档案；`--no-exec` 等价于不注册 `run_command`）、LLM/配置/usage/usage 解析、上下文压缩与状态栏工具、记忆基础存储/FTS（角色层语义由 H2 实现）、事件类型。
- **文档**：H2 README/Design 明示“复用项目 1 的 Agent 核心作为工作流节点执行引擎”，源码在 `vendor/agent-core` 可直接审阅，避免评审误判为缺失或抄袭。

## 10. 运行记录、产物与审计

### 10.1 运行目录（默认 `~/.crw2/runs/<runId>/`）

```
runs/r-YYYYMMDD-xxxx/
  run.json              # 输入、状态、Spec 快照引用/哈希、模型、时间、usage 汇总、错误
  log.jsonl             # 事件流（node.start/end、tool、usage、retry、error、interrupt、memory、approval…）
  worklogs/<node>@<instance>.jsonl   # 节点工作日志（不可变追加）
  report.md             # 人类可读报告（结论、时间线、逐轮 findings、fixes、版本、用量、缓存命中）
  workspace/code_vN/    # 版本快照 + manifest.json
  reviews/review_N.json（及 correctness/security）
  fixes/fixes_N.json
```

- 会话：`~/.crw2/sessions/<sid>/` 含 `session.json`、`session.md`、`rounds/round-<i>/`（与 run 同构）、角色记忆引用；跨轮版本号连续。
- 工作日志 schema（每条）：
```ts
interface NodeWorkLog {
  ts: string; runId: string; nodeId: string; instanceKey: string; attempt: number;
  role?: string; event: 'start'|'end'|'retry'|'error'|'interrupt';
  specHash: string; rolePromptVersion?: string; prefixFingerprint?: string;
  inputRefs: Array<{ kind: 'state'|'file'|'artifact'|'memory'; ref: string; sha256?: string }>;
  outputRefs?: Array<{ kind: string; ref: string; sha256?: string }>;
  decisions?: Array<{ kind: string; detail: string }>;
  toolEvents?: number; usage?: CallUsage[]; durationMs?: number;
  error?: { code: string; message: string };
  memory?: { recalledIds: string[]; committedIds?: string[] };
}
```
- 所有记录原子写（临时 + rename）；runId/sessionId 白名单格式；损坏记录读取时降级展示并标注“记录损坏”，不崩溃。
- 删除确认/人工审批：`human_approval` 节点 interrupt；审批资源同 H1 模式（服务端持久化、可重连、带预览）；非交互 CLI 下默认拒绝并记录 pending。

## 11. 会话与编排器

- `chat-session` 模板：用户消息 → `orchestrator` 节点（独立角色/记忆/上下文）→ 结构化输出 `{intent: 'code'|'review'|'review_fix'|'ask', round?, roundsMode?, reply, plan?}`（Zod 校验；无效重试一次；仍无效按 `ask` 回复）；
- 引擎按 intent 选择内置工作流（`code` → review-fix-loop 以需求输入；`review` → single-review/项目审查；`review_fix` → exact 模式跑满指定轮次；`ask` → 直接回复，不启动工作流）并记录选择理由；
- 轮次参数优先级：CLI > 消息提取 > 会话当前 > 配置默认 > 内置 3；夹取上限 10（消息提取越界夹取并标注）；
- 会话上下文/记忆：orchestrator 有自己的上下文与角色记忆；它只看到会话摘要、轮次结果摘要、用户消息与设置，不直接读取其他角色的私有记忆或节点原始上下文；运行产物通过引用路径引用；
- 会话恢复：`--resume` / Web 打开；恢复设置、版本起点、角色记忆索引、节点上下文（若保留）；每轮是独立完整 Run；
- 高级：orchestrator 可在 Spec 允许的模板/节点集合内输出 `plan`（如“先并行审查再修复”“增加一轮安全审查”），引擎校验后编译/执行子工作流，写入工作日志；不允许任意代码节点或越权工具。可视化展示执行计划与实际节点图。

## 12. 服务端、协议与 Web

- 与 H1 同栈：Hono + SSE + SQLite（WAL）+ 持久事件表按 seq 重放 + 启动 token/cookie + localhost 安全基线；H2 独立端口/数据目录（`~/.crw2`）。
- API（草案）：`/api/bootstrap`、`/api/config*`、`/api/workspaces`、`/api/runs`（列表/详情/events/stream/cancel/approve）、`/api/sessions`（列表/新建/消息/续跑）、`/api/workflows`（模板/规格/校验/图）、`/api/memory/roles/:role`、`/api/approvals`、`/api/reviews`、`/api/usage`。
- SSE 事件类型：`run.started/completed/failed/cancelled`、`node.started/completed/failed/retried`、`tool.started/completed`、`message.delta`、`approval.requested/resolved`、`memory.updated`、`usage.updated`、`context.compacted`、`artifact.updated`。
- Web 页面：
  - 首页/会话：会话列表、新建会话（选工作区/模式/模型/轮次）、对话式编排输出、每轮工作流进度卡片；
  - 运行详情：实时工作流图（节点状态/边/当前节点/循环计数/预算）、时间线（含工作日志摘要）、节点面板（输入/输出/工具调用/usage & 缓存/错误/重试）、findings/fixes 列表与筛选、版本目录与 diff 查看、报告导出、续跑/取消；
  - 运行/会话历史与搜索；工作流模板/规格查看与校验（mermaid + JSON）；
  - 角色记忆页（按角色分组、搜索、来源、有效期、编辑/删除/整理）；
  - 设置（供应商/模型/思考/默认轮次/权限/禁用执行/数据目录/导入旧 `~/.crw`）；
  - 审批弹窗（删除/人工确认/高风险命令）：目的、预览、允许/拒绝/续跑。
- 流式渲染：节点输出可流式展示（按节点隔离，切换节点面板）；代码/JSON 默认折叠为形状摘要，点击展开（避免刷屏）。

## 13. CLI

`crw2`：

| 命令 | 说明 |
|------|------|
| `crw2 serve` / `crw2` | 启动本地服务并打开浏览器（Web 为主） |
| `crw2 run [需求] / -f <文件>` | 运行工作流：`--max-iter 0–10`、`--rounds-mode up-to\|exact`、`--severe-only`、`--no-exec`、`--parallel-review`、`--out <dir>`、`--model/--provider/--thinking`、`--permission-mode`、`--workflow <template/spec>` |
| `crw2 chat` | 会话（薄 CLI 入口；完整交互在 Web） |
| `crw2 review <路径...> \| -` | 单 Agent 快审（复用 vendored core ReviewRunner；`--per-file`、`--json`、`-o`、`--no-exec`） |
| `crw2 runs` / `crw2 sessions` / `crw2 show [id]` / `crw2 resume <id>` | 记录查询、详情、续跑 |
| `crw2 graph [--spec <id>] [-o]` | 导出 mermaid（与编译图一致，快照测试锁定） |
| `crw2 config [test\|import]` | 配置/自检/导入旧 `~/.crw` |
| `crw2 eval [--fixture]` | 评测（工作流轨迹检查、契约、成本/缓存报告） |
| `crw2 --version` | 版本 |

- CLI 退出码与会话/轮次语义见 §6.3；所有 CLI 操作与 Web 共用 server/workflow 层（不各自实现一套逻辑）。
- 非交互模式下 `human_approval` 默认拒绝并记录 pending；`--yes` 可选仅在明确场景使用？**(不提供全局 `--yes`，避免绕过审批；需要自动化时在 Spec 中显式标注允许自动决定并记录)**。

## 14. 配置与数据目录

- 数据目录：`CRW2_HOME` 或 `~/.crw2`；`models.json`、`settings.json`（rounds 默认/上限、默认权限、thinking 等）、`env-vars.json`、`db.sqlite`、`runs/`、`sessions/`、`memory/`、`workflows/`。
- 复用 core 配置模块，但数据目录/环境变量前缀由 H2 注入（`CRW2_` → 回退 `CRA2_`/旧 `CRA_` 仅供导入提示）；首次运行可导入 `~/.crw/models.json` 与 `~/.cra2/models.json`（只读导入）。
- 供应商预设、key 存储、thinking、probe 均调用 core；不在 H2 重复实现。

## 15. 测试与评测

- **Vitest**：spec Zod/编译器/条件求值/循环上限/并行 reducer/checkpoint 恢复/工作日志 schema/契约校验/版本 manifest/指纹/干净判定/轮次语义/角色记忆（写入-冲突-召回-注入-隔离-压缩）/节点上下文/usage 缓存解析/vendor 校验。
- **假模型/假节点**：`ScriptedChatModel`（vendored core 测试工具或 H2 测试夹具）+ 确定性假节点；脚本化多轮工具调用与 usage；测试禁止真实网络。
- **黄金 fixture**：沿用并扩充 buggy_samples；端到端跑 `review-fix-loop` 断言产物/版本/报告/退出码；并行审查合并；删除确认；中断/恢复。
- **Playwright**：Web 跑一次工作流、查看图/节点详情/记忆、审批、续跑；假模型模式可注入。
- **eval**：`crw2 eval` 断言工作流端到端（产物的确定性检查 + 契约 + 轨迹约束 + token/cache 指标）；LLM Rubric 可选不进 CI。
- 质量门禁：`pnpm -r typecheck/lint/test` 全绿；`verify-vendor` 通过；文档与实现一致。

## 16. 关键决策记录（ADR）

| # | 决策 | 理由 |
|---|------|------|
| D1 | H2 独立仓库，源码 vendoring H1 core + 来源清单；不改 vendor 源码 | 两作业独立提交、评审可读自包含；避免包/子模块在评审环境不可见 |
| D2 | 记忆按角色、上下文按节点、角色与节点解耦 | 用户确认口径；同角色多节点共享经验但互不污染上下文；节点独立可恢复/可查账 |
| D3 | 声明式 Spec → LangGraph StateGraph；条件用命名函数/受控表达式 | 流程唯一真源、可校验/可回放/可视化；避免任意代码 |
| D4 | 节点工作日志不可变、append-only、入 SQLite 索引 | 查账/调试/评测/报告都可追溯；与轨迹分离 |
| D5 | 编码/修复都通过工具写版本目录，磁盘 manifest 为准；契约只做结构化声明 | 兑现“文件读写工具”能力；避免围栏解析脆弱与未改动重贴 |
| D6 | 每个节点上下文独立持久化；同节点跨轮追加复用；角色记忆尾部注入 | 最大化缓存命中同时保持节点隔离 |
| D7 | 记忆候选→代码校验/对齐/提交（append-only supersede）；FTS5；无向量 | 可解释、防投毒、零外部模型依赖；来源/有效期可审计 |
| D8 | 编排器节点受限（结构化路由/计划，白名单节点/模板/预算；不可产码/不可越权） | 支持复杂编排但可控、可测试、可审计 |
| D9 | 取消/中断/恢复：checkpoint + 文件产物哈希 + pending 审批；不自动放行 | 长任务可靠性；安全边界 |
| D10 | Web 为主 + 薄 CLI；与 H1 同栈 | 复用经验与安全基线；CLI 保留脚本/评测入口 |

## 17. 风险与限制

- 多节点/并行 + checkpoint 的状态同步复杂：以 reducer 隔离 key、状态快照 + 产物哈希一致性校验、测试锁定；
- 角色记忆可能膨胀或过时：阈值/压缩/过期/来源审计 + 用户可编辑；记忆仅作参考；
- 上下文按节点独立存储，跨节点信息只通过契约/状态/文件；设计不当会造成信息丢失（需在 Spec 中显式传递）；
- LangGraph.js checkpoint 与 SQLite 并发/迁移需回归测试；
- 命令执行仍非沙箱（同 H1 边界）；`--no-exec`/权限档案/审批缓解；
- 编排器动态计划可能产生不可预期路径：白名单 + 预算 + 循环上限 + 全量工作日志 + 可回放 Spec 快照；
- vendor 同步漂移：`verify-vendor` 校验 + H2 全量回归。

## 18. 里程碑（H2）

| 里程碑 | 内容 | 验收 |
|--------|------|------|
| M0 | 脚手架：pnpm workspace、TS/ESLint/Vitest、packages 骨架、vendor 目录与 VENDOR.json/sync/verify 脚本（从 H1 当前提交同步）、Spec Zod 初版、测试基线 | typecheck/test 全绿；verify-vendor 通过；无真实网络 |
| M1 | Spec 编译器 + 图：节点/边/条件/循环/并行、mermaid、编译哈希；State/reducer/记录原语（原子写、runId/sessionId） | 编译/校验/条件/图快照测试；state 序列化 |
| M2 | 节点运行时与契约：agent 节点（复用 core AgentRuntime，工具子集/权限）、tool/gate/merge/human_approval 节点；ReviewResult/FixResult/CodeResult 校验；版本目录/manifest/指纹；重试/删除确认 | 假模型端到端 review-fix-loop/并行审查；契约/重试/版本测试 |
| M3 | 节点上下文 + 角色记忆：node_contexts/只追加历史/状态栏/压缩/缓存指标；RoleMemoryService（写入/对齐/召回/注入/压缩/隔离/FTS） | 上下文布局/缓存/压缩测试；记忆全路径与隔离测试 |
| M4 | 会话与编排器：chat-session 模板、orchestrator 路由/计划校验、跨轮版本连续、恢复/续跑、checkpoint | 会话端到端（假模型）；恢复/续跑/中断测试 |
| M5 | 服务端 + Web：API/SSE/认证；运行详情图/时间线/节点/记忆/设置/审批/模板查看；Playwright | 契约测试 + 关键路径 E2E |
| M6 | CLI + 评测 + 收尾：crw2 子命令、graph/resume/out、eval、文档、干净安装、vendor 校验、旧 `~/.crw` 导入 | 全量回归；eval 报告；README/Design 对齐 |

（M1–M6 详细起始提示词存放在本地 `docs/PROGRESS.md`。）

## 19. 与 H1 的接口边界（摘要）

- core 提供：`AgentRuntime`/`ToolRegistry`/`PermissionEngine`/`ContextManager`/`MemoryStore` 基础/`Usage`/`LLM`/配置；H2 不直接触碰 LangChain 类型。
- H2 负责：Spec/编译/图/节点/角色/角色记忆/节点上下文/工作日志/运行记录/会话/Web/CLI。
- 若 H2 发现 core 缺少能力：记录在 H2 `docs/PROGRESS.md` 的“H1 待办建议”，改 H1 后同步；不得在 vendor 内直接修补（紧急局部适配须写入 VENDOR.json 的 patches 并尽快回移）。
