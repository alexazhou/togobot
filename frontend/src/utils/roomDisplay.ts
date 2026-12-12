import type { RoomState } from '../types';
import { i18nText } from './index';
import { renderMarkdownPreviewText } from './markdown';

const SENDER_SEPARATOR = ': ';

/**
 * 房间展示名：后端统一将房间多语言名称写在 `room.i18n.display_name`
 * （见 `gtRoom.py` / `gtDept.py`），回退到 `room.room_name`。
 */
export function roomDisplayName(room: Pick<RoomState, 'i18n' | 'room_name'>): string {
  return i18nText(room.i18n, 'display_name', room.room_name);
}

/**
 * 本地房间搜索匹配：同时匹配当前语言展示名与原始 `room_name`。
 */
export function matchesRoomQuery(
  room: Pick<RoomState, 'i18n' | 'room_name'>,
  normalizedNeedle: string,
): boolean {
  if (!normalizedNeedle) {
    return true;
  }
  return (
    roomDisplayName(room).toLowerCase().includes(normalizedNeedle)
    || room.room_name.toLowerCase().includes(normalizedNeedle)
  );
}

function stripResidualMarkers(text: string): string {
  return text
    .replace(/\*{2,}/g, '')
    .replace(/_{2,}/g, '')
    .replace(/~~/g, '')
    .replace(/`/g, '');
}

/** 把「发送人: 正文」拆成两段。没有分隔符时整串当正文（发送人为空）。 */
export function splitRoomPreview(preview: string | null | undefined): { sender: string; body: string } {
  const raw = preview ?? '';
  const index = raw.indexOf(SENDER_SEPARATOR);
  if (index <= 0) {
    return { sender: '', body: raw };
  }
  return { sender: raw.slice(0, index), body: raw.slice(index + SENDER_SEPARATOR.length) };
}

/**
 * 摘要行单行纯文本清洗：将 Markdown 标记压平成可读文本，同时按私聊/群聊控制是否保留发送人前缀。
 */
export function cleanRoomPreview(
  preview: string | null | undefined,
  fallback: { empty: string; symbolOnly: string },
  options?: {
    keepSender?: boolean;
  },
): string {
  const { sender, body } = splitRoomPreview(preview);
  const cleanedBody = stripResidualMarkers(renderMarkdownPreviewText(body))
    .replace(/\s+/g, ' ')
    .trim();

  const text = cleanedBody || (body.trim() ? fallback.symbolOnly : fallback.empty);
  const withSender = options?.keepSender !== false && sender !== '';
  return withSender ? `${sender}${SENDER_SEPARATOR}${text}` : text;
}
