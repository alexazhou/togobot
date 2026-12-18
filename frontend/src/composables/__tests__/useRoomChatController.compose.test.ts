/**
 * #630：`canCompose === false`（观察模式 / 团队停用）时，控制器**必须**在提交口挡住：
 * 不只是界面不给输入框 —— 即便有路径硬触发 `handleSubmit`，也不能发出请求（那条
 * 「点了才 400 → 全局请求失败弹窗」的路就是这么来的）。PC 与手机端共用本控制器。
 */
import { describe, expect, it, vi } from 'vitest';
import { defineComponent, ref } from 'vue';
import { mount } from '@vue/test-utils';
import { useRoomChatController } from '../useRoomChatController';

const { postRoomMessageMock } = vi.hoisted(() => ({ postRoomMessageMock: vi.fn() }));

vi.mock('../../api', () => ({
  postRoomMessage: postRoomMessageMock,
  escalateMessageToImmediate: vi.fn(),
}));

/** 控制器里有 `onBeforeUnmount`（图片附件清理），所以挂在真组件实例的 setup 里跑。 */
function mountController(canCompose: boolean) {
  let controller!: ReturnType<typeof useRoomChatController>;
  const wrapper = mount(defineComponent({
    setup() {
      controller = useRoomChatController({
        teamId: 1,
        roomId: 50,
        draft: ref('能发出去的文字'),
        canCompose,
        t: (key) => key,
      });
      return () => null;
    },
  }));
  return { controller, wrapper };
}

describe('#630 不可发言时控制器不发请求', () => {
  it('观察模式（canCompose=false）：canSendMessage 为 false，提交也不调接口', async () => {
    postRoomMessageMock.mockReset();
    const { controller, wrapper } = mountController(false);

    expect(controller.canSendMessage.value).toBe(false);
    await expect(controller.handleSubmit()).resolves.toBe(false);
    expect(postRoomMessageMock).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it('可发言（canCompose=true）：照常提交（对照组，防「一律拦住」）', async () => {
    postRoomMessageMock.mockReset();
    postRoomMessageMock.mockResolvedValue(undefined);
    const { controller, wrapper } = mountController(true);

    expect(controller.canSendMessage.value).toBe(true);
    await expect(controller.handleSubmit()).resolves.toBe(true);
    expect(postRoomMessageMock).toHaveBeenCalledWith(50, '能发出去的文字', false, []);
    wrapper.unmount();
  });
});
