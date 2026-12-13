import {
  createMobileThemeController,
  resolveExtendedThemeMode,
  resolveStoredMobileTheme,
  type ExtendedThemeMode,
  type ResolvedThemeMode,
} from '../../composables/useThemeManager';

export type MobileThemeMode = ExtendedThemeMode;
export type { ResolvedThemeMode };

export const resolveMode = resolveExtendedThemeMode;
export const resolveStoredTheme = resolveStoredMobileTheme;

const controller = createMobileThemeController();
export const useMobileTheme = controller.useMobileTheme;
