---
name: remodeck-usage
description: Analyze local RemoDeck UI usage telemetry (high-frequency workflows, unused panels, 3D inspector conversion, and dwell distribution) via remodeck usage CLI or local HTTP API. Use when the user asks to analyze their RemoDeck usage habits ("分析我怎么用 RemoDeck", "哪些功能没用上", "界面还能怎么精简", "usage habits") or clicks "一键让 Agent 分析我的习惯".
---

# RemoDeck 本机使用习惯分析（remodeck-usage）

本技能帮助 Agent 读取 RemoDeck 保存在本机的**纯本地匿名操作埋点**（`<dataDir>/usage-events.jsonl`），快速诊断用户高频路径、低频/零点击功能与 3D 项目弹窗转化效率，给出界面精简和提效建议。

> 隐私约束：本地埋点仅记录界面控件动作、视图切换与停留时长，绝不记录对话正文、提示词、会话标题或敏感文件路径。

---

## 1. 读取数据

优先使用全局命令 `remodeck usage`（若尚未加入 PATH，在 RemoDeck 仓库目录下使用 `node scripts/ac-usage.mjs`）：

```bash
# 获取最近 14 天的结构化统计摘要（推荐首选）
remodeck usage summary --days 14 --json

# 如需查看人类可读简报
remodeck usage summary --days 14

# 查看最近原始脱敏事件流（用于还原连续操作路径）
remodeck usage events --days 14 --limit 150 --json

# 查看采集开关与本地日志体积
remodeck usage status --json
```

若本机离线或服务未启动，以上命令会自动回退直读本机 `<dataDir>/usage-events.jsonl`（也可显式加 `--offline`）。

---

## 2. 分析框架（四步输出）

拿到 `summary --json` 后，按以下四个维度分析并直接给可执行结论：

1. **核心工作流画像**：
   - 看 `byView`（哪个视图占停留时长最高：`tycoon3d` / `chat` / `overview` / `folders`）、`deviceSplit`（桌面 vs 手机）和 `topActions`（Top 5 高频点击）。
   - 结合 `topTransitions` 还原最典型的两步连击（例如 `3D 打开项目弹窗 -> 弹窗打开会话`）。
2. **3D 项目弹窗转化效率（`inspectorFunnel`）**：
   - 重点看 `opens` vs `openedThread`（`threadConversionRate`）和 `closedWithoutAction`。
   - 如果 `closedWithoutAction` 偏高或 `avgDurationSec` 过长，查看 `filterClicks`（`focus` / `live` / `recent` / `all`）和 `expandedDetails` 使用比例，判断是否需要调整默认筛选或折叠更多块。
3. **零点击 / 低频冗余清单（`rareOrUnusedFeatures`）**：
   - 列出 `count === 0` 或远低于平均水平的预设控件。
   - 明确区分「低频但关键的兜底设置（保留在二级菜单）」和「长期占屏但无用的卡片/按钮（建议隐藏或默认折叠）」。
4. **可执行优化建议（3–5 条）**：
   - 必须引用真实数字，不编造未观察到的使用习惯。
   - 如果样本量过小（例如 `totalEvents < 20` 或 `activeDays < 2`），先明确提示样本仍少，再基于已有线索给出初步观察，并说明可继续积攒几天再复查。
