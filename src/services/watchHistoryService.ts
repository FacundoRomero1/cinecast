import {
  deleteCloudWatchHistoryItem,
  fetchCloudProfileSync,
  getEffectiveProfileId,
  pushCloudWatchHistory,
} from '../license/licenseClient';
import {
  buildHistoryQueryParams,
  getScopedLocalKey,
  migrateLegacyProfileStorageOnce,
} from '../license/profileScope';
import { Episode, MediaItem } from '../types';

export interface WatchProgressItem {
  id: string; // mediaId or `${mediaId}_s${season}_e${episode}`
  mediaId: string;
  title: string;
  posterUrl: string;
  backdropUrl?: string;
  type: 'movie' | 'series' | 'anime' | 'live_tv';
  category?: 'movie' | 'series' | 'anime' | 'live_tv';
  seasonNumber?: number;
  episodeNumber?: number;
  episodeTitle?: string;
  currentTime: number; // in seconds
  duration: number; // in seconds
  progressPercentage: number; // 0 to 100
  lastWatchedAt: number; // timestamp
  mediaItem: MediaItem;
  episodeItem?: Episode | null;
}

const STORAGE_KEY = 'cinecast_watch_progress_v2';
const MY_LIST_V2_KEY = 'cinecast_my_list_v2';
const MY_LIST_V1_KEY = 'cinecast_my_list';
const MAX_HISTORY_ITEMS = 12;
const MAX_CONTINUE_WATCHING = 6;
const CLOUD_HISTORY_THROTTLE_MS = 60_000;

function isSeriesHistoryItem(
  type?: string,
  category?: string,
  seasonNumber?: number,
  episodeNumber?: number
): boolean {
  if (type === 'movie' || category === 'movie' || type === 'live_tv' || category === 'live_tv') {
    return false;
  }
  return (
    type === 'series' ||
    category === 'series' ||
    category === 'anime' ||
    Boolean(seasonNumber || episodeNumber)
  );
}

/**
 * Compacta MediaItem antes de persistir en historial (localStorage / LAN / Postgres).
 * Elimina episodes (hasta 800 objetos), servers y cast para reducir el payload en >99% (~0.6 KB vs ~300 KB).
 */
function compactMediaForHistory(mediaItem: MediaItem, safePoster: string, safeBackdrop: string): MediaItem {
  return {
    id: mediaItem.id,
    tmdbId: mediaItem.tmdbId,
    title: mediaItem.title,
    titleEs: (mediaItem as any).titleEs,
    originalTitle: mediaItem.originalTitle,
    type: mediaItem.type,
    category: mediaItem.category,
    overview: (mediaItem.overview || '').slice(0, 220),
    year: mediaItem.year,
    ratingBadge: mediaItem.ratingBadge,
    matchScore: mediaItem.matchScore,
    qualityBadge: mediaItem.qualityBadge,
    originalLanguage: (mediaItem as any).originalLanguage,
    genres: Array.isArray(mediaItem.genres) ? mediaItem.genres.slice(0, 5) : [],
    cast: [],
    creatorOrDirector: '',
    posterUrl: safePoster,
    backdropUrl: safeBackdrop,
    servers: [],
    episodes: undefined,
  } as MediaItem;
}

class WatchHistoryService {
  private lastCloudPushKey = '';
  private lastCloudPushAt = 0;
  constructor() {
    if (typeof window !== 'undefined') {
      const onScopeChange = () => this.notifyListeners();
      window.addEventListener('cinecast:profile-changed', onScopeChange);
      window.addEventListener('cinecast:license-logout', onScopeChange);
    }
  }

  private getStorageKey(): string {
    migrateLegacyProfileStorageOnce([STORAGE_KEY, MY_LIST_V2_KEY, MY_LIST_V1_KEY]);
    return getScopedLocalKey(STORAGE_KEY);
  }

