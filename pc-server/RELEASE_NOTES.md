# Agent Control 更新说明

> 本文件面向最终用户，用简明中文记录每个版本最核心的功能变化、体验优化与问题修复。每次发布新版本或合入用户可见改进时，请同步更新顶部章节；客户端「版本与自动更新」面板会自动读取并展示这里的说明。

## v0.2.10 (2026-12-07) — 局域网手动切直连超时放宽至 10 秒

一句话总结：将手动点击「切直连」的超时看门狗从 4.5 秒放宽至 10 秒，提升跨 Mesh 节点慢建连时的直连成功率。

### 新增

- add config icon to scrollable provider tabs and hide unavailable agents by default
- add terminal drawer, ZCode & generic ACP CLIs, IQ Bench, usage analytics, and security hardening
- add pasted file upload, Flash dispatch planner, and unify RemoDeck branding
- add sprite fullscreen phone call, single-entry orchestration, and park updates
- add task tree, shared memory vault, skill sync, and hub bindings
- add cross-platform launchers, icons, and updater improvements
- pinned tickets with acceptance criteria, automation cards, follow-up context
- judge harvest and write answers with the model by default
- conversational assistant panel, park tour, HUD action badges, mobile drawer
- read-only Q&A, park signals, work-order cards, tour and alias memory
- butler sprite, sprite brain state machine, building signal badges
- realign clients after an upstream history rewrite
- allow auto-compact thresholds up to 900K
- Mermaid diagrams, unarchive actions, 3D factory and stats polish
- bilingual user-facing release notes in update panel
- detect Homebrew cask installs for CLI maintenance
- AGY auto-compact before send and archived-thread recovery
- opt-in shared memory vault with one-line session pointer
- add 14-second animated overview GIF to Chinese and English READMEs

### 优化

- unify sprite dispatch and confirmation flow onto server proposals
- extract shared NdjsonWorkerClient and harden test runner stability
- split sprite controller and assistant service by responsibility
- retire legacy voice call modal and coordinator

### 修复

- extend manual LAN direct switch timeout to 10s
- disable unsolicited auto-LAN redirect and relax switch timeout to 4.5s
- use sliders settings icon for provider tabs config button
- sync hidden agent tabs, filter composer accounts, and fix npm/quota discovery
- wait for process exit and port release before restart
- avoid false launcher bootstrap when server is already running
- harden antigravity ACP lifecycle, scheduler labels, and relay switcher
- give the sprite conversation room while typing on mobile
- keep card actions working when a card changes type; flatten card buttons
- compact thread tails, evidence time budget, readable card lines
- keep full utterances, prefer whisper turbo with project hotwords, ask back on unresolved targets
- hide child console windows for git, sqlite3, codex, and voice spawns
- use env -u CLAUDE_CONFIG_DIR for default profile CLI login
- improve mobile layout responsiveness for Dream Factory list mode
- deduplicate Cockpit desktop dedicated CLI profiles during discovery
- brace REMOTE_MODE before full-width punctuation for macOS bash 3.2

### 说明

- refresh RemoDeck pain-point intro and 3D overview GIFs
- upgrade check-syntax with AST no-undef, ESM graph, and HTML invariants
- Merge branch 'feat/sa-c-panel' into feat/sprite-assistant
- Merge branch 'feat/sa-b-3d' into feat/sprite-assistant
- scaffold stylesheets for sprite assistant phase 1
- strip maintainer-specific data and add no-private-content rule
- rename project and repository links to RemoDeck
- switch license from AGPL-3.0-only to MIT
- revamp landing page, restore README.zh-CN.md, and use raw.githubusercontent install URLs
- refresh overview GIFs with upgraded 3D Dream Factory and Sprite Assistant UI
- use raw.githubusercontent.com URLs in English README

## v0.2.9 (2026-12-06) — 局域网直连切换体验优化

一句话总结：关闭同公网 IP 时的自动强跳局域网直连，改为顶部一键手动切直连，并将直连超时放宽至 4.5 秒以适配无线 Mesh 抖动。

### 新增

