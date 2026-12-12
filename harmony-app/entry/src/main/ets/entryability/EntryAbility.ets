import { AbilityConstant, UIAbility, Want } from '@kit.AbilityKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { window } from '@kit.ArkUI';
import { BusinessError } from '@kit.BasicServicesKit';
import { fileIo, fileUri } from '@kit.CoreFileKit';
import { systemShare } from '@kit.ShareKit';

const LOG_DOMAIN = 0x0000;
const LOG_TAG = 'AgentRemoteAbility';
const MAX_SHARED_FILES = 10;
const MAX_SHARED_FILE_BYTES = 40 * 1024 * 1024;
const SHARE_COPY_CHUNK = 256 * 1024;

interface StagedSharedFile {
  token: string;
  name: string;
  mime: string;
  size: number;
}

interface StagedSharePayload {
  title: string;
  text: string;
  files: StagedSharedFile[];
}

export default class EntryAbility extends UIAbility {
  onCreate(want: Want, launchParam: AbilityConstant.LaunchParam): void {
    hilog.info(LOG_DOMAIN, LOG_TAG, 'EntryAbility onCreate');
    this.handleIncomingWant(want);
  }

  onNewWant(want: Want, launchParam: AbilityConstant.LaunchParam): void {
    hilog.info(LOG_DOMAIN, LOG_TAG, 'EntryAbility onNewWant');
    this.handleIncomingWant(want);
  }

  private handleIncomingWant(want: Want): void {
    if (want && want.parameters && typeof want.parameters['pairUrl'] === 'string') {
      const incoming = (want.parameters['pairUrl'] as string).trim();
      if (incoming.length > 0) {
        hilog.info(LOG_DOMAIN, LOG_TAG, 'Received incoming pairUrl via Want');
        AppStorage.setOrCreate<string>('pendingPairUrl', incoming);
      }
    }
    if (want && want.parameters && typeof want.parameters['openThreadId'] === 'string') {
      const threadId = (want.parameters['openThreadId'] as string).trim();
      if (threadId.length > 0) {
        hilog.info(LOG_DOMAIN, LOG_TAG, 'Received incoming openThreadId via notification Want');
        AppStorage.setOrCreate<string>('pendingThreadId', threadId);
      }
    }
    this.handleIncomingShareWant(want);
  }

  private ensureSharedInboxDir(): string {
    const dir = `${this.context.filesDir}/shared_inbox`;
    try {
      if (!fileIo.accessSync(dir)) {
        fileIo.mkdirSync(dir);
      }
    } catch {
      try {
        fileIo.mkdirSync(dir);
      } catch {
        // Ignore if directory already exists.
      }
    }
    return dir;
  }

  private cleanupExpiredSharedFiles(dir: string): void {
    try {
      const names = fileIo.listFileSync(dir);
      const cutoffSec = Math.floor(Date.now() / 1000) - 2 * 3600;
      for (let i = 0; i < names.length; i++) {
        const full = `${dir}/${names[i]}`;
        try {
          const st = fileIo.statSync(full);
          if (st.mtime > 0 && st.mtime < cutoffSec) {
            fileIo.unlinkSync(full);
          }
        } catch {
          // Ignore single-file stat/unlink failure.
        }
      }
    } catch {
      // Ignore cleanup errors.
    }
  }

  private sanitizeSharedName(raw: string, fallback: string): string {
    const cleaned = raw.trim().replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_').replace(/\s+/g, ' ');
    if (cleaned.length === 0 || cleaned === '.' || cleaned === '..') {
      return fallback;
    }
    return cleaned.length > 120 ? cleaned.slice(0, 120) : cleaned;
  }

  private guessMimeFromName(name: string, utd: string): string {
    const lower = name.toLowerCase();
    if (lower.endsWith('.png')) return 'image/png';
    if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
    if (lower.endsWith('.webp')) return 'image/webp';
    if (lower.endsWith('.gif')) return 'image/gif';
    if (lower.endsWith('.mp4')) return 'video/mp4';
    if (lower.endsWith('.mov')) return 'video/quicktime';
    if (lower.endsWith('.mp3')) return 'audio/mpeg';
    if (lower.endsWith('.m4a')) return 'audio/mp4';
    if (lower.endsWith('.pdf')) return 'application/pdf';
    if (lower.endsWith('.pptx')) return 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
    if (lower.endsWith('.ppt')) return 'application/vnd.ms-powerpoint';
    if (lower.endsWith('.docx')) return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    if (lower.endsWith('.doc')) return 'application/msword';
    if (lower.endsWith('.xlsx')) return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    if (lower.endsWith('.xls')) return 'application/vnd.ms-excel';
    if (lower.endsWith('.zip')) return 'application/zip';
    if (lower.endsWith('.txt') || lower.endsWith('.md')) return 'text/plain';
    if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'text/html';
    if (utd.includes('image')) return 'image/jpeg';
    if (utd.includes('video')) return 'video/mp4';
    if (utd.includes('audio')) return 'audio/mpeg';
    if (utd.includes('pdf')) return 'application/pdf';
    return 'application/octet-stream';
  }

