<div align="center">

<img src="docs/assets/looma-icon.png" width="112" height="112" alt="Cantor App Icon" />

# Cantor

**本地优先 · 极简精致的多引擎 AI 编程手机远程伴侣**

支持 **跨平台零安装 PWA（浏览器添加到主屏幕）** · **Android 8.0–15（原生 `.apk`）** · **HarmonyOS 7.0（纯血鸿蒙 `.hap`）**  
随时随地在手机上查看进度、下发指令、审批权限、预览图片与视频产物：  
**Codex** · **Antigravity** · **DeepSeek Harness**

</div>

---

## 选哪一种用法？（30 秒先看这里）

| 你的情况 | 推荐路线 | 耗时 |
| :--- | :--- | :--- |
| **只想马上在手机上用上，不想折腾编译环境** | [新手 3 步极速上手（免装 App，手机扫码即用）](#新手-3-步极速上手免装-app-通用) | ~2 分钟 |
| **习惯直接使唤电脑里的 AI 工具帮你全自动配好** | 直接复制 [AI Agent 一键部署提示词](docs/ANDROID_AI_DEPLOY_PROMPT.md) 发给 Antigravity / Codex / Claude Code | ~2 分钟 |
| **想要开关窗口 / 重启 Antigravity 都不掉线** | [开启 Windows 后台防掉线常驻守护](#进阶开启-windows-后台防掉线守护强烈推荐) | ~30 秒 |
| **想要独立图标、离线扫码的 Android 原生 App** | [Android 原生客户端安装](#android-手机原生-app-安装) | ~5 分钟 |
| **使用华为纯血鸿蒙手机（HarmonyOS 7.0）** | [HarmonyOS 7.0（纯血鸿蒙）安装](#harmonyos-70纯血鸿蒙原生-app-安装) | ~10 分钟 |

---

## 新手 3 步极速上手（免装 App 通用）

> 这一步完成后，**任何手机（Android / 鸿蒙 / iPhone）** 不用装客户端，直接扫码或点链接就能完整使用；之后想升级成桌面原生 App 也完全不冲突。

### 第 0 步：电脑上提前准备好两样东西

1. **安装 Node.js（必需）**
   - 前往官网 [https://nodejs.org/](https://nodejs.org/) 下载并安装 **v24 LTS**（最低要求 **≥ v22.15**，支持原生 `zstd` 解压 DeepSeek Harness 历史）。
   - 安装时全部按默认勾选、一路点 **`Next` → `Install`** 即可。
   - 装完如需确认：打开终端运行 `node -v`，看到 `v22.15.x` 或 `v24.x.x` 即成功。
2. **至少安装并用过 1 个电脑端 AI 编程工具**
   - 本软件本身不代登录账号，而是本地只读连接你电脑上已经登录/使用过的 **Antigravity**、**Codex** 或 **DeepSeek Harness**（建议至少先在电脑上打开并对话过 1 次，手机连上来就能直接看到列表）。

---

### 第 1 步：把 Cantor 下载到电脑（不会 Git 也能做）

- **不会命令行的小白（下载 ZIP 即可）**：
  1. 在本 GitHub 页面右上角点击绿色按钮 **`<> Code`** → **`Download ZIP`**。
  2. 下载完成后**右键全部解压缩**到一个好记的目录（例如 `D:\Cantor`）。
- **会用 Git 的用户**：
  ```bash
  git clone https://github.com/zneyemyaboy-collab/Looma.git
  cd Looma
  ```

---

### 第 2 步：启动电脑端控制中枢

- **Windows 用户（直接双击）**：
  1. 打开解压后的项目文件夹，直接双击 **`start-remote.bat`**。
  2. 首次启动会自动安装依赖并弹出一个黑色/蓝色的终端窗口（约 10–30 秒，请勿关闭），同时电脑浏览器会自动打开本机控制面板 `http://127.0.0.1:43310`。
  3. 终端里会陆续打印出**两条二维码和配对链接**：
     - **`[线路 1] 同一 Wi-Fi 局域网`**：适合手机和电脑连在同一个 Wi-Fi，速度最快（延迟 20–100ms），而且地址固定不随重启变化。
     - **`[线路 2] 公网 HTTPS 隧道`**：适合出门在外用 4G/5G 流量遥控电脑。

- **macOS / Linux 用户**：
  ```bash
  chmod +x start-remote.sh
  ./start-remote.sh
  ```

- **公网隧道补充（可选，只有出门用 4G/5G 时需要）**：
  - 本项目优先调用 `cloudflared`（稳定性最好）。Windows 可在终端执行一次：
    ```powershell
    winget install Cloudflare.cloudflared
    ```
    或者下载官方 `cloudflared-windows-amd64.exe` 改名为 `cloudflared.exe` 放进项目下的 `tools\` 文件夹。
  - 如果暂时没装 `cloudflared`，程序也会尝试自动使用免安装隧道兜底；如只在家里同一 Wi-Fi 下使用，可加 `-LanOnly`（Windows：`.\start-remote.bat -LanOnly`；macOS/Linux：`./start-remote.sh --lan-only`）。

---

### 第 3 步：手机扫码配对 & 变身“桌面 App”

1. 用手机浏览器（Chrome / Edge / 华为浏览器 / Safari，**不建议直接停留在微信内置浏览器里**，微信里请点右上角「在浏览器打开」）扫描终端或本机控制面板上的二维码，或把终端打印的配对链接发给自己后在手机浏览器打开。
   - **小技巧**：如果终端窗口太窄导致二维码变形扫不出来，直接看电脑上自动打开的浏览器页面 `http://127.0.0.1:43310`，点右上角 **「远程」** 按钮即可看到高清二维码。
2. 手机进入界面后，如果只扫了外网或内网其中一条，也能正常对话；**推荐手机和电脑同 Wi-Fi 时优先用线路 1**。
3. **变成免安装桌面 App（PWA）**：在手机浏览器菜单里点击 **「添加到主屏幕」**，手机桌面上就会生成橙色魔方图标，下次直接点图标全屏打开。

---

## 进阶：开启 Windows 后台防掉线守护（强烈推荐）

直接双击 `start-remote.bat` 时，如果不小心把终端窗口关了，或者重启了 Antigravity，手机就会暂时断连。  
如果你希望 **开机登录后自动在后台静默运行、关掉终端窗口不影响、Antigravity 重启也不掉线、隧道断流自动指数退避重连**：

- **最简方法（无需命令行）**：直接双击文件夹里的 **`install-daemon.bat`**，即可注册独立后台守护任务 **`LoomaRemoteDaemon`** 并自动弹出配对二维码。
- **命令行常用控制**（直接在文件夹打开终端运行，已内置绕过 Windows 脚本签名限制）：

```powershell
# 注册开机自启 & 8 秒掉线自愈守护任务（LoomaRemoteDaemon，无需管理员弹窗）
.\install-daemon.bat

# 如果你之前已经通过 start-remote.bat 启动着旧窗口，执行这句无缝接管并立即生效：
.\install-daemon.bat -Restart

# 随时查看后台守护状态 / Node 版本 / 监听端口 / 公网隧道当前地址 / 日志位置：
.\install-daemon.bat -Status

# 不想要后台守护时随时卸载：
.\install-daemon.bat -Uninstall
```

> 也可直接通过主启动器管理：`.\start-remote.bat -InstallDaemon` / `.\start-remote.bat -RestartDaemon` / `.\start-remote.bat -DaemonStatus`。  
> 日志默认保存在：`%LOCALAPPDATA%\Looma\logs`（可排查断线或隧道重连记录）。

---

## 进阶：配置永久固定域名（Cloudflare 免费 Named Tunnel，免绑卡）

免费临时隧道（`trycloudflare.com`）每次重启会换地址，且偶尔会遇到公共边缘限流。如果你希望 **手机一次配对、电脑重启也不再重新扫码、5G/Wi-Fi 长期稳定直连，同时不改动本机代理（如 Clash TUN）规则**，可以用任意一个低价自购域名 + **Cloudflare 免费 Named Tunnel（本地配置模式，无需绑定信用卡）**：

1. **托管域名到 Cloudflare（Free 免费计划）**
   - 在任意注册商购买一个域名（例如 `example.com`），添加到 Cloudflare 免费版，并按提示在注册商把名称服务器（NS）改为 Cloudflare 分配的两条地址，等待域名状态变为 **Active**。
2. **在本机登录并创建永久隧道**（以 Windows PowerShell 为例，假设已安装 `cloudflared`）：
   ```powershell
   # 1. 浏览器授权域名（证书默认保存在 %USERPROFILE%\.cloudflared\cert.pem）
   cloudflared tunnel login

   # 2. 创建永久隧道（记下输出的 <TUNNEL_ID>）
   cloudflared tunnel create cantor-pc

   # 3. 绑定自定义子域名（如 cantor.example.com）
   cloudflared tunnel route dns cantor-pc cantor.example.com
   ```
3. **编写本地隧道配置文件**
   - 将上述证书与 `<TUNNEL_ID>.json` 放到数据目录（例如 `%APPDATA%\Agent Control\.cloudflared\`；macOS/Linux 可放 `~/.cloudflared/`），并在同目录新建 `config.yml`：
     ```yaml
     tunnel: <TUNNEL_ID>
     credentials-file: <credentials-json 的绝对路径>

     ingress:
       - hostname: cantor.example.com
         service: http://127.0.0.1:43310
       - service: http_status:404
     ```
4. **设置用户级环境变量并重启 Cantor**
   - `CLOUDFLARED_TUNNEL_CONFIG` = 上一步 `config.yml` 的完整路径
   - `AGENT_CONTROL_FIXED_PUBLIC_URL` = `https://cantor.example.com`
   - （可选）如果 `cloudflared` 不在系统默认 `PATH`，额外设置 `CLOUDFLARED_BIN` 指向 `cloudflared` 可执行文件路径。
   - 重启后台守护：`.\install-daemon.bat -Restart`（或在控制面板「远程」设置里保存该固定域名）。待公网 HTTPS 证书生效后，手机扫码一次即可永久使用。

> **隐私提示**：域名证书、`<TUNNEL_ID>.json` 与 `config.yml` 仅保存在你自己的电脑本地，切勿提交到任何公开代码仓库。

---

## Android 手机原生 App 安装

原生 Android 客户端提供 **3D 魔方开机动画、本地离线 ZXing 扫码（不依赖 Google 服务，华为/小米/OPPO/vivo/三星通用）、多线路自动切换与断线恢复页**。

> 注：如果 [GitHub Releases](https://github.com/zneyemyaboy-collab/Looma/releases) 页面当前尚未上传预编译好的 `Cantor-android-*.apk`，请直接选 **方式 A** 或 **方式 B**（不需要本地配 Android Studio！）：

- **方式 A（最快）：让电脑 AI 自动帮你装，或先用浏览器 PWA**
  - 把仓库里的 [ANDROID_AI_DEPLOY_PROMPT.md](docs/ANDROID_AI_DEPLOY_PROMPT.md) 全选复制发给 Antigravity / Codex / Claude Code；
  - 或先用上文的 **浏览器「添加到主屏幕」**，界面与交互完全一致。

- **方式 B（小白推荐，无需配置本地编译环境）：用 GitHub Actions 免费云端编 APK**
  1. 点本仓库右上角 **`Fork`** 复制一份到你的 GitHub 账号下。
  2. 将仓库中的 [docs/workflows/android-apk.yml](docs/workflows/android-apk.yml) 内容复制到你仓库的 `.github/workflows/android-apk.yml` 并提交。
  3. 在你自己的仓库页面顶部点 **`Actions`** → 找到工作流点击 **`Run workflow`**，等待约 3–5 分钟即可在构建页面底部 `Artifacts` 下载 **`Cantor-android-apk`** 压缩包，解压后发给手机安装即可。

- **方式 C（本地有 Android Studio / JDK 17 + SDK 35 的开发者）**：
  ```powershell
  # Windows（连上 USB 调试会自动 adb 安装并拉起）
  powershell -ExecutionPolicy Bypass -File .\android-app\build-and-install.ps1

  # 支持 ADB 一键推送配对链接（免扫码直接连上）：
  adb shell am start -n com.looma.remote/.MainActivity --es pairUrl "http://<局域网IP>:43310/connect/<TOKEN>"
  ```
  ```bash
  # macOS / Linux
  ./android-app/build-and-install.sh
  ```

---

## HarmonyOS 7.0（纯血鸿蒙）原生 App 安装

纯血鸿蒙系统要求安装包（`.hap`）必须绑定你这台真机的 UDID 并通过华为个人开发者账号签名，因此需在自己电脑上自动签名一次（个人实名账号免费）：

1. 电脑安装官方 **[DevEco Studio](https://developer.huawei.com/consumer/cn/deveco-studio/)**（推荐 26.0+ / 6.0+ Release）。
2. 在手机端开启 **USB 调试**：
   - 打开手机 **设置 → 关于手机** → 连续点击 **“版本号” 7 次** 打开「开发者模式」；
   - 返回 **设置 → 系统和更新 → 开发人员选项** → 打开 **“USB 调试”**，用数据线连接电脑并在手机弹出提示时点 **“允许调试”**。
3. 在电脑打开 DevEco Studio → `Open` 选择本仓库下的 `harmony-app/` 文件夹：
   - 顶部菜单 **`File -> Project Structure -> Signing Configs`**；
   - 勾选 **`Automatically generate signature`**，按提示登录你的华为账号完成一次自动签名（确保手机正通过 USB 连着电脑）。
4. 在仓库根目录运行一键打包安装脚本（或直接在 DevEco Studio 点右上角绿色 **▶ Run**）：
   ```powershell
   powershell -ExecutionPolicy Bypass -File .\harmony-app\build-and-install.ps1
   ```
   完成后会在 `dist/Cantor-harmony7-signed.hap` 导出已签名包并自动安装到你的鸿蒙手机。

---

## 手机端操作小贴士（防迷路必看）

- **首次配对**：打开原生 App 后点 **「扫码配对电脑」** 对准二维码即可；也可直接在输入框粘贴配对链接点 **「连接」**。
- **公网隧道更换或电脑重启断线**：App 检测到 `5xx` / 网关中断或连接失败时，会自动弹出 **「连接中断」** 恢复卡片，可直接点 **「切换备用线路」**（例如切回固定局域网 IP）、**「重新扫码」** 或 **「管理 / 粘贴线路」**。
- **万能逃生手势**：在 App 任意界面下，**连续双击手机最顶部状态栏位置**，都会立刻呼出「线路管理与重扫码」弹窗，永不卡死在失效页面里。

---

## 小白常见问题排查（FAQ）

| 现象 | 原因与解决方法 |
| :--- | :--- |
| 双击 `start-remote.bat` 一闪而过 / 提示 `'node' 不是内部或外部命令` | 未安装 **Node.js ≥ 22.15**（或刚装完没生效）。请从 [nodejs.org](https://nodejs.org/) 下载安装 **v24 LTS** 后，重启终端或再次双击。 |
| 手机扫 **[线路 1] 局域网二维码** 一直转圈打不开 | 1. 确认手机和电脑连着**同一个家用路由器 Wi-Fi**（手机不要连 5G 流量或访客 Wi-Fi；公司/校园网通常开启了「AP 隔离」禁止设备互访，此时请改扫 **线路 2 公网隧道**）；<br>2. **Windows 防火墙拦截了 `43310` 端口**：在项目文件夹按 `Shift + 右键 -> 在终端中打开`，运行 `.\start-remote.bat -OpenFirewall` 点击确认放行即可。 |
| 手机进去了，但任务列表是空的 | 请确认电脑上已经安装 **Antigravity** / **Codex** / **DeepSeek Harness** 中至少一个，并且在该软件里发起过至少 1 次对话；若仍未显示，点手机右上角刷新按钮或切换顶部筛选标签。 |
| 电脑重启后，昨天手机里存的公网 `trycloudflare.com` 链接打不开了 | 免费版 Cloudflare 临时隧道每次重启进程会随机分配新的公网域名；在家优先使用 **线路 1（局域网固定 IP，重启不失效）**，或者重新在终端/面板扫一次新的线路 2 二维码；希望彻底告别重扫码，可参考上文 **「配置永久固定域名（Cloudflare 免费 Named Tunnel）」** 并配合 `install-daemon.bat` 长期常驻。 |
| PowerShell 提示「未对文件进行数字签名，无法在此系统上运行该脚本」 | 这是 Windows 默认脚本安全拦截。优先用 `.bat` 入口（如 `.\start-remote.bat`、`.\install-daemon.bat`），或在命令前加上 `powershell -ExecutionPolicy Bypass -File` 即可。 |
| 终端里的二维码太大/换行变形扫不出来 | 把终端窗口拉宽/最大化，或直接在电脑自动弹出的浏览器页面 `http://127.0.0.1:43310` 右上角点 **「远程」**，用高清大图二维码来扫。 |
| 鸿蒙安装提示失败 / 未签名 | 确认手机已通过数据线连接电脑并授权 USB 调试，且在 DevEco Studio 的 `Signing Configs` 里用**当前这台真机**勾过 `Automatically generate signature`。 |

---

## 核心特性

- **三引擎统一极简操控**：聚焦 `Codex`、`Antigravity`、`DeepSeek Harness`（含严格只读多帧 `zstd` 历史解析与余额快照展示），支持模型、思考深度（`reasoning effort`）、权限模式（`safe / workspace / plan / full / turbo`）随时切换与在线新建工作区。
- **Claude 1:1 时间线与实时任务清单**：单行可折叠「思考 + 工具调用」时间线（`✓ 完成` 尾节点 + 分类细线图标），输入框上方实时展示折叠任务清单（`#taskPlanDock`），支持实时引导（Steer）与排队追问。
- **三套独立 60fps 数学动效**（暖陶橙 `#D97757` + 浅暖宣纸丝绒底 `#FAF7F2`）：
  - **原生冷启动动画**：27 颗 3D 橙色粒子黄金角螺旋聚合 → 顶层 90° 魔方扭转 → 暖金扫光定格成桌面图标姿态 + `C a n t o r` 错峰字标（鸿蒙 ArkTS `Canvas` & 安卓 Kotlin 原生 `View` 双端同步）。
  - **会话加载动画**：3D **多面体粒子蜕变**（点魔方 → 斐波那契球 → 环面 → 正八面体 6 秒循环）。
  - **AI 实时处理动画**：Grok 风格 3×3×3 27 点旋转扭转点魔方。
  - 内置 **9 款 3D 点阵动效实时展厅**（访问 `/loaders-showcase.html` 可 60fps 同屏对比）。
- **深度移动端优化**：
  - 后端专用 `GET /api/thread?compact=1` 瘦身（**保留 100% 用户/助手正文**，精简折叠日志与早期连续工具流，实测 DeepSeek 长会话体积 **15× 瘦身**、Antigravity **6.8× 瘦身**）。
  - 任务列表 `localStorage` 缓存 + 最近 24 条会话 LRU 内存秒开 + 手指按下即预取 + 流式分槽渲染（吐字时不重建 3D 魔方画布）。
  - 基线计数乐观消息上屏 + 多图/多附件（单轮最多 10 个文件，最高 40MB/文件）、停止按钮 `0ms` 即时响应。
- **Codex 桌面端锁友好处理**：遇到 OpenAI Codex 桌面端单写者锁（`HTTP 409`）时不强杀桌面端，底部弹出极简操作卡，一键 **「分叉续写」** 或 **「交由桌面排队（`codex queue --resume`）」**。
- **完整「外观与皮肤」工作室**：浅/深/跟随系统、6 套强调色 + 自定义取色、4 套纸面底色（暖纸米炭 / 纯净白黑 / 冷灰极客 / 护眼竹韵）、3 种顶栏与气泡样式、4 种无痕背景纹理 + **自定义相册壁纸上传**。
- **内嵌多媒体预览与真机下载**：图片高清预览 + 全屏灯箱、视频 `HTTP 206` 拖动播放、鸿蒙 `DocumentViewPicker` / 安卓 `DownloadManager` 一键保存到手机本地；自动过滤手机无法打开的 PC 本地目录链接。
- **严格本地优先与隐私保护**：所有会话记录均在本地只读解析，**绝不读取、存储或上传任何 Google / OpenAI / DeepSeek 账号密码与令牌**。

<details>
<summary>点击预览：内置 9 款暖陶橙 3D 点阵动效展厅（<code>/loaders-showcase.html</code>）</summary>
<br />
<p align="center">
  <img src="docs/assets/loaders-showcase.png" width="760" alt="Cantor 3D Loaders Showcase" />
</p>
</details>

---

## 目录结构

```text
Cantor/
├── pc-server/                  # PC 端本地控制中枢（基于 guuguo/remodeck MIT 深度定制）
├── android-app/                # Android 8.0–15 原生 Kotlin 客户端（含离线 ZXing 扫码 & 3D 启动页）
├── harmony-app/                # HarmonyOS 7.0 (Stage / ArkTS) 原生客户端
├── scripts/
│   ├── print-pairing.mjs       # 终端局域网 + 公网双二维码打印脚本
│   ├── resolve-node.ps1        # 自动探测电脑最高版本 Node.js (>=22.15)
│   ├── install-daemon.ps1      # Windows 后台独立守护注册/查看/卸载工具
│   └── looma-daemon.ps1        # Windows 后台看门狗（断线 8 秒自愈 & 隧道自动重连）
├── docs/                       # 安卓 AI 一键部署提示词、GitHub Actions CI 模板与展示素材
├── start-remote.bat            # Windows 双击一键启动
├── install-daemon.bat          # Windows 双击一键注册后台防掉线守护
├── start-remote.ps1            # Windows PowerShell 启动器（-OpenFirewall / -LanOnly / -InstallDaemon）
└── start-remote.sh             # macOS / Linux 启动器（支持 --lan-only）
```

---

## 开源致谢与许可

- 本项目采用 **[MIT License](LICENSE)** 开源。
- `pc-server/` 基于优秀的开源项目 **[guuguo/remodeck](https://github.com/guuguo/remodeck)**（`@7102bfa`, `v0.2.10`, MIT License）进行深度定制与移动端扩展，保留原始 [pc-server/LICENSE](pc-server/LICENSE)。
