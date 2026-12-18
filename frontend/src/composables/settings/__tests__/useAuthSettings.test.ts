import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';

/**
 * #636 访问认证 · 跨端共享逻辑（`useAuthSettings`）。
 *
 * 判据对准「保存完自己还能用」这条命门：
 * - 生成口令只填输入框（**不落库**，不调 `updateAuthConfig`）；
 * - 开启但口令为空 → 前端先拦，不发请求；
 * - 保存 `enabled=true` 成功后：`authStore` 写入新口令、`authEnabled/authRequired/authenticated`
 *   同步、WS 用**新口令**重连（否则下一笔请求自己就 401）；
 * - 关闭：不再要求 token（本地口令清掉、`authRequired=false`、`authEnabled=false`）；
 * - 保存失败：什么都不改、不重连。
 */
const getAuthConfig = vi.fn();
const updateAuthConfig = vi.fn();
const generateAuthToken = vi.fn();

vi.mock('../../../api', () => ({
  getAuthConfig: (...args: unknown[]) => getAuthConfig(...args),
  updateAuthConfig: (...args: unknown[]) => updateAuthConfig(...args),
  generateAuthToken: (...args: unknown[]) => generateAuthToken(...args),
}));

/** 记录 WS 重连的调用顺序，以及在 `startRealtimeClient` 那一刻 authStore 里的 token。 */
const reconnect = vi.hoisted(() => ({ log: [] as string[], tokenSeenOnStart: null as string | null }));

vi.mock('../../../realtime/wsClient', async () => {
  const authStore = await vi.importActual<typeof import('../../../authStore')>('../../../authStore');
  return {
    stopRealtimeClient: vi.fn(() => {
      reconnect.log.push('stop');
    }),
    startRealtimeClient: vi.fn(() => {
      reconnect.log.push('start');
      reconnect.tokenSeenOnStart = authStore.getToken();
    }),
  };
});

vi.mock('../../../teamStore', () => ({
  loadTeams: vi.fn().mockResolvedValue(undefined),
}));

const { useAuthSettings } = await import('../useAuthSettings');
const { authEnabled } = await import('../../../appUiState');
const { clearToken, getToken, setToken } = await import('../../../authStore');
const { useAuthSession } = await import('../../../composables/useAuthSession');

