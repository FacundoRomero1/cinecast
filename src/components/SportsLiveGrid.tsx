import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { Play, Cast, Radio, Search, RefreshCw, Tv, X, AlertTriangle } from 'lucide-react';
import { LiveSportsChannel, MediaItem } from '../types';
import { iptvService } from '../services/iptvService';
import { deviceSync } from '../services/deviceSync';
import { saveScrollSnapshot } from '../ui/useScrollRestoration';
import { HorizontalScrollStrip } from './HorizontalScrollStrip';

interface SportsLiveGridProps {
  onPlayChannel: (mediaItem: MediaItem) => void;
  onCastChannel: (mediaItem: MediaItem) => void;
  connectedScreenName?: string;
  preferLocalPlay?: boolean;
  showCastButton?: boolean;
}

type ChannelContentCategory = 'all' | 'futbol' | 'deportes' | 'noticias' | 'entretenimiento';

function getChannelContentCategory(ch: LiveSportsChannel): Exclude<ChannelContentCategory, 'all'> {
  const hay = `${ch.name || ''} ${ch.category || ''}`.toLowerCase();
  if (/crónica|cronica|c5n|noticias|news|3cat info|12tv|8ntv|8 la marina|5tv corrientes/.test(hay)) {
    return 'noticias';
  }
  if (/telemundo|universo|tv pública|tv publica|net tv|entretenimiento|series|novelas|cine|variedad/.test(hay)) {
    return 'entretenimiento';
  }
  if (
    /fútbol|futbol|laliga|hypermotion|dazn|champions|libertadores|liga mx|tnt sports|win\+|win sports|golperu|l1 max|futv|espn premium|showsport|tyc sports|dsports|tudn|pack fútbol/.test(
      hay
    )
  ) {
    return 'futbol';
  }
  return 'deportes';
}

const CONTENT_CATEGORY_META: Array<{ id: ChannelContentCategory; label: string }> = [
  { id: 'all', label: '📺 Todas' },
  { id: 'futbol', label: '⚽ Fútbol' },
  { id: 'deportes', label: '🏀 Deportes & Motor' },
  { id: 'noticias', label: '📰 Noticias & Aire' },
  { id: 'entretenimiento', label: '🎬 TV & Entretenimiento' },
];

