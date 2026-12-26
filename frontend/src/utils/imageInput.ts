/**
 * 图片输入的纯工具：粘贴 / 选图 / 拖拽三处都要「从一堆东西里挑出图片」。
 *
 * 判定只看 **MIME**（浏览器给的 `File.type`），不看扩展名——扩展名可以随便改，
 * 而 MIME 是内容协商与后端白名单同一套口径。唯一例外是 Tauri 拖拽：
 * 那条通道只给绝对路径、没有 MIME，只能退化为按扩展名判断（见 `isImagePath`）。
 */

import { isTauri } from './platform';

export const IMAGE_MIME_PREFIX = 'image/';

/** 桌面端路径拖入时按扩展名识别图片（拿不到 MIME 时的退路）。 */
const IMAGE_PATH_PATTERN = /\.(png|jpe?g|webp|gif)$/i;

export function isImageFile(file: Pick<File, 'type'>): boolean {
  return (file.type || '').toLowerCase().startsWith(IMAGE_MIME_PREFIX);
}

export function pickImageFiles(files: Iterable<File>): File[] {
  return Array.from(files).filter(isImageFile);
}

export function isImagePath(path: string): boolean {
  return IMAGE_PATH_PATTERN.test(path);
}

/**
 * 从粘贴事件里取图片文件。
 *
 * 两种来源都要看：`clipboardData.files`（多数浏览器）与 `clipboardData.items`
 * （部分 WebView 只填 items）。同一张图可能两边都有，所以优先用 `files`，
 * 为空才回退到 `items`，避免重复添加。
 */
export function pickClipboardImages(clipboard: DataTransfer | null): File[] {
  if (!clipboard) {
    return [];
  }

  const fromFiles = pickImageFiles(clipboard.files ?? []);
  if (fromFiles.length > 0) {
    return fromFiles;
  }

  return Array.from(clipboard.items ?? [])
    .filter((item) => item.kind === 'file' && (item.type || '').toLowerCase().startsWith(IMAGE_MIME_PREFIX))
    .map((item) => item.getAsFile())
    .filter((file): file is File => file !== null);
}

interface TauriClipboardImagePayload {
  bytes: number[];
  mime_type: string;
  file_name: string;
}

/**
 * Tauri 桌面端兜底：通过 Rust 命令读取系统剪贴板中的图片（如截图位图或 Finder 复制的图片文件）。
 */
export async function readTauriClipboardImage(): Promise<File | null> {
  if (!isTauri()) {
    return null;
  }
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    const payload = await invoke<TauriClipboardImagePayload | null>('read_clipboard_image');
    if (!payload || !payload.bytes?.length) {
      return null;
    }
    return new File([new Uint8Array(payload.bytes)], payload.file_name, {
      type: payload.mime_type,
    });
  } catch {
    return null;
  }
}

/**
 * Tauri 桌面端：通过受控的 Rust 命令读取拖入的本地图片路径并转为 `File[]`。
 */
export async function readTauriDroppedImages(paths: readonly string[]): Promise<File[]> {
  if (!isTauri() || paths.length === 0) {
    return [];
  }
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    const results = await Promise.all(
      paths.map(async (path) => {
        try {
          const payload = await invoke<TauriClipboardImagePayload | null>('read_dropped_image', { path });
          if (!payload || !payload.bytes?.length) {
            return null;
          }
          return new File([new Uint8Array(payload.bytes)], payload.file_name, {
            type: payload.mime_type,
          });
        } catch {
          return null;
        }
      }),
    );
    return results.filter((file): file is File => file !== null);
  } catch {
    return [];
  }
}

/**
 * 统一处理输入区 `paste` 事件：优先从浏览器 `clipboardData` 取图；
 * 若拿不到且处于 Tauri 环境（且剪贴板无纯文本），再走 Rust 原生剪贴板兜底。
 */
export function handleClipboardImagePaste(
  event: ClipboardEvent,
  onImages: (files: File[]) => void,
): void {
  const clipboard = event.clipboardData;
  if (!clipboard) {
    return;
  }
  const files = pickClipboardImages(clipboard);
  const hasPlainText = (clipboard.getData('text/plain') ?? '').length > 0;
  if (files.length > 0) {
    onImages(files);
    if (!hasPlainText) {
      // 纯图片粘贴：不让 textarea 产生多余换行/占位。
      event.preventDefault();
    }
    return;
  }

  if (!hasPlainText && isTauri()) {
    void readTauriClipboardImage().then((file) => {
      if (file) {
        onImages([file]);
      }
    });
  }
}
