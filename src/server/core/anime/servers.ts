import path from 'node:path';
import {
  DEAD_HTML_RE,
  REAL_CAPTCHA_RE,
  extractMp4UploadDirect,
  getHostname,
  verifyStream200,
} from './extractors/common.js';
import {
  BUILTIN_SERVER_PLUGINS,
  loadServerPluginsFromDir,
  normalizeServerPlugin,
} from './extractors/index.js';
import { recordHealthRateLimited } from './healthIndex.js';
import {
  DEFAULT_PLUGIN_PRIORITY,
  type EmbedType,
  type ExtractedStream,
  type ServerEntry,
  type ServerLang,
  type ServerPluginManifest,
} from './types.js';

export {
  DEAD_HTML_RE,
  DEFAULT_PLUGIN_PRIORITY,
  REAL_CAPTCHA_RE,
  extractMp4UploadDirect,
  loadServerPluginsFromDir,
  normalizeServerPlugin,
  verifyStream200,
  type EmbedType,
  type ExtractedStream,
  type ServerEntry,
  type ServerLang,
  type ServerPluginManifest,
};

function sortRegistry(list: ServerEntry[]): void {
  list.sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));
}

/**
 * Registro único de extractores por host, alimentado por `ServerPluginManifest`.
 * Un host nuevo = un módulo aislado bajo `extractors/` o `plugins/extractors/`.
 * Prioridad por defecto para plugins sin `priority`: `DEFAULT_PLUGIN_PRIORITY = 120`.
 */
export const ANIME_SERVER_REGISTRY: ServerEntry[] = [];

for (const manifest of BUILTIN_SERVER_PLUGINS) {
  const normalized = normalizeServerPlugin(manifest);
  if (normalized) ANIME_SERVER_REGISTRY.push(normalized);
}
sortRegistry(ANIME_SERVER_REGISTRY);

export function registerServerPlugin(manifest: ServerPluginManifest): ServerEntry | null {
  const normalized = normalizeServerPlugin(manifest);
  if (!normalized) return null;
  const idx = ANIME_SERVER_REGISTRY.findIndex((e) => e.id === normalized.id);
  if (idx >= 0) ANIME_SERVER_REGISTRY[idx] = normalized;
  else ANIME_SERVER_REGISTRY.push(normalized);
  sortRegistry(ANIME_SERVER_REGISTRY);
  return normalized;
}

export async function loadExternalServerPlugins(dirPath?: string): Promise<ServerEntry[]> {
  const resolvedDir =
    dirPath ||
    process.env.CINECAST_PLUGINS_DIR ||
    path.join(process.cwd(), 'plugins', 'extractors');
  const loaded = await loadServerPluginsFromDir(resolvedDir);
  const registered: ServerEntry[] = [];
  for (const entry of loaded) {
    const r = registerServerPlugin(entry);
    if (r) registered.push(r);
  }
  return registered;
}

export function matchServerEntry(rawUrl: string): ServerEntry | null {
  const host = getHostname(rawUrl);
  if (!host) return null;
  for (const entry of ANIME_SERVER_REGISTRY) {
    if (entry.hostPattern.test(host)) return entry;
  }
  return null;
}

export function getServerIdFromUrl(rawUrl: string): string {
  const entry = matchServerEntry(rawUrl);
  if (entry) return entry.id;
  const host = getHostname(rawUrl);
  return host || 'unknown';
}

export function getServerPriorityForUrl(rawUrl: string): number {
  const entry = matchServerEntry(rawUrl);
  return entry ? entry.priority : 999;
}

/**
 * Ejecuta el extractor/validador correspondiente del registro único.
 * Nunca devuelve un iframe crudo sin validar: si el host no está registrado o falla la validación, devuelve null.
 */
export async function extractViaRegistry(
  rawUrl: string,
  referer?: string,
  healthContext?: { source: string; lang?: string }
): Promise<{ entry: ServerEntry; stream: ExtractedStream } | null> {
  const entry = matchServerEntry(rawUrl);
  if (!entry) return null;
  const stream = await entry.extract(rawUrl, referer);
  if (!stream) return null;
  if (!stream.ok) {
    if (stream.deadReason === 'rate_limited') {
      recordHealthRateLimited(
        healthContext?.source || 'registry',
        entry.id,
        healthContext?.lang || entry.lang
      );
    }
    return null;
  }
  return { entry, stream };
}
