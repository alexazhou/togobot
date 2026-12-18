// @vitest-environment node
// ↑ vite.config.ts 在模块顶层用 `fileURLToPath(new URL('./index.html', import.meta.url))`
//   组装 rollup input（构建入口），node 环境下 import.meta.url 才是 file:// URL；
//   happy-dom 下加载它会直接抛「The URL must be of scheme file」。
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { loadConfigFromFile, type ProxyOptions } from 'vite';

/**
 * #637 dev 代理白名单守护：`api/system.ts` 调到的每个 `/system/*` 端点都必须在
 * `vite.config.ts` 的 `server.proxy`（**前缀白名单**）里。
 *
 * 漏一条的后果（#637 实测）：`npm run dev` 下 `GET /system/auth.json` 落到 vite 的 SPA
 * fallback，返回 200 `text/html`（index.html）；`POST /system/auth/generate_token.json`
 * → 404；「高级设置 → 访问认证」整块 disabled，而直连后端 / 打包形态正常 —— 最容易被
 * 「打包验证过」放过的一类。同 #481 的 `/stats/`（当时也是漏了白名单拿到 index.html）。
 *
 * 所以这里不抄一份期望清单（那会和配置同源、一起漏），而是**执行 `api/system.ts` 全部
 * 导出的调用**，记录它们实际请求的路径，再看配置是否覆盖。
 *
 * 配置**不静态 import**：`tsconfig` 只收 `src/**`，把 `vite.config.ts` 拉进 TS 程序会让
 * `vue-tsc` 去查它（它用 `node:url` 等、无 @types/node，本就不在该程序的检查范围）；
 * 走 `vite` 自己的 `loadConfigFromFile` 加载，拿到的就是 `npm run dev` 会用的那份配置。
 */
const requestedPaths = vi.hoisted(() => [] as string[]);

vi.mock('../api/client', () => ({
  requestJson: vi.fn(async (path: string) => {
    requestedPaths.push(path);
    return {};
  }),
}));

const systemApi = await import('../api/system');

const loadedConfig = await loadConfigFromFile(
  { command: 'serve', mode: 'development' },
  join(process.cwd(), 'vite.config.ts'),
);
const proxyEntries = (loadedConfig?.config.server?.proxy ?? {}) as Record<string, ProxyOptions>;

/** 与 vite 一致口径：字符串键按**前缀**匹配（`/teams/` 命中 `/teams/1/x`）。 */
function coveredByProxy(path: string): boolean {
  return Object.keys(proxyEntries).some((key) => path === key || (key.endsWith('/') && path.startsWith(key)));
}

describe('#637 dev 代理白名单覆盖 /system/* 端点', () => {
  it('vite.config.ts 的 server.proxy 能加载出白名单（否则下面的覆盖检查会空表假绿）', () => {
    expect(loadedConfig).not.toBeNull();
    expect(Object.keys(proxyEntries).length).toBeGreaterThan(0);
    // 既有条目仍在（证明加载到的是 server.proxy，不是别的段）
    expect(proxyEntries['/system/status.json']).toBeDefined();
  });

  it('api/system.ts 的每个请求路径都被 server.proxy 覆盖（漏一条 dev 下就吃 SPA fallback）', async () => {
    await Promise.all([
      systemApi.checkSystemStatus(),
      systemApi.getSystemStatus(),
      systemApi.resumeSchedule(),
      systemApi.backupDatabase(),
      systemApi.checkUpdate(true),
      systemApi.updateSystemConfig({ auto_check_update: true }),
      systemApi.getAuthConfig(),
      systemApi.updateAuthConfig({ enabled: false, token: '' }),
      systemApi.generateAuthToken(),
    ]);

    // 先证「真的采到了路径」，否则下面的覆盖检查在空表上是恒真（假绿）。
    const paths = [...new Set(requestedPaths.map((path) => path.split('?')[0]))];
    expect(paths.length).toBeGreaterThanOrEqual(5);
    expect(paths).toContain('/system/auth.json');
    expect(paths).toContain('/system/auth/generate_token.json');

    const uncovered = paths.filter((path) => !coveredByProxy(path));
    expect(uncovered, `以下端点没有被 dev 代理转发：${uncovered.join(', ')}`).toEqual([]);
  });

  it('两个访问认证端点是指向后端的代理条目（与 /system/status.json 同一 target、带同一个错误兜底）', () => {
    const status = proxyEntries['/system/status.json'] as { target?: string; configure?: unknown };
    expect(status?.target).toBe('http://127.0.0.1:8180');

    for (const key of ['/system/auth.json', '/system/auth/generate_token.json']) {
      const entry = proxyEntries[key] as { target?: string; configure?: unknown } | undefined;
      expect(entry, `缺少代理条目 ${key}`).toBeDefined();
      expect(entry?.target).toBe(status?.target);
      // createApiProxy 的形态：有 configure（后端不可达时回 503 JSON，前端才能给出可读提示）
      expect(entry?.configure).toBeTypeOf('function');
    }
  });
});
