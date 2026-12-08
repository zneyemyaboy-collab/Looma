<div align="center">

<img src="docs/assets/looma-icon.png" width="112" height="112" alt="Looma App Icon" />

# Looma

**本地优先 · 极简精致的多引擎 AI 编程手机远程伴侣**

支持 **HarmonyOS 7.0（纯血鸿蒙 `.hap`）** · **Android 8.0–15（原生 `.apk`）** · **跨平台 PWA**  
随时随地在手机上查看进度、下发指令、审批权限、预览图片与视频产物：  
**Codex** · **Antigravity** · **DeepSeek Harness**

</div>

---

## 核心特性

- **三引擎统一极简操控**：聚焦 `Codex`、`Antigravity`、`DeepSeek Harness`（含严格只读多帧 `zstd` 历史解析与余额快照展示），支持模型、思考深度（`reasoning effort`）、权限模式（`safe / workspace / plan / full / turbo`）随时切换与在线新建工作区。
- **三套独立 60fps 数学动效**（暖陶橙 `#D97757` + 浅暖宣纸丝绒底 `#FAF7F2`）：
  - **原生冷启动动画**：27 颗 3D 橙色粒子黄金角螺旋聚合 → 顶层 90° 魔方扭转 → 暖金扫光定格成桌面图标姿态 + `L o o m a` 错峰字标（鸿蒙 ArkTS `Canvas` & 安卓 Kotlin 原生 `View` 双端同步）。
  - **会话加载动画**：3D **多面体粒子蜕变**（点魔方 → 斐波那契球 → 环面 → 正八面体 6 秒循环）。
  - **AI 实时处理动画**：Grok 风格 3×3×3 27 点旋转扭转点魔方。
  - 内置 **9 款 3D 点阵动效实时展厅**（访问 `/loaders-showcase.html` 可 60fps 同屏对比）。
- **深度移动端优化**：
  - 后端专用 `GET /api/thread?compact=1` 瘦身（**保留 100% 用户/助手正文**，精简折叠日志与早期连续工具流，实测 DeepSeek 长会话体积 **15× 瘦身**、Antigravity **6.8× 瘦身**）。
  - 任务列表 `localStorage` 缓存 + 最近 24 条会话 LRU 内存秒开 + 手指按下即预取 + 流式分槽渲染（吐字时不重建 3D 魔方画布）。
  - 基线计数乐观消息上屏（连续发「继续」等重复短句不丢消息、长思考不超时消失、排队追问无缝转正）。
  - 停止按钮 `0ms` 即时状态反馈。
- **Codex 桌面端锁友好处理**：遇到 OpenAI Codex 桌面端单写者锁（`HTTP 409`）时不强杀桌面端，底部弹出极简操作卡，一键 **「分叉续写」** 或 **「交由桌面排队（`codex queue --resume`）」**。
- **完整「外观与皮肤」工作室**：浅/深/跟随系统、6 套强调色 + 自定义取色、4 套纸面底色（暖纸米炭 / 纯净白黑 / 冷灰极客 / 护眼竹韵）、3 种顶栏与气泡样式、4 种无痕背景纹理 + **自定义相册壁纸上传**。
- **内嵌多媒体预览与真机下载**：图片高清预览 + 全屏灯箱、视频 `HTTP 206` 拖动播放、鸿蒙 `DocumentViewPicker` / 安卓 `DownloadManager` 一键保存到手机本地；自动过滤手机无法打开的 PC 本地目录链接。
- **严格本地优先与隐私保护**：所有会话记录均在本地只读解析，**绝不读取、存储或上传任何 Google / OpenAI / DeepSeek 账号密码与令牌**。

<details>
<summary>点击预览：内置 9 款暖陶橙 3D 点阵动效展厅（<code>/loaders-showcase.html</code>）</summary>
<br />
<p align="center">
  <img src="docs/assets/loaders-showcase.png" width="760" alt="Looma 3D Loaders Showcase" />
</p>
</details>

---

## 目录结构

```text
Looma/
├── pc-server/          # PC 端本地控制中枢（基于 guuguo/remodeck MIT 深度定制）
├── android-app/        # Android 8.0–15 原生 Kotlin 客户端（含离线 ZXing 扫码 & 3D 启动页）
├── harmony-app/        # HarmonyOS 7.0 (Stage / ArkTS) 原生客户端
├── scripts/            # 终端配对二维码打印脚本 (print-pairing.mjs)
├── docs/               # 安卓 AI 一键部署提示词、CI 模板与展示素材
├── start-remote.bat    # Windows 双击一键启动
├── start-remote.ps1    # Windows PowerShell 启动器（支持 -OpenFirewall / -LanOnly）
└── start-remote.sh     # macOS / Linux 启动器
```

