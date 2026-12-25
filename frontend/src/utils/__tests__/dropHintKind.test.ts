import { describe, expect, it } from 'vitest';
import { dropHintKindFromItems, dropHintKindFromPaths } from '../dropHintKind';

describe('#734 dropHintKindFromItems（浏览器悬停）', () => {
  it('全部文件条目是图片 MIME ⇒ image', () => {
    expect(dropHintKindFromItems([
      { kind: 'file', type: 'image/png' },
      { kind: 'file', type: 'image/jpeg' },
    ])).toBe('image');
  });

  it('存在非 image/* 的条目 ⇒ file', () => {
    expect(dropHintKindFromItems([
      { kind: 'file', type: 'image/png' },
      { kind: 'file', type: 'text/plain' },
    ])).toBe('file');
  });

  it('item.type 为空（未知类型文件）⇒ 按 file 处理（不承诺添加图片）', () => {
    expect(dropHintKindFromItems([{ kind: 'file', type: '' }])).toBe('file');
  });

  it('只有非 file 条目 / 空列表 / 缺失 ⇒ null', () => {
    expect(dropHintKindFromItems([{ kind: 'string', type: 'text/plain' }])).toBeNull();
    expect(dropHintKindFromItems([])).toBeNull();
    expect(dropHintKindFromItems(null)).toBeNull();
    expect(dropHintKindFromItems(undefined)).toBeNull();
  });
});

describe('#734 dropHintKindFromPaths（桌面端悬停）', () => {
  it('全部是图片扩展名 ⇒ image', () => {
    expect(dropHintKindFromPaths(['/tmp/a.png', '/tmp/b.JPG'])).toBe('image');
  });

  it('含任一非图片路径 ⇒ file', () => {
    expect(dropHintKindFromPaths(['/tmp/a.png', '/tmp/a.txt'])).toBe('file');
    expect(dropHintKindFromPaths(['/tmp/report.pdf'])).toBe('file');
  });

  it('空列表 / 缺失 ⇒ null', () => {
    expect(dropHintKindFromPaths([])).toBeNull();
    expect(dropHintKindFromPaths(null)).toBeNull();
    expect(dropHintKindFromPaths(undefined)).toBeNull();
  });
});