- add config icon to scrollable provider tabs and hide unavailable agents by default
- add terminal drawer, ZCode & generic ACP CLIs, IQ Bench, usage analytics, and security hardening
- add pasted file upload, Flash dispatch planner, and unify RemoDeck branding
- add sprite fullscreen phone call, single-entry orchestration, and park updates
- add task tree, shared memory vault, skill sync, and hub bindings
- add cross-platform launchers, icons, and updater improvements
- pinned tickets with acceptance criteria, automation cards, follow-up context
- judge harvest and write answers with the model by default
- conversational assistant panel, park tour, HUD action badges, mobile drawer
- read-only Q&A, park signals, work-order cards, tour and alias memory
- butler sprite, sprite brain state machine, building signal badges
- realign clients after an upstream history rewrite
- allow auto-compact thresholds up to 900K
- Mermaid diagrams, unarchive actions, 3D factory and stats polish
- bilingual user-facing release notes in update panel
- detect Homebrew cask installs for CLI maintenance
- AGY auto-compact before send and archived-thread recovery
- opt-in shared memory vault with one-line session pointer
- add 14-second animated overview GIF to Chinese and English READMEs

### 优化

- unify sprite dispatch and confirmation flow onto server proposals
- extract shared NdjsonWorkerClient and harden test runner stability
- split sprite controller and assistant service by responsibility
- retire legacy voice call modal and coordinator

### 修复

- disable unsolicited auto-LAN redirect and relax switch timeout to 4.5s
- use sliders settings icon for provider tabs config button
- sync hidden agent tabs, filter composer accounts, and fix npm/quota discovery
- wait for process exit and port release before restart
- avoid false launcher bootstrap when server is already running
- harden antigravity ACP lifecycle, scheduler labels, and relay switcher
- give the sprite conversation room while typing on mobile
- keep card actions working when a card changes type; flatten card buttons
- compact thread tails, evidence time budget, readable card lines
- keep full utterances, prefer whisper turbo with project hotwords, ask back on unresolved targets
- hide child console windows for git, sqlite3, codex, and voice spawns
- use env -u CLAUDE_CONFIG_DIR for default profile CLI login
- improve mobile layout responsiveness for Dream Factory list mode
- deduplicate Cockpit desktop dedicated CLI profiles during discovery
- brace REMOTE_MODE before full-width punctuation for macOS bash 3.2

### 说明

- refresh RemoDeck pain-point intro and 3D overview GIFs
- upgrade check-syntax with AST no-undef, ESM graph, and HTML invariants
- Merge branch 'feat/sa-c-panel' into feat/sprite-assistant
- Merge branch 'feat/sa-b-3d' into feat/sprite-assistant
- scaffold stylesheets for sprite assistant phase 1
- strip maintainer-specific data and add no-private-content rule
- rename project and repository links to RemoDeck
- switch license from AGPL-3.0-only to MIT
- revamp landing page, restore README.zh-CN.md, and use raw.githubusercontent install URLs
- refresh overview GIFs with upgraded 3D Dream Factory and Sprite Assistant UI
- use raw.githubusercontent.com URLs in English README

## v0.2.8 (2026-12-05) — 桌面拉起、Windows 重启与账号筛选稳定性优化

一句话总结：修复桌面端误触发拉起、Windows 升级重启端口冲突、底部可用账号筛选与多 Node 环境 CLI 升级问题。

### 新增

- add terminal drawer, ZCode & generic ACP CLIs, IQ Bench, usage analytics, and security hardening
- add pasted file upload, Flash dispatch planner, and unify RemoDeck branding
- add sprite fullscreen phone call, single-entry orchestration, and park updates
- add task tree, shared memory vault, skill sync, and hub bindings
- add cross-platform launchers, icons, and updater improvements
- pinned tickets with acceptance criteria, automation cards, follow-up context
- judge harvest and write answers with the model by default
- conversational assistant panel, park tour, HUD action badges, mobile drawer
- read-only Q&A, park signals, work-order cards, tour and alias memory
- butler sprite, sprite brain state machine, building signal badges
- realign clients after an upstream history rewrite
- allow auto-compact thresholds up to 900K
- Mermaid diagrams, unarchive actions, 3D factory and stats polish
- bilingual user-facing release notes in update panel
- detect Homebrew cask installs for CLI maintenance
- AGY auto-compact before send and archived-thread recovery
- opt-in shared memory vault with one-line session pointer
- add 14-second animated overview GIF to Chinese and English READMEs

