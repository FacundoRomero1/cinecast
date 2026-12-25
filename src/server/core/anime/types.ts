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
