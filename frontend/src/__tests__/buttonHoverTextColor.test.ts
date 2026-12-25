import { readdirSync, readFileSync, statSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * #729：按钮 hover 时「字也要变色」的静态契约。
 *
 * 背景：Operator 12-25 20:55 反馈任务详情弹窗的「暂停」按钮 hover 时里面的字也该变色。
 * 实测：`.task-detail-modal__action-btn:hover` 写了 `color: var(--text-strong)`，而基础色是
 * `--text-secondary` —— 浅色主题 #51647a → #213244，两档都是深灰，看着就像「只有边框变」。
 * 同弹窗「取消」更彻底：连 hover 规则都没有。
 *
 * 本单把「hover 已有边框/底色反馈、文字颜色却不变（或只在中性灰之间切换）」的中性文字按钮
 * 统一为：**hover 文字转语义强调色**（默认 `--state-info`；danger / success 变体用自己的语义色）。
 *
 * 这里钉的是静态口径（哪条 hover 规则、转什么色），真实像素见交付说明的浏览器实测。
 */

/** 按顶层逗号切选择器（`:not(a, b)` 里的逗号不算分隔符）。 */
function splitSelectors(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let current = '';
  for (const char of text) {
    if (char === '(') depth += 1;
    else if (char === ')') depth -= 1;
    if (char === ',' && depth === 0) {
      out.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  out.push(current);
  return out.map((item) => item.replace(/\s+/g, ' ').trim()).filter((item) => item.length > 0);
}

/** 读文件里的 CSS 段（.vue 取 `<style>` 内；.css 取全文），去注释后按选择器归并成「selector -> 声明块」。 */
function styleRulesOf(file: string): Map<string, string> {
  const source = readFileSync(file, 'utf8');
  const style = file.endsWith('.vue')
    ? ((source.match(/<style[^>]*>([\s\S]*?)<\/style>/) ?? [])[1] ?? '')
    : source;
  const stripped = style.replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = new Map<string, string>();
  const pattern = /([^{}]+)\{([^{}]*)\}/g;
  let matched = pattern.exec(stripped);
  while (matched) {
    for (const selector of splitSelectors(matched[1])) {
      rules.set(selector, `${rules.get(selector) ?? ''}\n${matched[2]}`);
    }
    matched = pattern.exec(stripped);
  }
  return rules;
}

const cache = new Map<string, Map<string, string>>();
function rulesOf(file: string): Map<string, string> {
  if (!cache.has(file)) {
    cache.set(file, styleRulesOf(file));
  }
  return cache.get(file) as Map<string, string>;
}

/** 取某条选择器的声明块；不存在时返回空串（断言会失败并指出缺哪条）。 */
const declOf = (file: string, selector: string): string => rulesOf(file).get(selector) ?? '';

/** 抽 `color:` 的取值（没有则返回 null）。注意排除 `background-color` / `border-color`。 */
function colorOf(decl: string): string | null {
  const matched = decl.match(/(?<![-\w])color\s*:\s*([^;]+);/);
  return matched ? matched[1].trim() : null;
}

const TASK_DETAIL = 'src/components/agent/AgentTaskDetailModal.vue';

/** Operator 点名的这一处：hover 文字必须转强调蓝，不许再是中性灰。 */
describe('#729 任务详情弹窗「暂停」按钮 hover 文字转强调蓝', () => {
  it('`.task-detail-modal__action-btn:hover` 的文字色是 --state-info，不是 --text-strong', () => {
    const hover = declOf(TASK_DETAIL, '.task-detail-modal__action-btn:hover');
    expect(hover).not.toBe('');
    expect(colorOf(hover)).toBe('var(--state-info)');
    // 主诉：hover 只把字从 secondary 提到 strong（两档都是深灰），观感等于没变色
    expect(hover).not.toMatch(/--text-strong|--text-primary|--text-secondary/);
  });

  it('过渡里带上 color，hover 变色不是硬跳', () => {
    const base = declOf(TASK_DETAIL, '.task-detail-modal__action-btn');
    // 注意：不能写 `\bcolor\b` —— `border-color` 里也含 color（变异自证 M7 实测漏过）
    expect(base).toMatch(/transition:[^;]*(?:,|\n)\s*color\s+\d/);
  });

  it('同弹窗操作确认的「取消」补上 hover：边框聚焦色 + 文字强调蓝', () => {
    const hover = declOf(TASK_DETAIL, '.task-action-modal__cancel:hover:not(:disabled)');
    expect(hover).not.toBe('');
    expect(hover).toMatch(/border-color:\s*var\(--focus-border\)/);
    expect(colorOf(hover)).toBe('var(--state-info)');
  });

  it('danger / primary 变体不被本改动带偏：danger 仍是 --danger，primary 仍是 --state-info', () => {
    expect(colorOf(declOf(TASK_DETAIL, '.task-detail-modal__action-btn--danger:hover'))).toBe(
      'var(--danger)',
    );
    expect(colorOf(declOf(TASK_DETAIL, '.task-detail-modal__action-btn--primary:hover'))).toBe(
      'var(--state-info)',
    );
  });
});

/** 同类按钮：hover 已有边框/底色，但文字颜色原本完全没变（或只在灰阶间切换）的，全站统一。 */
const NEUTRAL_HOVER_SITES: Array<{ file: string; selector: string; expect: string }> = [
  // —— 任务详情页（同页）——
  {
    file: TASK_DETAIL,
    selector: '.task-detail-modal__action-btn:hover',
    expect: 'var(--state-info)',
  },
  // —— 下拉选择触发按钮 ——
  {
    file: 'src/components/ui/CustomSelect.vue',
    selector: '.custom-select__button:hover',
    expect: 'var(--state-info)',
  },
  {
    file: 'src/components/ui/CustomMultiSelect.vue',
    selector: '.custom-select__button:hover',
    expect: 'var(--state-info)',
  },
  {
    file: 'src/components/ui/ModelSelect.vue',
    selector: '.model-select__button:hover',
    expect: 'var(--state-info)',
  },
  {
    file: 'src/components/settings/ProviderEditorDialog.vue',
    selector: ':deep(.select-skin .custom-select__button:hover)',
    expect: 'var(--state-info)',
  },
  {
    file: 'src/components/settings/McpServerEditorDialog.vue',
    selector: ':deep(.select-skin .custom-select__button:hover)',
    expect: 'var(--state-info)',
  },
  // —— 顶栏 ——
  {
    file: 'src/components/layout/TopBarUtilityGroup.vue',
    selector: '.lang-button:hover',
    expect: 'var(--state-info)',
  },
  {
    file: 'src/components/layout/TopBarTeamSwitcher.vue',
    selector: '.team-switcher-button:hover',
    expect: 'var(--state-info)',
  },
  {
    file: 'src/components/layout/TopBarStatusGroup.vue',
    selector: '.schedule-tooltip__action:hover:not(:disabled)',
    expect: 'var(--state-info)',
  },
  // —— 任务 / 团队 / 房间 / 聊天 ——
  {
    file: 'src/components/agent/AgentTaskCreateModal.vue',
    selector: '.task-create-modal__folder-btn:hover:not(:disabled)',
    expect: 'var(--state-info)',
  },
  {
    file: 'src/components/team/TeamMemberGraph.vue',
    selector: ':deep(.member-action-button:hover)',
    expect: 'var(--state-info)',
  },
  {
    file: 'src/components/console/RoomListSection.vue',
    selector: '.room-add-button:hover:not(:disabled)',
    expect: 'var(--state-info)',
  },
  {
    file: 'src/components/chat/pending/PendingMessageBar.vue',
    selector: '.pending-message-action:hover:not(:disabled)',
    expect: 'var(--state-info)',
  },
  // —— 全局次按钮 ——
  { file: 'src/style.css', selector: '.secondary-button:hover:not(:disabled)', expect: 'var(--state-info)' },
  { file: 'src/style.css', selector: '.ghost-button:hover:not(:disabled)', expect: 'var(--state-info)' },
  // —— 停用团队卡片里的「查看详情」——
  {
    file: 'src/components/settings/TeamsSettingsSection.vue',
    selector: '.team-card--disabled .ghost-button:hover:not(:disabled)',
    expect: 'var(--state-info)',
  },
  // —— 团队创建页的主按钮 ——
  {
    file: 'src/components/settings/TeamCreateSection.vue',
    selector: '.primary-button:hover:not(:disabled)',
    expect: 'var(--state-info)',
  },
  // —— 语义色变体：跟着自己的语义色走 ——
  {
    file: 'src/components/settings/ClearDataChoiceDialog.vue',
    selector: '.secondary-button--danger:hover:not(:disabled)',
    expect: 'var(--state-danger)',
  },
  {
    file: 'src/components/ui/ConfirmDialog.vue',
    selector: '.secondary-button--danger:hover:not(:disabled)',
    expect: 'var(--state-danger)',
  },
  {
    file: 'src/components/layout/QuickInitModal.vue',
    selector: '.save-button:hover:not(:disabled)',
    expect: 'var(--state-success)',
  },
  {
    file: 'src/components/layout/GlobalToastOverlay.vue',
    selector: '.global-error-toast__close:hover',
    expect: 'var(--state-danger)',
  },
];

describe('#729 同类按钮 hover 文字统一转语义强调色', () => {
  it.each(NEUTRAL_HOVER_SITES)('$file → $selector 的文字色 = $expect', ({ file, selector, expect: wanted }) => {
    const hover = declOf(file, selector);
    expect(hover, `${file} 里找不到 ${selector}`).not.toBe('');
    expect(colorOf(hover), `${file} ${selector} 的 color`).toBe(wanted);
  });

  it('这些 hover 规则里不再出现中性灰（text-primary / text-secondary / text-strong / muted）', () => {
    const offenders: string[] = [];
    for (const { file, selector } of NEUTRAL_HOVER_SITES) {
      const color = colorOf(declOf(file, selector)) ?? '';
      if (/--text-(primary|secondary|strong|tertiary)|--muted/.test(color)) {
        offenders.push(`${file} :: ${selector} → ${color}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});

/**
 * #729 复验 D1：`.ghost-button.text-danger`（删除按钮）的 hover 文字被通用按钮 hover 的
 * `--state-info` 盖成蓝色（(0,3,0) 压过 scoped `.text-danger` 的 (0,2,0)）。
 * 规则收在 `style.css` 的通用按钮类层（Operator 12-25 21:29：「放到通用按钮类中统一来实现」）。
 */
function collectDangerCombos(): Array<{ file: string; base: string }> {
  const hits: Array<{ file: string; base: string }> = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir) as string[]) {
      const full = `${dir}/${name}`;
      if (statSync(full).isDirectory()) {
        if (name !== '__tests__') walk(full);
        continue;
      }
      if (!name.endsWith('.vue')) continue;
      const source = readFileSync(full, 'utf8');
      for (const matched of source.matchAll(/class="([^"]*)"/g)) {
        const classes = matched[1].split(/\s+/);
        if (!classes.includes('text-danger')) continue;
        for (const base of ['secondary-button', 'ghost-button']) {
          if (classes.includes(base)) hits.push({ file: full, base: `.${base}` });
        }
      }
    }
  };
  walk('src');
  return hits;
}

describe('#729 danger 组合按钮 hover 不被通用按钮的 --state-info 覆盖', () => {
  it('style.css 的通用按钮类里有一条 `.text-danger` 组合的 --state-danger hover 规则', () => {
    for (const base of ['.secondary-button', '.ghost-button']) {
      const hover = declOf('src/style.css', `${base}.text-danger:hover:not(:disabled)`);
      expect(hover, `src/style.css 缺少 ${base}.text-danger 的 hover 规则`).not.toBe('');
      expect(colorOf(hover)).toBe('var(--state-danger)');
      // 只钉文字色，不许顺手把通用按钮的边框/底色反馈改掉
      expect(hover).not.toMatch(/border-color|background/);
    }
  });

  it('模板里现存的 ghost-button / secondary-button + .text-danger 组合全部被这条覆盖', () => {
    const hits = collectDangerCombos();
    expect(hits.length).toBeGreaterThanOrEqual(3);
    const uncovered = hits.filter(({ base }) => colorOf(declOf('src/style.css', `${base}.text-danger:hover:not(:disabled)`)) !== 'var(--state-danger)');
    expect(uncovered).toEqual([]);
  });

  it('TeamCreateSection 的 scoped .secondary-button:hover 不再写中性灰 color（交回通用按钮类统一给）', () => {
    const file = 'src/components/settings/TeamCreateSection.vue';
    const hover = declOf(file, '.secondary-button:hover:not(:disabled)');
    expect(colorOf(hover), `${file} 的 scoped hover 又写了 color`).toBeNull();
    expect(hover).not.toMatch(/--text-(primary|secondary|strong)/);
  });
});