### 优化

- unify sprite dispatch and confirmation flow onto server proposals
- extract shared NdjsonWorkerClient and harden test runner stability
- split sprite controller and assistant service by responsibility
- retire legacy voice call modal and coordinator

### 修复

- sync hidden agent tabs, filter composer accounts, and fix npm/quota discovery
- wait for process exit and port release before restart
- avoid false launcher bootstrap when server is already running
- harden antigravity ACP lifecycle, scheduler labels, and relay switcher
- give the sprite conversation room while typing on mobile
- keep card actions working when a card changes type; flatten card buttons
- compact thread tails, evidence time budget, readable card lines
- keep full utterances, prefer whisper turbo with project hotwords, ask back on unresolved targets
- hide child console windows for git, sqlite3, codex, and voice spawns
- use env -u CLAUDE_CONFIG_DIR for default profile CLI login
- improve mobile layout responsiveness for Dream Factory list mode
- deduplicate Cockpit desktop dedicated CLI profiles during discovery
- brace REMOTE_MODE before full-width punctuation for macOS bash 3.2

### 说明

- refresh RemoDeck pain-point intro and 3D overview GIFs
- upgrade check-syntax with AST no-undef, ESM graph, and HTML invariants
- Merge branch 'feat/sa-c-panel' into feat/sprite-assistant
- Merge branch 'feat/sa-b-3d' into feat/sprite-assistant
- scaffold stylesheets for sprite assistant phase 1
- strip maintainer-specific data and add no-private-content rule
- rename project and repository links to RemoDeck
- switch license from AGPL-3.0-only to MIT
- revamp landing page, restore README.zh-CN.md, and use raw.githubusercontent install URLs
- refresh overview GIFs with upgraded 3D Dream Factory and Sprite Assistant UI
- use raw.githubusercontent.com URLs in English README

## 未发布

### 新增

- **会话「待跟进」标志与标题栏轻量自动总结**：支持为未彻底处理完、需要后续继续跟进的会话标记「待跟进」状态。标记后会在会话列表、项目面板、并行任务条与标题栏醒目提示，并在后台自动轻量化总结「在等什么」（无可用模型时自动回退本地启发式摘录）；点击标题栏胶囊即可查看、手动修改、重新总结或一键标为「已处理好」，侧边栏支持一键筛选全部待跟进会话。
- **Codex Token 导入与刷新**：多开实例管理支持选择 `auth.json`，或从说明文字、代码块、包装 JSON 中自动识别完整凭证，并可一键通过 Codex 官方流程刷新 Token。替换前会把原始凭证完整保存到该实例的「凭证收集箱」，支持查看账号、保存时间并一键恢复；恢复前也会保存当前凭证。
- **内置交互终端抽屉（`Ctrl+\``）**：直接在 RemoDeck 窗口底部打开与当前会话/项目同目录对齐的真实交互终端，支持多标签、拖拽调整高度与最大化、常用 CLI（Codex / Claude / Agy / OpenCode / Gemini / Aider / Pi 等）一键启动，以及「引用终端输出发给 AI」和手机端快捷按键；底层走 HTTP/SSE，局域网、Cloudflare 隧道和自建中继均可直连。
- **新用户一键连接与 App 内直登**：零配置用户首次打开即可在引导弹窗中一键安装并登录 **Codex**（浏览器 OAuth / 设备码 / API Key）、**Claude Code（支持 API）**（订阅 / Console 终端 / DeepSeek·Kimi·智谱 GLM·MiniMax·阿里百炼·火山方舟·硅基流动·自定义 Anthropic 网关）、**Antigravity (`agy`)**、Grok、Qoder 与 ZCode，全程无需切换外部客户端或手动敲终端命令；多开实例管理中也支持为 Claude 实例单独配置并一键测通 API（密钥仅写入原生 `settings.json` 且永不回显）。
- **支持 ZCode (Z.AI)**：新增 ZCode 原生接入，自动发现本机 `zcode` CLI 或 ZCode 桌面端内置运行时，支持只读同步历史会话、Z.AI OAuth 应用内登录、模型与思考强度切换、流式回复、权限/交互问答审批以及任务中断。
- **启动自动扫描接入本机可用 CLI（通用 ACP 底座）**：启动与「连接 AI 引擎 / CLI 版本」弹窗支持自动探测本机已安装的 **Gemini CLI、OpenCode、Qwen Code、Kimi Code、CodeBuddy、iFlow CLI、Cline、Goose、Kiro CLI、Auggie、GitHub Copilot、Mistral Vibe** 并零配置接入完整结构化对话、审批与全文检索（覆盖 `~/.bun/bin`、`~/.volta/bin`、`~/.cargo/bin` 等常见工具链目录）；也可通过数据目录下的 `custom-clis.json` 自定义或开关任意 ACP Agent，点击「重新扫描本机 CLI」即可热加载。
- **通用跨平台 Computer Use 技能（`remodeck-computer-use`）**：新增跨 macOS / Windows / Linux 桌面操作标准技能（基于无障碍树的 `agent-desktop`），支持在设置面板和 `remodeck skill` CLI 一键三端同步并检测/安装运行时。
- **SVG 测智实验室（SVG IQ Bench）与只读分享页**：支持同一题目同时对比多个模型/档位的动态 SVG 代码生成与实时指标，支持盲测揭晓、纯净舞台录屏、离线单文件 HTML 导出，以及一键生成可匿名实例名的在线只读分享页。
- **本地使用习惯统计与分析（`remodeck usage`）**：完全在本地脱敏记录功能使用频率与弹窗转化情况（不记录提示词、标题或本地路径），可在弹窗查看低频功能与一键生成 AI 精简建议，或使用 `remodeck usage` CLI 检索。
- **本地应用桌面直开与独立只读分享链接**：支持在本机环境一键拉起已安装的本地应用桌面窗口（远程/未授权环境自动拦截），并可为单个扩展生成可设为只读且可随时吊销的分享链接。

