/**
 * #630 接线守卫：判定/文案在 `utils/composerAccess` 里是对的，但**页面得真把它接上**——
 * 手机端漏传 `canCompose`（原来就是默认 true）或漏把 `composerNotice` 递给输入区，功能就等于没做，
 * 而 happy-dom 里「输入框不见了」这类断言又看不到 controller 的那一侧。所以把两处接线钉住。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

function resolveSrcDir(): string {
  for (const candidate of [join(process.cwd(), 'src'), join(process.cwd(), 'frontend', 'src')]) {
    try {
      readFileSync(join(candidate, 'App.vue'), 'utf8');
      return candidate;
    } catch {
      /* 换下一个候选 */
    }
  }
  throw new Error('找不到 frontend/src 目录：请在 frontend/ 下运行 vitest');
}

const SRC_DIR = resolveSrcDir();
const mobilePage = readFileSync(join(SRC_DIR, 'mobile', 'pages', 'MobileChatPage.vue'), 'utf8');
const pcPanel = readFileSync(join(SRC_DIR, 'components', 'console', 'ConsoleChatPanel.vue'), 'utf8');

describe('#630 不可发言判定在两端都接进了控制器与输入区', () => {
  it('手机端：控制器拿到 canCompose，输入区拿到 notice（观察模式提示）', () => {
    expect(mobilePage).toMatch(/canOperatorComposeInRoom/);
    expect(mobilePage).toMatch(/from '\.\.\/\.\.\/utils\/composerAccess'/);
    expect(mobilePage).toMatch(/canCompose:\s*canOperatorCompose\b/);
    expect(mobilePage).toMatch(/:notice="composerNotice"/);
  });

  it('PC 端：同一条判定接进 ConsoleChatPanel 的控制器与输入区（不回归）', () => {
    expect(pcPanel).toMatch(/canOperatorComposeInRoom/);
    expect(pcPanel).toMatch(/resolveComposerNotice/);
    expect(pcPanel).toMatch(/canCompose:\s*canOperatorCompose\b/);
    expect(pcPanel).toMatch(/:composer-notice="composerNotice"/);
  });
});
