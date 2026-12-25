import type { AnimeSeasonMeta } from './types.js';

const STOP_WORDS = new Set([
  'the', 'a', 'an', 'of', 'in', 'on', 'to', 'for', 'and', 'or', 'with', 'from', 'by', 'at',
  'la', 'el', 'los', 'las', 'un', 'una', 'de', 'del', 'en', 'y', 'o', 'por', 'para', 'con',
  'no', 'wa', 'ni', 'ga', 'wo', 'to', 'mo', 'na', 'e', 'tv', 'latino', 'castellano', 'sub', 'esp', 'espanol',
]);

const ORDINAL_MAP: Record<number, string[]> = {
  2: ['2nd', 'second', 'ii', '2'],
  3: ['3rd', 'third', 'iii', '3'],
  4: ['4th', 'fourth', 'iv', '4'],
  5: ['5th', 'fifth', 'v', '5'],
  6: ['6th', 'sixth', 'vi', '6'],
  7: ['7th', 'seventh', 'vii', '7'],
  8: ['8th', 'eighth', 'viii', '8'],
};

const KNOWN_ARC_ALIASES: Record<string, string[]> = {
  'golden-wind': ['ougon-no-kaze', 'vento-aureo', 'viento-aureo', 'golden-wind'],
  'viento-aureo': ['ougon-no-kaze', 'vento-aureo', 'viento-aureo', 'golden-wind'],
  'diamond-is-unbreakable': ['diamond-wa-kudakenai', 'diamond-is-unbreakable'],
  'stardust-crusaders': ['stardust-crusaders', 'egypt-hen'],
  'stone-ocean': ['stone-ocean'],
  'phantom-blood': ['phantom-blood'],
  'battle-tendency': ['battle-tendency'],
};

/**
 * Mapa documentado de overrides explícitos de numeración TMDB -> Latanime.
 *
 * IMPORTANTE: JoJo's Bizarre Adventure (tmdb=45790) NO tiene override (el mapeo es 1:1):
 * TMDB agrupa Parte 1 + Parte 2 en S1 (2012, 26 eps), por lo que:
 * - TMDB S1 (2012, 26 eps) <-> jojos-bizarre-adventure-2012-s1-latino
 * - TMDB S2 (2014, 48 eps) <-> jojos-bizarre-adventure-s2-latino
 * - TMDB S3 (2016, 39 eps, Diamond Is Unbreakable) <-> jojos-bizarre-adventure-s3-latino
 * - TMDB S4 (2018, 39 eps, Golden Wind / Viento Áureo) <-> jojos-bizarre-adventure-s4-latino
 * - TMDB S5 (2022, 38 eps, Stone Ocean) <-> jojos-bizarre-adventure-s5-latino
 */
export const SEASON_OVERRIDES: Record<
  number,
  { mapSeason: (tmdbSeason: number) => number; reason: string }
> = {};

export function getMappedLatanimeSeason(
  tmdbId: number | string | undefined,
  tmdbSeason: number
): number {
  const numId = Number(tmdbId);
  if (Number.isFinite(numId) && SEASON_OVERRIDES[numId]) {
    return Math.max(1, SEASON_OVERRIDES[numId].mapSeason(tmdbSeason));
  }
  return Math.max(1, tmdbSeason);
}