### 优化

- **全引擎 CLI 版本检测与自动更新**：版本管理现覆盖全部内置与自动接入引擎（**Codex、Claude Code、Antigravity (`agy`)、Grok、Qoder、ZCode** 及 **Gemini / OpenCode / Qwen / Cline / Auggie / Copilot** 等），能按真实安装来源（npm / Homebrew / CLI 原生自更新 / 桌面端内置）检查与升级版本，空闲时自动更新已托管工具，并在界面上区分独立 CLI 与 ZCode 桌面端内置运行时。
- **附件按钮支持上传任意文件**：点击输入框或手机语音条的附件按钮现可选择文档、PDF、压缩包、音视频等任意类型文件（不再局限于图片），非图片文件会自动保存到主机临时上传目录并展示为可预览、可移除的附件卡片（图片仍自动压缩作为视觉附件，浏览器无法解码的图片格式自动降级为文件上传）。
- **任务树按「工厂 → 项目 → 主任务 → 子任务」分组**：任务弹窗先按工厂、再按项目折叠展示，每组显示进行中/总数。不属于任何工厂的任务自动归到「独立工作区」（按工作目录命名项目）或「零散事务」。
- **固定的任务归属规则**：主任务按「手动指定 → 工作目录最长匹配 → 创建时记录的项目 → 关联会话所属项目 → 兜底分组」的顺序判定归属，同一件事每次都落在同一条父子链路下；子任务一律跟随主任务，不会被拆到别的项目。详情里会写明是按哪条规则判定的。
- **同名任务自动合并**：同一项目下再次提出同名（忽略大小写、标点和「请/帮我/继续」等口头语）的未完成任务时，不再新建重复任务，而是合并到原任务并记进时间线。
- **可手动固定归属项目**：在主任务详情里可以直接改归属项目，改完就固定；选回「自动（按规则）」交还规则判定。
- **派单按项目拆分**：一次派给多个项目的指令会按项目各建一个主任务；同一项目下的多条线路才归为一个主任务下的子任务。
- **执行统计升级**：新增模型速度与稳定性人话榜、多列排序、近期趋势图及最近轮次明细表，方便直观对比不同模型与思考强度的延迟和吐字表现。
- **每周自动记忆压缩与快照回滚**：共享记忆库支持每周自动清理过期临时事实与冗余历史，并在压缩前自动保存快照，可随时一键回滚恢复。
- **局域网自动切换、无状态 Relay v2 与 24 并发转发**：与主机同处一网时可一键切换至局域网直连（超时自动回退中继）；中继升级为无状态 HMAC Cookie 鉴权并支持扩展 24 并发转发，兼顾手机续航与稳定性。
- **跨标签页共享 SSE 与会话加载自动重试**：浏览器多标签页自动通过 Shared Lock + BroadcastChannel 共享一条实时连接并在主标签关闭后无缝接管；会话读取遇短暂网络波动会自动重试。
- **3D 园区与小精灵精简优化及 WebGL 恢复**：精简 3D 梦工厂与小精灵面板信息密度，并在 WebGL 上下文意外丢失后自动恢复画面。
- **目录预览、多选与可跳过多问题卡片**：本地文件预览现支持浏览文件夹目录结构，侧栏多选更顺手，同时多问题交互卡片支持跳过单个问题并稳妥提交答复。