describe('#636 useAuthSettings：访问认证读取 / 生成口令 / 保存', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    reconnect.log.length = 0;
    reconnect.tokenSeenOnStart = null;
    clearToken();
    authEnabled.value = false;
    const session = useAuthSession();
    session.authRequired.value = false;
    session.authenticated.value = true;
    session.message.value = '';
    getAuthConfig.mockResolvedValue({ enabled: false, token: '' });
    generateAuthToken.mockResolvedValue({ token: 'tok-generated-123' });
    updateAuthConfig.mockImplementation(async (payload: { enabled: boolean; token: string }) => payload);
  });

  it('load：读后端当前配置，回填 enabled / token 并标记已加载', async () => {
    getAuthConfig.mockResolvedValueOnce({ enabled: true, token: 'tok-old' });
    const auth = useAuthSettings();

    expect(auth.loaded.value).toBe(false);
    expect(auth.canSave.value).toBe(false);

    await expect(auth.load()).resolves.toEqual({ ok: true });

    expect(getAuthConfig).toHaveBeenCalledTimes(1);
    expect(auth.enabled.value).toBe(true);
    expect(auth.token.value).toBe('tok-old');
    expect(auth.loaded.value).toBe(true);
  });

  it('load 失败：不标记已加载、不允许保存（不凭猜测覆盖后端配置）', async () => {
    getAuthConfig.mockRejectedValueOnce(new Error('network down'));
    const auth = useAuthSettings();

    const result = await auth.load();

    expect(result.ok).toBe(false);
    expect(auth.loaded.value).toBe(false);
    expect(auth.canSave.value).toBe(false);
  });

  it('generate：只把随机口令填进输入框，不落库（不调 updateAuthConfig）、不改开关', async () => {
    getAuthConfig.mockResolvedValueOnce({ enabled: true, token: 'tok-old' });
    const auth = useAuthSettings();
    await auth.load();

    await expect(auth.generate()).resolves.toEqual({ ok: true, token: 'tok-generated-123' });

    expect(generateAuthToken).toHaveBeenCalledTimes(1);
    expect(auth.token.value).toBe('tok-generated-123');
    expect(auth.enabled.value).toBe(true); // 开关未被生成动作改动
    expect(updateAuthConfig).not.toHaveBeenCalled();
  });

  it('开启但口令为空：前端先拦（不发请求），canSave=false 且有 tokenMissing 提示依据', async () => {
    const auth = useAuthSettings();
    await auth.load();

    auth.enabled.value = true;
    auth.token.value = '   ';

    expect(auth.tokenMissing.value).toBe(true);
    expect(auth.canSave.value).toBe(false);

    await expect(auth.save()).resolves.toEqual({ ok: false, validation: 'token_required' });
    expect(updateAuthConfig).not.toHaveBeenCalled();
    expect(reconnect.log).toEqual([]);
  });

  it('保存开启：写新口令到 authStore、authEnabled/authRequired 同步、WS 用新口令重连', async () => {
    const auth = useAuthSettings();
    await auth.load();
    const session = useAuthSession();

    auth.enabled.value = true;
    auth.token.value = '  tok-new  ';
    updateAuthConfig.mockResolvedValueOnce({ enabled: true, token: 'tok-new' });

    const result = await auth.save();

    expect(result).toEqual({ ok: true, config: { enabled: true, token: 'tok-new' } });
    // 请求体：口令去首尾空白后提交
    expect(updateAuthConfig).toHaveBeenCalledWith({ enabled: true, token: 'tok-new' });
    // ① 本地 token 立刻换成新口令（下一笔请求 / WS 都用它）
    expect(getToken()).toBe('tok-new');
    // ② 会话状态同步
    expect(authEnabled.value).toBe(true);
    expect(session.authRequired.value).toBe(true);
    expect(session.authenticated.value).toBe(true);
    // ③ WS 重启，且 start 那一刻 authStore 里已是新口令
    expect(reconnect.log).toEqual(['stop', 'start']);
    expect(reconnect.tokenSeenOnStart).toBe('tok-new');
    // 表单回填后端返回的权威值
    expect(auth.token.value).toBe('tok-new');
  });

  it('保存关闭：不再要求 token（本地口令清掉、authRequired/authEnabled=false），仍重启 WS', async () => {
    setToken('tok-old');
    authEnabled.value = true;
    const session = useAuthSession();
    session.authRequired.value = true;
    getAuthConfig.mockResolvedValueOnce({ enabled: true, token: 'tok-old' });
    const auth = useAuthSettings();
    await auth.load();

    auth.enabled.value = false;
    updateAuthConfig.mockResolvedValueOnce({ enabled: false, token: 'tok-old' });

    const result = await auth.save();

    expect(result.ok).toBe(true);
    expect(updateAuthConfig).toHaveBeenCalledWith({ enabled: false, token: 'tok-old' });
    expect(getToken()).toBeNull();
    expect(authEnabled.value).toBe(false);
    expect(session.authRequired.value).toBe(false);
    expect(session.authenticated.value).toBe(true);
    expect(reconnect.log).toEqual(['stop', 'start']);
  });

  it('保存失败：不改 token / 会话状态、不重连（不做假成功）', async () => {
    setToken('tok-old');
    authEnabled.value = false;
    const session = useAuthSession();
    session.authRequired.value = false;
    const auth = useAuthSettings();
    await auth.load();

    auth.enabled.value = true;
    auth.token.value = 'tok-new';
    updateAuthConfig.mockRejectedValueOnce(new Error('Request failed: 500'));

    const result = await auth.save();

    expect(result.ok).toBe(false);
    expect(getToken()).toBe('tok-old');
    expect(authEnabled.value).toBe(false);
    expect(session.authRequired.value).toBe(false);
    expect(reconnect.log).toEqual([]);
  });
});
