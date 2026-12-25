import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  DEFAULT_PLUGIN_PRIORITY,
  type EmbedType,
  type ServerEntry,
  type ServerLang,
  type ServerPluginManifest,
} from '../types.js';
import do7goPlugin from './do7go.js';
import doodstreamPlugin from './doodstream.js';
import filemoonPlugin from './filemoon.js';
import listeamedPlugin from './listeamed.js';
import luluPlugin from './lulu.js';
import mp4uploadPlugin from './mp4upload.js';
import mxdropPlugin from './mxdrop.js';
import okPlugin from './ok.js';
import sendvidPlugin from './sendvid.js';
import streamwishPlugin from './streamwish.js';
import uqloadPlugin from './uqload.js';
import voePlugin from './voe.js';
import youruploadPlugin from './yourupload.js';

const VALID_LANGS = new Set<ServerLang>(['latino', 'sub', 'es']);
const VALID_EMBED_TYPES = new Set<EmbedType>(['hls', 'mp4', 'iframe']);
const SUPPORTED_EXT_RE = /\.(?:m?js|cjs|ts)$/i;
const SKIP_BASENAMES = new Set(['index', 'common', 'doodmxdrop']);

/**
 * Plugins built-in importados estáticamente para garantizar bundling completo en esbuild (`electron/core.cjs`).
 * Un host nuevo = un archivo aislado con su `ServerPluginManifest`. Cero lógica nueva en el core.
 */
export const BUILTIN_SERVER_PLUGINS: ServerPluginManifest[] = [
  filemoonPlugin,
  voePlugin,
  mxdropPlugin,
  do7goPlugin,
  uqloadPlugin,
  sendvidPlugin,
  okPlugin,
  streamwishPlugin,
  mp4uploadPlugin,
  youruploadPlugin,
  doodstreamPlugin,
  listeamedPlugin,
  luluPlugin,
];

export function normalizeServerPlugin(raw: unknown): ServerEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Partial<ServerPluginManifest>;

  const id = typeof candidate.id === 'string' ? candidate.id.trim() : '';
  if (!id) return null;

  let hostPattern: RegExp | null = null;
  if (candidate.hostPattern instanceof RegExp) {
    hostPattern = candidate.hostPattern;
  } else if (typeof candidate.hostPattern === 'string' && candidate.hostPattern.trim()) {
    try {
      hostPattern = new RegExp(candidate.hostPattern.trim(), 'i');
    } catch {
      return null;
    }
  }
  if (!hostPattern) return null;

  if (!candidate.lang || !VALID_LANGS.has(candidate.lang)) return null;
  if (!candidate.embedType || !VALID_EMBED_TYPES.has(candidate.embedType)) return null;
  if (typeof candidate.extract !== 'function') return null;

  const priority =
    typeof candidate.priority === 'number' && Number.isFinite(candidate.priority)
      ? candidate.priority
      : DEFAULT_PLUGIN_PRIORITY;

  const needsReferer =
    typeof candidate.needsReferer === 'boolean' ? candidate.needsReferer : true;

  return {
    id,
    hostPattern,
    lang: candidate.lang,
    priority,
    embedType: candidate.embedType,
    needsReferer,
    extract: candidate.extract.bind(candidate),
  };
}

function extractManifestsFromModule(mod: Record<string, unknown>): unknown[] {
  const candidates: unknown[] = [];
  for (const key of ['default', 'plugin', 'manifest']) {
    if (key in mod && mod[key] !== undefined) {
      const val = mod[key];
      if (Array.isArray(val)) candidates.push(...val);
      else candidates.push(val);
    }
  }
  return candidates;
}

/**
 * Carga plugins externos desde una carpeta (`plugins/extractors` o `CINECAST_PLUGINS_DIR`).
 * Cada archivo exporta `default`, `plugin` o `manifest` cumpliendo `ServerPluginManifest`
 * (si omite `priority`, toma `DEFAULT_PLUGIN_PRIORITY = 120`).
 * Nunca rompe el arranque por una carpeta inexistente o un plugin malformado.
 */
export async function loadServerPluginsFromDir(dirPath: string): Promise<ServerEntry[]> {
  if (!dirPath || !fs.existsSync(dirPath)) return [];

  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch (err: any) {
    console.warn(`[plugins] Error leyendo carpeta ${dirPath}:`, err?.message);
    return [];
  }

  const files = entries
    .filter((e) => e.isFile())
    .map((e) => e.name)
    .filter((name) => {
      if (name.startsWith('.') || /\.d\.ts$/i.test(name)) return false;
      if (!SUPPORTED_EXT_RE.test(name)) return false;
      const base = path.basename(name, path.extname(name)).toLowerCase();
      return !SKIP_BASENAMES.has(base);
    })
    .sort((a, b) => a.localeCompare(b));

  const loaded: ServerEntry[] = [];
  const seenIds = new Set<string>();

  for (const fileName of files) {
    const fullPath = path.join(dirPath, fileName);
    try {
      const mod = (await import(pathToFileURL(fullPath).href)) as Record<string, unknown>;
      const rawItems = extractManifestsFromModule(mod);
      let fileAccepted = 0;
      for (const item of rawItems) {
        const normalized = normalizeServerPlugin(item);
        if (!normalized) continue;
        if (seenIds.has(normalized.id)) continue;
        seenIds.add(normalized.id);
        loaded.push(normalized);
        fileAccepted += 1;
      }
      if (fileAccepted === 0) {
        console.warn(`[plugins] Plugin omitido (manifiesto inválido): ${fullPath}`);
      }
    } catch (err: any) {
      console.warn(`[plugins] Error cargando plugin ${fullPath}:`, err?.message);
    }
  }

  loaded.sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));
  return loaded;
}