### 修复

- **CLI 升级装到其他目录**：修复 macOS / Linux 上 CodeBuddy 等 npm 安装的 CLI 在多套 Node 环境共存时，升级命令执行成功但实际版本不变的问题；现在按当前 CLI 的安装目录定向升级。

## v0.2.7 (2026-11-27) — 小精灵全面升级：真 AI 个人助理、全屏对话与实时语音电话

一句话总结：小精灵不再只能按固定句式查进度——现在能像真人伙伴一样自由聊方案、懂全园产线和工单、一键展开全屏或切进类似豆包电话的全屏实时语音通话，一边聊一边直接帮你批准、续做和派单。

### 新增

- **树状任务与跨会话协同**：同一件事不再因为等不及另开会话而散落各处——支持父子树状任务结构、会话顶栏单行「任务条」（直达父子/兄弟会话）、消息上点击「设为规划」后可从任何关联会话一键跳回原规划消息、保持原会话运转同时「+ 关联新会话 / + 子任务」（草稿懒创建 + 同目录并发提醒）、把终端外部开的会话挂入任务，以及 append-only 过程时间线。
- **内置共享记忆与 `remodeck-memory` 三端技能**：开源版默认即启用内置共享记忆（`remodeck task` / `remodeck memory` / `remodeck skill`），支持自定义 Obsidian 记忆库目录与在设置页/安装向导一键同步技能到 Claude Code、Codex 与 Antigravity。
- **全屏 AI 助手态**：任意页面点击顶栏「小精灵」或浮窗右上角全屏按钮即可全屏展开（同时暂停后台 3D 渲染省电），支持自由问答、头脑风暴、Markdown 排版、实时切换模型，以及「先出确认卡、确认再执行」的安全操作流。
- **全屏实时语音电话（豆包电话模式）**：点「打语音电话」进入全屏呼吸光球通话界面，支持自动收听、单次往返语音回复、开口即打断防吞字、静音/键盘插话、后台最小化不断线，以及可随时切换的「免确认直发 / 写前先确认」开关。
- **浏览器粘贴/拖放任意文件直传**：聊天框粘贴或拖放 PDF、文档、代码等非图片文件时自动安全上传到本机并插入可点击的本地文件链接。

- **管家机器人新形象**：小精灵换成更大的管家机器人，脸上的屏幕会随状态变表情（巡视、思考、报喜、担心、聆听等），会在有动静的楼之间巡视，头顶气泡点一下就能直达。
- **直接问进度**：在小精灵面板里用大白话问「示例商城做到哪了」「它卡在哪」，它会边查边显示正在翻哪些会话、提交和任务卡，回答先说停在哪，再列出处，出处一点就打开对应会话或飞到对应楼。认不准是哪条产线时会给两个候选让你选，选过一次就记住。
- **建筑信号徽记与工单**：每栋楼标签旁会显示最要紧的一枚标记：`!` 等你拍板、`$` 收菜、施工牌 烂尾；只有阶段推测、没有实证时显示淡色虚线的「$准收菜」。点标记弹出工单卡，可以一键续做（发回原会话，不新开）、收菜、稍后提醒（明早 8 点）、搁置或标记完成。
- **开园巡园与回园补报**：每天第一次打开园区或离开两小时以上回来，小精灵会带你走一遍需要关注的楼，没事就只说一句判断，不打扰。
- **顶部行动角标**：HUD 新增「等你 / 收菜 / 烂尾」三个计数，点一下依次飞到对应的楼；Lv、准收菜、运转员工、超频爆气等原有玩法全部保留。
- **小精灵记忆**：设置里可以查看它记住的产线别名，并一键清空。
- **钉成工单，带验收标准**：在会话顶栏「更多」或提醒卡上点「钉成工单」，大模型会根据会话起草目标和 1–4 条可检查的验收标准（可随时改）。之后收菜要逐条对上验收标准才亮金，没对上的会写明「还差什么」；工单停了 3 天没动静会重新浮出提醒；从工单卡续做时自动带上目标和验收标准，并以 Goal 模式一直做到验收为止。对小精灵说「我的工单」可以看每张工单停在哪。
- **定时任务结果冒泡**：定时任务唤起失败会变成一张「!」待拍板卡，写明失败原因，点「重试」立即重跑；定时任务跑出的会话在卡片上标明来自哪个任务；在家目录里跑、不属于任何产线的定时任务结果也会在巡园时单独报一站。

