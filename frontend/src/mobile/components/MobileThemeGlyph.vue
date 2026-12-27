<script setup lang="ts">
/**
 * 手机端主题图标字形的**唯一来源**（#766）。
 *
 * 会话页顶栏 / 任务页头部的 `MobileThemeButton` 与系统设置页右上角的
 * `SettingsThemeShortcut` 共用这一份 svg：两处各画一套迟早会漂成
 * 「暗色下一边太阳、一边月亮」，同一块屏上两套口径（#766 截图 487 就是这么来的）。
 *
 * 字形语义 = 「点一下会切到哪」（沿用会话页 / 任务页一直以来的口径）：
 * - 当前实际是暗（`dark`）→ 太阳：点一下切亮色
 * - 当前实际是亮（`dark === false`）→ 月亮：点一下切暗色
 *
 * 只看**实际生效**的外观（`resolve` 之后的 dark/light），与模式是手动指定还是
 * 「跟随系统」无关 —— 「跟随系统」由调用方自己的附加标记（虚线边 + 小点）表达。
 */
defineProps<{
  /** 当前实际生效的外观是否为暗色。 */
  dark: boolean;
}>();
</script>

<template>
  <svg viewBox="0 0 24 24" class="mx-theme-glyph" :data-icon="dark ? 'sun' : 'moon'" aria-hidden="true">
    <!-- 当前实际是暗色 → 太阳（点一下切到亮色） -->
    <template v-if="dark">
      <circle cx="12" cy="12" r="4.2" fill="none" stroke="currentColor" stroke-width="1.8" />
      <path
        d="M12 3v2.2M12 18.8V21M3 12h2.2M18.8 12H21M5.6 5.6l1.6 1.6M16.8 16.8l1.6 1.6M18.4 5.6l-1.6 1.6M7.2 16.8l-1.6 1.6"
        fill="none"
        stroke="currentColor"
        stroke-width="1.7"
        stroke-linecap="round"
      />
    </template>
    <!-- 当前实际是亮色 → 月亮（点一下切到暗色） -->
    <path
      v-else
      d="M20 14.2A8.2 8.2 0 0 1 9.8 4a8.6 8.6 0 1 0 10.2 10.2z"
      fill="none"
      stroke="currentColor"
      stroke-width="1.8"
      stroke-linejoin="round"
    />
  </svg>
</template>
