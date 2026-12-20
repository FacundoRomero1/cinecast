#!/usr/bin/env node
/**
 * Auditoría de catálogo, frescura de temporadas TMDB y conectividad en vivo de proveedores.
 * Uso: node scripts/audit-catalog.mjs [--out ruta/reporte.md]
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const OUT_FLAG_IDX = process.argv.indexOf('--out');
const OUT_PATH = OUT_FLAG_IDX >= 0 ? process.argv[OUT_FLAG_IDX + 1] : null;
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';

function getTmdbKey() {
  if (process.env.TMDB_API_KEY?.trim()) return process.env.TMDB_API_KEY.trim();
  const cfgPath = path.join(ROOT, '.cinecast-data', 'cinecast-config.json');
  if (fs.existsSync(cfgPath)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      if (typeof cfg?.tmdbApiKey === 'string' && cfg.tmdbApiKey.trim()) return cfg.tmdbApiKey.trim();
    } catch {}
  }
  return '4e44d9029b1270a757cddc766a1bcb63';
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

async function probeUrl(label, url, opts = {}) {
  const t0 = Date.now();
  try {
    const res = await fetch(url, {
      method: opts.method || 'GET',
      headers: {
        'User-Agent': UA,
        Accept: opts.accept || 'text/html,application/json,*/*',
        ...(opts.headers || {}),
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(opts.timeoutMs || 6500),
    });
    const ms = Date.now() - t0;
    const text = opts.readBody === false ? '' : await res.text().catch(() => '');
    const ok = res.status >= 200 && res.status < 400 && (!opts.validate || opts.validate(text, res));
    const note = opts.describe ? opts.describe(text, res) : `${text.length} B`;
    return { label, url, ok, status: res.status, ms, note };
  } catch (err) {
    return {
      label,
      url,
      ok: false,
      status: 0,
      ms: Date.now() - t0,
      note: err?.name === 'TimeoutError' ? 'TIMEOUT' : String(err?.message || err).slice(0, 80),
    };
  }
}