### 优化

- **全端品牌统一为 RemoDeck**：网页端、中继页与 macOS / Windows / Linux 三端桌面壳统一展示 **RemoDeck**，安装与升级自动清理旧版快捷方式。
- **智能派单轻量规划与档位校准**：总控台智能派单默认先用轻量模型快速拆单并按可用通道自动回退，信息/指标采集类任务保持在轻量档位，避免误升重模型。
- **派工改为确认式**：说「派工…」时小精灵先复述「让谁在哪条产线做什么」，你点确认才真正派出；普通问题不会再被误当成派工。
- **收菜由大模型验收**：每个会话做完一轮，小精灵会请大模型（用你本机已登录的 Gemini / Codex / Claude）对照请求和回复判一次「交付了没、有没有实锤验证」，有实锤才亮金色「收菜」，卡片上写的就是那条实锤；只是嘴上说完成的不亮。凭阶段推测的仍只显示「准收菜」，没有可用模型时退回原来的规则。
- **连续对话能接上话**：追问「它呢」「然后呢」时，小精灵会把前几轮对话一起交给大模型理解指代，不再答非所问。原来的「车载模式」已并入免提：小精灵面板顶部现在有醒目的「免提」按钮，开启后自动收听、播报，开口就能打断。
- **问答默认由大模型整理**：问进度、问历史都由大模型依据出处整理成几行结论，每行带出处；模型不可用或回答没有出处时才退回模板。
- **开场一句有判断的话**：打开面板时先告诉你现在最该看哪条产线，并给一个建议动作；快捷词会随选中的楼变化。
- **手机端更清爽**：顶部 HUD 收成一行，画质、透视、盘点等收进「⋯」；小精灵改为底部抽屉，派工输入并入抽屉。

### 修复

- **后台盘点不再冒出临时会话**：自动盘点和规划用的内部会话不再出现在会话列表、搜索和完工提醒里，也不计入运转数。

## v0.2.6 (2026-11-25) — 全局搜索、人工验证面板、Codex 兼容模式与会话体验打磨

一句话总结：新增跨会话的全局搜索和「需要你亲自确认」的人工验证面板，补上被官方客户端限制的 Codex 账号兼容模式，同时修好一批会话历史、额度显示和粘贴体验问题。

### 新增

- **全局搜索会话内容**：可以在所有 Codex / Claude / Antigravity 会话里按关键词搜内容，命中结果带上下文片段，点一下直接跳到对应会话。
- **人工验证面板**：自动化流程遇到验证码、扫码等必须你本人完成的步骤时，会弹出一个验证面板（macOS 还有悬浮小窗），你处理完提交即可继续，其他项目也可以通过通用接口接入。
- **新建会话可选目录**：新建会话时可以直接打开系统的文件夹选择器挑工作目录，支持 macOS、Windows 和 Linux。
- **Codex 兼容模式**：遇到「仅限官方客户端」的账号限制时，系统会提示并允许切换到兼容模式继续使用，随时可切回默认模式。
- **会话标题自动规整**：标题统一为「对象｜主旨」格式，锁定后不会再被上游飘移的标题覆盖；分叉会话继承干净的标题。

