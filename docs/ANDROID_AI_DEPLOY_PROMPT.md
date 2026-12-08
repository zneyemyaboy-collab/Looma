# Looma · 安卓用户 AI Agent 一键部署提示词

将下方代码块完整复制发送给你电脑上的任意 AI Coding Agent（如 **Antigravity / Codex / Claude Code / DeepSeek Harness / Cursor**），Agent 即可自动帮你拉取仓库、启动 PC 端远程中枢、放行局域网防火墙、下载/安装安卓 APK（或自动推送配对链接），并输出扫码二维码。

```markdown
请帮我在当前电脑上完整部署并启动开源项目 **Looma**（本地优先的手机远程 AI 编程伴侣，支持 Codex / Antigravity / DeepSeek Harness），并为我的 **Android 手机** 完成安装与配对。

项目仓库：https://github.com/zneyemyaboy-collab/Looma

请按以下步骤自动执行，遇到缺失依赖先检查再给出最小化安装，全程不要读取或上传我的任何 AI 账号密钥/凭证：

1. **检查与拉取代码**
   - 检查本机 `git` 和 `node -v`（需要 **Node.js ≥ 22.15**，推荐 **v24 LTS**；若支持 `zstd` 解压 DeepSeek Harness 历史需 v22.15+/v24+）。
   - 将仓库克隆到一个干净目录（例如 `~/Looma` 或当前工作区下的 `Looma`）：
     `git clone https://github.com/zneyemyaboy-collab/Looma.git`
   - 在 `Looma/pc-server` 目录执行 `npm install`。

2. **检查隧道工具（用于 4G/5G 外出访问）**
   - 检查是否已安装 `cloudflared`（`cloudflared --version`）。
   - 如果没有：Windows 可用 `winget install --id Cloudflare.cloudflared`（或下载官方 `cloudflared-windows-amd64.exe` 放到 `Looma/tools/cloudflared.exe`）；macOS 可用 `brew install cloudflared`；若无法安装也没关系，后端支持免安装的 Pinggy 隧道兜底或纯 Wi-Fi 局域网直连。

3. **启动 PC 端 Looma 控制中枢（后台守护）**
   - **Windows 推荐方式**：直接执行 `.\install-daemon.bat`（或 `powershell -ExecutionPolicy Bypass -File .\scripts\install-daemon.ps1`）注册独立后台常驻守护任务（`LoomaRemoteDaemon`，重启 AI 工具或关掉终端也不掉线，开机自启 + 隧道自动重连）；若只需临时前台运行，也可用 `.\start-remote.bat`。
   - **通用/手动方式环境变量**：`HOST=0.0.0.0`、`PORT=43310`、`AGENT_CONTROL_DISABLE_TELEMETRY=1`。
   - Windows 上注意：如果使用 `fnm` / `nvm`，请使用真实 `node.exe` 安装路径（避免临时软链无法命中防火墙规则），并自动探测 Codex 桌面版 `codex.exe`、`agy.exe`、`dsh.cmd`（直接复用 `start-remote.ps1` / `scripts/looma-daemon.ps1` 里的路径发现逻辑即可）。
   - 验证 `http://127.0.0.1:43310/health?lite=1` 返回 `{"ok":true}`。
   - 若我的系统启用了防火墙且同 Wi-Fi 手机无法访问 `43310`，提示我确认后放行入站 TCP `43310`（Windows 可运行 `.\start-remote.bat -OpenFirewall`）。

4. **生成局域网 + 公网 HTTPS 配对链接与二维码**
   - 运行 `node scripts/print-pairing.mjs --start-tunnel`。
   - 记录输出的：
     - **线路 1（同 Wi-Fi 局域网，最低延迟推荐）**：`http://<本机局域网IP>:43310/connect/<token>`
     - **线路 2（4G/5G 公网 HTTPS 隧道）**：`https://<公网域名>/connect/<token>`
   - 同时用 `pc-server/node_modules/qrcode` 把两条链接生成清晰 PNG 二维码（方便我直接手机扫码）。

5. **获取并安装 Android 客户端 APK（或免安装 PWA）**
   - 先检查 `https://github.com/zneyemyaboy-collab/Looma/releases` 是否有预编译好的 `Looma-android-*.apk`，若有则直接下载到 `Looma/dist/`。
   - 若 Release 暂无预编译包，检查本机是否已有 Android Studio / JDK 17 + Gradle + Android SDK（`platforms;android-35`、`build-tools;35.0.0`）：
     - 有编译环境时运行：Windows `powershell -ExecutionPolicy Bypass -File .\android-app\build-and-install.ps1` / macOS & Linux `./android-app/build-and-install.sh`，产出 `Looma/dist/Looma-android-v1.0.0.apk`；
     - 无编译环境时，可指导我 Fork 后启用 `docs/workflows/android-apk.yml`（复制到 `.github/workflows/`）让 GitHub Actions 免费云端编出 APK，或直接使用零安装 **PWA 模式**（手机浏览器打开配对链接 → 添加到主屏幕）。
   - 若已得到 `.apk`，检查 `adb devices`：
     - **如果检测到我的安卓手机已通过 USB 开启调试连接**：直接执行 `adb install -r dist/Looma-android-v1.0.0.apk`，并用下面命令一键拉起自动配对（优先推送局域网或公网链接）：
       `adb shell am start -n com.looma.remote/.MainActivity --es pairUrl "<配对链接>"`
     - **如果未插 USB 线**：告诉我 APK 的本地路径（也可让我直接用手机浏览器打开 Release 下载安装，或在手机浏览器打开配对链接后选「添加到主屏幕」作为免安装 PWA 使用）。

6. **最终验收与交付**
   - 实测 `/m` 页面与 `/api/quotas`（需带 `/connect/<token>` 返回的 Cookie）返回 `200 OK`。
   - 用简洁中文向我汇报：① 检测到了哪些本地 AI 引擎（Codex / Antigravity / DeepSeek Harness）；② APK 是否已安装或下载地址；③ 局域网与公网两条配对链接 + 二维码图片路径；④ 后续日常只需双击 `start-remote.bat`（或运行 `./start-remote.sh`）即可启动。
```

---

### 零安装极速体验（PWA 模式）
如果暂时不想装 APK，PC 端启动后直接用安卓手机浏览器（Chrome / Edge / 系统浏览器）打开配对链接，点击菜单 **「添加到主屏幕」**，即可获得同款全屏图标与完整功能。
