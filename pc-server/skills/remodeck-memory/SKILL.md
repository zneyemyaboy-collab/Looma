---
name: remodeck-memory
description: Shared cross-engine memory and hierarchical tree task tracker for RemoDeck across Codex, Claude Code, and Antigravity. Use when a session prompt references [任务 ...] or [共享记忆], when splitting or tracking multi-step/subtask/parallel work, when the user asks about past work ("之前/上次/发过哪些/数据如何/做到哪了") or uses unclear references to prior items, when recording verified facts/decisions/ledgers/lessons, or when legacy/engine-private memories need progressive consolidation.
---

# RemoDeck 共享记忆与树状任务（remodeck-memory）

本技能统一管理 **树状任务（`remodeck task`）** 与 **跨引擎共享记忆（`remodeck memory`）**，供 Codex / Claude Code / Antigravity 三端共用。**先查再做，做完写回；触达旧账，顺手收口。**

命令入口（安装 RemoDeck 后全局可用 `remodeck`；在 RemoDeck 仓库内未装 PATH 时可用 `node scripts/ac-task.mjs` / `node scripts/ac-memory.mjs`）：
- 默认记忆目录位于 RemoDeck 数据目录下的 `<dataDir>/memory`（纯 Markdown）；若配置了 `remodeck memory config --vault <path>` 或环境变量 `AC_MEMORY_VAULT`，则读写指定的 Obsidian/Markdown 仓库。

---

## 1. 树状任务（`remodeck task` —— 进行中工作唯一真源）

任务按**父子严格树状结构**（`parent -> child`）保存在 `<dataDir>/tasks.json` 与 append-only 时间线 `<dataDir>/tasks/<id>.jsonl`，并会在启用共享记忆时单向投影为只读 Markdown。
- **禁止双写 `wip`**：正在进行的跨步骤、跨会话或并行工作一律用 `remodeck task` 管理，不要再往旧 `remodeck memory wip` 新建/同步任务卡（`wip` 仅用于读取或完结遗留卡片）。

当新会话开头带有任务指针时，例如：
`[任务 tk_ab12「...」｜...｜查进度：remodeck task show tk_ab12｜记进展：remodeck task log tk_ab12 "一句进展"]`

1. **按需拉取上下游上下文**：修改代码前如需了解父任务目标、兄弟会话进展、规划锚点（`planRef`）或验收标准，先执行：
   ```bash
   remodeck task show <id>
   ```
2. **尊重同目录并发兄弟会话**：若提示同目录已有运行中的兄弟/父任务会话，先查看任务日志与状态，避免修改兄弟会话正在编辑的文件。
3. **关键里程碑追加简明日志**（append-only）：
   ```bash
   remodeck task log <id> "一句关键进展或验证结果"
   ```
4. **新建与拆分任务，明确归属与子任务**：
   - 新建根任务：
     ```bash
     remodeck task new "任务标题" [--topic <项目ID>] [--cwd <路径>] --goal "明确目标"
     ```
     CLI 会自动记录当前工作目录（根目录/家目录/临时目录等散落路径除外）与会话 ID。在家目录、跨项目目录或一仓多业务目录下新建根任务时，**务必显式传 `--topic <项目ID>`**（直接复用首条消息 `[共享记忆] 项目「…」（<id>）` 括号里的规范项目 ID，勿自造别名；若确属全新长期方向，传简短稳定的主题词，攒够多条后系统会自动建议立项）。
   - 拆分已有任务建子任务，不做平铺重复任务（自动继承父任务项目归属）：
     ```bash
     remodeck task new "子任务标题" --parent <parentId> --goal "明确目标"
     ```
5. **查看与完结**：
   ```bash
   remodeck task list [--status open|done|all] [--topic <scope>]
   remodeck task done <id>
   ```

---

## 2. 共享记忆：按需检索（`remodeck memory` —— 先查再做）

新会话默认**没有**历史上下文。首条消息末尾若出现 `[共享记忆] …`，只提示存在哪些记录，**不含具体内容**。

