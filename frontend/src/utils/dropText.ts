/**
 * 拖入文件 → 聊天框插入文本的纯逻辑（#339）。
 *
 * 两端能力差异是**物理限制**，不是实现取舍：
 * - 桌面（Tauri）：`onDragDropEvent` 的 `paths` 是本地**绝对路径**；
 * - 浏览器：`DataTransfer.files[i].name` 只有**文件名**，拿不到绝对路径（安全限制）。
 *
 * 所以两端「行为」一致（光标处插入、多文件逐行、行边界干净、不触发跳转），
 * 但「内容强度」不同：桌面给绝对路径，浏览器给文件名。
 *
 * #734：浏览器端若能拿到完整路径就先取完整路径（`File.path` 扩展属性 / `text/uri-list` 的
 * `file://` URI / `webkitRelativePath`），拿不到才回退文件名 —— 见 `extractBrowserDroppedFilePaths`。
 */

export type DropInsertResult = {
  /** 插入后的完整文本。 */
  value: string;
  /** 插入后的光标位置（落在插入块之后）。 */
  caret: number;
};

/** 多文件拖入时的行分隔符。 */
export const DROP_ITEM_SEPARATOR = '\n';

/**
 * 把拖入项整理成待插入文本：逐项 `trim`、丢掉空项、每项一行。
 * 单文件时没有前后换行，方便接在已有句子后面。
 */
export function buildDropText(items: readonly string[]): string {
  return items
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
    .join(DROP_ITEM_SEPARATOR);
}

/**
 * 在 `[selectionStart, selectionEnd)` 处插入 `block`，返回新文本与新光标位置。
 *
 * 规则（都有对应单测）：
 * - `block` 为空（或全空白）⇒ 原样返回，光标夹到 `[0, value.length]`；
 * - 选中区间会被替换；
 * - 插入点前一个字符**不是空白** ⇒ 块前补一个换行；插入点后一个字符**不是空白** ⇒ 块后补一个换行。
 *   （避免出现 `看他file:///a.txt吗` 这种粘连，也让多文件逐行时不会粘到上一行末尾）
 * - `options.skipIfAlreadyBeforeCaret` 为真且「光标前紧邻的文本已经就是这一块」⇒ 不重复插入。
 *   这是**双插保护**（#339 R1）：桌面端若 webview 原生也把同一路径插了进去（原生插入会把光标放在
 *   路径之后），事件通道随后再插一次就会重复；有这条判断就只留一份。代价：用户不输入任何内容
 *   连续两次拖同一个文件时，第二次是空操作（可接受，且可预测，不依赖计时窗口）。
 */
export function insertDroppedText(
  value: string,
  selectionStart: number,
  selectionEnd: number,
  block: string,
  options: { skipIfAlreadyBeforeCaret?: boolean } = {},
): DropInsertResult {
  const text = block.trim();
  const clamp = (input: number) => Math.min(Math.max(input, 0), value.length);

  if (text.length === 0) {
    return { value, caret: clamp(selectionStart) };
  }

  const start = clamp(selectionStart);
  const end = Math.max(clamp(selectionEnd), start);

  if (options.skipIfAlreadyBeforeCaret === true && start === end && value.slice(0, start).endsWith(text)) {
    return { value, caret: start };
  }

  const before = value.slice(0, start);
  const after = value.slice(end);

  const leading = before.length > 0 && !/\s$/.test(before) ? DROP_ITEM_SEPARATOR : '';
  const trailing = after.length > 0 && !/^\s/.test(after) ? DROP_ITEM_SEPARATOR : '';

  return {
    value: `${before}${leading}${text}${trailing}${after}`,
    caret: start + leading.length + text.length + trailing.length,
  };
}

/**
 * #734：把 `file://` URI（来自 `text/uri-list`）还原成本地路径；不是 `file://` 或解析失败返回 `null`。
 *
 * - POSIX：`file:///Users/a%20b/c.ts` → `/Users/a b/c.ts`
 * - Windows：`file:///C:/foo/bar.ts` → `C:\foo\bar.ts`
 */
export function decodeFileUri(rawUri: string): string | null {
  const uri = rawUri.trim();
  if (!/^file:\/\//i.test(uri)) {
    return null;
  }

  let pathname: string;
  try {
    pathname = new URL(uri).pathname;
  } catch {
    pathname = uri.replace(/^file:\/\/(?:localhost)?/i, '');
  }
  if (pathname.length === 0) {
    return null;
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.length === 0 || decoded === '/') {
    return null;
  }

  // Windows 盘符形态：`/C:/dir/file.ts` → `C:\dir\file.ts`
  if (/^\/[A-Za-z]:[\\/]/.test(decoded)) {
    return decoded.slice(1).replace(/\//g, '\\');
  }
  return decoded;
}

/** 取路径最后一段（兼容 `/` 与 `\`）。 */
export function dropPathBasename(path: string): string {
  const parts = path.split(/[/\\]/);
  return parts[parts.length - 1] ?? path;
}

/** 从 `text/uri-list` 里解析出所有 `file://` 本地路径（跳过注释行与非法 URI）。 */
function listFileUriPaths(dataTransfer: DataTransfer | null | undefined): string[] {
  let raw = '';
  try {
    raw = dataTransfer?.getData?.('text/uri-list') ?? '';
  } catch {
    raw = '';
  }
  if (typeof raw !== 'string' || raw.length === 0) {
    return [];
  }
  const paths: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) {
      continue;
    }
    const decoded = decodeFileUri(trimmed);
    if (decoded !== null) {
      paths.push(decoded);
    }
  }
  return paths;
}

/** 运行环境（自定义 WebView / 兼容层）可能挂在 `File` 上的绝对路径扩展属性。 */
function readDroppedFilePath(file: File): string | null {
  const candidate = (file as { path?: unknown }).path;
  return typeof candidate === 'string' && candidate.trim().length > 0 ? candidate : null;
}

/**
 * #734：浏览器端拖入的非图片文件 → 待插入路径列表（逐项与 `files` 对齐）。
 *
 * 优先取完整路径，拿不到再退化（纯浏览器从 Finder/Explorer 拖入只有文件名，这是安全限制）：
 * 1. `File.path` 扩展属性（非空字符串）；
 * 2. `text/uri-list` 里的 `file://` URI（IDE / 文件管理器常带），按**文件名**与 `files` 配对；
 * 3. `file.webkitRelativePath || file.name`。
 */
export function extractBrowserDroppedFilePaths(
  dataTransfer: DataTransfer | null | undefined,
  files: readonly File[],
): string[] {
  const uriPaths = listFileUriPaths(dataTransfer);
  const usedUriIndexes = new Set<number>();

  return files.map((file) => {
    const direct = readDroppedFilePath(file);
    if (direct !== null) {
      return direct;
    }

    const matchedIndex = uriPaths.findIndex(
      (candidate, index) => !usedUriIndexes.has(index) && dropPathBasename(candidate) === file.name,
    );
    if (matchedIndex >= 0) {
      usedUriIndexes.add(matchedIndex);
      return uriPaths[matchedIndex] as string;
    }

    const relative = (file as { webkitRelativePath?: unknown }).webkitRelativePath;
    if (typeof relative === 'string' && relative.trim().length > 0) {
      return relative;
    }
    return file.name;
  });
}
