# RemoDeck（原 Agent Control · 简体中文文档入口）

> 简体中文文档现已设为本仓库默认首页，请前往 👉 **[README.md（简体中文完整文档）](README.md)**

**RemoDeck**（原 Agent Control）是面向 **Codex、Claude Code、Antigravity、Grok、Qoder 和 ZCode** 的自托管桌面端与手机远程控制台：出门扫码即可查看进度、批复权限、打断纠偏与排队派活，严格只读解析本地历史，不修改原工具任何配置与数据库。

## 一行命令快速安装

**macOS / Linux：**
```bash
curl -fsSL https://raw.githubusercontent.com/guuguo/remodeck/main/install.sh | bash
```

**Windows (PowerShell)：**
```powershell
(irm https://raw.githubusercontent.com/guuguo/remodeck/main/install.ps1).TrimStart([char]0xFEFF) | iex
```

## 快速导航

- [简体中文完整文档](README.md)
- [English Documentation](README.en.md)
- [手机扫码图文教程](教程.md)
- [官网主页](https://hub.guuguo.top/agent-control)

## Antigravity 历史与总览自动验收

- `AGENT_CONTROL_BG_HARVEST_AI` 默认为 `0`。总览继续读取本地会话和验收证据。设置为 `1` 后，进入桌面总览时，可评判本次服务启动后更新的会话。每次打开最多处理一条，全服务同一时刻最多处理一条，每两次至少相隔 30 秒，滚动一小时内最多 6 次。收到限流或冷却信号后暂停至少 30 分钟。后台评判使用 Codex 或 Claude 的无持久化通道。
- `AGENT_CONTROL_STRICT_OFFICIAL_ACP` 默认为 `1`。Antigravity 的模型交互通过官方 `agy acp --stdio`，额度面板读取已有的 Cockpit 额度缓存。此模式跳过本机私有端口发现和 RPC。兼容旧版额度采集器的环境可显式设置 `0`。
- 手动指定 Antigravity 执行总览内部任务时，服务按账号复用同一个 `overview-worker` 会话。内部会话和子代理会话在列表分页前排除。