**出现以下任一需求时，先检索再作答或动手：**
- 问及过往：「之前 / 上次 / 前几天 / 已经…了吗 / 做到哪了 / 发过哪些 / 数据怎么样 / 当时为什么」。
- 指代不明的旧对象：「那篇文章」「那个脚本」「继续上次的」等缺少上下文的引用。
- 执行依赖既有约定的操作：发布、改配置、改定价、对外渠道规则等。
- `[共享记忆]` 简报里存在与当前工作同名的未完结记录。

**检索顺序**：`remodeck memory brief --topic <scope>`（约 2400 字分桶总览，含经验书腰索引）→ `remodeck memory search <关键词...>`（高权命中书腰，默认过滤 `归档/` 与已完成任务；翻旧账加 `--all`）→ `remodeck memory get <相对路径>`（末尾自动附 `[你可能还需要]` 共读推荐；纯原文导出加 `--raw`）。
- 记忆库未命中或明显缺漏时，再去查阅项目内文档或引擎私存记忆目录；仍无依据就明确说明不知道，严禁凭印象编造。
- 与历史无关的纯新需求无需检索。

---

## 3. 共享记忆：写入纪律与防膨胀

**准入三问**（满足任一再沉淀）：下次新会话还会再问吗？花了力气才查实吗？换个会话会做错吗？

- **零负向事实纠偏免问直写**：查证发现记忆库存在过时/错误事实（如已上线/已修复仍标待办），或用户在对话中陈述了明确的新事实/状态变化时，**直接静默写回 `fact`/`ledger` 或完结旧项**，回复时一句话带过即可，**严禁反问“要不要顺手记一下/消项”**。仅尚未拍板的方案（不得误记为 `decide`）及有外部副作用的操作才需确认。

| 场景 | 命令 |
|---|---|
| 发布、渠道状态、流水等结构化多行记录 | `remodeck memory ledger <归属> <台账名> 列=值 ... --key 主键列`（首次建表必传 `--key`） |
| 经验证的简短事实（常驻事实不设 TTL；临时状态加 `--ttl 14d`） | `remodeck memory fact <归属> <键> '<值>' --source code\|user\|agent [--ttl 14d\|--expires YYYY-MM-DD]` |
| 删除已失效的一次性事实或过时决策 | `remodeck memory forget <归属> (--fact <键> \| --decision '<片段>') [--reason '原因']` |
| 用户已拍板的决定或长期偏好 | `remodeck memory decide <归属> '<内容>' --source user` |
| 可复用踩坑经验、长篇规范或 SOP | `remodeck memory note '<标题>' --topic <归属> --kind lesson\|reference --when-to-read '<触发场景>' --body '...'`（长文本走 `<<'EOF'` stdin） |
| 为已有笔记补充或修改书腰 | `remodeck memory when-to-read <相对路径> '<什么场景下必须打开本笔记>'` |

- **归属（scope）**：`项目/` 下的项目 ID（如 `demo-shop`）、`area:<领域名>`（跨项目通用经验）或 `me`（个人偏好）。
- **来源权威**：`code`（代码/实测） > `user` > `agent`（推断）。低权威值不会直接覆盖高权威值，冲突会进入 `收件箱/待裁决.md` 等待用户裁决。
- **面向失忆后的自己起名 + 写书腰**：`lesson` 笔记标题建议写成 `[情境] + [做法]`（光看标题就知道怎么做，不写中性空词），并用 `--when-to-read` 写明触发条件；`brief` 与 `search` 会高权召回书腰。
- **当场记录与事后自省分离**：踩坑或被纠偏当下只客观记发生了什么与实际结果，不写情绪化“严禁/铁律”式过度防御；复盘或 `compact` 时再结合多次样本提炼判断并保留反例。
- **区分常驻与临时状态（防流水账）**：
  - 临时进度、审核中、卡点等短期状态使用 `--ttl 14d`（或 `--expires YYYY-MM-DD`），到期自动从简报隐藏并由 `compact` 清理；
  - 严禁新建带日期后缀的 fact 键（如 `*_2026-11-22`），时序记录一律进 `台账-*.md`；
  - 单条 `fact` 控制在**一句话（≤ 120 字，超 180 字会触发警告）**，更新前复用同义键覆盖；多行明细走 `ledger`，长规范走 `note`。
