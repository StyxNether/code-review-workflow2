# code-review-workflow2 · 多 Agent 代码审查工作流（`crw2`）

基于 LLM 的本地 **多 Agent 代码审查工作流平台**：输入需求或既有代码，由编码、审查、修复等角色协作完成“写代码 → 查问题 → 修问题”的闭环；流程由**声明式工作流规格**编译为 LangGraph `StateGraph`，支持分支、循环、并行、审批、续跑与可视化运行。

TypeScript + Web 重做版，Web 为主、薄 CLI 为辅。核心 Agent 运行时、工具、LLM、配置与记忆基础通过 `CoreRuntimePort v1` 复用 `code-review-agent2`（以源码 vendoring 方式收录于 `vendor/agent-core` 与 `vendor/agent-protocol`，来源见 `vendor/VENDOR.json`）。

> **开发中：M1 完成** — 当前仓库包含 M0 脚手架/vendor 基线与 M1：完整 Spec Schema 与语义校验、LangGraph 编译（条件/循环/并行/合并/mermaid/specHash）、内置模板骨架、State/reducer 与终态优先级、SqliteSaver checkpoint 中断续跑冒烟、记录原语（原子写/WorkLogRecord/SQLite 单连接/启动对账器）、协议 DTO 与 NodeContext 端口存根；M2–M6 功能及下文 `crw2` 命令为目标形态（`crw2 run` / `crw2 review` 等命令将在 M6 交付）。

> 设计文档见 [docs/Design.md](docs/Design.md)。

## 核心概念

- **角色（Role）**：身份与能力档案（提示词、工具集、权限档案、记忆命名空间）。内置 `encoder` / `reviewer` / `fixer` / `orchestrator`。
- **节点（Node）**：工作流图中的执行单元（agent / tool / gate / merge / human_approval / subworkflow / orchestrator）。
- **记忆按角色、上下文按节点**：同一角色跨节点共享角色记忆（canonical append-only 事件日志 `events.jsonl` + 可重建 FTS5 投影 + 只读 `MEMORY.md`）；每个节点以 `contextKey` 持久标识（`executionKey = nodeId@executionNo`、`attemptKey = executionKey@attemptNo`），消息只追加并标注 `committed`/`abandoned`，规格/提示词/工具漂移或压缩开启新纪元（epoch），节点间不共享消息历史。
- **节点工作日志**：每次节点尝试落不可变版本化 `WorkLogRecord`（三层标识、输入/输出引用、决策、工具事件、审批、记忆、usage/缓存、预算变化、耗时、错误与重试），可查账、可回放、可评测；SQLite 为提交权威，JSONL 为幂等投影。
- **工作流规格（Spec）**：JSON/YAML 声明式定义（含 `orchestration` 与按节点类型判别的严格 config schema），Zod 校验后编译为 LangGraph `StateGraph`；校验错误可读；Spec 快照随运行记录保存；修改只能经 `propose_spec_patch` 提案→校验/diff→审批→新不可变修订→编译。

## 功能

