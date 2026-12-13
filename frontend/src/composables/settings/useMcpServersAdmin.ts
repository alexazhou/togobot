import { ref } from 'vue';
import {
  deleteMcpServer,
  listMcpServers,
  saveMcpServer,
  setMcpServerEnabled,
  type McpServerEntry,
} from '../../api';

export type McpServerSavePayload = Parameters<typeof saveMcpServer>[0];

/** 与后端 `mask_config_value` 同口径：首个空格/冒号前 token（≤8 字符）+ `***`。 */
export function maskMcpConfigValue(value: string): string {
  if (!value) {
    return '***';
  }
  const token = value.split(/[\s:]/, 1)[0] || '';
  const prefix = token.slice(0, 8);
  if (value.length <= prefix.length) {
    return '***';
  }
  return `${prefix}***`;
}

export function formatMaskedMcpCredentials(entry: McpServerEntry): string {
  const creds = entry.config;
  if (!creds || Object.keys(creds).length === 0) {
    return '—';
  }
  const masked: Record<string, Record<string, string>> = {};
  for (const [layer, values] of Object.entries(creds)) {
    masked[layer] = Object.fromEntries(
      Object.entries(values ?? {}).map(([key, value]) => [key, maskMcpConfigValue(String(value))]),
    );
  }
  return JSON.stringify(masked);
}

export function formatFullMcpCredentials(entry: McpServerEntry): string {
  const creds = entry.config;
  if (!creds || Object.keys(creds).length === 0) {
    return '—';
  }
  return JSON.stringify(creds, null, 2);
}

export function formatMcpKindLabel(
  entry: Pick<McpServerEntry, 'kind' | 'protocol'>,
  t: (key: string) => string,
): string {
  const kindText = entry.kind === 'mcp'
    ? t('settings.mcpServers.mcpServersKindMcp')
    : entry.kind === 'openapi'
      ? t('settings.mcpServers.mcpServersKindOpenapi')
      : entry.kind === 'graphql'
        ? t('settings.mcpServers.mcpServersKindGraphql')
        : entry.kind;
  if (entry.kind !== 'mcp' || !entry.protocol) {
    return kindText;
  }
  const protocolText = entry.protocol === 'stdio'
    ? t('settings.mcpServers.mcpServersProtocolStdio')
    : entry.protocol === 'sse'
      ? t('settings.mcpServers.mcpServersProtocolSse')
      : entry.protocol === 'streamable_http'
        ? t('settings.mcpServers.mcpServersProtocolStreamable')
        : entry.protocol;
  return `${kindText} · ${protocolText}`;
}

/**
 * 跨端共享 MCP 服务列表加载、保存、删除、启停逻辑。
 */
export function useMcpServersAdmin() {
  const servers = ref<McpServerEntry[]>([]);
  const isLoading = ref(false);
  const loadFailed = ref(false);
  const isSubmitting = ref(false);
  const showFullCredentials = ref(false);

  async function load(): Promise<boolean> {
    isLoading.value = true;
    loadFailed.value = false;
    try {
      servers.value = await listMcpServers();
      return true;
    } catch (error) {
      console.error('[useMcpServersAdmin] list mcp servers failed', error);
      loadFailed.value = true;
      return false;
    } finally {
      isLoading.value = false;
    }
  }

  async function save(payload: McpServerSavePayload): Promise<{ ok: true } | { ok: false; error: unknown }> {
    isSubmitting.value = true;
    try {
      await saveMcpServer(payload);
      await load();
      return { ok: true };
    } catch (error) {
      console.error('[useMcpServersAdmin] save mcp server failed', error);
      return { ok: false, error };
    } finally {
      isSubmitting.value = false;
    }
  }

  async function remove(name: string): Promise<{ ok: true } | { ok: false; error: unknown }> {
    try {
      await deleteMcpServer(name);
      await load();
      return { ok: true };
    } catch (error) {
      console.error('[useMcpServersAdmin] delete mcp server failed', error);
      return { ok: false, error };
    }
  }

  async function setEnabled(name: string, next: boolean): Promise<{ ok: true } | { ok: false; error: unknown }> {
    try {
      await setMcpServerEnabled(name, next);
      await load();
      return { ok: true };
    } catch (error) {
      console.error('[useMcpServersAdmin] toggle mcp server enabled failed', error);
      return { ok: false, error };
    }
  }

  return {
    servers,
    isLoading,
    loadFailed,
    isSubmitting,
    showFullCredentials,
    load,
    save,
    remove,
    setEnabled,
  };
}
