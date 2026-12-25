export type ServerLang = 'latino' | 'sub' | 'es';
export type EmbedType = 'hls' | 'mp4' | 'iframe';

export const DEFAULT_PLUGIN_PRIORITY = 120;

export interface ExtractedStream {
  url: string;
  type: EmbedType;
  referer?: string;
  ok: boolean;
  deadReason?: string;
  latencyMs: number;
}

export interface ServerPluginManifest {
  id: string;
  hostPattern: RegExp | string;
  lang: ServerLang;
  priority?: number;
  embedType: EmbedType;
  needsReferer?: boolean;
  extract(url: string, referer?: string): Promise<ExtractedStream | null>;
}

export interface ServerEntry {
  id: string;
  hostPattern: RegExp;
  lang: ServerLang;
  priority: number;
  embedType: EmbedType;
  needsReferer: boolean;
  extract(url: string, referer?: string): Promise<ExtractedStream | null>;
}

export interface AnimeServer {
  id?: string;
  serverId?: string;
  provider: string;
  name: string;
  url: string;
  type: 'hls' | 'mp4' | 'iframe';
  language: 'latino' | 'sub' | 'es';
  referrer?: string;
  audioLangs?: string[];
  qualityScore?: number;
  priority?: number;
  latencyMs?: number;
  healthStatus?: 'ok' | 'dead' | 'unknown';
  inCooldown?: boolean;
  resolvedTitle?: string;
  resolvedUrl?: string;
}

export interface AnimeSeasonMeta {
  seasonName?: string;
  seasonNameEn?: string;
  originalTitle?: string;
  seasonYear?: number;
  episodeCount?: number;
  mediaType?: 'tv' | 'movie';
}

export interface QualityScoreRecord {
  score: number;
  failures: number;
  successes: number;
  consecutiveFailures?: number;
  cooldownUntil?: number;
  lastStatus?: 'ok' | 'dead';
  lastLatencyMs?: number;
  lastUpdated: number;
}