export function normalizeAnimeText(input: string): string {
  return String(input || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/['’`]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function slugifyAnimeText(input: string): string {
  return normalizeAnimeText(input).replace(/\s+/g, '-');
}

export function tokenizeAnimeText(input: string, keepSingleDigits = true): string[] {
  return normalizeAnimeText(input)
    .split(/\s+/)
    .filter((w) => {
      if (!w) return false;
      if (keepSingleDigits && /^\d+$/.test(w)) return true;
      return w.length >= 2 && !STOP_WORDS.has(w);
    });
}

export function isGenericSeasonName(name?: string): boolean {
  const n = normalizeAnimeText(name || '');
  if (!n) return true;
  return /^(?:season|temporada|part|parte|cour|book|libro)\s*\d+$/.test(n);
}

export function buildSeasonQueries(baseTitle: string, season: number, seasonMeta?: AnimeSeasonMeta): string[] {
  const out: string[] = [];
  const push = (s?: string) => {
    const clean = (s || '').trim();
    if (clean && !out.some((x) => x.toLowerCase() === clean.toLowerCase())) out.push(clean);
  };
  const cleanBase = (baseTitle || '').split(':')[0]?.trim() || baseTitle.trim();
  const sNameEn = !isGenericSeasonName(seasonMeta?.seasonNameEn) ? seasonMeta!.seasonNameEn!.trim() : '';
  const sName = !isGenericSeasonName(seasonMeta?.seasonName) ? seasonMeta!.seasonName!.trim() : '';
  const orig = (seasonMeta?.originalTitle || '').trim();

  if (season > 1) {
    if (sNameEn) {
      push(`${cleanBase} ${sNameEn}`);
      push(sNameEn);
      const slugEn = slugifyAnimeText(sNameEn);
      for (const alias of KNOWN_ARC_ALIASES[slugEn] || []) {
        push(`${cleanBase} ${alias.replace(/-/g, ' ')}`);
        push(alias.replace(/-/g, ' '));
      }
    }
    if (sName && sName.toLowerCase() !== sNameEn.toLowerCase()) {
      push(`${cleanBase} ${sName}`);
      push(sName);
      const slugEs = slugifyAnimeText(sName);
      for (const alias of KNOWN_ARC_ALIASES[slugEs] || []) {
        push(`${cleanBase} ${alias.replace(/-/g, ' ')}`);
      }
    }
    if (orig && orig.toLowerCase() !== cleanBase.toLowerCase()) {
      if (sNameEn) push(`${orig} ${sNameEn}`);
      push(`${orig} ${season}`);
    }
    push(`${cleanBase} ${season}`);
  } else {
    push(baseTitle);
    if (cleanBase !== baseTitle) push(cleanBase);
    if (orig && orig.toLowerCase() !== cleanBase.toLowerCase()) push(orig);
  }
  return out;
}

export function buildSeasonRegex(season: number): RegExp {
  const ords = ORDINAL_MAP[season] || [String(season)];
  const ordGroup = ords.join('|');
  return new RegExp(
    `(?:^|[-\\s])(?:(?:${ordGroup})(?:[-\\s]season)?|season[-\\s]?${season}|temporada[-\\s]?${season}|s${season}|part[-\\s]?${season}|parte[-\\s]?${season})(?:$|[-\\s])`,
    'i'
  );
}

export function getExplicitSeasonNumber(candidate: string): number | null {
  const norm = slugifyAnimeText(candidate);
  const m =
    norm.match(/(?:^|-)(?:season|temporada|part|parte)-(\d+)(?:-|$)/) ||
    norm.match(/(?:^|-)s(\d+)(?:-|$)/) ||
    norm.match(/(?:^|-)(\d+)(?:nd|rd|th)-season(?:-|$)/) ||
    norm.match(/(?:^|-)([2-9])(?:-latino|-castellano|-sub|-tv)?$/);
  if (m && m[1]) {
    const n = Number(m[1]);
    if (Number.isFinite(n) && n >= 1 && n <= 20) return n;
  }
  return null;
}

export function getSeasonArcKeywords(seasonMeta?: AnimeSeasonMeta): string[] {
  const set = new Set<string>();
  const addPhrases = (raw?: string) => {
    if (!raw || isGenericSeasonName(raw)) return;
    const slug = slugifyAnimeText(raw);
    if (slug) set.add(slug);
    for (const alias of KNOWN_ARC_ALIASES[slug] || []) {
      set.add(alias);
    }
  };
  addPhrases(seasonMeta?.seasonNameEn);
  addPhrases(seasonMeta?.seasonName);
  return Array.from(set);
}

const SPINOFF_PHRASES = [
  'el anime',
  'the anime',
  'next generations',
  'spin off',
  'high school',
];

const SPINOFF_TOKENS = new Set([
  'anime', 'shippuden', 'brotherhood', 'crystal', 'kai', 'gaiden',
  'chibi', 'mini', 'ova', 'oad', 'movie', 'pelicula', 'special',
  'especial', 'recap', 'summary', 'vs',
]);

const MOVIE_ALLOWED_TOKENS = new Set([
  'movie', 'pelicula', 'special', 'especial', 'vs',
]);

const HARMLESS_NOISE_TOKENS = new Set([
  'latino', 'castellano', 'sub', 'subtitulado', 'espanol', 'esp',
  'tv', 'hd', '1080p', '720p', 'season', 'temporada', 'part', 'parte',
  'cour', 'ver', 'online', 'episodio', 'capitulo',
  '1st', '2nd', '3rd', '4th', '5th', '6th', '7th', '8th', '9th',
  'first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth',
  's1', 's2', 's3', 's4', 's5', 's6', 's7', 's8', 's9',
  '1', '2', '3', '4', '5', '6', '7', '8', '9',
]);

/**
 * Rechaza candidatos que contienen el título esperado pero son otra obra/arco:
 * - Spin-offs o variantes ("El Anime", "The Anime", "shippuden", "ova", "movie", etc.)
 * - Sufijos japoneses de arco (`-hen`, ej. `yuukaku-hen`) no pedidos por TMDB
 * - Tokens extra no permitidos en T1 sin nombre de arco (>= 2 tokens desconocidos)
 */
export function checkExtraQualifierTokens(
  candidateText: string,
  expectedTitle: string,
  season: number,
  seasonMeta?: AnimeSeasonMeta
): { ok: boolean; reason?: string } {
  const normCand = normalizeAnimeText(candidateText);
  if (!normCand) return { ok: false, reason: 'empty_candidate' };

  const baseClean = (expectedTitle || '').split(':')[0]?.trim() || expectedTitle;
  const arcPhrases = getSeasonArcKeywords(seasonMeta);
  const allowedSource = [
    expectedTitle,
    baseClean,
    seasonMeta?.originalTitle || '',
    ...arcPhrases.map((p) => p.replace(/-/g, ' ')),
  ].join(' ');
  const normAllowed = normalizeAnimeText(allowedSource);
  const allowedTokens = new Set(tokenizeAnimeText(allowedSource, true));
  for (const t of Array.from(allowedTokens)) {
    if (t.endsWith('s') && t.length > 3) allowedTokens.add(t.slice(0, -1));
    else if (t.length >= 3) allowedTokens.add(`${t}s`);
  }

  // 1) Frases de spin-off / adaptación alterna
  for (const phrase of SPINOFF_PHRASES) {
    if (normCand.includes(phrase) && !normAllowed.includes(phrase)) {
      return { ok: false, reason: `extra_qualifier:${phrase}` };
    }
  }

  const isMovie = seasonMeta?.mediaType === 'movie';
  const candTokens = tokenizeAnimeText(candidateText, true).filter(
    (t) =>
      !HARMLESS_NOISE_TOKENS.has(t) &&
      !(isMovie && MOVIE_ALLOWED_TOKENS.has(t)) &&
      !/^(?:19|20)\d{2}$/.test(t)
  );

  // 2) Tokens de spin-off / película / OVA
  //    En películas (`mediaType === 'movie'`), permitir `movie`, `pelicula`, `special`, `especial`, `vs`.
  //    En cualquier caso, un token SOLO se rechaza si NO está presente en el título esperado de TMDB.
  for (const tok of candTokens) {
    if (isMovie && MOVIE_ALLOWED_TOKENS.has(tok)) continue;
    if (SPINOFF_TOKENS.has(tok) && !allowedTokens.has(tok)) {
      return { ok: false, reason: `extra_qualifier:${tok}` };
    }
  }

  // 3) Sufijos japoneses de arco (`-hen` -> token `hen`) no presentes en TMDB
  if (candTokens.includes('hen') && !allowedTokens.has('hen')) {
    return { ok: false, reason: 'arc_suffix:hen' };
  }

  // 4) Guardia de tokens extra en T1 cuando no hay arco específico esperado
  if (season <= 1 && arcPhrases.length === 0) {
    const unknown = Array.from(
      new Set(candTokens.filter((t) => !allowedTokens.has(t) && t.length >= 2))
    );
    if (unknown.length >= 2) {
      return { ok: false, reason: `extra_title_tokens:${unknown.join(',')}` };
    }
  }

  return { ok: true };
}

/**
 * Puntúa qué tan bien coincide un candidato (slug o título) con el anime y temporada solicitados.
 * Devuelve -1 cuando debe rechazarse (título distinto, spin-off/arco extra, año/episodios incompatibles
 * o temporada incorrecta en T2+ con episodio local).
 */
export function scoreAnimeCandidate(
  candidateText: string,
  baseTitle: string,
  season: number,
  isLocalEpisode: boolean,
  seasonMeta?: AnimeSeasonMeta,
  candidateMeta?: { year?: number; episodeCount?: number }
): number {
  const normCand = normalizeAnimeText(candidateText);
  const slugCand = normCand.replace(/\s+/g, '-');
  const compactCand = normCand.replace(/\s+/g, '');
  if (!normCand) return -1;

  // Rechazar spin-offs, películas, OVAs, sufijos `-hen` y tokens extra antes de puntuar
  if (!checkExtraQualifierTokens(candidateText, baseTitle, season, seasonMeta).ok) {
    return -1;
  }

  // Descartar películas/OVAs/especiales cuando buscamos episodios de serie
  // (en películas `mediaType === 'movie'`, no rechazar `movie`/`pelicula`/`special`/`especial`).
  const excludedMediaRe =
    seasonMeta?.mediaType === 'movie'
      ? /(?:^|-)(?:ova|oad|recap|summary)(?:-|$)/i
      : /(?:^|-)(?:movie|pelicula|ova|oad|special|especial|recap|summary)(?:-|$)/i;
  if (excludedMediaRe.test(slugCand)) {
    const allowedInTitle = tokenizeAnimeText(`${baseTitle} ${seasonMeta?.originalTitle || ''}`, false);
    const matched = slugCand.match(excludedMediaRe)?.[0]?.replace(/^-|-$/g, '') || '';
    if (!matched || !allowedInTitle.includes(matched)) {
      return -1;
    }
  }

  // Rechazo fuerte por metadatos estructurados de año y cantidad de episodios cuando ambos existen
  if (
    seasonMeta?.seasonYear &&
    seasonMeta.seasonYear >= 1960 &&
    candidateMeta?.year &&
    candidateMeta.year >= 1960 &&
    Math.abs(candidateMeta.year - seasonMeta.seasonYear) > 1
  ) {
    return -1;
  }
  if (
    seasonMeta?.episodeCount &&
    seasonMeta.episodeCount > 0 &&
    candidateMeta?.episodeCount &&
    candidateMeta.episodeCount > 0 &&
    Math.abs(candidateMeta.episodeCount - seasonMeta.episodeCount) > 2
  ) {
    return -1;
  }

  const baseClean = (baseTitle || '').split(':')[0]?.trim() || baseTitle;
  const titleTokens = tokenizeAnimeText(baseClean, false);
  const origTokens = seasonMeta?.originalTitle ? tokenizeAnimeText(seasonMeta.originalTitle, false) : [];
  const arcPhrases = getSeasonArcKeywords(seasonMeta);
  const arcTokens = Array.from(
    new Set(arcPhrases.flatMap((p) => tokenizeAnimeText(p.replace(/-/g, ' '), false)))
  );

  // Cobertura de tokens del título base (o título original / arco)
  const hitCount = (tokens: string[]) => tokens.filter((t) => normCand.includes(t)).length;
  const baseCov = titleTokens.length > 0 ? hitCount(titleTokens) / titleTokens.length : 0;
  const origCov = origTokens.length > 0 ? hitCount(origTokens) / origTokens.length : 0;
  const arcCov = arcTokens.length > 0 ? hitCount(arcTokens) / arcTokens.length : 0;
  const bestTitleCov = Math.max(baseCov, origCov);

  // Verificar match directo por arco/subtítulo de temporada
  const hasArcMatch =
    arcPhrases.some((phrase) => slugCand.includes(phrase) || compactCand.includes(phrase.replace(/-/g, ''))) ||
    (arcTokens.length >= 2 && arcCov >= 0.75);

  // Debe coincidir con >= 50% del título base (o tener match fuerte del arco específico en T2+)
  if (bestTitleCov < 0.5 && !(season > 1 && hasArcMatch)) {
    return -1;
  }

  let score = Math.round(bestTitleCov * 400);
  if (hasArcMatch) score += 350;
  else if (arcTokens.length > 0 && arcCov > 0) score += Math.round(arcCov * 120);

  const explicitSeason = getExplicitSeasonNumber(slugCand);
  const seasonRe = season > 1 ? buildSeasonRegex(season) : null;

  if (season > 1) {
    const matchesSeasonNum = Boolean(seasonRe && seasonRe.test(slugCand));
    if (matchesSeasonNum) {
      score += 300;
    } else if (explicitSeason !== null && explicitSeason !== season) {
      // Explícitamente otra temporada (ej. pide T4 y el slug dice 2nd-season o T2) -> rechazar
      return -1;
    } else if (!hasArcMatch && isLocalEpisode) {
      // En T2+ con episodio LOCAL (ej. 25), rechazar el slug base de T1 para evitar reproducir T1E25
      return -1;
    }
  } else {
    // T1: rechazar explícitamente temporadas 2+
    if (explicitSeason !== null && explicitSeason > 1) {
      return -1;
    }
    const compactBase = normalizeAnimeText(baseClean).replace(/\s+/g, '');
    if (compactCand === compactBase || compactCand === `${compactBase}tv` || compactCand === `${compactBase}latino`) {
      score += 250;
    }
  }

  // Penalización suave de longitud extra (no castigar arcos largos como ougon-no-kaze)
  const refLen = Math.max(baseClean.length, arcPhrases[0]?.length || 0) + 12;
  const extraLen = Math.max(0, slugCand.length - refLen);
  score -= Math.min(80, Math.floor(extraLen / 2));

  // Desempate por año de estreno de temporada TMDB
  if (seasonMeta?.seasonYear && seasonMeta.seasonYear >= 1960) {
    const inferredYear =
      candidateMeta?.year ??
      (() => {
        const ym = slugCand.match(/(?:^|-)((?:19|20)\d{2})(?:-|$)/);
        return ym ? Number(ym[1]) : undefined;
      })();
    if (inferredYear && inferredYear >= 1960) {
      const diff = Math.abs(inferredYear - seasonMeta.seasonYear);
      if (diff <= 1) score += 120;
      else score -= 200;
    }
  }

  // Desempate por cantidad de episodios de la temporada TMDB
  if (
    seasonMeta?.episodeCount &&
    seasonMeta.episodeCount > 0 &&
    candidateMeta?.episodeCount &&
    candidateMeta.episodeCount > 0
  ) {
    const epDiff = Math.abs(candidateMeta.episodeCount - seasonMeta.episodeCount);
    if (epDiff === 0) score += 100;
    else if (epDiff <= 2) score += 40;
  }

  if (slugCand.includes('latino')) score += 40;
  if (score < 250) return -1;
  return score;
}