- **防止 Shell 误展开**：值包含 `$`（如 `$0`、`$4.9`）、反引号或 `!` 时，必须使用单引号 `'...'` 或 `<<'EOF'` stdin，避免被 shell 展开。

---

## 4. 旧记忆渐进收口（触达即迁，禁止双写）

仅在当前任务**检索回退命中**或**写入发现旧账**时顺手收口；**严禁脱离当前任务全仓扫描搬迁**。先判三界：

1. **工程与业务真源 → 绝不迁移（原位保留，仅记指针）**：被代码/脚本/构建流程直接读写的文件（配置表、清单）、仓库契约（`AGENTS.md`、`CLAUDE.md`、`DESIGN.md`、`docs/harness/`）、内容成品、原始采集证据包及独立维护的专项业务库。记忆库只在链接或产物说明里留路径指针。
2. **引擎私存记忆 → 只进不出，触达即迁**：如 `~/.claude/projects/*/memory/*.md` 等单引擎本地 memory，读到尚未入库的长期事实/决策/经验时去重迁入 `remodeck memory`，**停止往私存目录追加新内容**。
3. **项目内纯备忘旧文档 → 比对合并 + 原位冻结**：无代码读取、纯跨会话备忘的散落状态表/踩坑记，按高权威/最新核实结果去重结构化入库（剥离任何密钥字段），并将旧动态段落替换为单行跳转指针（未经用户明确允许，**严禁删除 Git 仓库文件**）。

---

## 5. 记忆总结、遗忘与回滚（`compact`）

当 `brief` 或 `lint` 提示卡片超标/存在过期动态项，或用户要求整理遗忘冗余记忆时，按以下两阶段执行（每次改写前均自动快照到 `.ac/snapshots/`，支持一键还原）：

1. **阶段 A — 零 Token 规则清理**：
   ```bash
   remodeck memory compact [--topic <scope>]           # 仅预览清理清单与超标候选卡
   remodeck memory compact [--topic <scope>] --apply   # 打快照后执行清理
   ```
   自动完成：外置历史表至 `.ac/history/`、下沉过期 TTL 事实、移除完结超 7 天的 `task` 投影、归档已完结 `wip`、执行 `待裁决.md` 已裁决项（含防回退保护），以及对 `台账-会话.md` 等日志台账做冷切片。

2. **阶段 B — 语义合并与遗忘瘦身（两步走）**：
   ```bash
   remodeck memory compact-prompt <scope>                       # 输出结构化整理 prompt 与主卡全文
   remodeck memory compact-apply <scope> [--apply] < plan.json  # 先预览 diff，加 --apply 落盘
   ```
   **五条语义压缩护栏**：
   - 不丢核心稳定事实（域名、路径、账号体系、现行定价与硬红线）；
   - 同类分散事实合并为一句话摘要，明细引向 `台账-*.md`；
   - 同一议题多次改口的决策只保留唯一最新生效版，淘汰旧版；
   - 短期状态补 `expires`，已完结的一次性状态直接淘汰；
   - 有跨会话复用价值的踩坑经验先写入 `promotedLessons` 升格为 `lesson` 笔记再从主卡删除，并完整保留 `## 链接`。

3. **快照检查与回滚**：
   ```bash
   remodeck memory snapshots            # 列出近期快照
   remodeck memory rollback [snapId]    # 无损恢复至快照前状态（默认最新）
   ```

---

## 6. 硬红线与维护

- **严禁存储凭据与隐私态**：绝不写入密码、token、cookie、session ID、API key 或登录态/凭据文件正文（`*_state.json`、`active_session.txt` 等）。
- **中间产物只记指针**：记录路径 + 一句话说明，不复制大文件进记忆库。
- **不泛滥建任务、不记无用流水**：一次性简单问答不建任务；能直接从代码或 `git` 读到的细节不重复入库；`.ac/` 下机器索引与快照禁止手改。
- **定期巡检**：运行 `remodeck memory lint` 检查过期事实、超标主卡、重复键、断链、闲置遗留任务卡与同步冲突副本。