async function main() {
  const lines = [];
  const push = (s = '') => lines.push(s);

  push('# CineCast — Auditoría de Catálogo, Episodios y Conectividad');
  push(`- Generado: ${new Date().toISOString()}`);
  push('');

  // 1. Auditoría de catálogo local
  push('## 1. Catálogo local');
  const catalogPath = path.join(ROOT, 'public', 'data', 'catalog.json');
  const catalogRaw = readJsonSafe(catalogPath);
  const items = Array.isArray(catalogRaw)
    ? catalogRaw
    : Array.isArray(catalogRaw?.items)
      ? catalogRaw.items
      : [];

  if (items.length === 0) {
    push(`- No se encontró lista en \`${catalogPath}\` (puede usar SQLite \`catalog.db\`).`);
  } else {
    const byType = { movie: 0, tv: 0, anime: 0, other: 0 };
    let missingPoster = 0;
    let missingOverview = 0;
    let missingTmdb = 0;
    let missingTitle = 0;
    const sampleIssues = [];

    for (const it of items) {
      const t = String(it?.type || it?.mediaType || '').toLowerCase();
      if (it?.isAnime || it?.category === 'anime' || t === 'anime') byType.anime++;
      else if (t === 'movie') byType.movie++;
      else if (t === 'tv' || t === 'series') byType.tv++;
      else byType.other++;

      const issues = [];
      if (!String(it?.title || '').trim()) { missingTitle++; issues.push('sin título'); }
      if (!String(it?.posterUrl || it?.poster || '').trim()) { missingPoster++; issues.push('sin póster'); }
      if (!String(it?.overview || '').trim()) { missingOverview++; issues.push('sin sinopsis'); }
      if (!it?.tmdbId && !/^\d+$/.test(String(it?.id || '').replace(/^(movie|tv|anime)-/i, ''))) {
        missingTmdb++;
        issues.push('sin tmdbId');
      }
      if (issues.length > 0 && sampleIssues.length < 15) {
        sampleIssues.push(`\`${it?.title || it?.id || '?'}\`: ${issues.join(', ')}`);
      }
    }

    push(`- Total ítems: **${items.length}** (películas: ${byType.movie}, series: ${byType.tv}, anime: ${byType.anime}, otros: ${byType.other})`);
    push(`- Sin título: ${missingTitle} | Sin póster: ${missingPoster} | Sin sinopsis: ${missingOverview} | Sin TMDB ID: ${missingTmdb}`);
    if (sampleIssues.length > 0) {
      push('- Muestra con metadatos incompletos:');
      for (const s of sampleIssues) push(`  - ${s}`);
    }
  }
  push('');

  // 2. Auditoría de caché local de temporadas en disco
  push('## 2. Temporadas en caché local (`.cinecast-data/media_cache/`)');
  const mediaCacheDir = path.join(ROOT, '.cinecast-data', 'media_cache');
  const placeholderSeasons = [];
  let cachedSeasonFiles = 0;

  if (fs.existsSync(mediaCacheDir)) {
    const files = fs.readdirSync(mediaCacheDir).filter((f) => /^tv_\d+_season_\d+\.json$/i.test(f));
    cachedSeasonFiles = files.length;
    for (const f of files) {
      const m = f.match(/^tv_(\d+)_season_(\d+)\.json$/i);
      const data = readJsonSafe(path.join(mediaCacheDir, f));
      const eps = Array.isArray(data?.episodes) ? data.episodes : [];
      const placeholderEps = eps.filter((ep) => {
        const title = String(ep?.title || ep?.name || '').trim();
        return !title || /^episodio\s+\d+$/i.test(title) || /^episode\s+\d+$/i.test(title);
      });
      const noOverviewEps = eps.filter((ep) => !String(ep?.overview || '').trim());
      if (placeholderEps.length > 0 || noOverviewEps.length > Math.max(2, Math.floor(eps.length * 0.4))) {
        placeholderSeasons.push({
          file: f,
          tmdbId: m?.[1] || '?',
          season: m?.[2] || '?',
          total: eps.length,
          placeholderCount: placeholderEps.length,
          noOverviewCount: noOverviewEps.length,
        });
      }
    }
  }
  push(`- Archivos de temporada en caché: **${cachedSeasonFiles}**`);
  push(`- Temporadas con nombres genéricos ("Episodio N") o sin sinopsis: **${placeholderSeasons.length}**`);
  for (const s of placeholderSeasons.slice(0, 20)) {
    push(`  - \`${s.file}\`: ${s.total} eps (${s.placeholderCount} sin nombre real, ${s.noOverviewCount} sin sinopsis)`);
  }
  push('');

  // 3. Frescura TMDB en vivo sobre 10 series clave
  push('## 3. Frescura de episodios en vivo (TMDB `es-AR`)');
  push('| Serie | TMDB | Temp | Caché local | TMDB en vivo | Sin título ES | Sin sinopsis | Estado |');
  push('|---|---:|---:|---:|---:|---:|---:|---|');
  const apiKey = getTmdbKey();
  const sampleSeries = [
    { name: 'Black Clover', tmdb: 73223, season: 2 },
    { name: 'One Piece (Live Action)', tmdb: 111110, season: 1 },
    { name: 'The Last of Us', tmdb: 100088, season: 1 },
    { name: 'Los 100', tmdb: 48866, season: 1 },
    { name: 'Rick y Morty', tmdb: 60625, season: 4 },
    { name: 'Baki', tmdb: 80623, season: 2 },
    { name: 'Baki Hanma', tmdb: 129600, season: 2 },
    { name: 'Solo Leveling', tmdb: 127532, season: 2 },
    { name: 'Jujutsu Kaisen', tmdb: 95479, season: 2 },
    { name: 'Demon Slayer', tmdb: 85937, season: 4 },
  ];

  await Promise.all(
    sampleSeries.map(async (s) => {
      const cf = path.join(mediaCacheDir, `tv_${s.tmdb}_season_${s.season}.json`);
      const cached = readJsonSafe(cf);
      const cachedCount = Array.isArray(cached?.episodes) ? cached.episodes.length : '-';
      try {
        const res = await fetch(
          `https://api.themoviedb.org/3/tv/${s.tmdb}/season/${s.season}?api_key=${apiKey}&language=es-AR`,
          { signal: AbortSignal.timeout(6000) }
        );
        if (!res.ok) {
          push(`| ${s.name} | ${s.tmdb} | T${s.season} | ${cachedCount} | ERR ${res.status} | - | - | ERROR |`);
          return;
        }
        const data = await res.json();
        const eps = Array.isArray(data?.episodes) ? data.episodes : [];
        const today = new Date().toISOString().slice(0, 10);
        const aired = eps.filter((ep) => !ep.air_date || ep.air_date <= today);
        const noName = aired.filter((ep) => {
          const n = String(ep?.name || '').trim();
          return !n || /^episodio\s+\d+$/i.test(n);
        }).length;
        const noOv = aired.filter((ep) => !String(ep?.overview || '').trim()).length;
        const stale = typeof cachedCount === 'number' && cachedCount < aired.length;
        const status = stale ? 'DESACTUALIZADO' : noName > 0 ? 'FALTAN NOMBRES' : 'OK';
        push(`| ${s.name} | ${s.tmdb} | T${s.season} | ${cachedCount} | ${aired.length} (${eps.length} tot) | ${noName} | ${noOv} | ${status} |`);
      } catch (err) {
        push(`| ${s.name} | ${s.tmdb} | T${s.season} | ${cachedCount} | TIMEOUT | - | - | ERROR |`);
      }
    })
  );
  push('');

  // 4. Conectividad en vivo de proveedores
  push('## 4. Conectividad de proveedores en vivo');
  push('| Proveedor | Estado | HTTP | Latencia | Detalle |');
  push('|---|---|---:|---:|---|');
  const checks = await Promise.all([
    probeUrl('MovieMaster Embed', 'https://api.moviemaster.lat/e/tv/111110/1/1?lang=LAT', {
      validate: (t) => t.includes('PM_UI') || t.length > 500,
      describe: (t) => (t.includes('PM_UI') ? 'PM_UI presente' : `${t.length} B`),
    }),
    probeUrl('PoseidonHD2', 'https://www.poseidonhd2.co/serie/100088/x/temporada/1/episodio/1', {
      validate: (t) => t.includes('__NEXT_DATA__'),
      describe: (t) => (t.includes('__NEXT_DATA__') ? '__NEXT_DATA__ OK' : `${t.length} B`),
    }),
    probeUrl('Embed69', 'https://embed69.org/f/tt3581920-1x01/', {
      validate: (t) => t.includes('dataLink') || t.includes('data-url'),
      describe: (t) => (t.includes('dataLink') ? 'dataLink OK' : t.includes('data-url') ? 'data-url OK' : `${t.length} B`),
    }),
    probeUrl('StreamWish (hgplaycdn)', 'https://hgplaycdn.com/e/9z2hngi48qr7', {
      validate: (t) => t.includes('eval(function(p,a,c,k,e,'),
      describe: (t) => (t.includes('eval(function(p,a,c,k,e,') ? 'P.A.C.K.E.R OK' : `${t.length} B`),
    }),
    probeUrl('Latanime', 'https://latanime.org/', {
      describe: (t) => `${t.length} B`,
    }),
    probeUrl('AnimeAV1', 'https://animeav1.com/', {
      describe: (t) => `${t.length} B`,
    }),
    probeUrl('JKAnime', 'https://jkanime.net/', {
      describe: (t) => `${t.length} B`,
    }),
    probeUrl('TioAnime', 'https://tioanime.com/', {
      describe: (t) => `${t.length} B`,
    }),
    probeUrl('Deportes StreamTP (events.json)', 'https://streamtp99a.sbs/events.json', {
      validate: (t) => t.trimStart().startsWith('['),
      describe: (t) => {
        try {
          const arr = JSON.parse(t);
          return Array.isArray(arr) ? `${arr.length} eventos` : 'JSON inválido';
        } catch {
          return `${t.length} B`;
        }
      },
    }),
  ]);

  for (const c of checks) {
    push(`| ${c.label} | ${c.ok ? 'OK' : 'FALLO'} | ${c.status} | ${c.ms} ms | ${c.note} |`);
  }

  const output = lines.join('\n') + '\n';
  if (OUT_PATH) {
    fs.mkdirSync(path.dirname(path.resolve(OUT_PATH)), { recursive: true });
    fs.writeFileSync(OUT_PATH, output, 'utf8');
    console.log(`Reporte guardado en: ${path.resolve(OUT_PATH)}`);
  }
  console.log(output);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
