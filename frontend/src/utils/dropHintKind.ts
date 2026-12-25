/**
 * #734：拖拽悬停阶段判定「拖入项是纯图片还是含非图片文件」，用于挑选提示文案。
 *
 * 两种来源各一个入口（与既有能力对齐，不新造读取逻辑）：
 * - 浏览器 DOM（`dragenter` / `dragover`）：读 `dataTransfer.items` 的 `kind === 'file'` 条目，
 *   看 MIME（`item.type`）；
 * - 桌面（Tauri `onDragDropEvent`）：只有 `payload.paths`，按扩展名（`isImagePath`）判定。
 *
 * 判定口径（与 `imageInput.ts` 的「MIME 为准」一致）：
 * - 只要有一条 `item.type` 为空或不是 `image/` 开头 ⇒ `'file'`（无法确认是图片就不承诺「添加图片」）；
 * - 全部文件条目都是 `image/*` ⇒ `'image'`；
 * - 没有任何文件条目（或没有路径）⇒ `null`（不属于图片/文件拖拽，不显示提示）。
 */

import { isImagePath } from './imageInput';

/** 提示层类型：`null` 表示未处于拖拽悬停状态。 */
export type DropHintKind = 'image' | 'file' | null;

/** 浏览器端：从 `DataTransfer.items`（或同形的条目列表）判定提示类型。 */
export function dropHintKindFromItems(
  items: ArrayLike<{ kind?: string; type?: string }> | null | undefined,
): DropHintKind {
  if (!items || items.length === 0) {
    return null;
  }

  let fileCount = 0;
  let hasNonImage = false;
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (!item || item.kind !== 'file') {
      continue;
    }
    fileCount += 1;
    const mime = (item.type ?? '').toLowerCase();
    if (!mime.startsWith('image/')) {
      hasNonImage = true;
    }
  }

  if (fileCount === 0) {
    return null;
  }
  return hasNonImage ? 'file' : 'image';
}

/** 桌面端：从 `payload.paths` 判定提示类型（按扩展名，口径同 `isImagePath`）。 */
export function dropHintKindFromPaths(paths: readonly string[] | null | undefined): DropHintKind {
  if (!paths || paths.length === 0) {
    return null;
  }
  return paths.every((path) => isImagePath(path)) ? 'image' : 'file';
}
