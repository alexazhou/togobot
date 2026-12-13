import { computed, ref, watch } from 'vue';
import { darkTheme, lightTheme, themeMode } from '../appUiState';
import {
  normalizeDarkTheme,
  normalizeLightTheme,
  type ThemeMode,
  type ThemePresetId,
} from '../theme/presets';
import { syncWindowsTitlebarTheme } from '../utils/platform';
import { readStorageItem, writeStorageItem } from '../utils/storage';

export type ExtendedThemeMode = 'light' | 'dark' | 'system';
export type ResolvedThemeMode = ThemeMode;

const PC_THEME_STORAGE_KEY = 'theme-mode';
const MOBILE_THEME_STORAGE_KEY = 'mobile-theme-mode';
const LIGHT_THEME_STORAGE_KEY = 'theme-light-preset';
const DARK_THEME_STORAGE_KEY = 'theme-dark-preset';
const SYSTEM_DARK_QUERY = '(prefers-color-scheme: dark)';

export function systemPrefersDark(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia(SYSTEM_DARK_QUERY).matches === true;
}

export function resolveExtendedThemeMode(mode: ExtendedThemeMode): ResolvedThemeMode {
  if (mode === 'system') {
    return systemPrefersDark() ? 'dark' : 'light';
  }
  return mode;
}

export function activePresetForMode(resolved: ResolvedThemeMode): ThemePresetId {
  return resolved === 'light' ? lightTheme.value : darkTheme.value;
}

export function applyResolvedThemeToDom(
  resolved: ResolvedThemeMode,
  options?: { syncPreset?: boolean; syncWindowsTitlebar?: boolean },
): void {
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.theme = resolved;
    if (options?.syncPreset !== false) {
      document.documentElement.dataset.themePreset = activePresetForMode(resolved);
    }
  }
  if (options?.syncWindowsTitlebar) {
    syncWindowsTitlebarTheme(resolved);
  }
}

export function hydrateStoredThemePresets(): void {
  const storedLight = readStorageItem(LIGHT_THEME_STORAGE_KEY);
  const storedDark = readStorageItem(DARK_THEME_STORAGE_KEY);
  if (storedLight !== null) {
    lightTheme.value = normalizeLightTheme(storedLight);
  }
  if (storedDark !== null) {
    darkTheme.value = normalizeDarkTheme(storedDark);
  }
}

/**
 * PC 端两态主题 + 配色预设持久化与 Windows 自定义标题栏同步。
 */
export function usePcThemeManager() {
  const rawMode = readStorageItem(PC_THEME_STORAGE_KEY);
  themeMode.value = rawMode === 'light' ? 'light' : 'dark';
  lightTheme.value = normalizeLightTheme(readStorageItem(LIGHT_THEME_STORAGE_KEY));
  darkTheme.value = normalizeDarkTheme(readStorageItem(DARK_THEME_STORAGE_KEY));

  const activeThemePreset = computed<ThemePresetId>(() => activePresetForMode(themeMode.value));
  const isLightMode = computed(() => themeMode.value === 'light');

  function toggleTheme(): void {
    themeMode.value = themeMode.value === 'dark' ? 'light' : 'dark';
  }

  watch(
    [themeMode, activeThemePreset, lightTheme, darkTheme],
    ([mode, _preset, light, dark]) => {
      writeStorageItem(PC_THEME_STORAGE_KEY, mode);
      writeStorageItem(LIGHT_THEME_STORAGE_KEY, light);
      writeStorageItem(DARK_THEME_STORAGE_KEY, dark);
      applyResolvedThemeToDom(mode, { syncPreset: true, syncWindowsTitlebar: true });
    },
    { immediate: true },
  );

  return {
    themeMode,
    activeThemePreset,
    isLightMode,
    toggleTheme,
  };
}

function asExtendedMode(value: string | null): ExtendedThemeMode | null {
  return value === 'light' || value === 'dark' || value === 'system' ? value : null;
}

export function readStoredMobileThemeMode(): ExtendedThemeMode {
  const own = asExtendedMode(readStorageItem(MOBILE_THEME_STORAGE_KEY));
  if (own) {
    return own;
  }
  return readStorageItem(PC_THEME_STORAGE_KEY) === 'light' ? 'light' : 'dark';
}

export function resolveStoredMobileTheme(): ResolvedThemeMode {
  return resolveExtendedThemeMode(readStoredMobileThemeMode());
}

/**
 * 创建手机端三态主题管理器（独立存储键 `mobile-theme-mode`，首次继承 PC `theme-mode`，并同步 `data-theme-preset`）。
 */
export function createMobileThemeController() {
  hydrateStoredThemePresets();
  const mode = ref<ExtendedThemeMode>(readStoredMobileThemeMode());

  function applyCurrent(): void {
    applyResolvedThemeToDom(resolveExtendedThemeMode(mode.value), { syncPreset: true });
  }

  applyCurrent();

  watch([lightTheme, darkTheme], ([light, dark]) => {
    writeStorageItem(LIGHT_THEME_STORAGE_KEY, light);
    writeStorageItem(DARK_THEME_STORAGE_KEY, dark);
    applyCurrent();
  });

  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    const media = window.matchMedia(SYSTEM_DARK_QUERY);
    const onChange = (): void => {
      if (mode.value === 'system') {
        applyCurrent();
      }
    };
    if (typeof media.addEventListener === 'function') {
      media.addEventListener('change', onChange);
    } else if (typeof media.addListener === 'function') {
      media.addListener(() => onChange());
    }
  }

  function useMobileTheme() {
    const isDark = computed(() => resolveExtendedThemeMode(mode.value) === 'dark');

    function setMode(next: ExtendedThemeMode): void {
      mode.value = next;
      applyCurrent();
      writeStorageItem(MOBILE_THEME_STORAGE_KEY, next);
    }

    function toggle(): void {
      setMode(isDark.value ? 'light' : 'dark');
    }

    return { mode, isDark, setMode, toggle };
  }

  return { useMobileTheme };
}