  private stageSharedUri(uri: string, preferredTitle: string, utd: string, index: number, inboxDir: string): StagedSharedFile | null {
    let srcFile: fileIo.File | null = null;
    let dstFile: fileIo.File | null = null;
    try {
      let uriName = '';
      try {
        const parsed = new fileUri.FileUri(uri);
        uriName = decodeURIComponent(parsed.name || '');
      } catch {
        const slashIdx = uri.lastIndexOf('/');
        const tail = slashIdx >= 0 ? uri.slice(slashIdx + 1) : uri;
        try {
          uriName = decodeURIComponent(tail);
        } catch {
          uriName = tail;
        }
      }
      const chosenRaw = uriName.includes('.') ? uriName : (preferredTitle.length > 0 ? preferredTitle : uriName);
      const safeName = this.sanitizeSharedName(chosenRaw, `wechat-file-${index + 1}`);
      const token = `sh_${Date.now()}_${index}_${Math.floor(Math.random() * 90000 + 10000)}`;
      const dstPath = `${inboxDir}/${token}.bin`;

      srcFile = fileIo.openSync(uri, fileIo.OpenMode.READ_ONLY);
      const st = fileIo.statSync(srcFile.fd);
      if (st.size <= 0 || st.size > MAX_SHARED_FILE_BYTES) {
        hilog.warn(LOG_DOMAIN, LOG_TAG, 'Skipped shared file due to size: %{public}d', st.size);
        return null;
      }
      dstFile = fileIo.openSync(dstPath, fileIo.OpenMode.CREATE | fileIo.OpenMode.WRITE_ONLY | fileIo.OpenMode.TRUNC);
      const buf = new ArrayBuffer(SHARE_COPY_CHUNK);
      let total = 0;
      while (total < MAX_SHARED_FILE_BYTES) {
        const readLen = fileIo.readSync(srcFile.fd, buf);
        if (readLen <= 0) {
          break;
        }
        fileIo.writeSync(dstFile.fd, buf, { length: readLen });
        total += readLen;
      }
      if (total <= 0) {
        try { fileIo.unlinkSync(dstPath); } catch {}
        return null;
      }
      return {
        token: token,
        name: safeName,
        mime: this.guessMimeFromName(safeName, utd),
        size: total
      };
    } catch (error) {
      const err = error as BusinessError;
      hilog.warn(LOG_DOMAIN, LOG_TAG, 'Failed to stage shared URI: %{public}s', err.message);
      return null;
    } finally {
      if (srcFile !== null) {
        try { fileIo.closeSync(srcFile); } catch {}
      }
      if (dstFile !== null) {
        try { fileIo.closeSync(dstFile); } catch {}
      }
    }
  }