- **工作流**：编码 → 审查 → 修复循环（默认阻塞 = 严重 + 一般，`--severe-only` 可放宽）；`up-to` 早退 / `exact` 跑满；并行双视角审查（正确性 + 安全性）与去重合并；`human_approval` 节点（如删除文件确认，独立审批资源含 path/hash/size/reason，批准后恰好一次应用）；子工作流；`orchestrator` 受限动态编排（无工具注册表，计划不修改运行图，物化为不可变计划子 Spec/有界子 run）
- **契约与验证**：审查 findings JSON、修复 fixes JSON、编码产物 CodeResult/manifest；失败附错误清单重试一次（失败尝试标记 `abandoned`）；空 findings 执行证据门禁；版本目录 `code_vN/` 整版本快照 + sha256（每节点尝试只写 `.staging/<executionKey>/<attemptKey>/`，提交时原子分配版本号；旧版本只读）；磁盘为准校验修复声明；未改文件由引擎复制；错误分类 `retryable|contract|denied|budget|cancelled|fatal`
- **持久化执行**：write-ahead 尝试/步骤日志、幂等键重放不重复副作用与消息、审批恰好一次消费、崩溃/重启恢复、`continue`（续跑中断 run）与 `restart-from-version`（新 run / fresh context / `parent_run_id`）、会话恢复独立
- **角色记忆**：按角色独立、canonical append-only 事件日志（`events.jsonl` + 可重建 SQLite FTS5 投影 + 只读 `MEMORY.md`）；键 `(roleId, scope, sessionId|projectId)`；候选 → 校验/脱敏 → 对齐（supersede/correct）→ 提交；FTS5 中文 trigram + <3 字符 LIKE 回退；按任务召回注入（显式评分/平局、带来源/有效期，声明“参考非指令”）；确定性压缩整理与补偿回滚；用户条目保护
- **上下文与缓存**：`contextKey`/`executionKey`/`attemptKey` 三层标识与纪元；固定角色前缀、节点历史只追加（committed/abandoned）、状态栏/记忆尾部注入、阈值压缩新纪元（不编辑旧行）、`rolePrefixFingerprint`/`requestPrefixFingerprint`、逐调用 cached tokens 与命中率
- **会话**：`orchestrator`（无工具）路由 `code / review / review_fix / ask`（非法输出重试一次后按 ask 回复），跨轮版本号连续；每轮完整运行记录；会话恢复；受限动态计划与 Spec 补丁（`propose_spec_patch` 仅提案→校验/diff→审批→新不可变修订→编译）
- **运行记录**：`run.json` / `log.jsonl` / `worklogs/<executionKey>/<attemptKey>.jsonl` / `report.md` / `workspace/code_vN/` / `.staging/` / reviews / fixes / `spec.json`；SQLite 为提交权威（单连接、WAL、busy_timeout=5000ms、Windows EPERM/EBUSY 退避），JSONL 为幂等投影 + 启动对账；损坏降级
- **Web**：运行/会话列表、实时工作流图与时间线、节点详情（输入/输出/工具/日志/用量/缓存/纪元）、计划/决策/拒绝、findings/fixes、版本 diff、角色记忆、设置、审批（含删除）、Spec/修订历史/补丁 diff 审批、`continue`/`restart`、mermaid 查看
- **权限与执行**：复用 core 权限模式（`ask`/`auto`/`full`）与 `run_command` 风险审批；节点可按角色/规格裁剪工具集；`--no-exec` 等价于不注册命令工具（续跑不继承）；非交互审批 fail-closed 拒绝并记录原因（无 pending 悬挂、无全局 `--yes`）
- **配置**：`~/.crw2/models.json`、`settings.json`、`CRW2_*` 环境变量；供应商预设、思考挡位、key 存储、连通自检；Web 设置与 CLI 参数共用同一套语义/校验（思考挡位、轮次约束、权限、模型）；轮次约束：配置 `0 ≤ default ≤ limit ≤ 20`，CLI 0–10，消息提取夹取 10；旧 `~/.crw` 的 models/settings 幂等导入（冲突保留目标值并列出，不复制旧目录、不导入旧 runs/sessions）

## 架构

```
Browser (Vite + React 19 SPA)
   │ HTTP / SSE
   ▼
Hono server (127.0.0.1) —— SQLite (WAL, single owner) + 事件日志 + 产物
   └─ packages/workflow
        Spec(Zod) → Compiler → LangGraph StateGraph (+ SqliteSaver)
        NodeRuntime（agent / tool / gate / merge / human_approval / subworkflow / orchestrator）
        DurableExecutor（write-ahead / step journal / idempotent approvals / staging commit / budget）
        RoleMemoryService（按角色）· NodeContextStore（按节点）· RecordWriter（WorkLogRecord）
           └─ CoreRuntimePort v1 适配 → vendor/agent-core（来自 code-review-agent2 的 @cra2/core 源码）
```

仓库布局：`vendor/agent-core`、`vendor/agent-protocol`、`packages/workflow`、`packages/server`、`packages/web`、`packages/cli`、`scripts/sync-agent-core.mjs`、`scripts/verify-vendor.mjs`。详见 [docs/Design.md](docs/Design.md)。

## 快速开始

前置：Node.js ≥ 24、pnpm ≥ 11、任一 OpenAI 兼容供应商 API key（默认 DeepSeek）。

```bash
pnpm install
pnpm build
pnpm crw2            # 启动本地服务并打开浏览器
```

首次在 Web 设置页配置供应商与 key；或环境变量 `CRW2_DEEPSEEK_API_KEY`。旧版 `~/.crw` 的 models/settings 配置可通过 `crw2 config import` 幂等导入（不复制旧目录、不导入旧 runs/sessions）。

## 使用示例（CLI）

> 以下 `crw2` 命令为目标形态（M6 交付）；当前 M0 仓库尚未提供这些命令。

