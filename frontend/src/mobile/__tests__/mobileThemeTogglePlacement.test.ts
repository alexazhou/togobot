/**
 * #775 守卫「手机端主题切换按钮只留在消息页顶栏一颗」。
 *
 * Operator 口径（2026-12-28）：去掉「系统设置」页右上角那颗与「任务」页头部那颗，
 * 消息页顶栏那颗保留；设置页里的「主题」设置项照旧可切主题。
 *
 * 这里只钉**放置位置**（哪一页有、哪一页没有）；渲染与点击行为由各页面自己的测试守：
 * - 消息页顶栏那颗仍在、仍能切 → `roomListTopBar.test.ts`
 * - 设置页「主题」项仍能切 → `settings-page.test.ts`（二级选择层）
 * - 任务页头部剩下的按钮 → `tasksPage.test.ts`
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/** vitest 的 root 在 frontend/，但也兼容从仓库根跑（cwd/frontend/src）。 */
function resolveSrcDir(): string {
  for (const candidate of [join(process.cwd(), 'src'), join(process.cwd(), 'frontend', 'src')]) {
    try {
      if (readFileSync(join(candidate, 'App.vue'), 'utf8').length > 0) {
        return candidate;
      }
    } catch {
      /* 换下一个候选 */
    }
  }
  throw new Error('找不到 frontend/src 目录：请在 frontend/ 下运行 vitest');
}

const SRC_DIR = resolveSrcDir();
const source = (relativePath: string) => readFileSync(join(SRC_DIR, relativePath), 'utf8');

const MOBILE_SETTINGS_PAGE = 'mobile/pages/MobileSettingsPage.vue';
const MOBILE_TASKS_PAGE = 'mobile/pages/MobileTasksPage.vue';
const MOBILE_TOP_BAR = 'mobile/components/MobileTopBar.vue';
const MOBILE_ROOM_LIST_PAGE = 'mobile/pages/MobileRoomListPage.vue';

describe('手机端主题切换按钮的放置（#775）', () => {
  it('系统设置页不再有主题切换按钮（快捷按钮组件与页面壳子都不在）', () => {
    const page = source(MOBILE_SETTINGS_PAGE);
    expect(page).not.toContain('SettingsThemeShortcut');
    expect(page).not.toContain('mx-theme-shortcut');
    // 切主题的能力本身还在：页面仍接 useMobileTheme 的 mode / setMode
    expect(page).toContain('useMobileTheme');
  });

  it('任务页头部不再有主题切换按钮', () => {
    const page = source(MOBILE_TASKS_PAGE);
    expect(page).not.toContain('MobileThemeButton');
    expect(page).not.toContain('mx-theme-btn');
    // 头部另外两个入口没被一起带走
    expect(page).toContain('mobile-tasks-create-open');
    expect(page).toContain('mobile-tasks-search-open');
  });

  it('消息页顶栏那颗仍保留', () => {
    expect(source(MOBILE_TOP_BAR)).toContain('<MobileThemeButton');
    // 消息页（会话列表）走的就是这个顶栏
    expect(source(MOBILE_ROOM_LIST_PAGE)).toContain('MobileTopBar');
  });
});
