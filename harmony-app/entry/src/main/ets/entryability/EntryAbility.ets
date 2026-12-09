import { AbilityConstant, UIAbility, Want } from '@kit.AbilityKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { window } from '@kit.ArkUI';
import { BusinessError } from '@kit.BasicServicesKit';

const LOG_DOMAIN = 0x0000;
const LOG_TAG = 'AgentRemoteAbility';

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
        statusBarColor: '#FAF7F2',
        statusBarContentColor: '#1F1E1C',
        navigationBarColor: '#FAF7F2',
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
