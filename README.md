# code-review-workflow2 · 多 Agent 代码审查工作流（`crw2`）

基于 LLM 的本地 **多 Agent 代码审查工作流平台**：输入需求或既有代码，由编码、审查、修复等角色协作完成“写代码 → 查问题 → 修问题”的闭环；流程由**声明式工作流规格**编译为 LangGraph `StateGraph`，支持分支、循环、并行、审批、续跑与可视化运行。

TypeScript + Web 重做版，Web 为主、薄 CLI 为辅。核心 Agent 运行时、工具、LLM、配置与记忆基础复用 `code-review-agent2`（以源码 vendoring 方式收录于 `vendor/agent-core` 与 `vendor/agent-protocol`，来源见 `vendor/VENDOR.json`）。

> 设计文档见 [docs/Design.md](docs/Design.md)。

## 核心概念

- **角色（Role）**：身份与能力档案（提示词、工具集、权限档案、记忆命名空间）。内置 `encoder` / `reviewer` / `fixer` / `orchestrator`。
- **节点（Node）**：工作流图中的执行单元（agent / tool / gate / merge / human_approval / subworkflow / orchestrator）。
- **记忆按角色、上下文按节点**：同一角色跨节点共享角色记忆；每个节点实例拥有独立消息上下文（只追加、可压缩、利于前缀缓存），节点间不共享原始对话。
- **节点工作日志**：每次节点执行落不可变工作日志（输入/输出引用、决策、工具事件、usage/缓存、耗时、错误与重试），可查账、可回放、可评测。
- **工作流规格（Spec）**：JSON/YAML 声明式定义，Zod 校验后编译为 LangGraph `StateGraph`；校验错误可读；Spec 快照随运行记录保存。

## 功能

- **工作流**：编码 → 审查 → 修复循环（默认阻塞 = 严重 + 一般，`--severe-only` 可放宽）；`up-to` 早退 / `exact` 跑满；并行双视角审查（正确性 + 安全性）与去重合并；`human_approval` 节点（如删除文件确认）；子工作流；`orchestrator` 受限动态编排
- **契约与验证**：审查 findings JSON、修复 fixes JSON、编码产物 CodeResult/manifest；失败附错误清单重试一次；空 findings 执行证据门禁；版本目录 `code_vN/` 整版本快照 + sha256；磁盘为准校验修复声明；未改文件由引擎复制
- **角色记忆**：按角色独立、append-only 事件溯源（entries.jsonl + MEMORY.md + FTS5）；候选 → 校验/脱敏 → 对齐（supersede）→ 提交；按任务召回注入（带来源/有效期，声明“参考非指令”）；确定性压缩整理
- **上下文与缓存**：固定角色前缀、节点历史只追加、状态栏/记忆尾部注入、阈值压缩、前缀指纹、逐调用 cached tokens 与命中率
- **会话**：`orchestrator` 路由 `code / review / review_fix / ask`，跨轮版本号连续；每轮完整运行记录；恢复与续跑
- **运行记录**：`run.json` / `log.jsonl` / `worklogs/` / `report.md` / `workspace/code_vN/` / reviews / fixes；原子写、损坏降级
- **Web**：运行/会话列表、实时工作流图与时间线、节点详情（输入/输出/工具/日志/用量/缓存）、findings/fixes、版本 diff、角色记忆、设置、审批、Spec/mermaid 查看
- **权限与执行**：复用 core 权限模式（`ask`/`auto`/`full`）与 `run_command` 风险审批；节点可按角色/规格裁剪工具集；`--no-exec` 等价于不注册命令工具
- **配置**：`~/.crw2/models.json`、`settings.json`、`CRW2_*` 环境变量；供应商预设、思考挡位、key 存储、连通自检；旧 `~/.crw` 导入

## 架构

```
Browser (Vite + React 19 SPA)
   │ HTTP / SSE
   ▼
Hono server (127.0.0.1) —— SQLite (WAL) + 事件日志 + 产物
   └─ packages/workflow
        Spec(Zod) → Compiler → LangGraph StateGraph (+ SqliteSaver)
        NodeRuntime（agent / tool / gate / merge / human_approval / subworkflow / orchestrator）
        RoleMemoryService（按角色）· NodeContextStore（按节点）· RecordWriter（work logs）
           └─ vendor/agent-core（来自 code-review-agent2 的 @cra2/core 源码）
```

仓库布局：`vendor/agent-core`、`vendor/agent-protocol`、`packages/workflow`、`packages/server`、`packages/web`、`packages/cli`、`scripts/sync-agent-core.mjs`、`scripts/verify-vendor.mjs`。详见 [docs/Design.md](docs/Design.md)。

## 快速开始

前置：Node.js ≥ 24、pnpm ≥ 11、任一 OpenAI 兼容供应商 API key（默认 DeepSeek）。

```bash
pnpm install
pnpm build
pnpm crw2            # 启动本地服务并打开浏览器
```

首次在 Web 设置页配置供应商与 key；或环境变量 `CRW2_DEEPSEEK_API_KEY`。旧版配置可从 `~/.crw/models.json` 导入。

## 使用示例（CLI）

```bash
crw2 run "写一个命令行四则运算计算器，除数为 0 时报错提示"
crw2 run -f tests/fixtures/buggy_samples/syntax_error.py
crw2 run "需求…" --max-iter 2 --rounds-mode exact --parallel-review --out ./out
crw2 review src/                       # 整项目一次会话审查
crw2 review a.py --json                # 结构化输出
crw2 sessions / crw2 runs / crw2 show <id> / crw2 resume <id>
crw2 graph --spec review-fix-loop      # 导出 mermaid
crw2 config test
crw2 serve                             # Web
```

退出码：`run`/`resume` 0 干净、1 达限仍有阻塞、2 运行错误；`review` 0/1/2；`config test` 0/1/2；`show` 0/2；`graph` 0/2。

## 配置与数据

- 数据目录：`CRW2_HOME` 或 `~/.crw2/`（`models.json`、`settings.json`、`runs/`、`sessions/`、`memory/`、`workflows/`、`db.sqlite`）
- 环境变量：`CRW2_<PROVIDER>_API_KEY`、`CRW2_MODEL`、`CRW2_BASE_URL`、`CRW2_HOME`、`CRW2_EXEC_TIMEOUT`、`CRW2_MAX_CONTEXT_TOKENS` 等
- API key 只存在于用户侧配置/环境变量与进程内存；仓库内不得出现真实密钥

## 限制

- 命令执行非沙箱（复用 core 边界）；敏感代码请用 `--no-exec` 或 `ask` 权限模式
- 不支持多用户/远程部署/拖拽式工作流编辑器（v1）/PDF/图片/向量记忆
- 工作流行为依赖模型能力；审查结论仅供参考，不能替代人工评审

## 开发

```bash
pnpm install
pnpm -r typecheck
pnpm -r lint
pnpm -r test
pnpm verify:vendor        # 校验 vendor/agent-core 与 VENDOR.json 一致
```

测试内禁止真实网络（LLM 一律 mock）。`AGENTS.md` 与 `docs/PROGRESS.md` 为本地开发辅助文档，不随仓库分发。

## 路线图

- [ ] M0 脚手架与 vendor 基线
- [ ] M1 Spec 编译器与图/记录原语
- [ ] M2 节点运行时与契约
- [ ] M3 节点上下文与角色记忆
- [ ] M4 会话与编排器
- [ ] M5 服务端与 Web
- [ ] M6 CLI、评测与收尾
