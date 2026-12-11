import { common, wantAgent, WantAgent } from '@kit.AbilityKit';
import { util } from '@kit.ArkTS';
import { window } from '@kit.ArkUI';
import { webview } from '@kit.ArkWeb';
import { BusinessError } from '@kit.BasicServicesKit';
import { fileIo, picker } from '@kit.CoreFileKit';
import { notificationManager } from '@kit.NotificationKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { scanBarcode, scanCore } from '@kit.ScanKit';
import { ConnectionProfile, ConnectionStore } from '../model/ConnectionStore';
import { findHealthyAlternate, lineKind, probeLine } from '../model/LineHealth';

const WEB_LOG_DOMAIN = 0x0000;
const WEB_LOG_TAG = 'AgentRemoteWeb';

class SplashDotSeed {
  ix: number;
  iy: number;
  iz: number;
  sx: number;
  sy: number;
  sz: number;
  delay: number;

  constructor(ix: number, iy: number, iz: number, sx: number, sy: number, sz: number, delay: number) {
    this.ix = ix;
    this.iy = iy;
    this.iz = iz;
    this.sx = sx;
    this.sy = sy;
    this.sz = sz;
    this.delay = delay;
  }
}

class ProjectedSplashDot {
  key: string;
  ix: number;
  iy: number;
  iz: number;
  x: number;
  y: number;
  zCam: number;
  depth: number;
  isTop: boolean;
  alphaMul: number;
  sheenBoost: number;

  constructor(
    key: string,
    ix: number,
    iy: number,
    iz: number,
    x: number,
    y: number,
    zCam: number,
    depth: number,
    isTop: boolean,
    alphaMul: number,
    sheenBoost: number
  ) {
    this.key = key;
    this.ix = ix;
    this.iy = iy;
    this.iz = iz;
    this.x = x;
    this.y = y;
    this.zCam = zCam;
    this.depth = depth;
    this.isTop = isTop;
    this.alphaMul = alphaMul;
    this.sheenBoost = sheenBoost;
  }
}

function buildSplashDotSeeds(): Array<SplashDotSeed> {
  const seeds: Array<SplashDotSeed> = [];
  const goldenAngle: number = 2.3999632297;
  let k: number = 0;
  for (let iy = -1; iy <= 1; iy++) {
    for (let ix = -1; ix <= 1; ix++) {
      for (let iz = -1; iz <= 1; iz++) {
        const theta: number = k * goldenAngle + 0.45;
        const yNorm: number = 1 - ((k + 0.5) / 27) * 2;
        const ring: number = Math.sqrt(Math.max(0.05, 1 - yNorm * yNorm));
        const distNorm: number = Math.sqrt(ix * ix + iy * iy + iz * iz) / 1.732;
        const shellR: number = 2.15 + (k % 3) * 0.48 + distNorm * 0.55;
        const sx: number = Math.cos(theta) * ring * shellR;
        const sy: number = yNorm * shellR * 0.88;
        const sz: number = Math.sin(theta) * ring * shellR;
        // Outer orbital nodes swirl in slightly after inner lattice anchors
        const delay: number = Math.round(distNorm * 115 + (iy + 1) * 18);
        seeds.push(new SplashDotSeed(ix, iy, iz, sx, sy, sz, delay));
        k++;
      }
    }
  }
  return seeds;
}

const SPLASH_DOT_SEEDS: Array<SplashDotSeed> = buildSplashDotSeeds();

interface NativeNoticePayload {
  id?: string;
  kind?: string;
  severity?: string;
  title?: string;
  body?: string;
  threadId?: string;
  sound?: boolean;
  vibrate?: boolean;
}

class HarmonyBridgeProxy {
  private onScan: () => void;
  private onLines: () => void;
  private onReload: () => void;
  private onLabel: () => string;
  private onTheme: (isDark: boolean) => void;
  private onDownload: (url: string, fileName: string) => void;
  private onRequestNotifyPerm: () => void;
  private onGetNotifyPerm: () => string;
  private onShowNotify: (payloadJson: string) => void;
  private onConsumeShare: () => string;
  private onReadShareChunk: (token: string, offset: number, length: number) => string;
  private onReleaseShareFiles: (tokensJson: string) => void;

  constructor(
    onScan: () => void,
    onLines: () => void,
    onReload: () => void,
    onLabel: () => string,
    onTheme: (isDark: boolean) => void,
    onDownload: (url: string, fileName: string) => void,
    onRequestNotifyPerm: () => void,
    onGetNotifyPerm: () => string,
    onShowNotify: (payloadJson: string) => void,
    onConsumeShare: () => string,
    onReadShareChunk: (token: string, offset: number, length: number) => string,
    onReleaseShareFiles: (tokensJson: string) => void
  ) {
    this.onScan = onScan;
    this.onLines = onLines;
    this.onReload = onReload;
    this.onLabel = onLabel;
    this.onTheme = onTheme;
    this.onDownload = onDownload;
    this.onRequestNotifyPerm = onRequestNotifyPerm;
    this.onGetNotifyPerm = onGetNotifyPerm;
    this.onShowNotify = onShowNotify;
    this.onConsumeShare = onConsumeShare;
    this.onReadShareChunk = onReadShareChunk;
    this.onReleaseShareFiles = onReleaseShareFiles;
  }

  openScanner(): void {
    this.onScan();
  }

  openLineManager(): void {
    this.onLines();
  }

  reloadPage(): void {
    this.onReload();
  }

  getActiveLabel(): string {
    return this.onLabel();
  }

  syncTheme(isDark: boolean): void {
    this.onTheme(isDark);
  }

  downloadFile(url: string, fileName: string): void {
    this.onDownload(url, fileName);
  }

  requestNotificationPermission(): void {
    this.onRequestNotifyPerm();
  }

  getNotificationPermission(): string {
    return this.onGetNotifyPerm();
  }

  showNotification(payloadJson: string): void {
    this.onShowNotify(payloadJson);
  }

  consumePendingShare(): string {
    return this.onConsumeShare();
  }

  readSharedFileChunk(token: string, offset: number, length: number): string {
    return this.onReadShareChunk(token, offset, length);
  }

  releaseSharedFiles(tokensJson: string): void {
    this.onReleaseShareFiles(tokensJson);
  }
}

@Entry
@Component
struct Index {
  @StorageProp('topRectHeight') topRectHeight: number = 36;
  @StorageProp('bottomRectHeight') bottomRectHeight: number = 24;
  @StorageLink('pendingPairUrl') @Watch('onPendingPairUrlChanged') pendingPairUrl: string = '';
  @StorageLink('pendingThreadId') @Watch('onPendingThreadIdChanged') pendingThreadId: string = '';
  @StorageLink('pendingSharePayload') @Watch('onPendingSharePayloadChanged') pendingSharePayload: string = '';
  private base64Helper: util.Base64Helper = new util.Base64Helper();

  private store: ConnectionStore = new ConnectionStore();
  private webController: webview.WebviewController = new webview.WebviewController();
  private downloadDelegate: webview.WebDownloadDelegate = new webview.WebDownloadDelegate();
  private downloadSaveTargets: Map<string, string> = new Map<string, string>();
  private pendingDownloadName: string = '';
  private nextNotificationId: number = 1000;
  private webAttached: boolean = false;
  private linePageVisible: boolean = false;
  private lineCheckTimer: number = -1;
  private lineCheckEpoch: number = 0;
  private lineFailures: number = 0;
  private lineNavigationFailed: boolean = false;
  private lineRecoveryAttempted: boolean = false;
  private pendingLoadUrl: string = '';
  private triedAutoReauthProfileId: string = '';
  private lastBackPressAt: number = 0;
  private lastTopSafeTapAt: number = 0;
  private splashMinDone: boolean = false;
  private splashPageReady: boolean = false;
  private splashDismissed: boolean = false;
  private splashStartMs: number = 0;
  private splashFrameTimer: number = -1;
  private splashCanvasSettings: RenderingContextSettings = new RenderingContextSettings(true);
  private splashCanvasCtx: CanvasRenderingContext2D = new CanvasRenderingContext2D(this.splashCanvasSettings);

  @State profiles: ConnectionProfile[] = [];
  @State activeProfile: ConnectionProfile | null = null;
  @State lineLatencyMs: number = -1;
  @State initialWebUrl: string = '';
  @State currentPageUrl: string = '';
  @State loadProgress: number = 0;
  @State isLoading: boolean = false;
  @State loadErrorMessage: string = '';
  @State showManagerSheet: boolean = false;
  @State manualUrlInput: string = '';
  @State isDarkTheme: boolean = false;
  @State showSplash: boolean = true;
  @State splashOpacity: number = 1;
  @State splashScale: number = 1;
  @State splashCanvasScale: number = 0.94;
  @State splashCanvasOpacity: number = 0;
  @State chOp0: number = 0;
  @State chOp1: number = 0;
  @State chOp2: number = 0;
  @State chOp3: number = 0;
  @State chOp4: number = 0;
  @State chOp5: number = 0;
  @State chY0: number = 18;
  @State chY1: number = 18;
  @State chY2: number = 18;
  @State chY3: number = 18;
  @State chY4: number = 18;
  @State chY5: number = 18;
  @State brandRuleWidth: number = 0;
  @State brandRuleOpacity: number = 0;
  @State subBrandOpacity: number = 0;
  @State subBrandOffsetY: number = 10;