---

## 快速开始

### 一、启动 PC 端控制中枢

**前置要求**：Node.js **≥ 22.15**（推荐 **v24 LTS**，支持原生 `zstd` 解压 DeepSeek Harness 历史）。

```bash
git clone https://github.com/zneyemyaboy-collab/Looma.git
cd Looma
npm --prefix pc-server install
```

- **Windows**：直接双击 **`start-remote.bat`**，或在 PowerShell 运行：
  ```powershell
  .\start-remote.ps1
  # 同 Wi-Fi 手机连不上时放行 TCP 43310 防火墙：
  .\start-remote.ps1 -OpenFirewall
  # 仅局域网直连（不启动公网隧道）：
  .\start-remote.ps1 -LanOnly
  ```
- **macOS / Linux**：
  ```bash
  chmod +x start-remote.sh
  ./start-remote.sh
  ```

启动后终端会自动输出 **两条配对二维码**：
1. **局域网直连（同 Wi-Fi 强烈推荐）**：延迟仅 `20–100ms`，且地址固定不随重启变化。
2. **公网 HTTPS 隧道（4G/5G 外出直连）**：自动调用 `cloudflared`（可放到 `tools/cloudflared.exe` 或 `winget install Cloudflare.cloudflared`），未安装时自动尝试免安装隧道。

---

### 二、Android 手机安装（3 种方式）

> **给安卓用户的偷懒方式**：直接把 [AI Agent 一键部署提示词](docs/ANDROID_AI_DEPLOY_PROMPT.md) 发给你电脑上的 AI Agent（Antigravity / Codex / Claude Code / Cursor / DeepSeek Harness），全程全自动完成！

1. **直接安装 Release 预编译 APK（如已发布）**：查看 [GitHub Releases](https://github.com/zneyemyaboy-collab/Looma/releases) 是否已有 `Looma-android-*.apk`；也可将仓库中的 [android-apk.yml](docs/workflows/android-apk.yml) 复制到 `.github/workflows/android-apk.yml`，由 GitHub Actions 免费云端自动编译产出 APK（内置离线 ZXing 扫码，**无需 Google Play 服务**，华为/小米/OPPO/vivo/三星通用）。
2. **从源码自行编译（需 JDK 17 + Gradle 8.11 + Android SDK 35，或直接用 Android Studio 打开 `android-app/`）**：
   ```powershell
   # Windows（连上 USB 调试会自动 adb 安装并拉起）
   .\android-app\build-and-install.ps1

   # 支持 ADB 一键推送配对链接（免扫码）：
   adb shell am start -n com.looma.remote/.MainActivity --es pairUrl "http://<LAN_IP>:43310/connect/<TOKEN>"
   ```
   ```bash
   # macOS / Linux
   ./android-app/build-and-install.sh
   ```
3. **零安装 PWA**：手机浏览器打开终端输出的配对链接，选 **「添加到主屏幕」** 即可全屏使用。

---

### 三、HarmonyOS 7.0（纯血鸿蒙）安装

纯血鸿蒙要求 `.hap` 经过华为开发者签名（个人实名账号免费，绑定真机 UDID，因此需在自己电脑自动签名一次）：

1. 安装 [DevEco Studio](https://developer.huawei.com/consumer/cn/deveco-studio/)（26.0+ / 6.0+ Release）；
2. 用 DevEco Studio 打开 `harmony-app/` → `File -> Project Structure -> Signing Configs` → 勾选 **`Automatically generate signature`** 登录华为账号；
3. 手机开启 USB 调试并连接电脑，运行 `.\harmony-app\build-and-install.ps1`（或直接点绿色 **▶ Run**）即可编译导出 `dist/Looma-harmony7-signed.hap` 并安装到手机。

---

## 开源致谢与许可

- 本项目采用 **[MIT License](LICENSE)** 开源。
- `pc-server/` 基于优秀的开源项目 **[guuguo/remodeck](https://github.com/guuguo/remodeck)**（`@7102bfa`, `v0.2.10`, MIT License）进行深度定制与移动端扩展，保留原始 [pc-server/LICENSE](pc-server/LICENSE)。
