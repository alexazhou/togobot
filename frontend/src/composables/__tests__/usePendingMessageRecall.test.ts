/**
 * #716 待读消息撤回的共用控制器（`usePendingMessageRecall`）+ 聊天控制器接线。
 *
 * 契约（step1 §3 / step2 §3）：
 * - 成功：本地摘掉该条 + 会话列表联动（走 `applyRoomMessageRemoved`）、回调 `onRecalled`；
 *   带图片附件时**额外**给一条 image 类提示（图片需重选），不当作错误。
 * - `message_not_found`：连点 / 重试时后端已删过 ⇒ 按**幂等成功**处理（本地也摘掉、不提示、不回填）；
 * - `message_already_read`：提示「该消息已被 Agent 读取，无法撤回」；
 * - 其它（含网络异常）：提示「消息撤回失败」；
 * - `canRecall === false`（非控制房）：不发请求；
 * - 撤回中 `recallingIds` 含该条，结束（含失败）后清除。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, ref } from 'vue';
import { mount } from '@vue/test-utils';
import { ApiError } from '../../api/client';
import { usePendingMessageRecall } from '../usePendingMessageRecall';
import type { PendingRecallNoticeKind, RecalledMessageSnapshot } from '../usePendingMessageRecall';
import {
  clearRuntimeStore,
  getRoomMessages,
  getTeamRooms,
  seedRoomMessages,
  seedTeamRooms,
} from '../../realtime/runtimeStore';
import type { MessageInfo, RoomState } from '../../types';

const { recallRoomMessageMock } = vi.hoisted(() => ({ recallRoomMessageMock: vi.fn() }));

vi.mock('../../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api')>();
  return { ...actual, recallRoomMessage: recallRoomMessageMock };
});

import { useRoomChatController } from '../useRoomChatController';

function createRoom(overrides: Partial<RoomState> = {}): RoomState {
  return {
    room_id: 50,
    room_name: 'control',
    i18n: {},
    room_type: 'private',
    state: 'scheduling',
    need_scheduling: true,
    agents: [1],
    current_turn_agent_id: 1,
    preview: '旧预览',
    unread: 1,
    ...overrides,
  };
}

function createMessage(overrides: Partial<MessageInfo> = {}): MessageInfo {
  return {
    db_id: 21,
    sender_id: -1,
    sender_display_name: 'OPERATOR',
    content: '待撤回的指令',
    time: '2026-05-08T00:00:00Z',
    seq: 5,
    insert_immediately: false,
    ...overrides,
  };
}

function recallResult(overrides: Record<string, unknown> = {}) {
  return {
    status: 'ok',
    room_id: 50,
    message_id: 21,
    seq: 5,
    latest_message: null,
    operator_unread: 0,
    operator_read_index: null,
    agent_read_index: { '1': 4 },
    state: 'idle',
    current_turn_agent_id: null,
    need_scheduling: false,
    ...overrides,
  };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeController(overrides: {
  canRecall?: boolean;
  messages?: MessageInfo[];
  roomId?: number | null;
} = {}) {
  const notices: { message: string; kind: PendingRecallNoticeKind }[] = [];
  const recalled: RecalledMessageSnapshot[] = [];
  const messages = overrides.messages ?? [createMessage()];

  const controller = usePendingMessageRecall({
    teamId: 7,
    roomId: overrides.roomId === undefined ? 50 : overrides.roomId,
    canRecall: overrides.canRecall ?? true,
    findMessage: (dbId) => messages.find((item) => item.db_id === dbId) ?? null,
    onNotice: (message, kind) => notices.push({ message, kind }),
    onRecalled: (snapshot) => recalled.push(snapshot),
    t: (key, params) => (params ? `${key}:${JSON.stringify(params)}` : key),
  });

  return { controller, notices, recalled };
}

afterEach(() => {
  recallRoomMessageMock.mockReset();
  clearRuntimeStore();
});

describe('usePendingMessageRecall', () => {
  it('成功：本地摘掉该条 + 会话列表联动 + 回调快照；无图时不给 image 提示', async () => {
    seedTeamRooms(7, [createRoom()]);
    seedRoomMessages(50, [createMessage({ db_id: 21 }), createMessage({ db_id: 22, content: '第二条' })]);
    recallRoomMessageMock.mockResolvedValue(recallResult());

    const { controller, notices, recalled } = makeController();
    await controller.handleRecallMessage(21);

    expect(recallRoomMessageMock).toHaveBeenCalledWith(50, 21);
    expect(getRoomMessages(50).map((item) => item.db_id)).toEqual([22]);
    const room = getTeamRooms(7).find((item) => item.room_id === 50)!;
    expect(room.preview).toBe('暂无消息');
    expect(recalled).toEqual([{ content: '待撤回的指令', attachmentCount: 0 }]);
    // 开头的空串是「清除旧提示」，这里只看有没有真的给出图片提示。
    expect(notices.filter((item) => item.kind === 'image' && item.message !== '')).toEqual([]);
    expect(controller.recallingIds.value).toEqual([]);
  });

  it('带图片附件：撤回成功后给一条 image 提示（图片张数），不算错误', async () => {
    seedTeamRooms(7, [createRoom()]);
    seedRoomMessages(50, [createMessage({
      db_id: 21,
      attachments: [
        { resource_id: 1, filename: 'a.png', mime_type: 'image/png' },
        { resource_id: 2, filename: 'b.png', mime_type: 'image/png' },
      ],
    })]);
    recallRoomMessageMock.mockResolvedValue(recallResult());

    const withImages = createMessage({
      db_id: 21,
      attachments: [
        { resource_id: 1, filename: 'a.png', mime_type: 'image/png' },
        { resource_id: 2, filename: 'b.png', mime_type: 'image/png' },
      ],
    });
    const { controller, notices } = makeController({ messages: [withImages] });
    await controller.handleRecallMessage(21);

    expect(notices.filter((item) => item.kind === 'image' && item.message !== '')).toHaveLength(1);
    expect(notices[notices.length - 1]!.message).toContain('chat.recallImagesNotice');
    expect(notices[notices.length - 1]!.message).toContain('"count":2');
  });

  it('message_not_found：按幂等成功处理 —— 本地也摘掉、不提示、不回填', async () => {
    seedTeamRooms(7, [createRoom()]);
    seedRoomMessages(50, [createMessage({ db_id: 21 }), createMessage({ db_id: 22, content: '第二条' })]);
    recallRoomMessageMock.mockRejectedValue(new ApiError('Request failed: 400 NOT_FOUND', 'message_not_found', 400));

    const { controller, notices, recalled } = makeController();
    await controller.handleRecallMessage(21);

    expect(getRoomMessages(50).map((item) => item.db_id)).toEqual([22]);
    expect(recalled).toEqual([]);
    expect(notices.filter((item) => item.message !== '')).toEqual([]);
    expect(controller.recallingIds.value).toEqual([]);
  });

  it('message_already_read：提示「该消息已被 Agent 读取，无法撤回」，本地不动', async () => {
    seedTeamRooms(7, [createRoom()]);
    seedRoomMessages(50, [createMessage({ db_id: 21 })]);
    recallRoomMessageMock.mockRejectedValue(
      new ApiError('Request failed: 400 ALREADY_READ', 'message_already_read', 400),
    );

    const { controller, notices, recalled } = makeController();
    await controller.handleRecallMessage(21);

    expect(notices[notices.length - 1]).toEqual({ message: 'chat.recallAlreadyRead', kind: 'error' });
    expect(getRoomMessages(50).map((item) => item.db_id)).toEqual([21]);
    expect(recalled).toEqual([]);
    expect(controller.recallingIds.value).toEqual([]);
  });

  it('其它错误（含网络异常）：提示「消息撤回失败」并清除撤回中状态', async () => {
    seedTeamRooms(7, [createRoom()]);
    seedRoomMessages(50, [createMessage({ db_id: 21 })]);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    recallRoomMessageMock.mockRejectedValue(new Error('network down'));

    const { controller, notices, recalled } = makeController();
    await controller.handleRecallMessage(21);

    expect(notices[notices.length - 1]).toEqual({ message: 'chat.recallFailed', kind: 'error' });
    expect(recalled).toEqual([]);
    expect(controller.recallingIds.value).toEqual([]);
    errorSpy.mockRestore();
  });

  it('canRecall=false（非控制房）：不发请求，也不改变任何状态', async () => {
    seedTeamRooms(7, [createRoom()]);
    seedRoomMessages(50, [createMessage({ db_id: 21 })]);

    const { controller } = makeController({ canRecall: false });
    await controller.handleRecallMessage(21);

    expect(recallRoomMessageMock).not.toHaveBeenCalled();
    expect(getRoomMessages(50).map((item) => item.db_id)).toEqual([21]);
    expect(controller.recallingIds.value).toEqual([]);
  });

  it('撤回中 recallingIds 含该条，且同一条重复触发不会二次发请求', async () => {
    seedTeamRooms(7, [createRoom()]);
    seedRoomMessages(50, [createMessage({ db_id: 21 })]);
    const deferred = createDeferred<ReturnType<typeof recallResult>>();
    recallRoomMessageMock.mockReturnValue(deferred.promise);

    const { controller } = makeController();
    const first = controller.handleRecallMessage(21);
    expect(controller.recallingIds.value).toEqual([21]);

    await controller.handleRecallMessage(21);
    expect(recallRoomMessageMock).toHaveBeenCalledTimes(1);

    deferred.resolve(recallResult());
    await first;
    expect(controller.recallingIds.value).toEqual([]);
  });

  it('开始撤回时先清掉两类旧提示（空串表示清除）', async () => {
    seedTeamRooms(7, [createRoom()]);
    seedRoomMessages(50, [createMessage({ db_id: 21 })]);
    recallRoomMessageMock.mockResolvedValue(recallResult());

    const { controller, notices } = makeController();
    await controller.handleRecallMessage(21);

    expect(notices.slice(0, 2)).toEqual([
      { message: '', kind: 'error' },
      { message: '', kind: 'image' },
    ]);
  });
});

describe('useRoomChatController 接线（#716）', () => {
  function mountChatController(options: { draft?: string; canRecall?: boolean; messages?: MessageInfo[] } = {}) {
    const draft = ref(options.draft ?? '');
    const seen: { recallImageNotice: string; sendError: string } = { recallImageNotice: '', sendError: '' };
    let controller!: ReturnType<typeof useRoomChatController>;
    const wrapper = mount(defineComponent({
      setup() {
        controller = useRoomChatController({
          teamId: 7,
          roomId: 50,
          draft,
          canCompose: true,
          canRecall: options.canRecall ?? true,
          findMessage: (dbId) => (options.messages ?? [createMessage()]).find((item) => item.db_id === dbId) ?? null,
          t: (key, params) => (params ? `${key}:${JSON.stringify(params)}` : key),
          onError: (msg) => { seen.sendError = msg; },
        });
        return () => null;
      },
    }));
    return { controller, wrapper, draft, seen };
  }

  it('空草稿才回填：撤回成功后草稿变成被撤回消息的原文', async () => {
    seedTeamRooms(7, [createRoom()]);
    seedRoomMessages(50, [createMessage({ db_id: 21 })]);
    recallRoomMessageMock.mockResolvedValue(recallResult());

    const { controller, wrapper, draft } = mountChatController({ draft: '' });
    await controller.handleRecallMessage(21);

    expect(draft.value).toBe('待撤回的指令');
    wrapper.unmount();
  });

  it('已有草稿不覆盖（用户正在写的内容不能被退回的消息顶掉）', async () => {
    seedTeamRooms(7, [createRoom()]);
    seedRoomMessages(50, [createMessage({ db_id: 21 })]);
    recallRoomMessageMock.mockResolvedValue(recallResult());

    const { controller, wrapper, draft } = mountChatController({ draft: '我正在写的新指令' });
    await controller.handleRecallMessage(21);

    expect(draft.value).toBe('我正在写的新指令');
    wrapper.unmount();
  });

  it('带图撤回：image 提示走 imageNotice 通道，不占错误通道', async () => {
    seedTeamRooms(7, [createRoom()]);
    seedRoomMessages(50, [createMessage({ db_id: 21, attachments: [{ resource_id: 1, filename: 'a.png', mime_type: 'image/png' }] })]);
    recallRoomMessageMock.mockResolvedValue(recallResult());

    const withImage = createMessage({
      db_id: 21,
      attachments: [{ resource_id: 1, filename: 'a.png', mime_type: 'image/png' }],
    });
    const { controller, wrapper, seen } = mountChatController({ draft: '', messages: [withImage] });
    await controller.handleRecallMessage(21);

    expect(controller.imageNotice.value).toContain('chat.recallImagesNotice');
    expect(seen.sendError).toBe('');
    wrapper.unmount();
  });

  it('已读失败：错误提示走 reportError（宿主显示在错误条）', async () => {
    seedTeamRooms(7, [createRoom()]);
    seedRoomMessages(50, [createMessage({ db_id: 21 })]);
    recallRoomMessageMock.mockRejectedValue(
      new ApiError('Request failed: 400 ALREADY_READ', 'message_already_read', 400),
    );

    const { controller, wrapper, seen } = mountChatController({ draft: '' });
    await controller.handleRecallMessage(21);

    expect(seen.sendError).toBe('chat.recallAlreadyRead');
    wrapper.unmount();
  });
});
