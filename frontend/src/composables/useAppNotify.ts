import { inject, provide, type InjectionKey } from 'vue';
import {
  showGlobalRequestError,
  showGlobalSuccessToast,
  type GlobalRequestErrorPayload,
} from '../appUiState';

export type AppNotifyTone = 'info' | 'success' | 'error';
export type AppNotifyHandler = (message: string, tone?: AppNotifyTone) => void;

const APP_NOTIFY_KEY: InjectionKey<AppNotifyHandler> = Symbol('app-notify');

export function provideAppNotify(handler: AppNotifyHandler): void {
  provide(APP_NOTIFY_KEY, handler);
}

/**
 * 跨端统一通知适配器：
 * - 若外层页面（如 `MobileSettingsPage`）注入了局部 toast 处理器，优先委托给外层；
 * - 否则回落到全局 `<GlobalToastOverlay />`（PC `App.vue` 与手机 `MobileApp.vue` 均已挂载）。
 */
export function useAppNotify() {
  const injected = inject(APP_NOTIFY_KEY, null);

  function notify(message: string, tone: AppNotifyTone = 'success', path = ''): void {
    if (injected) {
      injected(message, tone);
      return;
    }
    if (tone === 'error') {
      showGlobalRequestError({ title: message, path });
      return;
    }
    showGlobalSuccessToast(message);
  }

  function notifySuccess(message: string): void {
    notify(message, 'success');
  }

  function notifyRequestError(payload: GlobalRequestErrorPayload): void {
    if (injected) {
      injected(payload.detail ? `${payload.title}: ${payload.detail}` : payload.title, 'error');
      return;
    }
    showGlobalRequestError(payload);
  }

  return {
    notify,
    notifySuccess,
    notifyRequestError,
  };
}