```bash
crw2 run "写一个命令行四则运算计算器，除数为 0 时报错提示"
crw2 run -f tests/fixtures/buggy_samples/syntax_error.py
crw2 run "需求…" --max-iter 2 --rounds-mode exact --parallel-review --out ./out --no-stream
crw2 review src/                       # 整项目一次会话审查
crw2 review a.py --json                # 内联快审 + 结构化输出
crw2 chat -f tests/fixtures/buggy_samples/syntax_error.py   # 以既有代码开始会话
crw2 chat --resume <sessionId>         # 恢复会话（新轮为独立 run）
crw2 sessions / crw2 runs / crw2 show <id>
crw2 continue <runId>                  # 续跑被中断的同一 run（checkpoint + 步骤日志）
crw2 restart-from-version <runId>      # 从最新版本新建 run（fresh context / parent_run_id）
crw2 resume <runId>                    # restart-from-version 兼容别名（旧语义）
crw2 graph --spec review-fix-loop      # 导出 mermaid
crw2 config test                       # 配置自检；config import 导入旧 ~/.crw 配置
crw2 uninstall                         # 分级确认卸载（数据目录护栏；永不触碰工作区）
crw2 serve                             # Web
```

退出码：`run`/`continue`/`restart-from-version`（`resume`）0 干净、1 达限仍有阻塞、2 运行错误；`chat` 0/1/2 由最后一轮决定（无轮次为 0）；`review` 0/1/2，**仅 `--json` 模式且存在【严重】时退出 1**；`config test` 0/1/2；`graph` 0/2；`show` 0/2（记录缺失/损坏/取消=2，主记录损坏时从日志/产物降级展示并标注）；`runs`/`sessions` 恒 0；`uninstall` 0/2。

`--out <dir>` 成对复制最终版本（`<out>/code_final/`）与 `report.md`，重名成对加 `_2`/`_3`；导出失败仅 stderr 警示，不改变 run 退出码。`--no-stream` 关闭增量渲染。续跑继承：`severe-only`（与父取或）、轮次设置与 `--parallel-review` 继承，`--no-exec` 不继承。

## 配置与数据

- 数据目录：`CRW2_HOME` 或 `~/.crw2/`（`models.json`、`settings.json`、`runs/`、`sessions/`、`memory/`、`workflows/`、`db.sqlite`）
- 环境变量：`CRW2_<PROVIDER>_API_KEY`、`CRW2_MODEL`、`CRW2_BASE_URL`、`CRW2_HOME`、`CRW2_EXEC_TIMEOUT`、`CRW2_MAX_CONTEXT_TOKENS` 等
- 设置语义：Web 设置页与 CLI 参数共用同一套校验（思考挡位、轮次、权限模式、模型/供应商）。轮次约束：配置 `rounds: {default, limit}` 满足 `0 ≤ default ≤ limit ≤ 20`；CLI `--max-iter` 0–10；消息提取值夹取 10；违规报错不静默夹取
- 旧版导入：仅 `~/.crw` 的 models/settings 配置经 `crw2 config import` 幂等导入（冲突保留目标值并列出、不复制旧目录）；旧 `runs/`/`sessions/` schema 不兼容，不导入（Won't）
- API key 只存在于用户侧配置/环境变量与进程内存；仓库内不得出现真实密钥

## 限制

- 命令执行非沙箱（复用 core 边界）；敏感代码请用 `--no-exec` 或 `ask` 权限模式
- 不支持多用户/远程部署/拖拽式工作流编辑器（v1）/PDF/图片/向量记忆
- 不导入旧版 runs/sessions（schema 不兼容）；仅 models/settings 配置幂等导入
- 工作流行为依赖模型能力；审查结论仅供参考，不能替代人工评审

## 开发

当前状态：**M1 完成**（Spec 编译器与图、checkpoint 冒烟、记录/协议原语与 NodeContext 存根，commit `f76618a`；M0 基线 commit `1914233`）。M2–M6 尚未实现；`crw2 run`/`crw2 review` 等命令目标在 M6 交付。

```bash
pnpm install
pnpm -r typecheck
pnpm -r lint
pnpm -r test
pnpm verify:vendor        # 校验 vendor/agent-core 与 VENDOR.json 一致
```

测试内禁止真实网络（LLM 一律 mock）。`AGENTS.md` 与 `docs/PROGRESS.md` 为本地开发辅助文档，不随仓库分发。

## 路线图

- [x] M0 脚手架与 vendor 基线
- [x] M1 Spec 编译器与图/记录原语（含 checkpointer 冒烟与 DTO schema）
- [ ] M2 节点运行时与契约（含 staging/持久化执行/计划执行）
- [ ] M3 节点上下文与角色记忆
- [ ] M4 会话与编排器（含动态计划/补丁/续跑拆分）
- [ ] M5 服务端与 Web
- [ ] M6 CLI、评测与收尾（含旧版 parity/uninstall）