  private getDedupeKey(item: WatchProgressItem): string {
    const rawId = String(item.mediaId || item.id || '').replace(/_s\d+_e\d+$/, '').toLowerCase();
    const tmdb = item.mediaItem?.tmdbId || rawId.match(/\d{2,}$/)?.[0];
    const normTitle = (item.title || item.mediaItem?.title || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .trim()
      .toLowerCase();
    const isSeries = isSeriesHistoryItem(item.type, item.category, item.seasonNumber, item.episodeNumber);
    const kind = isSeries ? 'tv' : 'movie';
    if (tmdb) return `${kind}_tmdb_${tmdb}`;
    if (normTitle) return `${kind}_title_${normTitle}`;
    return rawId || item.id;
  }

  /**
   * Obtiene todos los elementos en progreso de visualización, deduplicados y ordenados por última fecha.
   */
  public getAll(): WatchProgressItem[] {
    try {
      const raw = localStorage.getItem(this.getStorageKey());
      if (!raw) return [];
      const list: WatchProgressItem[] = JSON.parse(raw);
      if (!Array.isArray(list)) return [];
      const sorted = list.sort((a, b) => (b.lastWatchedAt || 0) - (a.lastWatchedAt || 0));
      const seen = new Set<string>();
      const deduped: WatchProgressItem[] = [];
      for (const it of sorted) {
        if (!it || !it.id) continue;
        const k = this.getDedupeKey(it);
        if (seen.has(k)) continue;
        seen.add(k);
        const isSeries = isSeriesHistoryItem(it.type, it.category, it.seasonNumber, it.episodeNumber);
        deduped.push(
          isSeries
            ? it
            : {
                ...it,
                seasonNumber: undefined,
                episodeNumber: undefined,
                episodeTitle: undefined,
                episodeItem: null,
              }
        );
      }
      return deduped;
    } catch (e) {
      console.error('Error reading watch progress history:', e);
      return [];
    }
  }

  /**
   * Obtiene hasta 6 títulos recientes para "Continuar Viendo".
   * Las películas completadas (>= 95%) se ocultan; las series/animes se mantienen
   * para poder retomar la temporada/capítulo siguiente sin perder el rastro.
   */
  public getContinueWatchingList(): WatchProgressItem[] {
    const all = this.getAll();
    return all
      .filter((item) => {
        if (item.category === 'live_tv' || item.type === 'live_tv') return false;
        if (item.currentTime < 1) return false;
        const isSeries = isSeriesHistoryItem(item.type, item.category, item.seasonNumber, item.episodeNumber);
        // Solo ocultar películas terminadas (>= 95%); en series/anime mantener para seguir maratoneando
        if (!isSeries && item.duration > 0 && (item.currentTime / item.duration) >= 0.95) return false;
        return true;
      })
      .slice(0, MAX_CONTINUE_WATCHING);
  }

  /**
   * Guarda o actualiza el progreso de reproducción en localStorage.
   */
  public saveProgress(params: {
    mediaItem: MediaItem;
    episodeItem?: Episode | null;
    seasonNumber?: number;
    episodeNumber?: number;
    currentTime: number;
    duration: number;
    immediate?: boolean;
  }): void {
    const { mediaItem, episodeItem, seasonNumber, episodeNumber, currentTime, duration, immediate = false } = params;
    if (!mediaItem || !mediaItem.id || currentTime <= 0) return;

    const sNum = seasonNumber ?? episodeItem?.seasonNumber;
    const eNum = episodeNumber ?? episodeItem?.episodeNumber;
    const isSeries = isSeriesHistoryItem(mediaItem.type, mediaItem.category, sNum, eNum);

    // Identificador canónico único por serie (sin _sX_eY para que no se creen entradas duplicadas)
    const canonicalMediaId = mediaItem.id.replace(/_s\d+_e\d+$/, '');
    const progressId = canonicalMediaId;

    const safeDuration = duration > 0 ? duration : (episodeItem?.durationSeconds || 5400);
    const progressPercentage = Math.min(100, Math.max(0, Math.round((currentTime / safeDuration) * 100)));

    const rawPoster = episodeItem?.thumbnailUrl || mediaItem.posterUrl || mediaItem.backdropUrl || '';
    const rawBackdrop = mediaItem.backdropUrl || mediaItem.posterUrl || '';
    const safePoster = rawPoster.includes('unsplash.com') ? '' : rawPoster;
    const safeBackdrop = rawBackdrop.includes('unsplash.com') ? '' : rawBackdrop;

    // Buscar nombre real del episodio en el catálogo de episodios si está disponible
    let realEpTitle: string | undefined = undefined;
    if (isSeries && eNum != null) {
      const foundInMedia = mediaItem.episodes?.find(
        (e) => (e.seasonNumber || 1) === (sNum || 1) && e.episodeNumber === eNum
      );
      if (foundInMedia?.title && !/^episodio\s+\d+$/i.test(foundInMedia.title)) {
        realEpTitle = foundInMedia.title;
      } else if (
        episodeItem &&
        (episodeItem.seasonNumber || 1) === (sNum || 1) &&
        episodeItem.episodeNumber === eNum &&
        episodeItem.title &&
        !/^episodio\s+\d+$/i.test(episodeItem.title)
      ) {
        realEpTitle = episodeItem.title;
      } else if (foundInMedia?.title) {
        realEpTitle = foundInMedia.title;
      } else if (
        episodeItem &&
        (episodeItem.seasonNumber || 1) === (sNum || 1) &&
        episodeItem.episodeNumber === eNum &&
        episodeItem.title
      ) {
        realEpTitle = episodeItem.title;
      } else {
        realEpTitle = `Episodio ${eNum}`;
      }
    }

    const effectiveEpisodeItem: Episode | null = isSeries && eNum != null
      ? {
        id:
          (episodeItem && (episodeItem.seasonNumber || 1) === (sNum || 1) && episodeItem.episodeNumber === eNum && episodeItem.id)
            ? episodeItem.id
            : `ep-${canonicalMediaId}-s${sNum || 1}-e${eNum}`,
        title: realEpTitle || `Episodio ${eNum}`,
        overview: episodeItem?.overview || `Temporada ${sNum || 1}, Episodio ${eNum}`,
        seasonNumber: sNum || 1,
        episodeNumber: eNum,
        durationSeconds: safeDuration,
      }
      : null;

    const newItem: WatchProgressItem = {
      id: progressId,
      mediaId: canonicalMediaId,
      title: mediaItem.title,
      posterUrl: safePoster,
      backdropUrl: safeBackdrop,
      type: mediaItem.type,
      category: mediaItem.category,
      seasonNumber: isSeries ? sNum : undefined,
      episodeNumber: isSeries ? eNum : undefined,
      episodeTitle: isSeries ? realEpTitle : undefined,
      currentTime: Math.floor(currentTime),
      duration: Math.floor(safeDuration),
      progressPercentage,
      lastWatchedAt: Date.now(),
      mediaItem: compactMediaForHistory(mediaItem, safePoster, safeBackdrop),
      episodeItem: effectiveEpisodeItem,
    };

    try {
      const newKey = this.getDedupeKey(newItem);
      const isSameSeriesOrMedia = (item: WatchProgressItem) => {
        if (this.getDedupeKey(item) === newKey) return true;
        return item.id === progressId || item.mediaId === progressId;
      };

      const currentList = this.getAll().filter((item) => !isSameSeriesOrMedia(item));

      currentList.unshift(newItem);
      const trimmed = currentList.slice(0, MAX_HISTORY_ITEMS);
      localStorage.setItem(this.getStorageKey(), JSON.stringify(trimmed));
      this.notifyListeners();

      // Enviar progreso al servidor LAN/local en segundo plano (sin costo de nube)
      const qs = this.getRoomQuery();
      fetch(`/api/watch-history${qs}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: [newItem] }),
      }).catch(() => { });

      // Sincronización central por perfil en PostgreSQL (compacta y con throttle de 60s durante reproducción;
      // envío inmediato al empezar un título/capítulo nuevo, pausar o cerrar).
      const profileId = getEffectiveProfileId();
      if (profileId) {
        const pushSig = `${profileId}:${newKey}:${sNum || 0}:${eNum || 0}`;
        const nowMs = Date.now();
        const shouldPushCloud =
          immediate ||
          pushSig !== this.lastCloudPushKey ||
          nowMs - this.lastCloudPushAt >= CLOUD_HISTORY_THROTTLE_MS;
        if (shouldPushCloud) {
          this.lastCloudPushKey = pushSig;
          this.lastCloudPushAt = nowMs;
          const tsKey = getScopedLocalKey('cinecast_history_cloud_ts');
          void pushCloudWatchHistory(profileId, [newItem], immediate).then((res) => {
            if (res?.updatedAt) {
              try { localStorage.setItem(tsKey, res.updatedAt); } catch (_) { }
            }
          });
        }
      }
    } catch (e) {
      console.error('Error saving watch progress:', e);
    }
  }

  private getRoomQuery(): string {
    return buildHistoryQueryParams();
  }

  /**
   * Sincroniza el historial local con la nube del perfil (PC + Celular + TV) y el servidor local,
   * deduplicando estrictamente películas, series y anime por clave canónica (TMDB / título).
   */
  public async syncWithServer(): Promise<WatchProgressItem[]> {
    const keyBefore = this.getStorageKey();
    const profileId = getEffectiveProfileId();
    try {
      const [cloudRes, localSrvItems] = await Promise.all([
        profileId ? fetchCloudProfileSync(profileId) : Promise.resolve(null),
        fetch(`/api/watch-history${this.getRoomQuery()}`)
          .then((r) => (r.ok ? r.json() : null))
          .then((d) => (Array.isArray(d?.items) ? (d.items as WatchProgressItem[]) : []))
          .catch(() => [] as WatchProgressItem[]),
      ]);

      // Si el usuario cambió de perfil o cerró sesión mientras viajaba la red, descartar.
      if (this.getStorageKey() !== keyBefore) return this.getAll();

      const cloudItems: WatchProgressItem[] = Array.isArray(cloudRes?.watchHistory)
        ? (cloudRes!.watchHistory as WatchProgressItem[])
        : [];
      const localItems = this.getAll();

      const map = new Map<string, WatchProgressItem>();
      const shouldReplace = (existing: WatchProgressItem, incoming: WatchProgressItem) => {
        const existingSeason = Number(existing.seasonNumber || 1);
        const incomingSeason = Number(incoming.seasonNumber || 1);
        if (incomingSeason > existingSeason) return true;
        if (incomingSeason < existingSeason) return false;

        const existingEp = Number(existing.episodeNumber || 1);
        const incomingEp = Number(incoming.episodeNumber || 1);
        if (incomingEp > existingEp) return true;
        if (incomingEp < existingEp) return false;

        return (incoming.lastWatchedAt || 0) >= (existing.lastWatchedAt || 0);
      };

      const ingest = (items: WatchProgressItem[]) => {
        for (const it of items) {
          if (!it || !it.id) continue;
          const key = this.getDedupeKey(it);
          const existing = map.get(key);
          if (!existing || shouldReplace(existing, it)) {
            map.set(key, it);
          }
        }
      };

      // Prioridad: nube del perfil (PC/Celular/TV) + servidor local (fallback) + progreso local
      const tsKey = getScopedLocalKey('cinecast_history_cloud_ts');
      const prevCloudTs = localStorage.getItem(tsKey) || '';
      const cloudUpdatedMs = cloudRes?.updatedAt ? Date.parse(cloudRes.updatedAt) : 0;

      ingest(cloudItems);
      if (!profileId || !cloudRes) {
        ingest(localSrvItems);
        ingest(localItems);
      } else if (cloudRes.updatedAt && cloudRes.updatedAt !== prevCloudTs && Number.isFinite(cloudUpdatedMs)) {
        // Otro dispositivo actualizó la nube (incluidos borrados): conservar ítems locales o del servidor LAN vistos después
        const newerLocal = [...localItems, ...localSrvItems].filter(
          (it) => Number(it.lastWatchedAt || 0) > cloudUpdatedMs
        );
        ingest(newerLocal);
        if (newerLocal.length > 0) {
          void pushCloudWatchHistory(profileId, newerLocal).then((res) => {
            if (res?.updatedAt) {
              try { localStorage.setItem(tsKey, res.updatedAt); } catch (_) { }
            }
          });
        } else {
          try { localStorage.setItem(tsKey, cloudRes.updatedAt); } catch (_) { }
        }
      } else {
        ingest(localSrvItems);
        ingest(localItems);
        // Primera sincronización del perfil a la nube: subir historial local deduplicado
        if (cloudRes.updatedAt === null && (localItems.length > 0 || localSrvItems.length > 0)) {
          const initialMerged = Array.from(map.values())
            .sort((a, b) => (b.lastWatchedAt || 0) - (a.lastWatchedAt || 0))
            .slice(0, MAX_HISTORY_ITEMS);
          void pushCloudWatchHistory(profileId, initialMerged).then((res) => {
            if (res?.updatedAt) {
              try { localStorage.setItem(tsKey, res.updatedAt); } catch (_) { }
            }
          });
        }
      }

      const merged = Array.from(map.values())
        .sort((a, b) => (b.lastWatchedAt || 0) - (a.lastWatchedAt || 0))
        .slice(0, MAX_HISTORY_ITEMS);

      if (this.getStorageKey() !== keyBefore) return this.getAll();

      localStorage.setItem(keyBefore, JSON.stringify(merged));
      this.notifyListeners();
      return merged;
    } catch (_) {
      return this.getAll();
    }
  }

  private listeners = new Set<() => void>();

  public onUpdate(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  private notifyListeners(): void {
    this.listeners.forEach((cb) => {
      try { cb(); } catch (_) { }
    });
  }

  /**
   * Obtiene el progreso guardado para un medio o episodio específico
   */
  public getProgressFor(mediaId: string, season?: number, episode?: number): WatchProgressItem | null {
    const all = this.getAll();
    if (season && episode) {
      const foundEp = all.find((item) => item.mediaId === mediaId && item.seasonNumber === season && item.episodeNumber === episode);
      if (foundEp) return foundEp;
    }
    return all.find((item) => item.mediaId === mediaId) || null;
  }

  /**
   * Elimina un elemento de la lista de continuar viendo
   */
  public remove(id: string): void {
    try {
      const targetItem = this.getAll().find((item) => item.id === id || item.mediaId === id);
      const targetKey = targetItem ? this.getDedupeKey(targetItem) : '';
      const list = this.getAll().filter((item) => {
        if (item.id === id || item.mediaId === id) return false;
        if (targetKey && this.getDedupeKey(item) === targetKey) return false;
        return true;
      });
      localStorage.setItem(this.getStorageKey(), JSON.stringify(list));
      this.notifyListeners();
      fetch(`/api/watch-history/${encodeURIComponent(id)}${this.getRoomQuery()}`, { method: 'DELETE' }).catch(() => { });
      const profileId = getEffectiveProfileId();
      if (profileId) {
        const tsKey = getScopedLocalKey('cinecast_history_cloud_ts');
        void deleteCloudWatchHistoryItem(profileId, targetKey || id).then((res) => {
          if (res?.updatedAt) {
            try { localStorage.setItem(tsKey, res.updatedAt); } catch (_) { }
          }
        });
      }
    } catch (e) {
      console.error('Error removing watch progress:', e);
    }
  }

  /**
   * Limpia todo el historial del perfil activo
   */
  public clearAll(): void {
    try {
      localStorage.removeItem(this.getStorageKey());
      this.notifyListeners();
    } catch (e) {
      console.error('Error clearing watch progress:', e);
    }
  }
}

export const watchHistoryService = new WatchHistoryService();
