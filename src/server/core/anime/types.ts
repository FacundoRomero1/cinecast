export interface AnimeServer {
  id?: string;
  provider: string;
  name: string;
  url: string;
  type: 'hls' | 'mp4' | 'iframe';
  language: 'latino' | 'sub' | 'es';
  referrer?: string;
  audioLangs?: string[];
  qualityScore?: number;
}

export interface AnimeSeasonMeta {
  seasonName?: string;
  seasonNameEn?: string;
  originalTitle?: string;
}

export interface QualityScoreRecord {
  score: number;
  failures: number;
  successes: number;
  lastUpdated: number;
}