### 优化

- **额度显示更准**：Claude 的 5 小时和每周额度窗口按真实数据显示，过期的旧数据不再冒充「充足」；刷新失败时保留上一次的显示。
- **AI 休眠状态看得懂**：Codex 在等待 / 休眠时，活动面板会显示正在休眠，结束后自动清理残留提示。
- **长内容预览更稳**：大文件预览、Markdown 裸链接识别（遇到中文标点和加粗符号会正确截断）和含空格路径的识别都更可靠。
- **3D 梦工厂与项目看板**：补充交互和样式细节，项目看板信息更清晰。
- **Antigravity 历史更完整**：补全历史里的提问卡片、报错步骤和重试状态。

### 修复

- **分叉会话历史不再越刷越多**：反复刷新后历史轮次不会重复膨胀，新增一轮时只增加一轮。
- **阅读位置不再跳回开头**：在长会话里停留或加载更早历史时，不会突然跳回第一轮，折叠状态也不会串到别的轮次。
- **粘贴图片更干净**：从飞书、访达等复制图片时，自动去掉附带的本地路径或文件名，但保留你写的正文和普通链接。
- **忙碌时发出的消息不丢**：Codex 正在处理时遇到的忙碌错误，文字和图片会留在队列里，等空闲后自动发送。

## v0.2.5 (2026-11-24) — 车载语音：整句不丢、项目名听得准、找不到会反问

一句话总结：针对开车时用语音的场景，修好了「话说一半就被截断」「项目名总听错」「回复太长」这几个最影响使用的问题。

### 新增

- **说完有提示音**：语音通话和精灵助手听到你说完一句话时会「嘀」一声，不用看屏幕也知道已经收到。
- **找不到项目会反问**：说的项目没对上时，不再报一串技术错误，而是直接问你「是交给 A 还是 B？」，你只要说项目名就能接着办。

### 优化

- **整句话不再被拆开**：中途停顿 1.6 秒以内都算同一句话，开车时想一想再说也不会被截成两半。
- **项目名识别更准**：语音识别会优先用更准的 Whisper turbo 模型，并自动带上你的项目名和常用词作为提示，自定义项目名不容易再听错。
- **声音更清楚**：放宽了录音滤波范围，「是、试、思」这类字更容易识别对。
- **回复更短**：语音回复先说结论，控制在一两句话以内，开车时不用听长篇大论。

### 修复

- **AI 忙的时候说的话不会丢**：之前在 AI 处理或播报时连续说几句，多出来的会被直接丢掉；现在会把它们拼成一句完整地发过去。
- **精灵助手打断不丢字**：在精灵播报时开口打断，开头几个字也会保留下来。

## v0.2.4 (2026-11-21) — 3D 梦工厂升级、局域网快捷切换与匿名使用统计

一句话总结：升级 3D 梦工厂总览与精灵助手交互，新增局域网访问一键切换、文件/图片预览定位增强，以及可随时关闭的轻量匿名启动统计。

### 新增

- **局域网快捷切换与连接引导**：支持快速查看并切换本机局域网访问地址，方便同网络下手机/平板直接连接。
- **匿名启动与日活统计（支持关闭）**：启动后发送脱敏实例哈希与版本/平台摘要，用于统计真实装机量与日活；可通过 `AGENT_CONTROL_DISABLE_TELEMETRY=1` 或 `DO_NOT_TRACK=1` 关闭。

### 优化

- **3D 梦工厂与精灵助手体验升级**：丰富工作台 3D 场景交互、任务总览联动与精灵状态反馈。
- **AGY 自动压缩阈值扩展**：支持将 Antigravity 发送前自动压缩上下文的阈值调高至 900K token。
- **消息预览与图片查看优化**：改进 Markdown 本地文件链接预览与图片压缩展示策略，提升长内容阅读体验。

### 修复

- **隐藏 Windows 后台子进程弹窗**：修复工作台总览、配额刷新与账号探测等后台调用 `git`、`sqlite3`、`codex` 及语音工作进程时在 Windows 上偶发弹出空白控制台窗口的问题。

## v0.2.3 (2026-11-19) — 图表直出、会话解归档与更直观的执行统计