  private handleIncomingShareWant(want: Want): void {
    if (!want) {
      return;
    }
    const action = want.action || '';
    const isSend = action === 'ohos.want.action.sendData';
    const isView = action === 'ohos.want.action.viewData';
    if (!isSend && !isView) {
      return;
    }
    const inboxDir = this.ensureSharedInboxDir();
    this.cleanupExpiredSharedFiles(inboxDir);

    if (isSend) {
      systemShare.getSharedData(want).then((sharedData: systemShare.SharedData) => {
        const records = sharedData.getRecords();
        const textParts: string[] = [];
        const files: StagedSharedFile[] = [];
        let firstTitle = '';
        for (let i = 0; i < records.length; i++) {
          const rec = records[i];
          const recTitle = rec.title ? rec.title.trim() : '';
          const recContent = rec.content ? rec.content.trim() : '';
          const recDesc = rec.description ? rec.description.trim() : '';
          const recUri = rec.uri ? rec.uri.trim() : '';
          const recUtd = rec.utd ? rec.utd.trim() : '';
          if (recUri.length > 0 && files.length < MAX_SHARED_FILES) {
            const staged = this.stageSharedUri(recUri, recTitle, recUtd, files.length, inboxDir);
            if (staged !== null) {
              files.push(staged);
            }
          }
          if (recContent.length > 0) {
            textParts.push(recContent);
            if (firstTitle.length === 0 && recTitle.length > 0 && recTitle !== recContent) {
              firstTitle = recTitle;
            }
          } else if (recDesc.length > 0 && recUri.length === 0) {
            textParts.push(recDesc);
          }
        }
        if (textParts.length > 0 || files.length > 0) {
          const payload: StagedSharePayload = {
            title: firstTitle,
            text: textParts.join('\n\n'),
            files: files
          };
          AppStorage.setOrCreate<string>('pendingSharePayload', JSON.stringify(payload));
        }
      }).catch((err: BusinessError) => {
        hilog.warn(LOG_DOMAIN, LOG_TAG, 'getSharedData failed, trying direct URI: %{public}s', err.message);
        if (want.uri && want.uri.trim().length > 0) {
          const staged = this.stageSharedUri(want.uri.trim(), '', want.type || '', 0, inboxDir);
          if (staged !== null) {
            const payload: StagedSharePayload = { title: '', text: '', files: [staged] };
            AppStorage.setOrCreate<string>('pendingSharePayload', JSON.stringify(payload));
          }
        }
      });
      return;
    }

    if (isView && want.uri && want.uri.trim().length > 0) {
      const staged = this.stageSharedUri(want.uri.trim(), '', want.type || '', 0, inboxDir);
      if (staged !== null) {
        const payload: StagedSharePayload = { title: '', text: '', files: [staged] };
        AppStorage.setOrCreate<string>('pendingSharePayload', JSON.stringify(payload));
      }
    }
  }

  onDestroy(): void {
    hilog.info(LOG_DOMAIN, LOG_TAG, 'EntryAbility onDestroy');
  }

  onWindowStageCreate(windowStage: window.WindowStage): void {
    hilog.info(LOG_DOMAIN, LOG_TAG, 'EntryAbility onWindowStageCreate');
    windowStage.loadContent('pages/Index', (err: BusinessError) => {
      if (err.code) {
        hilog.error(LOG_DOMAIN, LOG_TAG, 'Failed to load content: %{public}s', JSON.stringify(err));
        return;
      }
      this.configureImmersiveWindow(windowStage);
    });
  }

  private configureImmersiveWindow(windowStage: window.WindowStage): void {
    try {
      const mainWindow: window.Window = windowStage.getMainWindowSync();
      mainWindow.setWindowLayoutFullScreen(true).catch((err: BusinessError) => {
        hilog.warn(LOG_DOMAIN, LOG_TAG, 'setWindowLayoutFullScreen failed: %{public}s', err.message);
      });

      const sysBarProps: window.SystemBarProperties = {
        statusBarColor: '#FAF5F0',
        statusBarContentColor: '#1F1E1C',
        navigationBarColor: '#FAF5F0',
        navigationBarContentColor: '#1F1E1C'
      };
      mainWindow.setWindowSystemBarProperties(sysBarProps).catch((err: BusinessError) => {
        hilog.warn(LOG_DOMAIN, LOG_TAG, 'setWindowSystemBarProperties failed: %{public}s', err.message);
      });
      AppStorage.setOrCreate<window.Window>('mainWindowRef', mainWindow);

      this.syncAvoidAreas(mainWindow);
      mainWindow.on('avoidAreaChange', () => {
        this.syncAvoidAreas(mainWindow);
      });
    } catch (error) {
      const err = error as BusinessError;
      hilog.error(LOG_DOMAIN, LOG_TAG, 'configureImmersiveWindow error: %{public}s', err.message);
    }
  }

  private syncAvoidAreas(mainWindow: window.Window): void {
    try {
      const uiCtx = mainWindow.getUIContext();
      const systemArea = mainWindow.getWindowAvoidArea(window.AvoidAreaType.TYPE_SYSTEM);
      const navArea = mainWindow.getWindowAvoidArea(window.AvoidAreaType.TYPE_NAVIGATION_INDICATOR);
      AppStorage.setOrCreate<number>('topRectHeight', uiCtx.px2vp(systemArea.topRect.height));
      AppStorage.setOrCreate<number>('bottomRectHeight', uiCtx.px2vp(navArea.bottomRect.height));
    } catch (error) {
      const err = error as BusinessError;
      hilog.warn(LOG_DOMAIN, LOG_TAG, 'syncAvoidAreas failed: %{public}s', err.message);
    }
  }
}