export const SportsLiveGrid: React.FC<SportsLiveGridProps> = ({
  onPlayChannel,
  onCastChannel,
  connectedScreenName = 'TV Sala',
  preferLocalPlay = true,
  showCastButton = true,
}) => {
  const [channels, setChannels] = useState<LiveSportsChannel[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [loadError, setLoadError] = useState<boolean>(false);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [selectedCategory, setSelectedCategory] = useState<ChannelContentCategory>('all');
  const [selectedCountry, setSelectedCountry] = useState<string>('all');
  const [imgErrors, setImgErrors] = useState<Record<string, boolean>>({});

  useEffect(() => {
    let mounted = true;
    iptvService
      .getSportsChannels()
      .then((data) => {
        if (!mounted) return;
        setChannels(data);
        setLoadError(iptvService.hasLastFetchError());
        setLoading(false);
      })
      .catch(() => {
        if (!mounted) return;
        setChannels([]);
        setLoadError(true);
        setLoading(false);
      });
    return () => {
      mounted = false;
    };
  }, []);

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      const updated = await iptvService.fetchDynamicStreams(true);
      setChannels(updated);
      setLoadError(iptvService.hasLastFetchError());
    } catch (_) {
      setLoadError(true);
    } finally {
      setRefreshing(false);
    }
  }, []);

  const categoryCounts = useMemo(() => {
    const counts: Record<ChannelContentCategory, number> = {
      all: channels.length,
      futbol: 0,
      deportes: 0,
      noticias: 0,
      entretenimiento: 0,
    };
    for (const ch of channels) {
      counts[getChannelContentCategory(ch)] += 1;
    }
    return counts;
  }, [channels]);

  const countriesList = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const ch of channels) {
      const c = ch.country || 'OT';
      counts[c] = (counts[c] || 0) + 1;
    }
    const top = Object.keys(counts).filter((c) => counts[c] >= 1 && c !== 'AR');
    return ['all', 'AR', ...top];
  }, [channels]);

  const filteredChannels = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return channels.filter((ch) => {
      if (selectedCategory !== 'all' && getChannelContentCategory(ch) !== selectedCategory) {
        return false;
      }
      if (selectedCountry !== 'all' && ch.country !== selectedCountry) {
        return false;
      }
      if (q) {
        const nameMatch = ch.name.toLowerCase().includes(q);
        const countryMatch = (ch.countryName || '').toLowerCase().includes(q);
        const catMatch = (ch.category || '').toLowerCase().includes(q);
        if (!nameMatch && !countryMatch && !catMatch) return false;
      }
      return true;
    });
  }, [channels, searchQuery, selectedCategory, selectedCountry]);

  const handleImageError = (id: string) => {
    setImgErrors((prev) => ({ ...prev, [id]: true }));
  };

  const getCountryLabel = (code: string) => {
    switch (code) {
      case 'AR':
        return '🇦🇷 Argentina (TV & Deportes)';
      case 'all':
        return '🌍 Todos los Canales';
      case 'MX':
        return '🇲🇽 México';
      case 'ES':
        return '🇪🇸 España';
      case 'CL':
        return '🇨🇱 Chile';
      case 'CO':
        return '🇨🇴 Colombia';
      case 'VE':
        return '🇻🇪 Venezuela';
      case 'CR':
        return '🇨🇷 Costa Rica';
      case 'UY':
        return '🇺🇾 Uruguay';
      case 'PE':
        return '🇵🇪 Perú';
      case 'US':
        return '🇺🇸 EE.UU.';
      case 'INT':
        return '🌍 Internacional';
      default:
        return code;
    }
  };

  const isRemote = deviceSync.getDeviceType() === 'remote';

  return (
    <div className="w-full space-y-6 pt-2 pb-16">
      {/* Header Banner */}
      <div className="relative overflow-hidden rounded-3xl bg-gradient-to-r from-red-950/80 via-zinc-900/90 to-zinc-950 p-6 sm:p-8 border border-red-900/40 shadow-2xl backdrop-blur-xl">
        <div className="absolute top-0 right-0 -mr-16 -mt-16 w-64 h-64 bg-red-600/10 rounded-full blur-3xl pointer-events-none" />
        <div className="relative z-10 flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div>
            <div className="flex items-center gap-2 mb-2">
              <span className="px-3 py-1 rounded-full bg-red-600/20 text-red-400 border border-red-500/30 text-xs font-bold uppercase tracking-wider flex items-center gap-1.5">
                <span className="w-2 h-2 rounded-full bg-red-500 animate-ping" />
                IPTV En Directo
              </span>
              <span className="text-xs text-zinc-400 font-medium">
                Señales oficiales sin cortes
              </span>
            </div>
            <h2 className="text-2xl sm:text-3xl font-extrabold text-white tracking-tight flex items-center gap-2">
              <span>📺 Canales en Vivo · TV & Deportes</span>
            </h2>
            <p className="text-sm text-zinc-300 mt-1 max-w-2xl">
              Señales organizadas por categoría: fútbol internacional, ligas europeas, básquetbol, motor, noticias y televisión en vivo en español.
            </p>
            {channels.length > 0 && channels.every((c) => c.unverified) && (
              <p data-testid="sports-unverified-note" className="text-xs text-amber-300 mt-2 max-w-2xl">
                Sin verificar: no se pudo comprobar el estado en vivo de estas señales. Algunas pueden no reproducir.
              </p>
            )}
          </div>

          <div className="flex items-center gap-3 shrink-0">
            <button
              onClick={handleRefresh}
              disabled={refreshing}
              className="px-4 py-2.5 rounded-2xl bg-zinc-800/90 hover:bg-zinc-700 text-white border border-zinc-700 text-xs font-bold transition flex items-center gap-2 disabled:opacity-50 shadow-lg"
              title="Actualizar lista de streams desde iptv-org"
            >
              <RefreshCw className={`w-4 h-4 text-red-400 ${refreshing ? 'animate-spin' : ''}`} />
              <span>{refreshing ? 'Sincronizando...' : 'Actualizar Señales'}</span>
            </button>
          </div>
        </div>
      </div>

      {/* Barra de Filtros y Búsqueda */}
      <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3">
        {/* Search Input */}
        <div className="relative flex-1 max-w-md">
          <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-zinc-400" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Buscar canal, fútbol, país (ej: Claro, ESPN, Azteca)..."
            className="w-full pl-10 pr-10 py-2.5 rounded-2xl bg-zinc-900/90 border border-zinc-800 text-white text-xs sm:text-sm placeholder-zinc-500 focus:outline-none focus:border-red-500 transition shadow-inner"
          />
          {searchQuery && (
            <button
              onClick={() => setSearchQuery('')}
              className="absolute right-3 top-1/2 -translate-y-1/2 text-zinc-400 hover:text-white p-1"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        {/* Total Badge */}
        <div className="text-xs font-semibold text-zinc-400 self-center">
          Mostrando <span className="text-white font-bold">{filteredChannels.length}</span> canales activos
        </div>
      </div>

      {/* Category Filter Chips */}
      <HorizontalScrollStrip
        ariaLabel="Categorías de canales"
        className="flex items-center gap-2 pb-1"
        fadeFromClass="from-zinc-950"
      >
        {CONTENT_CATEGORY_META.map((cat) => {
          const isActive = selectedCategory === cat.id;
          const count = categoryCounts[cat.id];
          return (
            <button
              key={cat.id}
              type="button"
              onClick={() => setSelectedCategory(cat.id)}
              className={`px-4 py-2 rounded-2xl text-xs font-extrabold whitespace-nowrap transition-all border shrink-0 flex items-center gap-1.5 ${
                isActive
                  ? 'bg-red-600 text-white border-red-500 shadow-lg shadow-red-900/30'
                  : 'bg-zinc-900/90 text-zinc-200 border-zinc-800 hover:bg-zinc-800 hover:text-white'
              }`}
            >
              <span>{cat.label}</span>
              <span
                className={`px-1.5 py-0.5 rounded-full text-[10px] font-bold ${
                  isActive ? 'bg-black/25 text-white' : 'bg-zinc-800 text-zinc-400'
                }`}
              >
                {count}
              </span>
            </button>
          );
        })}
      </HorizontalScrollStrip>

      {/* Country Filter Chips */}
      <HorizontalScrollStrip
        ariaLabel="Países de canales"
        className="flex items-center gap-2 pb-2"
        fadeFromClass="from-zinc-950"
      >
        {countriesList.map((code) => {
          const isActive = selectedCountry === code;
          return (
            <button
              key={code}
              onClick={() => setSelectedCountry(code)}
              className={`px-3.5 py-1.5 rounded-xl text-xs font-bold whitespace-nowrap transition-all border shrink-0 ${
                isActive
                  ? 'bg-red-600 text-white border-red-500 shadow-lg shadow-red-900/30 scale-102'
                  : 'bg-zinc-900/80 text-zinc-300 border-zinc-800 hover:bg-zinc-800 hover:text-white'
              }`}
            >
              {getCountryLabel(code)}
            </button>
          );
        })}
      </HorizontalScrollStrip>

      {/* Grid de Canales */}
      {loading ? (
        <div className="flex flex-col items-center justify-center py-20 gap-3">
          <div className="w-10 h-10 rounded-full border-2 border-red-600 border-t-transparent animate-spin" />
          <p className="text-xs text-zinc-400">Verificando señales deportivas en tiempo real...</p>
        </div>
      ) : channels.length === 0 ? (
        <div
          data-testid="sports-empty-degraded"
          className="text-center py-14 bg-zinc-900/60 rounded-3xl border border-red-900/40 p-8 max-w-md mx-auto space-y-4"
        >
          <AlertTriangle className="w-10 h-10 text-amber-400 mx-auto" />
          <div className="space-y-1">
            <h3 className="text-base font-bold text-white">
              {loadError ? 'Error al verificar señales' : 'Sin señales en vivo disponibles'}
            </h3>
            <p className="text-xs text-zinc-400">
              {loadError
                ? 'No pudimos conectar con el servicio de verificación de canales deportivos.'
                : 'Ningún canal deportivo respondió a la verificación de sus streams .m3u8 en este momento.'}
            </p>
          </div>
          <button
            type="button"
            onClick={() => void handleRefresh()}
            disabled={refreshing}
            className="inline-flex items-center justify-center gap-2 px-5 py-2.5 bg-red-600 hover:bg-red-500 disabled:opacity-50 text-white text-xs font-bold rounded-xl transition cursor-pointer"
          >
            <RefreshCw className={`w-4 h-4 ${refreshing ? 'animate-spin' : ''}`} />
            <span>{refreshing ? 'Verificando señales...' : 'Reintentar'}</span>
          </button>
        </div>
      ) : filteredChannels.length === 0 ? (
        <div className="text-center py-16 bg-zinc-900/40 rounded-3xl border border-zinc-800/80 p-8 max-w-md mx-auto">
          <Radio className="w-10 h-10 text-zinc-500 mx-auto mb-3" />
          <h3 className="text-base font-bold text-white mb-1">No se encontraron canales activos</h3>
          <p className="text-xs text-zinc-400 mb-4">
            {searchQuery
              ? `No hay señales activas que coincidan con "${searchQuery}".`
              : `No hay señales verificadas para ${getCountryLabel(selectedCountry)} en este momento.`}
          </p>
          <div className="flex items-center justify-center gap-2">
            <button
              type="button"
              onClick={() => void handleRefresh()}
              disabled={refreshing}
              className="inline-flex items-center gap-1.5 px-4 py-2 bg-zinc-800 hover:bg-zinc-700 disabled:opacity-50 text-white text-xs font-bold rounded-xl border border-zinc-700 transition cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
              <span>Reintentar</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setSearchQuery('');
                setSelectedCategory('all');
                setSelectedCountry('all');
              }}
              className="px-4 py-2 bg-red-600 text-white text-xs font-bold rounded-xl hover:bg-red-500 transition cursor-pointer"
            >
              Ver todos los canales
            </button>
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-3 sm:gap-4">
          {filteredChannels.map((channel) => {
            const hasError = imgErrors[channel.id];
            const mediaItem = iptvService.channelToMediaItem(channel);
            const handleChannelAction = () => {
              if (typeof window !== 'undefined') {
                saveScrollSnapshot('/canales', '/canales', window.scrollY);
              }
              if (!preferLocalPlay) {
                onCastChannel(mediaItem);
              } else {
                onPlayChannel(mediaItem);
              }
            };

            return (
              <div
                key={channel.id}
                onClick={handleChannelAction}
                className="group relative bg-zinc-900/70 hover:bg-zinc-800/90 rounded-2xl border border-zinc-800/90 hover:border-red-500/60 p-4 transition-all duration-300 hover:scale-[1.03] hover:shadow-2xl hover:shadow-red-950/30 flex flex-col justify-between overflow-hidden cursor-pointer"
              >
                {/* Live Badge Superior */}
                <div className="flex items-center justify-between mb-3">
                  <span className="flex items-center gap-1 px-2 py-0.5 rounded-full bg-red-950/80 border border-red-500/40 text-[10px] font-extrabold text-red-400 tracking-wider">
                    <span className="w-1.5 h-1.5 rounded-full bg-red-500 animate-pulse" />
                    {channel.unverified ? 'SIN VERIFICAR' : 'VIVO'}
                  </span>
                  <span className="text-xs" title={channel.countryName}>
                    {channel.countryFlag}
                  </span>
                </div>

                {/* Logo del Canal */}
                <div className="h-20 sm:h-24 flex items-center justify-center p-2 mb-3 bg-black/40 rounded-xl border border-zinc-800/50">
                  {!hasError && channel.logo ? (
                    <img
                      src={channel.logo}
                      alt={channel.name}
                      onError={() => handleImageError(channel.id)}
                      className="max-h-full max-w-full object-contain filter drop-shadow group-hover:scale-105 transition"
                      loading="lazy"
                    />
                  ) : (
                    <div className="flex flex-col items-center justify-center text-center p-1">
                      <Tv className="w-8 h-8 text-red-500 mb-1" />
                      <span className="text-[10px] font-bold text-zinc-300 line-clamp-1">
                        {channel.name}
                      </span>
                    </div>
                  )}
                </div>

                {/* Info del Canal */}
                <div className="space-y-1 mb-3">
                  <h4 className="text-xs sm:text-sm font-bold text-white group-hover:text-red-400 transition truncate" title={channel.name}>
                    {channel.name}
                  </h4>
                  <div className="flex items-center justify-between text-[11px] text-zinc-400">
                    <span className="truncate">{channel.countryName || channel.country}</span>
                    <span className="font-mono text-[10px] px-1.5 py-0.2 rounded bg-zinc-800 text-zinc-300 border border-zinc-700/60 shrink-0">
                      {channel.quality || 'HD'}
                    </span>
                  </div>
                </div>

                {/* Botones de Acción */}
                <div className={`grid ${showCastButton ? 'grid-cols-2' : 'grid-cols-1'} gap-1.5 pt-2 border-t border-zinc-800/80`} onClick={(e) => e.stopPropagation()}>
                  <button
                    onClick={handleChannelAction}
                    className="py-2 px-2 rounded-xl bg-red-600 hover:bg-red-500 text-white text-xs font-bold flex items-center justify-center gap-1 transition shadow-md shadow-red-900/30"
                    title={!preferLocalPlay && showCastButton ? `Transmitir directo a ${connectedScreenName}` : "Ver ahora"}
                  >
                    {!preferLocalPlay && showCastButton ? <Cast className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5 fill-current" />}
                    <span>{!preferLocalPlay && showCastButton ? 'Transmitir' : 'Ver'}</span>
                  </button>

                  {showCastButton && (
                    <button
                      onClick={() => onCastChannel(mediaItem)}
                      className="py-2 px-2 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-xs font-semibold flex items-center justify-center gap-1 transition border border-zinc-700/60"
                      title={`Transmitir a ${connectedScreenName}`}
                    >
                      <Cast className="w-3.5 h-3.5 text-red-400" />
                      <span className="hidden xs:inline">TV</span>
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