  private nativeBridge: HarmonyBridgeProxy = new HarmonyBridgeProxy(
    () => { this.startQrScan(); },
    () => { this.showManagerSheet = true; },
    () => { this.reloadCurrent(); },
    () => {
      const profile = this.activeProfile;
      if (profile === null) {
        return '';
      }
      const latency = this.lineLatencyMs >= 0 ? ' · ' + this.lineLatencyMs.toString() + ' ms' : '';
      return lineKind(profile) + latency;
    },
    (isDark: boolean) => { this.applySystemTheme(isDark); },
    (url: string, fileName: string) => { this.startMediaDownload(url, fileName); },
    () => { this.requestNotificationEnable(); },
    () => { return this.getNotificationPermissionState(); },
    (payloadJson: string) => { this.publishNativeNotification(payloadJson); },
    () => { return this.consumePendingSharePayload(); },
    (token: string, offset: number, length: number) => { return this.readStagedSharedFileChunk(token, offset, length); },
    (tokensJson: string) => { this.releaseStagedSharedFiles(tokensJson); }
  );

  private getAbilityContext(): common.UIAbilityContext {
    return this.getUIContext().getHostContext() as common.UIAbilityContext;
  }

  private showTip(msg: string): void {
    try {
      this.getUIContext().getPromptAction().showToast({ message: msg });
    } catch {
      // Ignore toast errors when UI context is detaching.
    }
  }

  private applySystemTheme(isDark: boolean): void {
    this.isDarkTheme = isDark;
    const bgHex = isDark ? '#141413' : '#FAF9F5';
    const contentHex = isDark ? '#ECEAE4' : '#1F1E1C';
    try {
      const win = AppStorage.get<window.Window>('mainWindowRef');
      if (win) {
        const props: window.SystemBarProperties = {
          statusBarColor: bgHex,
          statusBarContentColor: contentHex,
          navigationBarColor: bgHex,
          navigationBarContentColor: contentHex
        };
        win.setWindowSystemBarProperties(props).catch(() => {});
      }
    } catch {
      // Ignore system bar update failures.
    }
  }

  onPendingPairUrlChanged(): void {
    const incoming = this.pendingPairUrl.trim();
    if (incoming.length > 0) {
      this.pendingPairUrl = '';
      this.handleNewEndpoint(incoming);
    }
  }

  onPendingThreadIdChanged(): void {
    this.deliverPendingThreadToWeb();
  }

  onPendingSharePayloadChanged(): void {
    this.notifyWebPendingShare();
  }

  private notifyWebPendingShare(): void {
    if (this.pendingSharePayload.trim().length === 0 || !this.webAttached || this.currentPageUrl === '' || this.currentPageUrl === 'about:blank') {
      return;
    }
    const script = 'window.LoomaImportPendingShare && window.LoomaImportPendingShare();';
    try {
      this.webController.runJavaScript(script).catch(() => {});
    } catch {
      // Ignore JS bridge errors while WebView navigates.
    }
  }

  private isValidShareToken(token: string): boolean {
    return /^sh_[0-9_]{6,48}$/.test(token);
  }

  private consumePendingSharePayload(): string {
    const raw = this.pendingSharePayload.trim();
    if (raw.length === 0) {
      return '';
    }
    this.pendingSharePayload = '';
    return raw;
  }

  private readStagedSharedFileChunk(token: string, offset: number, length: number): string {
    const cleanToken = (token || '').trim();
    if (!this.isValidShareToken(cleanToken)) {
      return '';
    }
    const safeOffset = Math.max(0, Math.floor(offset));
    const safeLen = Math.max(0, Math.min(1024 * 1024, Math.floor(length)));
    if (safeLen <= 0) {
      return '';
    }
    const ctx = this.getAbilityContext();
    const targetPath = `${ctx.filesDir}/shared_inbox/${cleanToken}.bin`;
    let file: fileIo.File | null = null;
    try {
      file = fileIo.openSync(targetPath, fileIo.OpenMode.READ_ONLY);
      const buf = new ArrayBuffer(safeLen);
      const readLen = fileIo.readSync(file.fd, buf, { offset: safeOffset, length: safeLen });
      if (readLen <= 0) {
        return '';
      }
      const view = new Uint8Array(buf, 0, readLen);
      return this.base64Helper.encodeToStringSync(view);
    } catch {
      return '';
    } finally {
      if (file !== null) {
        try { fileIo.closeSync(file); } catch {}
      }
    }
  }

  private releaseStagedSharedFiles(tokensJson: string): void {
    try {
      const parsed = JSON.parse(tokensJson) as string[];
      if (!Array.isArray(parsed)) {
        return;
      }
      const ctx = this.getAbilityContext();
      for (let i = 0; i < parsed.length; i++) {
        const tk = typeof parsed[i] === 'string' ? parsed[i].trim() : '';
        if (!this.isValidShareToken(tk)) {
          continue;
        }
        try {
          fileIo.unlinkSync(`${ctx.filesDir}/shared_inbox/${tk}.bin`);
        } catch {
          // Ignore missing staged file.
        }
      }
    } catch {
      // Ignore malformed JSON.
    }
  }

  private deliverPendingThreadToWeb(): void {
    const tid = this.pendingThreadId.trim();
    if (tid.length === 0 || !this.webAttached || this.currentPageUrl === '' || this.currentPageUrl === 'about:blank') {
      return;
    }
    this.pendingThreadId = '';
    const script = `window.LoomaOpenThread && window.LoomaOpenThread(${JSON.stringify(tid)});`;
    try {
      this.webController.runJavaScript(script).catch(() => {});
    } catch {
      // Ignore JS bridge errors if WebView is navigating.
    }
  }

  private notifyWebNotificationPermission(status: string): void {
    if (!this.webAttached) {
      return;
    }
    const script = `window.LoomaNotificationPermissionChanged && window.LoomaNotificationPermissionChanged(${JSON.stringify(status)});`;
    try {
      this.webController.runJavaScript(script).catch(() => {});
    } catch {
      // Ignore JS bridge errors.
    }
  }

  private getNotificationPermissionState(): string {
    try {
      return notificationManager.isNotificationEnabledSync() ? 'granted' : 'prompt';
    } catch {
      return 'prompt';
    }
  }

  private requestNotificationEnable(): void {
    try {
      const ctx = this.getAbilityContext();
      notificationManager.isNotificationEnabled().then((enabled: boolean) => {
        if (enabled) {
          this.notifyWebNotificationPermission('granted');
          return;
        }
        notificationManager.requestEnableNotification(ctx).then(() => {
          this.notifyWebNotificationPermission('granted');
        }).catch((err: BusinessError) => {
          hilog.warn(WEB_LOG_DOMAIN, WEB_LOG_TAG, 'requestEnableNotification failed: %{public}d %{public}s', err.code, err.message);
          const cur = this.getNotificationPermissionState();
          this.notifyWebNotificationPermission(err.code === 1600004 ? 'denied' : cur);
        });
      }).catch(() => {
        this.notifyWebNotificationPermission(this.getNotificationPermissionState());
      });
    } catch (error) {
      const err = error as BusinessError;
      hilog.error(WEB_LOG_DOMAIN, WEB_LOG_TAG, 'requestNotificationEnable error: %{public}s', err.message);
    }
  }

  private publishNativeNotification(payloadJson: string): void {
    let payload: NativeNoticePayload = {};
    try {
      payload = JSON.parse(payloadJson) as NativeNoticePayload;
    } catch {
      return;
    }
    try {
      if (!notificationManager.isNotificationEnabledSync()) {
        return;
      }
    } catch {
      return;
    }

    const title = (payload.title && payload.title.trim().length > 0) ? payload.title.trim() : 'Cantor 通知';
    const body = (payload.body && payload.body.trim().length > 0) ? payload.body.trim() : '请打开 Cantor 查看任务状态';
    const threadId = payload.threadId ? payload.threadId.trim() : '';
    const isUrgent = payload.severity === 'urgent' || payload.kind === 'approval_required' || payload.kind === 'model_issue';
    const slotType = isUrgent
      ? notificationManager.SlotType.SOCIAL_COMMUNICATION
      : notificationManager.SlotType.SERVICE_INFORMATION;
    const notifId = ++this.nextNotificationId;

    const ctx = this.getAbilityContext();
    const bundleName = ctx.abilityInfo ? ctx.abilityInfo.bundleName : 'com.agentremote.harmony';
    const wantParams: Record<string, Object> = {};
    if (threadId.length > 0) {
      wantParams['openThreadId'] = threadId;
    }

    const agentInfo: wantAgent.WantAgentInfo = {
      wants: [
        {
          bundleName: bundleName,
          abilityName: 'EntryAbility',
          parameters: wantParams
        }
      ],
      actionType: wantAgent.OperationType.START_ABILITY,
      requestCode: notifId,
      actionFlags: [wantAgent.WantAgentFlags.UPDATE_PRESENT_FLAG]
    };

    notificationManager.addSlot(slotType).catch(() => {}).finally(() => {
      wantAgent.getWantAgent(agentInfo).then((agent: WantAgent) => {
        const req: notificationManager.NotificationRequest = {
          id: notifId,
          notificationSlotType: slotType,
          tapDismissed: true,
          wantAgent: agent,
          content: {
            notificationContentType: notificationManager.ContentType.NOTIFICATION_CONTENT_BASIC_TEXT,
            normal: {
              title: title,
              text: body
            }
          }
        };
        notificationManager.publish(req).catch((err: BusinessError) => {
          hilog.warn(WEB_LOG_DOMAIN, WEB_LOG_TAG, 'publish notification failed: %{public}d %{public}s', err.code, err.message);
        });
      }).catch(() => {
        const fallbackReq: notificationManager.NotificationRequest = {
          id: notifId,
          notificationSlotType: slotType,
          tapDismissed: true,
          content: {
            notificationContentType: notificationManager.ContentType.NOTIFICATION_CONTENT_BASIC_TEXT,
            normal: {
              title: title,
              text: body
            }
          }
        };
        notificationManager.publish(fallbackReq).catch(() => {});
      });
    });
  }

