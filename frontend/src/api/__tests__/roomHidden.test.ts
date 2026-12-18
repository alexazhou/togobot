import { beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizeRoom } from '../normalizers/room';
import { buildMemberPlaceholderRoom } from '../../realtime/memberPlaceholderRooms';
import { setTeamRoomHidden } from '../rooms';
import { clearToken } from '../../authStore';

/**
 * #634：「不显示该聊天」(hide) 的字段归一化 + 接口契约。
 *
 * 判据钉三件可指认的事：
 * 1. `gt_room.hidden` 是 SQLite 的布尔列，下行可能是 `true` / `1` / 脏值 / 缺省 ——
 *    只有「真是 true / 1」才当已隐藏，其余一律按显示算（安全侧：多显示一间不会让人找不到房间，
 *    反过来把正常房间当成隐藏则会「房间凭空消失」）。
 * 2. 占位条目（没有控制房的在职成员合成块）恒为 `hidden: false` —— 它没有真实房间，不可被隐藏。
 * 3. `setTeamRoomHidden` 打的是 `POST /teams/{team_id}/rooms/{room_id}/hide.json` + `{ hidden }`；
 *    回显缺失 / 类型不对时退回「请求意图」，不凭 undefined 乱判。
 */
function rawRoom(overrides: Record<string, unknown> = {}) {
  return {
    gt_room: { id: 3, name: 'general', type: 'group', tags: [] },
    state: 'idle',
    need_scheduling: false,
    current_turn_agent_id: null,
    agents: [],
    agent_read_index: {},
    ...overrides,
  } as never;
}

describe('#634 normalizeRoom：hidden 归一化', () => {
  it('true 原样为 true', () => {
    expect(normalizeRoom(rawRoom({ gt_room: { id: 3, name: 'general', type: 'group', tags: [], hidden: true } })).hidden).toBe(true);
  });

  it('SQLite 的 1 也按已隐藏算', () => {
    expect(normalizeRoom(rawRoom({ gt_room: { id: 3, name: 'general', type: 'group', tags: [], hidden: 1 } })).hidden).toBe(true);
  });

  it('false / 0 / 缺省 / 脏值一律按显示（false）算', () => {
    const hides = [
      false,
      0,
      null,
      undefined,
      'true',
      '1',
      [],
      {},
      2,
    ];
    for (const hidden of hides) {
      const room = normalizeRoom(rawRoom({ gt_room: { id: 3, name: 'general', type: 'group', tags: [], hidden } }));
      expect(room.hidden, `hidden=${JSON.stringify(hidden)} 应归一化为 false`).toBe(false);
    }
    expect(normalizeRoom(rawRoom()).hidden).toBe(false);
  });
});

describe('#634 占位条目不可隐藏', () => {
  it('buildMemberPlaceholderRoom 的 hidden 恒为 false', () => {
    const placeholder = buildMemberPlaceholderRoom({
      id: 9,
      name: 'ninth',
      i18n: {},
      model: '',
      status: 'idle',
    } as never);
    expect(placeholder.hidden).toBe(false);
    expect(placeholder.placeholder_agent_id).toBe(9);
  });
});

describe('#634 setTeamRoomHidden 接口契约', () => {
  function jsonResponse(payload: unknown, status = 200): Response {
    return new Response(JSON.stringify(payload), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }

  beforeEach(() => {
    clearToken();
    vi.restoreAllMocks();
  });

  it('POST /teams/{team}/rooms/{room}/hide.json，body 为 { hidden }', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ hidden: true, status: 'hidden' }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await setTeamRoomHidden(7, 42, true);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain('/teams/7/rooms/42/hide.json');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({ hidden: true });
    expect(result).toEqual({ hidden: true, status: 'hidden' });
  });

  it('解除隐藏传 hidden: false，回显 false', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ hidden: false }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await setTeamRoomHidden(7, 42, false);

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({ hidden: false });
    expect(result.hidden).toBe(false);
  });

  it('回显缺失 / 非布尔 → 退回请求意图（2xx 已表示服务端受理），不凭 undefined 乱判', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({})));
    expect((await setTeamRoomHidden(7, 42, true)).hidden).toBe(true);

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ hidden: 'yes' })));
    expect((await setTeamRoomHidden(7, 42, false)).hidden).toBe(false);
  });

  it('服务端回显与请求相反时以回显为准（本地 store 跟服务端真值走）', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ hidden: false })));
    expect((await setTeamRoomHidden(7, 42, true)).hidden).toBe(false);
  });
});