一句话总结：支持直接在对话中渲染 Mermaid 流程图、一键解除已归档 Codex 会话、用人话展示各模型真实响应速度，并上线面向用户的版本更新说明。

### 新增

- **AGY 发送前自动压缩上下文**：Antigravity 会话的上下文比上次压缩多出约 6 万 token（可在设置里调整阈值或关闭）时，发消息前会先自动压缩、再接着发送，你的消息不会丢失，也不用排队等待，能明显节省每周额度。
- **Mermaid 流程图直接渲染**：对话中的流程图、时序图与状态图会自动渲染为清晰矢量图表，支持全屏放大查看与切换原始代码。
- **已归档会话一键解除归档**：遇到已归档的 Codex 会话时，可直接在输入框上方或报错栏一键解除归档并继续发送，不必切回原生终端操作。
- **定时任务自动解归档兜底**：托管定时任务遇到目标会话已归档时会自动尝试解除归档；若仍无法续跑则自动新建会话执行，减少凌晨巡检断跑。
- **专属版本更新说明**：检查更新时优先展示普通用户能看懂的新增、优化与修复要点，原始技术提交按需展开查看。

### 优化

- **人话版执行统计**：首页统计卡片直接列出开口最快、吐字速度（tokens/s）、完事最快和最常用主力模型，告别晦涩百分比数字。
- **模型标签完整显示**：修复 Neon、3.8 Flash、GPT-6.2-ASTRA 等模型名称及自定义账号别名在徽章中显示被截断的问题。
- **3D 梦工厂与多端桌面支持**：支持自然语言调整梦工厂布局、桌面壳默认跟随系统深浅色外观，并完善 Windows / Linux 桌面安装与自更新体验。
- **日间模式与跨设备布局**：完善浅色主题视觉对比度、手机端长按菜单以及分叉会话与超长历史记录的加载流畅度。

### 修复

- **吐字速度统计校准**：修复旧版统计缓存导致一直显示「暂无速率」的问题，并过滤历史消息回放引起的异常超高速度。
- **多会话 `/goal` 状态隔离**：修复切换不同会话时输入框中的目标续跑状态相互串线的问题。

## v0.2.2 (2026-11-16) — 语音通话模型升级与稳定性优化

一句话总结：优化语音通话轻量模型响应速度与长对话加载性能，并增加更新弹窗内「重启服务」快捷按钮。

### 新增

- **更新弹窗快速重启服务**：支持在界面内直接触发后台托管服务平滑重启，并直观展示错误排查提示。
- **多引擎续聊与 Qoder 接入**：支持更换 Agent 接续当前对话，可选模型与思考强度；新增 Qoder CLI 适配器支持。

### 优化

- **语音通话更轻快**：语音通话轻量模型升级至 Sonnet / GPT-6.1 Terra 低思考模式，缩短一来一回等待时间。
- **大历史会话性能优化**：显著提升超长会话加载与分页浏览时的流畅度。

### 修复

- **Windows 安装与重启稳定性**：修复自更新时误杀重启脚本进程，以及用户名或安装路径含空格/中文时的启动兼容问题。

## v0.2.0 (2026-11-16) — 自动更新面板与多智能体统一监控

一句话总结：上线跨端一键检查更新、闲时自动重启及桌面外壳联动更新能力，全面升级四家智能体监控看板。

### 新增

- **一键检查与闲时自动更新**：支持 Web 端和手机端检查仓库新版本，在本地无未提交改动且无执行中对话时自动拉取并平滑重启。
- **桌面外壳联动跟踪**：自动检测本机桌面 App 版本与构建指纹，服务端更新后可按需同步重建桌面外壳。

### 优化

- **多智能体监控与多账号别名**：完善 Codex、Claude Code、Antigravity 与 Grok 的运行状态总览、排队展示与多账号自动别名识别。

## v0.1.0 (2026-11-16) — 首个正式版本发布

一句话总结：带来统一的多智能体本地控制台、扫码公网中继与原生桌面壳基础能力。

### 新增

- **多智能体统一管理**：统一收口 Codex、Claude Code 与 Antigravity 会话，支持实时流式查看、打断、排队与远程续聊。
- **扫码远程访问与桌面壳**：集成免费隧道扫码配对、自托管中继与 macOS 原生桌面壳入口。