  private stopSplashCanvasLoop(): void {
    if (this.splashFrameTimer !== -1) {
      clearInterval(this.splashFrameTimer);
      this.splashFrameTimer = -1;
    }
  }

  private clamp01(v: number): number {
    return v < 0 ? 0 : (v > 1 ? 1 : v);
  }

  private easeOutCubic(t: number): number {
    const u: number = 1 - this.clamp01(t);
    return 1 - u * u * u;
  }

  private easeOutBackSoft(t: number): number {
    const x: number = this.clamp01(t);
    const c1: number = 1.12;
    const c3: number = c1 + 1;
    const xm: number = x - 1;
    return 1 + c3 * xm * xm * xm + c1 * xm * xm;
  }

  private easeInOutQuint(t: number): number {
    const x: number = this.clamp01(t);
    return x < 0.5 ? 16 * x * x * x * x * x : 1 - Math.pow(-2 * x + 2, 5) / 2;
  }

  private mixNum(a: number, b: number, t: number): number {
    return a + (b - a) * t;
  }

  private drawSplashCubeFrame(elapsedMs: number): void {
    const ctx: CanvasRenderingContext2D = this.splashCanvasCtx;
    const w: number = ctx.width;
    const h: number = ctx.height;
    if (w <= 0 || h <= 0) {
      return;
    }
    ctx.clearRect(0, 0, w, h);

    const cx: number = w * 0.5;
    const cy: number = h * 0.485;
    const unitPx: number = Math.min(w, h) * 0.146;

    // Gentle living micro-levitation after initial settle
    const idleSec: number = Math.max(0, (elapsedMs - 1020) * 0.001);
    const breatheY: number = Math.sin(idleSec * 2.2) * 2.2 * this.easeOutCubic((elapsedMs - 900) / 400);
    const auraPulse: number = 1 + Math.sin(elapsedMs * 0.0042) * 0.055;
    const gatherGlobal: number = this.easeOutCubic(elapsedMs / 520);

    // 1. Soft warm terracotta-apricot ambient bloom
    const auraR: number = Math.min(w, h) * 0.46 * auraPulse;
    const auraGrad: CanvasGradient = ctx.createRadialGradient(cx, cy, 4, cx, cy, auraR);
    const auraAlpha: number = 0.08 + gatherGlobal * 0.17;
    auraGrad.addColorStop(0.0, `rgba(232, 126, 82, ${(auraAlpha * 1.15).toFixed(3)})`);
    auraGrad.addColorStop(0.45, `rgba(244, 174, 134, ${(auraAlpha * 0.52).toFixed(3)})`);
    auraGrad.addColorStop(1.0, 'rgba(250, 246, 240, 0)');
    ctx.fillStyle = auraGrad;
    ctx.beginPath();
    ctx.arc(cx, cy, auraR, 0, Math.PI * 2);
    ctx.fill();

    // 2. Delicate floating contact shadow underneath the 3x3x3 matrix
    const shadowAlpha: number = this.easeOutCubic((elapsedMs - 220) / 460) * 0.125;
    if (shadowAlpha > 0.004) {
      ctx.save();
      ctx.translate(cx, cy + unitPx * 2.22);
      ctx.scale(1.0, 0.24);
      const shR: number = unitPx * 1.82;
      const shGrad: CanvasGradient = ctx.createRadialGradient(0, 0, 2, 0, 0, shR);
      shGrad.addColorStop(0.0, `rgba(148, 86, 56, ${shadowAlpha.toFixed(3)})`);
      shGrad.addColorStop(0.6, `rgba(176, 114, 82, ${(shadowAlpha * 0.36).toFixed(3)})`);
      shGrad.addColorStop(1.0, 'rgba(245, 238, 228, 0)');
      ctx.fillStyle = shGrad;
      ctx.beginPath();
      ctx.arc(0, 0, shR, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    // 3. Concentric terracotta-gold resonance ripples on crystal lock-in
    const ring1T: number = (elapsedMs - 340) / 680;
    if (ring1T > 0 && ring1T < 1) {
      const e1: number = this.easeOutCubic(ring1T);
      const r1: number = unitPx * (0.9 + e1 * 2.35);
      const a1: number = (1 - e1) * (1 - e1) * 0.34;
      ctx.beginPath();
      ctx.arc(cx, cy + breatheY, r1, 0, Math.PI * 2);
      ctx.strokeStyle = `rgba(217, 119, 87, ${a1.toFixed(3)})`;
      ctx.lineWidth = 1.35 * (1 - e1 * 0.55);
      ctx.stroke();
    }
    const ring2T: number = (elapsedMs - 470) / 720;
    if (ring2T > 0 && ring2T < 1) {
      const e2: number = this.easeOutCubic(ring2T);
      const r2: number = unitPx * (1.05 + e2 * 2.65);
      const a2: number = (1 - e2) * (1 - e2) * 0.22;
      ctx.beginPath();
      ctx.arc(cx, cy + breatheY, r2, 0, Math.PI * 2);
      ctx.strokeStyle = `rgba(240, 146, 92, ${a2.toFixed(3)})`;
      ctx.lineWidth = 0.9 * (1 - e2 * 0.5);
      ctx.stroke();
    }

    // 4. Camera smoothly glides into exact hero pose of Looma's desktop icon (az=34°, el=26°, top twist=+18°)
    const poseT: number = this.easeOutCubic(elapsedMs / 980);
    const idleYaw: number = Math.sin(idleSec * 1.15) * 3.0 * this.easeOutCubic((elapsedMs - 1020) / 400);
    const azRad: number = (this.mixNum(10, 34, poseT) + idleYaw) * Math.PI / 180;
    const elRad: number = this.mixNum(16, 26, poseT) * Math.PI / 180;
    const rollRad: number = this.mixNum(-9, 0, poseT) * Math.PI / 180;

    // Iconic 90° kinetic Rubik's top slice twist (-72° -> +18°) + gentle bottom counter-recoil (+18° -> 0°)
    const twistT: number = this.easeInOutQuint((elapsedMs - 310) / 680);
    const topTwistRad: number = this.mixNum(-72, 18, twistT) * Math.PI / 180;
    const botTwistRad: number = this.mixNum(16, 0, this.easeOutCubic((elapsedMs - 340) / 520)) * Math.PI / 180;
    const topLift: number = this.mixNum(0.0, 0.085, this.easeOutCubic((elapsedMs - 380) / 560));

    const cTop: number = Math.cos(topTwistRad);
    const sTop: number = Math.sin(topTwistRad);
    const cBot: number = Math.cos(botTwistRad);
    const sBot: number = Math.sin(botTwistRad);

    // Build orthonormal camera basis (+Y strictly UP)
    const perspDist: number = 6.6;
    const camX: number = perspDist * Math.cos(elRad) * Math.sin(azRad);
    const camY: number = perspDist * Math.sin(elRad);
    const camZ: number = perspDist * Math.cos(elRad) * Math.cos(azRad);
    const camLen: number = Math.sqrt(camX * camX + camY * camY + camZ * camZ);
    const fwdX: number = -camX / camLen;
    const fwdY: number = -camY / camLen;
    const fwdZ: number = -camZ / camLen;

    // right = normalize(cross(fwd, [0, 1, 0]))
    let rx: number = -fwdZ;
    let ry: number = 0;
    let rz: number = fwdX;
    const rLen: number = Math.sqrt(rx * rx + rz * rz) || 1;
    rx /= rLen;
    rz /= rLen;
    // up = cross(right, fwd)
    const ux: number = ry * fwdZ - rz * fwdY;
    const uy: number = rz * fwdX - rx * fwdZ;
    const uz: number = rx * fwdY - ry * fwdX;

    const cr: number = Math.cos(rollRad);
    const sr: number = Math.sin(rollRad);
    const r2x: number = rx * cr + ux * sr;
    const r2y: number = ry * cr + uy * sr;
    const r2z: number = rz * cr + uz * sr;
    const u2x: number = -rx * sr + ux * cr;
    const u2y: number = -ry * sr + uy * cr;
    const u2z: number = -rz * sr + uz * cr;

    // Diagonal specular sheen wave sweeping across the 27 matrix nodes
    const sheenWavePos: number = this.mixNum(-3.1, 3.3, this.clamp01((elapsedMs - 560) / 560));
    const sheenActive: boolean = elapsedMs > 540 && elapsedMs < 1180;

    const projected: Array<ProjectedSplashDot> = [];
    const byKey: Map<string, ProjectedSplashDot> = new Map<string, ProjectedSplashDot>();

    for (let i = 0; i < SPLASH_DOT_SEEDS.length; i++) {
      const seed: SplashDotSeed = SPLASH_DOT_SEEDS[i];
      let tx: number = seed.ix;
      let ty: number = seed.iy;
      let tz: number = seed.iz;

      if (seed.iy === 1) {
        const nx: number = tx * cTop - tz * sTop;
        const nz: number = tx * sTop + tz * cTop;
        tx = nx;
        tz = nz;
        ty += topLift;
      } else if (seed.iy === -1) {
        const nx: number = tx * cBot - tz * sBot;
        const nz: number = tx * sBot + tz * cBot;
        tx = nx;
        tz = nz;
      }

      const localT: number = this.clamp01((elapsedMs - seed.delay) / 430);
      const gather: number = this.easeOutBackSoft(localT);
      const swirlAngle: number = (1 - this.easeOutCubic(localT)) * 1.15;
      const cSw: number = Math.cos(swirlAngle);
      const sSw: number = Math.sin(swirlAngle);

      const startX: number = seed.sx * cSw - seed.sz * sSw;
      const startZ: number = seed.sx * sSw + seed.sz * cSw;
      const px: number = this.mixNum(startX, tx, gather);
      const py: number = this.mixNum(seed.sy, ty, gather);
      const pz: number = this.mixNum(startZ, tz, gather);

      const relX: number = px - camX;
      const relY: number = py - camY;
      const relZ: number = pz - camZ;
      const zCam: number = relX * fwdX + relY * fwdY + relZ * fwdZ;
      const safeZ: number = Math.max(1.2, zCam);
      const perspScale: number = (perspDist / safeZ) * unitPx;

      const scrX: number = cx + (relX * r2x + relY * r2y + relZ * r2z) * perspScale;
      const scrY: number = cy + breatheY - (relX * u2x + relY * u2y + relZ * u2z) * perspScale;
      const depth: number = this.clamp01(1 - (zCam - 4.75) / 3.7);

      let sheenBoost: number = 0;
      if (sheenActive) {
        const diag: number = seed.ix - seed.iz + seed.iy * 0.45;
        const distWave: number = diag - sheenWavePos;
        sheenBoost = Math.exp(-distWave * distWave * 1.45);
      }

      const alphaMul: number = this.easeOutCubic(localT * 1.45);
      const key: string = `${seed.ix},${seed.iy},${seed.iz}`;
      const dot: ProjectedSplashDot = new ProjectedSplashDot(
        key,
        seed.ix,
        seed.iy,
        seed.iz,
        scrX,
        scrY,
        zCam,
        depth,
        seed.iy === 1,
        alphaMul,
        sheenBoost
      );
      projected.push(dot);
      byKey.set(key, dot);
    }

    // 5. Whisper-thin crystal lattice filaments (fading in seamlessly once nodes lock)
    const latticeFade: number = this.easeOutCubic((elapsedMs - 340) / 380);
    if (latticeFade > 0.01) {
      ctx.lineCap = 'round';
      for (let i = 0; i < projected.length; i++) {
        const pa: ProjectedSplashDot = projected[i];
        if (pa.ix < 1 && (Math.abs(pa.iz) === 1 || pa.iy === 1)) {
          const pb: ProjectedSplashDot | undefined = byKey.get(`${pa.ix + 1},${pa.iy},${pa.iz}`);
          if (pb) {
            const avgD: number = 0.5 * (pa.depth + pb.depth);
            const avgSh: number = 0.5 * (pa.sheenBoost + pb.sheenBoost);
            const la: number = (0.075 + avgD * 0.165 + avgSh * 0.18) * latticeFade;
            ctx.beginPath();
            ctx.moveTo(pa.x, pa.y);
            ctx.lineTo(pb.x, pb.y);
            ctx.lineWidth = 0.8 + avgD * 0.65;
            ctx.strokeStyle = `rgba(219, 114, 76, ${la.toFixed(3)})`;
            ctx.stroke();
          }
        }
        if (pa.iz < 1 && (Math.abs(pa.ix) === 1 || pa.iy === 1)) {
          const pb: ProjectedSplashDot | undefined = byKey.get(`${pa.ix},${pa.iy},${pa.iz + 1}`);
          if (pb) {
            const avgD: number = 0.5 * (pa.depth + pb.depth);
            const avgSh: number = 0.5 * (pa.sheenBoost + pb.sheenBoost);
            const la: number = (0.075 + avgD * 0.165 + avgSh * 0.18) * latticeFade;
            ctx.beginPath();
            ctx.moveTo(pa.x, pa.y);
            ctx.lineTo(pb.x, pb.y);
            ctx.lineWidth = 0.8 + avgD * 0.65;
            ctx.strokeStyle = `rgba(219, 114, 76, ${la.toFixed(3)})`;
            ctx.stroke();
          }
        }
        if (pa.iy === -1 && Math.abs(pa.ix) === 1 && Math.abs(pa.iz) === 1) {
          const pb: ProjectedSplashDot | undefined = byKey.get(`${pa.ix},0,${pa.iz}`);
          if (pb) {
            const avgD: number = 0.5 * (pa.depth + pb.depth);
            const la: number = (0.07 + avgD * 0.145) * latticeFade;
            ctx.beginPath();
            ctx.moveTo(pa.x, pa.y);
            ctx.lineTo(pb.x, pb.y);
            ctx.lineWidth = 0.8 + avgD * 0.6;
            ctx.strokeStyle = `rgba(219, 114, 76, ${la.toFixed(3)})`;
            ctx.stroke();
          }
        }
      }
    }

    // 6. Back-to-front painter sort for silky 27-node terracotta-orange depth rendering
    projected.sort((a: ProjectedSplashDot, b: ProjectedSplashDot) => b.zCam - a.zCam);

    for (let i = 0; i < projected.length; i++) {
      const p: ProjectedSplashDot = projected[i];
      const baseR: number = unitPx * (0.145 + Math.pow(p.depth, 1.08) * 0.188);
      const radius: number = baseR * (1 + p.sheenBoost * 0.11);
      let alpha: number = (0.28 + Math.pow(p.depth, 0.82) * 0.72) * p.alphaMul;
      if (p.depth > 0.74) {
        alpha = Math.min(1, (alpha + 0.08) * p.alphaMul);
      }

      // Soft warm glow behind front nodes & wave-lit nodes
      if (p.depth > 0.6 || p.sheenBoost > 0.18) {
        const gR: number = radius * (1.7 + p.sheenBoost * 0.55);
        const gA: number = ((Math.max(0, p.depth - 0.55) * 0.22) + p.sheenBoost * 0.24) * p.alphaMul;
        const glow: CanvasGradient = ctx.createRadialGradient(p.x, p.y, radius * 0.3, p.x, p.y, gR);
        glow.addColorStop(0.0, `rgba(235, 116, 66, ${gA.toFixed(3)})`);
        glow.addColorStop(1.0, 'rgba(235, 116, 66, 0)');
        ctx.fillStyle = glow;
        ctx.beginPath();
        ctx.arc(p.x, p.y, gR, 0, Math.PI * 2);
        ctx.fill();
      }

      // Exact Looma terracotta palette (#E0744C / #D95E35 / #F17A3E top lift)
      let crCol: number = p.depth < 0.48
        ? this.mixNum(236, 224, p.depth / 0.48)
        : this.mixNum(224, 217, (p.depth - 0.48) / 0.52);
      let cgCol: number = p.depth < 0.48
        ? this.mixNum(160, 116, p.depth / 0.48)
        : this.mixNum(116, 94, (p.depth - 0.48) / 0.52);
      let cbCol: number = p.depth < 0.48
        ? this.mixNum(126, 76, p.depth / 0.48)
        : this.mixNum(76, 53, (p.depth - 0.48) / 0.52);

      if (p.isTop) {
        crCol = this.mixNum(crCol, 241, 0.30);
        cgCol = this.mixNum(cgCol, 122, 0.30);
        cbCol = this.mixNum(cbCol, 63, 0.30);
      }

      const hiR: number = Math.min(255, Math.round(crCol + 26 + p.sheenBoost * 34));
      const hiG: number = Math.min(255, Math.round(cgCol + 28 + p.sheenBoost * 46));
      const hiB: number = Math.min(255, Math.round(cbCol + 18 + p.sheenBoost * 44));
      const midR: number = Math.round(crCol);
      const midG: number = Math.round(cgCol);
      const midB: number = Math.round(cbCol);

      const dotGrad: CanvasGradient = ctx.createRadialGradient(
        p.x - radius * 0.30,
        p.y - radius * 0.32,
        radius * 0.08,
        p.x,
        p.y,
        radius * 1.05
      );
      dotGrad.addColorStop(0.0, `rgba(${hiR}, ${hiG}, ${hiB}, ${alpha.toFixed(3)})`);
      dotGrad.addColorStop(0.68, `rgba(${midR}, ${midG}, ${midB}, ${alpha.toFixed(3)})`);
      dotGrad.addColorStop(1.0, `rgba(${Math.max(0, midR - 14)}, ${Math.max(0, midG - 14)}, ${Math.max(0, midB - 10)}, ${alpha.toFixed(3)})`);

      ctx.beginPath();
      ctx.arc(p.x, p.y, radius, 0, Math.PI * 2);
      ctx.fillStyle = dotGrad;
      ctx.fill();
    }
  }

  private startSplashCanvasLoop(): void {
    this.stopSplashCanvasLoop();
    if (this.splashStartMs === 0) {
      this.splashStartMs = Date.now();
    }
    this.drawSplashCubeFrame(Date.now() - this.splashStartMs);
    this.splashFrameTimer = setInterval(() => {
      if (!this.showSplash) {
        this.stopSplashCanvasLoop();
        return;
      }
      this.drawSplashCubeFrame(Date.now() - this.splashStartMs);
    }, 16);
  }

  private tryDismissSplash(): void {
    if (this.splashDismissed || !this.splashMinDone || !this.splashPageReady) {
      return;
    }
    this.splashDismissed = true;
    try {
      this.getUIContext().animateTo({
        duration: 420,
        curve: Curve.FastOutSlowIn,
        onFinish: () => {
          this.stopSplashCanvasLoop();
          this.showSplash = false;
        }
      }, () => {
        this.splashOpacity = 0;
        this.splashScale = 1.055;
      });
    } catch {
      this.stopSplashCanvasLoop();
      this.showSplash = false;
    }
  }

  private revealSplashLetter(index: number): void {
    try {
      this.getUIContext().animateTo({
        duration: 480,
        curve: Curve.Friction
      }, () => {
        if (index === 0) { this.chOp0 = 1; this.chY0 = 0; }
        else if (index === 1) { this.chOp1 = 1; this.chY1 = 0; }
        else if (index === 2) { this.chOp2 = 1; this.chY2 = 0; }
        else if (index === 3) { this.chOp3 = 1; this.chY3 = 0; }
        else if (index === 4) { this.chOp4 = 1; this.chY4 = 0; }
        else if (index === 5) { this.chOp5 = 1; this.chY5 = 0; }
      });
    } catch {
      this.chOp0 = 1; this.chOp1 = 1; this.chOp2 = 1; this.chOp3 = 1; this.chOp4 = 1; this.chOp5 = 1;
      this.chY0 = 0; this.chY1 = 0; this.chY2 = 0; this.chY3 = 0; this.chY4 = 0; this.chY5 = 0;
    }
  }

  private startLaunchSplashAnimation(): void {
    this.splashStartMs = Date.now();
    try {
      this.getUIContext().animateTo({
        duration: 560,
        curve: Curve.EaseOut
      }, () => {
        this.splashCanvasOpacity = 1;
        this.splashCanvasScale = 1;
      });
    } catch {
      this.splashCanvasOpacity = 1;
      this.splashCanvasScale = 1;
    }

    // Per-letter staggered editorial reveal for "C a n t o r"
    for (let i = 0; i < 6; i++) {
      const idx: number = i;
      setTimeout(() => {
        this.revealSplashLetter(idx);
      }, 305 + idx * 54);
    }

    // Expanding terracotta accent hairline + tracked subtitle
    setTimeout(() => {
      try {
        this.getUIContext().animateTo({
          duration: 460,
          curve: Curve.Friction
        }, () => {
          this.brandRuleWidth = 42;
          this.brandRuleOpacity = 0.88;
        });
      } catch {
        this.brandRuleWidth = 42;
        this.brandRuleOpacity = 0.88;
      }
    }, 520);

    setTimeout(() => {
      try {
        this.getUIContext().animateTo({
          duration: 440,
          curve: Curve.EaseOut
        }, () => {
          this.subBrandOpacity = 1;
          this.subBrandOffsetY = 0;
        });
      } catch {
        this.subBrandOpacity = 1;
        this.subBrandOffsetY = 0;
      }
    }, 620);

    setTimeout(() => {
      this.splashMinDone = true;
      if (this.activeProfile === null) {
        this.splashPageReady = true;
      }
      this.tryDismissSplash();
    }, 1260);

    setTimeout(() => {
      this.splashMinDone = true;
      this.splashPageReady = true;
      this.tryDismissSplash();
    }, 2600);
  }

  aboutToDisappear(): void {
    this.onPageHide();
    this.stopSplashCanvasLoop();
  }

  onPageShow(): void {
    this.linePageVisible = true;
    this.scheduleLineCheck(0);
  }

  onPageHide(): void {
    this.linePageVisible = false;
    this.lineCheckEpoch++;
    clearTimeout(this.lineCheckTimer);
  }

  private scheduleLineCheck(delay: number): void {
    clearTimeout(this.lineCheckTimer);
    const epoch = ++this.lineCheckEpoch;
    if (this.linePageVisible && this.activeProfile !== null) {
      this.lineCheckTimer = setTimeout(() => {
        this.checkActiveLine(epoch);
      }, delay);
    }
  }

  private async checkActiveLine(epoch: number): Promise<void> {
    const profile = this.activeProfile;
    if (profile === null || epoch !== this.lineCheckEpoch) {
      return;
    }
    const knownLineId = this.store.getLineId(profile.id);
    const current = await probeLine(profile);
    if (epoch !== this.lineCheckEpoch) {
      return;
    }
    if (current !== null && (!knownLineId || current.lineId === knownLineId || !current.lineId)) {
      this.lineLatencyMs = current.latencyMs;
      this.lineFailures = 0;
      if (current.lineId) {
        this.store.rememberLineId(profile.id, current.lineId);
      }
      if (this.lineNavigationFailed && !this.lineRecoveryAttempted && !this.isLoading) {
        this.reloadCurrent();
        this.lineRecoveryAttempted = true;
        return;
      }
    } else {
      this.lineLatencyMs = -1;
      this.lineFailures++;
      this.lineRecoveryAttempted = false;
      if (this.lineFailures >= 2 && knownLineId) {
        const alternate = await findHealthyAlternate(this.profiles, profile, knownLineId);
        if (epoch !== this.lineCheckEpoch) {
          return;
        }
        if (alternate !== null) {
          this.store.rememberLineId(alternate.profile.id, knownLineId);
          this.store.setActiveProfile(alternate.profile.id);
          this.connectToProfile(alternate.profile, false);
          this.lineLatencyMs = alternate.latencyMs;
          this.showTip('已切换至' + lineKind(alternate.profile) + ' · ' + alternate.latencyMs.toString() + ' ms');
          return;
        }
      }
    }
    this.scheduleLineCheck(this.lineFailures === 1 ? 4000 : 15000);
  }

  aboutToAppear(): void {
    const context = this.getAbilityContext();
    this.store.init(context);
    this.profiles = this.store.loadProfiles();
    if (this.pendingPairUrl.trim().length > 0) {
      const incoming = this.pendingPairUrl.trim();
      this.pendingPairUrl = '';
      this.handleNewEndpoint(incoming);
      return;
    }
    const savedActiveId = this.store.getActiveProfileId();
    if (this.profiles.length > 0) {
      let chosen: ConnectionProfile = this.profiles[0];
      for (let i = 0; i < this.profiles.length; i++) {
        if (this.profiles[i].id === savedActiveId) {
          chosen = this.profiles[i];
          break;
        }
      }
      this.activeProfile = chosen;
      this.triedAutoReauthProfileId = '';
      this.pendingLoadUrl = chosen.pairUrl.indexOf('/connect/') >= 0
        ? chosen.pairUrl
        : (chosen.origin + '/m');
      this.initialWebUrl = 'about:blank';
      this.currentPageUrl = this.pendingLoadUrl;
    }
  }

  onBackPress(): boolean {
    if (this.showManagerSheet) {
      this.showManagerSheet = false;
      return true;
    }
    if (this.activeProfile !== null && this.webAttached) {
      try {
        if (this.webController.accessBackward()) {
          this.webController.backward();
          return true;
        }
      } catch {
        // Ignore controller errors when navigating back.
      }
    }
    const now = Date.now();
    if (now - this.lastBackPressAt < 2000) {
      return false;
    }
    this.lastBackPressAt = now;
    this.showTip('再按一次返回键退出');
    return true;
  }

  private kindBadgeColor(kind: string): string {
    if (kind === 'lan') {
      return '#52B788';
    }
    if (kind === 'tunnel') {
      return '#E08B6C';
    }
    return '#A19D94';
  }

  private loadIntoWeb(targetUrl: string): void {
    const headers: Array<webview.WebHeader> = [
      { headerKey: 'X-Pinggy-No-Screen', headerValue: '1' },
      { headerKey: 'X-Pinggy-No-Screen-Cookie', headerValue: 'true' }
    ];
    try {
      this.webController.loadUrl(targetUrl, headers);
    } catch (error) {
      const err = error as BusinessError;
      hilog.error(WEB_LOG_DOMAIN, WEB_LOG_TAG, 'loadUrl failed: %{public}d', err.code);
      this.loadErrorMessage = '页面跳转失败 (' + err.code.toString() + ')';
    }
  }

  private connectToProfile(profile: ConnectionProfile, usePairUrl: boolean): void {
    const hasConnectToken = profile.pairUrl.indexOf('/connect/') >= 0;
    const targetUrl = (usePairUrl || hasConnectToken) ? profile.pairUrl : (profile.origin + '/m');
    this.activeProfile = profile;
    this.lineFailures = 0;
    this.lineLatencyMs = -1;
    this.lineNavigationFailed = false;
    this.lineRecoveryAttempted = false;
    this.scheduleLineCheck(0);
    this.triedAutoReauthProfileId = '';
    this.loadErrorMessage = '';
    this.showManagerSheet = false;
    this.currentPageUrl = targetUrl;

    if (!this.initialWebUrl) {
      this.pendingLoadUrl = targetUrl;
      this.initialWebUrl = 'about:blank';
    } else if (this.webAttached && this.pendingLoadUrl.length === 0) {
      this.loadIntoWeb(targetUrl);
    } else {
      this.pendingLoadUrl = targetUrl;
    }
  }

  private handleNewEndpoint(rawValue: string): void {
    const saved = this.store.upsertFromInput(rawValue);
    if (saved === null) {
      this.showTip('无效的链接，请扫描或粘贴配对二维码');
      return;
    }
    this.profiles = this.store.loadProfiles();
    this.manualUrlInput = '';
    this.showTip('已连接：' + saved.label);
    this.store.rememberLineId(saved.id, '');
    this.connectToProfile(saved, true);
  }

  private startQrScan(): void {
    const options: scanBarcode.ScanOptions = {
      scanTypes: [scanCore.ScanType.ALL],
      enableMultiMode: false,
      enableAlbum: true
    };
    const context = this.getAbilityContext();
    scanBarcode.startScanForResult(context, options)
      .then((result: scanBarcode.ScanResult) => {
        const scanned = (result.originalValue || '').trim();
        if (!scanned) {
          this.showTip('未识别到二维码内容');
          return;
        }
        this.handleNewEndpoint(scanned);
      })
      .catch((error: BusinessError) => {
        if (error.code !== 1000500002) {
          this.showTip('扫码未完成：' + error.message);
        }
      });
  }

  private reloadCurrent(): void {
    if (this.activeProfile === null) {
      return;
    }
    this.loadErrorMessage = '';
    if (this.webAttached) {
      try {
        this.webController.refresh();
      } catch {
        this.connectToProfile(this.activeProfile, false);
      }
    }
  }

  private sanitizeFileName(rawName: string): string {
    const cleaned = rawName.trim().replace(/[<>:"/\\|?*]/g, '_');
    if (cleaned.length === 0) {
      return 'download_' + Date.now().toString();
    }
    return cleaned.length > 64 ? cleaned.slice(cleaned.length - 64) : cleaned;
  }

  private startMediaDownload(url: string, fileName: string): void {
    const cleanUrl = url.trim();
    if (cleanUrl.length === 0 || !this.webAttached) {
      return;
    }
    this.pendingDownloadName = this.sanitizeFileName(fileName);
    try {
      this.webController.startDownload(cleanUrl);
    } catch (error) {
      const err = error as BusinessError;
      hilog.error(WEB_LOG_DOMAIN, WEB_LOG_TAG, 'startDownload failed: %{public}s', err.message);
      this.showTip('启动下载失败：' + err.message);
    }
  }

  private copySandboxFileToUri(srcPath: string, dstUri: string): boolean {
    let srcFile: fileIo.File | null = null;
    let dstFile: fileIo.File | null = null;
    try {
      srcFile = fileIo.openSync(srcPath, fileIo.OpenMode.READ_ONLY);
      dstFile = fileIo.openSync(dstUri, fileIo.OpenMode.WRITE_ONLY | fileIo.OpenMode.TRUNC);
      fileIo.copyFileSync(srcFile.fd, dstFile.fd);
      return true;
    } catch (error) {
      const err = error as BusinessError;
      hilog.error(WEB_LOG_DOMAIN, WEB_LOG_TAG, 'copySandboxFileToUri failed: %{public}s', err.message);
      return false;
    } finally {
      if (srcFile !== null) {
        try { fileIo.closeSync(srcFile); } catch {}
      }
      if (dstFile !== null) {
        try { fileIo.closeSync(dstFile); } catch {}
      }
      try { fileIo.unlinkSync(srcPath); } catch {}
    }
  }

  private setupDownloadDelegate(): void {
    this.downloadDelegate.onBeforeDownload((item: webview.WebDownloadItem) => {
      const rawSuggested = (item.getSuggestedFileName() || '').trim();
      const pending = this.pendingDownloadName.trim();
      const suggestedLooksGeneric = rawSuggested.length === 0
        || rawSuggested.toLowerCase() === 'file'
        || rawSuggested.toLowerCase() === 'download'
        || (!rawSuggested.includes('.') && pending.includes('.'));
      const chosenName = this.sanitizeFileName(
        (pending.length > 0 && (suggestedLooksGeneric || pending.includes('.')))
          ? pending
          : (rawSuggested.length > 0 ? rawSuggested : pending)
      );
      this.pendingDownloadName = '';
      const context = this.getAbilityContext();
      const savePicker = new picker.DocumentViewPicker(context);
      const saveOpts = new picker.DocumentSaveOptions();
      saveOpts.newFileNames = [chosenName];
      savePicker.save(saveOpts)
        .then((uris: Array<string>) => {
          if (!uris || uris.length === 0) {
            item.cancel();
            return;
          }
          const targetUri = uris[0];
          const dotIdx = chosenName.lastIndexOf('.');
          const ext = dotIdx >= 0 && chosenName.length - dotIdx <= 10 ? chosenName.slice(dotIdx) : '';
          const cachePath = context.cacheDir + '/ar_dl_' + Date.now().toString() + ext;
          this.downloadSaveTargets.set(cachePath, targetUri);
          item.start(cachePath);
          this.showTip('正在下载：' + chosenName);
        })
        .catch((error: BusinessError) => {
          hilog.error(WEB_LOG_DOMAIN, WEB_LOG_TAG, 'DocumentViewPicker save failed: %{public}s', error.message);
          item.cancel();
        });
    });

    this.downloadDelegate.onDownloadUpdated((_item: webview.WebDownloadItem) => {
      // Progress updates silently while saving to sandbox cache.
    });

    this.downloadDelegate.onDownloadFinish((item: webview.WebDownloadItem) => {
      const fullPath = item.getFullPath();
      const targetUri = this.downloadSaveTargets.get(fullPath);
      this.downloadSaveTargets.delete(fullPath);
      if (targetUri && targetUri.length > 0) {
        const ok = this.copySandboxFileToUri(fullPath, targetUri);
        this.showTip(ok ? '已保存到手机文件' : '保存文件失败');
      } else {
        this.showTip('下载完成');
      }
    });

    this.downloadDelegate.onDownloadFailed((item: webview.WebDownloadItem) => {
      const fullPath = item.getFullPath();
      if (fullPath) {
        this.downloadSaveTargets.delete(fullPath);
      }
      this.showTip('下载失败，请检查网络连接');
    });

    try {
      this.webController.setDownloadDelegate(this.downloadDelegate);
    } catch (error) {
      const err = error as BusinessError;
      hilog.error(WEB_LOG_DOMAIN, WEB_LOG_TAG, 'setDownloadDelegate failed: %{public}s', err.message);
    }
  }

  private formatHttpErrorMessage(statusCode: number): string {
    if (statusCode === 401 || statusCode === 403) {
      return `连接鉴权已失效或缺少配对令牌 (HTTP ${statusCode})，请重新扫码配对或切换线路`;
    }
    if (statusCode === 530) {
      return '公网隧道已离线 (Cloudflare 1033 / HTTP 530)，请切换备用线路或重新扫码';
    }
    if (statusCode === 502 || statusCode === 503 || statusCode === 504) {
      return `电脑端服务暂时不可达 (HTTP ${statusCode})，请稍后重试或切换线路`;
    }
    return `服务端响应异常 (HTTP ${statusCode})，请重试连接或重新扫码`;
  }

  private isDeadTunnelTitle(rawTitle: string): boolean {
    const t = rawTitle.trim().toLowerCase();
    if (!t) {
      return false;
    }
    return t.includes('error 1033')
      || t.includes('cloudflare tunnel error')
      || t.includes('502 bad gateway')
      || t.includes('503 service')
      || t.includes('504 gateway')
      || t.includes('tunnel not found');
  }

  private handleTopSafeAreaTap(): void {
    const now = Date.now();
    if (now - this.lastTopSafeTapAt <= 480) {
      this.lastTopSafeTapAt = 0;
      this.showManagerSheet = true;
      return;
    }
    this.lastTopSafeTapAt = now;
  }

  private findAlternateProfile(): ConnectionProfile | null {
    if (this.activeProfile === null) {
      return null;
    }
    for (let i = 0; i < this.profiles.length; i++) {
      if (this.profiles[i].id !== this.activeProfile.id) {
        return this.profiles[i];
      }
    }
    return null;
  }

  build() {
    Stack({ alignContent: Alignment.Center }) {
      Column() {
        if (this.activeProfile === null) {
          this.WelcomeView()
        } else {
          if (this.isLoading && this.loadProgress > 0 && this.loadProgress < 100) {
            Progress({ value: this.loadProgress, total: 100, type: ProgressType.Linear })
              .width('100%')
              .height(2)
              .color('#E08B6C')
              .backgroundColor(this.isDarkTheme ? '#141413' : '#FAF9F5')
          }
          Stack() {
            Web({ src: this.initialWebUrl, controller: this.webController })
              .width('100%')
              .height('100%')
              .backgroundColor(this.isDarkTheme ? '#141413' : '#FAF9F5')
              .javaScriptAccess(true)
              .domStorageAccess(true)
              .databaseAccess(true)
              .fileAccess(true)
              .imageAccess(true)
              .onlineImageAccess(true)
              .mixedMode(MixedMode.All)
              .zoomAccess(false)
              .javaScriptProxy({
                object: this.nativeBridge,
                name: 'HarmonyBridge',
                methodList: [
                  'openScanner',
                  'openLineManager',
                  'reloadPage',
                  'getActiveLabel',
                  'syncTheme',
                  'downloadFile',
                  'requestNotificationPermission',
                  'getNotificationPermission',
                  'showNotification',
                  'consumePendingShare',
                  'readSharedFileChunk',
                  'releaseSharedFiles'
                ],
                controller: this.webController
              })
              .onControllerAttached(() => {
                this.webAttached = true;
                try {
                  this.webController.setCustomUserAgent('Looma/1.0 (AgentRemote; HarmonyOS; Mobile)');
                } catch {
                  // Ignore custom UA errors on older ArkWeb builds.
                }
                this.setupDownloadDelegate();
              })
              .onProgressChange((event) => {
                if (event) {
                  this.loadProgress = event.newProgress;
                  this.isLoading = event.newProgress < 100;
                }
              })
              .onPageBegin((event) => {
                this.isLoading = true;
                this.loadErrorMessage = '';
                if (event && event.url) {
                  this.currentPageUrl = event.url;
                }
              })
              .onPageEnd((event) => {
                this.isLoading = false;
                if (event && event.url) {
                  this.currentPageUrl = event.url;
                  if (event.url === 'about:blank' && this.pendingLoadUrl.length > 0) {
                    const nextUrl = this.pendingLoadUrl;
                    this.pendingLoadUrl = '';
                    this.loadIntoWeb(nextUrl);
                    return;
                  }
                  if (event.url !== 'about:blank') {
                    this.splashPageReady = true;
                    this.tryDismissSplash();
                    this.deliverPendingThreadToWeb();
                    this.notifyWebPendingShare();
                  }
                }
                try {
                  webview.WebCookieManager.saveCookieAsync().catch(() => {});
                } catch {
                  // Ignore cookie flush warnings on unsupported URLs.
                }
              })
              .onTitleReceive((event) => {
                if (event && event.title && this.isDeadTunnelTitle(event.title)) {
                  this.isLoading = false;
                  this.lineNavigationFailed = true;
                  this.loadErrorMessage = '公网隧道或服务端已断开，请稍后重试或切换线路';
                  this.splashPageReady = true;
                  this.tryDismissSplash();
                }
              })
              .onErrorReceive((event) => {
                if (event && event.request.isMainFrame()) {
                  const errCode = event.error.getErrorCode();
                  if (errCode === -3) {
                    return;
                  }
                  this.isLoading = false;
                  this.lineNavigationFailed = true;
                  hilog.error(WEB_LOG_DOMAIN, WEB_LOG_TAG, 'onErrorReceive code=%{public}d', errCode);
                  this.loadErrorMessage = '暂时无法连接电脑 (' + errCode.toString() + ')';
                  this.splashPageReady = true;
                  this.tryDismissSplash();
                }
              })
              .onHttpErrorReceive((event) => {
                if (event && event.request.isMainFrame()) {
                  const statusCode = event.response.getResponseCode();
                  const reqUrl = event.request.getRequestUrl();
                  hilog.warn(WEB_LOG_DOMAIN, WEB_LOG_TAG, 'onHttpErrorReceive status=%{public}d', statusCode);
                  if (statusCode === 401 || statusCode === 403) {
                    if (
                      this.activeProfile !== null
                      && this.activeProfile.pairUrl.indexOf('/connect/') >= 0
                      && reqUrl.indexOf('/connect/') < 0
                      && this.triedAutoReauthProfileId !== this.activeProfile.id
                    ) {
                      this.triedAutoReauthProfileId = this.activeProfile.id;
                      this.loadIntoWeb(this.activeProfile.pairUrl);
                      return;
                    }
                    this.isLoading = false;
                    this.loadErrorMessage = this.formatHttpErrorMessage(statusCode);
                    this.splashPageReady = true;
                    this.tryDismissSplash();
                    return;
                  }
                  if (statusCode >= 500) {
                    this.lineNavigationFailed = true;
                    this.isLoading = false;
                    this.loadErrorMessage = this.formatHttpErrorMessage(statusCode);
                    this.splashPageReady = true;
                    this.tryDismissSplash();
                  }
                }
              })
              .onShowFileSelector((event) => {
                if (!event) {
                  return false;
                }
                const context = this.getAbilityContext();
                const docPicker = new picker.DocumentViewPicker(context);
                const opts = new picker.DocumentSelectOptions();
                opts.maxSelectNumber = 10;
                docPicker.select(opts)
                  .then((uris: Array<string>) => {
                    event.result.handleFileList(uris);
                  })
                  .catch(() => {
                    event.result.handleFileList([]);
                  });
                return true;
              })

            if (this.loadErrorMessage.length > 0) {
              this.OfflineOverlay()
            }
          }
          .width('100%')
          .layoutWeight(1)
        }
      }
      .width('100%')
      .height('100%')
      .backgroundColor(this.isDarkTheme ? '#141413' : '#FAF9F5')
      .padding({
        top: this.topRectHeight,
        bottom: this.bottomRectHeight
      })

      if (!this.showSplash && !this.showManagerSheet && this.topRectHeight > 0) {
        Row()
          .width('100%')
          .height(this.topRectHeight)
          .position({ x: 0, y: 0 })
          .backgroundColor('#00000000')
          .onClick(() => {
            this.handleTopSafeAreaTap();
          })
      }

      if (this.showManagerSheet) {
        this.ConnectionManagerModal()
      }

      if (this.showSplash) {
        this.LoomaSplashOverlay()
      }
    }
    .width('100%')
    .height('100%')
    .backgroundColor(this.isDarkTheme ? '#141413' : '#FAF9F5')
  }

  @Builder
  LoomaSplashOverlay() {
    Column() {
      Blank().layoutWeight(1)

      Column({ space: 18 }) {
        Canvas(this.splashCanvasCtx)
          .width(236)
          .height(236)
          .opacity(this.splashCanvasOpacity)
          .scale({ x: this.splashCanvasScale, y: this.splashCanvasScale })
          .onReady(() => {
            this.startSplashCanvasLoop();
          })

        Column({ space: 12 }) {
          Row({ space: 6 }) {
            Text('C')
              .fontSize(31)
              .fontWeight(FontWeight.Medium)
              .fontColor('#1F1E1C')
              .opacity(this.chOp0)
              .translate({ y: this.chY0 })
            Text('a')
              .fontSize(31)
              .fontWeight(FontWeight.Medium)
              .fontColor('#1F1E1C')
              .opacity(this.chOp1)
              .translate({ y: this.chY1 })
            Text('n')
              .fontSize(31)
              .fontWeight(FontWeight.Medium)
              .fontColor('#1F1E1C')
              .opacity(this.chOp2)
              .translate({ y: this.chY2 })
            Text('t')
              .fontSize(31)
              .fontWeight(FontWeight.Medium)
              .fontColor('#1F1E1C')
              .opacity(this.chOp3)
              .translate({ y: this.chY3 })
            Text('o')
              .fontSize(31)
              .fontWeight(FontWeight.Medium)
              .fontColor('#1F1E1C')
              .opacity(this.chOp4)
              .translate({ y: this.chY4 })
            Text('r')
              .fontSize(31)
              .fontWeight(FontWeight.Medium)
              .fontColor('#D96843')
              .opacity(this.chOp5)
              .translate({ y: this.chY5 })
          }
          .justifyContent(FlexAlign.Center)

          Row()
            .width(this.brandRuleWidth)
            .height(2)
            .borderRadius(1)
            .opacity(this.brandRuleOpacity)
            .linearGradient({
              angle: 90,
              colors: [['#00D97757', 0.0], ['#D97757', 0.5], ['#00F17A3E', 1.0]]
            })

          Text('CODEX · ANTIGRAVITY · DEEPSEEK')
            .fontSize(9.5)
            .fontWeight(FontWeight.Regular)
            .fontColor('#8C857B')
            .letterSpacing(2.4)
            .opacity(this.subBrandOpacity)
            .translate({ y: this.subBrandOffsetY })
        }
        .alignItems(HorizontalAlign.Center)
      }
      .alignItems(HorizontalAlign.Center)

      Blank().layoutWeight(1.18)
    }
    .width('100%')
    .height('100%')
    .linearGradient({
      angle: 162,
      colors: [['#FEFDFB', 0.0], ['#FAF6F0', 0.56], ['#F1EAE0', 1.0]]
    })
    .opacity(this.splashOpacity)
    .scale({ x: this.splashScale, y: this.splashScale })
    .onAppear(() => {
      this.startLaunchSplashAnimation();
    })
  }

  @Builder
  WelcomeView() {
    Column({ space: 22 }) {
      Blank().layoutWeight(1)

      Column({ space: 8 }) {
        Text('Cantor')
          .fontSize(28)
          .fontWeight(FontWeight.Medium)
          .fontColor('#ECEAE4')
        Text('Codex · Antigravity · DeepSeek 任务跟进')
          .fontSize(14)
          .fontColor('#A19D94')
      }

      Column({ space: 12 }) {
        Button('扫码配对电脑')
          .width('100%')
          .height(50)
          .fontSize(16)
          .fontWeight(FontWeight.Medium)
          .fontColor('#141413')
          .backgroundColor('#E08B6C')
          .borderRadius(14)
          .onClick(() => {
            this.startQrScan();
          })

        Text('在电脑端运行 start-remote.bat 后扫码即可连接')
          .fontSize(13)
          .fontColor('#76726A')
          .textAlign(TextAlign.Center)
      }
      .width('100%')

      Column({ space: 10 }) {
        TextInput({ placeholder: '或粘贴配对链接', text: this.manualUrlInput })
          .width('100%')
          .height(44)
          .fontSize(14)
          .fontColor('#ECEAE4')
          .placeholderColor('#76726A')
          .backgroundColor('#1D1C1A')
          .borderRadius(12)
          .onChange((val: string) => {
            this.manualUrlInput = val;
          })

        if (this.manualUrlInput.trim().length > 0) {
          Button('连接')
            .width('100%')
            .height(42)
            .fontSize(14)
            .fontColor('#ECEAE4')
            .backgroundColor('#2A2825')
            .borderRadius(12)
            .onClick(() => {
              this.handleNewEndpoint(this.manualUrlInput);
            })
        }
      }
      .width('100%')

      Blank().layoutWeight(1.2)
    }
    .width('100%')
    .height('100%')
    .padding({ left: 24, right: 24 })
  }

  @Builder
  OfflineOverlay() {
    Stack({ alignContent: Alignment.Center }) {
      Column({ space: 14 }) {
        Text('连接中断')
          .fontSize(18)
          .fontWeight(FontWeight.Medium)
          .fontColor('#ECEAE4')

        Text(this.loadErrorMessage)
          .fontSize(13)
          .fontColor('#EF6F6C')
          .textAlign(TextAlign.Center)

        Button('重试连接')
          .width('100%')
          .height(44)
          .fontSize(15)
          .fontColor('#141413')
          .backgroundColor('#E08B6C')
          .borderRadius(12)
          .onClick(() => {
            if (this.activeProfile !== null) {
              this.connectToProfile(this.activeProfile, false);
            }
          })

        if (this.findAlternateProfile() !== null) {
          Button('切换备用线路')
            .width('100%')
            .height(42)
            .fontSize(14)
            .fontColor('#ECEAE4')
            .backgroundColor('#2A2825')
            .borderRadius(12)
            .onClick(() => {
              const alt = this.findAlternateProfile();
              if (alt !== null) {
                this.store.setActiveProfile(alt.id);
                this.connectToProfile(alt, false);
              }
            })
        }

        Button('重新扫码')
          .width('100%')
          .height(42)
          .fontSize(14)
          .fontColor('#ECEAE4')
          .backgroundColor('#262421')
          .borderRadius(12)
          .onClick(() => {
            this.startQrScan();
          })

        Button('管理 / 粘贴线路')
          .width('100%')
          .height(40)
          .fontSize(13)
          .fontColor('#A19D94')
          .backgroundColor('#141413')
          .borderRadius(12)
          .onClick(() => {
            this.showManagerSheet = true;
          })

        Text('任何页面下双击顶部状态栏也可随时呼出线路管理')
          .fontSize(11)
          .fontColor('#76726A')
          .textAlign(TextAlign.Center)
      }
      .width('84%')
      .padding(22)
      .backgroundColor('#1D1C1A')
      .borderRadius(18)
      .border({ width: 1, color: '#2C2A27' })
    }
    .width('100%')
    .height('100%')
    .backgroundColor(this.isDarkTheme ? '#EB141413' : '#EBFAF9F5')
  }

  @Builder
  ConnectionManagerModal() {
    Stack({ alignContent: Alignment.Bottom }) {
      Column()
        .width('100%')
        .height('100%')
        .backgroundColor('#88000000')
        .onClick(() => {
          this.showManagerSheet = false;
        })

      Column({ space: 14 }) {
        Row() {
          Text('连接线路')
            .fontSize(17)
            .fontWeight(FontWeight.Medium)
            .fontColor('#ECEAE4')
          Blank()
          Button('关闭')
            .height(30)
            .fontSize(13)
            .fontColor('#A19D94')
            .backgroundColor('#2A2825')
            .borderRadius(8)
            .onClick(() => {
              this.showManagerSheet = false;
            })
        }
        .width('100%')

        Button('扫码配对新线路')
          .width('100%')
          .height(44)
          .fontSize(15)
          .fontColor('#141413')
          .backgroundColor('#E08B6C')
          .borderRadius(12)
          .onClick(() => {
            this.showManagerSheet = false;
            this.startQrScan();
          })

        Row({ space: 8 }) {
          TextInput({ placeholder: '或粘贴配对链接', text: this.manualUrlInput })
            .layoutWeight(1)
            .height(42)
            .fontSize(13)
            .fontColor('#ECEAE4')
            .placeholderColor('#76726A')
            .backgroundColor('#141413')
            .borderRadius(10)
            .onChange((val: string) => {
              this.manualUrlInput = val;
            })

          Button('连接')
            .height(42)
            .fontSize(13)
            .fontColor('#ECEAE4')
            .backgroundColor('#2A2825')
            .borderRadius(10)
            .onClick(() => {
              this.handleNewEndpoint(this.manualUrlInput);
            })
        }
        .width('100%')

        if (this.profiles.length > 0) {
          Scroll() {
            Column({ space: 8 }) {
              ForEach(this.profiles, (item: ConnectionProfile) => {
                Row({ space: 8 }) {
                  Column({ space: 4 }) {
                    Row({ space: 6 }) {
                      Text(lineKind(item))
                        .fontSize(10)
                        .fontColor('#141413')
                        .backgroundColor(this.kindBadgeColor(item.kind))
                        .borderRadius(4)
                        .padding({ left: 5, right: 5, top: 1, bottom: 1 })
                      Text(item.label)
                        .fontSize(14)
                        .fontWeight(FontWeight.Medium)
                        .fontColor('#ECEAE4')
                        .maxLines(1)
                        .textOverflow({ overflow: TextOverflow.Ellipsis })
                    }
                    Text(item.origin + (this.activeProfile?.id === item.id && this.lineLatencyMs >= 0
                      ? ' · ' + this.lineLatencyMs.toString() + ' ms' : ''))
                      .fontSize(11)
                      .fontColor('#76726A')
                      .maxLines(1)
                      .textOverflow({ overflow: TextOverflow.Ellipsis })
                  }
                  .alignItems(HorizontalAlign.Start)
                  .layoutWeight(1)
                  .onClick(() => {
                    this.store.setActiveProfile(item.id);
                    this.connectToProfile(item, false);
                  })

                  if (this.activeProfile?.id === item.id) {
                    Text('当前')
                      .fontSize(11)
                      .fontColor('#E08B6C')
                      .padding({ left: 4, right: 4 })
                  }

                  Button('删除')
                    .height(28)
                    .fontSize(11)
                    .fontColor('#EF6F6C')
                    .backgroundColor('#2B1D1C')
                    .borderRadius(6)
                    .padding({ left: 8, right: 8 })
                    .onClick(() => {
                      const nextList = this.store.removeProfile(item.id);
                      this.profiles = nextList;
                      if (this.activeProfile?.id === item.id) {
                        this.activeProfile = nextList.length > 0 ? nextList[0] : null;
                        if (this.activeProfile !== null) {
                          this.connectToProfile(this.activeProfile, false);
                        } else {
                          this.initialWebUrl = '';
                          this.webAttached = false;
                        }
                      }
                    })
                }
                .width('100%')
                .padding(12)
                .backgroundColor(this.activeProfile?.id === item.id ? '#262420' : '#141413')
                .borderRadius(12)
                .border({
                  width: 1,
                  color: this.activeProfile?.id === item.id ? '#E08B6C' : '#2C2A27'
                })
              }, (item: ConnectionProfile) => item.id)
            }
          }
          .constraintSize({ maxHeight: 220 })
        }
      }
      .width('100%')
      .padding({
        left: 18,
        right: 18,
        top: 18,
        bottom: this.bottomRectHeight + 18
      })
      .backgroundColor('#1D1C1A')
      .borderRadius({ topLeft: 20, topRight: 20 })
      .border({ width: { top: 1 }, color: '#2C2A27' })
    }
    .width('100%')
    .height('100%')
  }
}
