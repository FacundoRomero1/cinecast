package com.cinecast.app;

import android.app.Activity;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.Callable;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.json.JSONArray;
import org.json.JSONObject;

@CapacitorPlugin(name = "CineCastPlayer")
public class CineCastPlayerPlugin extends Plugin {

    private MainActivity getMainActivity() {
        Activity act = getActivity();
        if (act instanceof MainActivity) {
            return (MainActivity) act;
        }
        return null;
    }

    @PluginMethod
    public void enterLandscape(PluginCall call) {
        MainActivity act = getMainActivity();
        JSObject ret = new JSObject();
        if (act == null || BuildConfig.IS_TV) {
            ret.put("ok", false);
            ret.put("landscape", BuildConfig.IS_TV);
            ret.put("tv", BuildConfig.IS_TV);
            call.resolve(ret);
            return;
        }
        act.enterPlayerLandscapeNative();
        ret.put("ok", true);
        ret.put("landscape", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void enterPortrait(PluginCall call) {
        MainActivity act = getMainActivity();
        JSObject ret = new JSObject();
        if (act == null || BuildConfig.IS_TV) {
            ret.put("ok", false);
            ret.put("landscape", BuildConfig.IS_TV);
            call.resolve(ret);
            return;
        }
        act.enterPlayerPortraitNative();
        ret.put("ok", true);
        ret.put("landscape", false);
        call.resolve(ret);
    }

    @PluginMethod
    public void exitFullscreen(PluginCall call) {
        MainActivity act = getMainActivity();
        JSObject ret = new JSObject();
        if (act == null || BuildConfig.IS_TV) {
            ret.put("ok", false);
            ret.put("landscape", BuildConfig.IS_TV);
            call.resolve(ret);
            return;
        }
        act.exitPlayerFullscreenNative();
        ret.put("ok", true);
        ret.put("landscape", false);
        call.resolve(ret);
    }

    @PluginMethod
    public void toggleOrientation(PluginCall call) {
        MainActivity act = getMainActivity();
        JSObject ret = new JSObject();
        if (act == null || BuildConfig.IS_TV) {
            ret.put("ok", false);
            ret.put("landscape", BuildConfig.IS_TV);
            call.resolve(ret);
            return;
        }
        boolean nextLandscape = act.toggleOrientationNative();
        ret.put("ok", true);
        ret.put("landscape", nextLandscape);
        call.resolve(ret);
    }

    @PluginMethod
    public void getOrientation(PluginCall call) {
        MainActivity act = getMainActivity();
        JSObject ret = new JSObject();
        ret.put("landscape", act != null && act.isCurrentlyLandscape());
        ret.put("isTv", BuildConfig.IS_TV);
        call.resolve(ret);
    }

    @PluginMethod
    public void tapCenter(PluginCall call) {
        MainActivity act = getMainActivity();
        JSObject ret = new JSObject();
        if (act == null) {
            ret.put("ok", false);
            call.resolve(ret);
            return;
        }
        act.tapScreenCenterNative();
        ret.put("ok", true);
        call.resolve(ret);
    }

    private static final String MM_ORIGIN = "https://api.moviemaster.lat";
    private static final String MM_UA =
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
    private static final String MM_ACCEPT_LANG = "es-419,es;q=0.9";
    private static final long MM_UI_TTL_MS = 30L * 60L * 1000L;
    private static final ExecutorService MM_EXECUTOR = Executors.newFixedThreadPool(2);
    private static final ExecutorService MM_PROBE_EXECUTOR = Executors.newFixedThreadPool(6);
    private static final ConcurrentHashMap<String, MmUiCacheEntry> MM_UI_CACHE = new ConcurrentHashMap<>();
    private static final Pattern MM_PM_UI_PATTERN = Pattern.compile("PM_UI\\s*=\\s*[\"']([^\"']{16,})[\"']");
    private static final Pattern MM_RES_PATTERN = Pattern.compile("RESOLUTION=\\d+x(\\d+)", Pattern.CASE_INSENSITIVE);
    private static final Pattern MM_BW_PATTERN = Pattern.compile("BANDWIDTH=(\\d+)", Pattern.CASE_INSENSITIVE);

    public static void clearCaches() {
        MM_UI_CACHE.clear();
    }

    private static int getMmSiteRank(String site) {
        String s = site == null ? "" : site.trim();
        if ("8".equals(s)) return 0; // MPEG-TS puro en api-encrypted.moviemaster.lat/p/ (sin 404/PNGs)
        if ("1".equals(s) || "6".equals(s) || "9".equals(s)) return 1;
        if ("2".equals(s)) return 3; // tiktokcdn.com (.image disfrazado, suele tener segmentos purgados 404/70B)
        return 2;
    }

    private static final class MmUiCacheEntry {
        final String ui;
        final long ts;

        MmUiCacheEntry(String ui, long ts) {
            this.ui = ui;
            this.ts = ts;
        }
    }

    private static final class MmHttpResponse {
        final int status;
        final String body;

        MmHttpResponse(int status, String body) {
            this.status = status;
            this.body = body;
        }
    }

    private static String buildMmEmbedUrl(int tmdb, String type, int season, int episode) {
        if ("tv".equals(type)) {
            return MM_ORIGIN + "/e/tv/" + tmdb + "/" + season + "/" + episode + "?lang=LAT&autoplay=1";
        }
        return MM_ORIGIN + "/e/movie/" + tmdb + "?lang=LAT&autoplay=1";
    }

    private static MmHttpResponse mmHttpGet(String targetUrl, String referer, String origin, String accept) throws Exception {
        HttpURLConnection conn = (HttpURLConnection) new URL(targetUrl).openConnection();
        conn.setRequestMethod("GET");
        conn.setConnectTimeout(8000);
        conn.setReadTimeout(10000);
        conn.setInstanceFollowRedirects(true);
        conn.setRequestProperty("User-Agent", MM_UA);
        conn.setRequestProperty("Accept", accept);
        conn.setRequestProperty("Accept-Language", MM_ACCEPT_LANG);
        if (referer != null && !referer.isEmpty()) {
            conn.setRequestProperty("Referer", referer);
        }
        if (origin != null && !origin.isEmpty()) {
            conn.setRequestProperty("Origin", origin);
        }
        int status = conn.getResponseCode();
        InputStream stream = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
        StringBuilder sb = new StringBuilder();
        if (stream != null) {
            try (BufferedReader reader = new BufferedReader(new InputStreamReader(stream, StandardCharsets.UTF_8))) {
                char[] buf = new char[4096];
                int n;
                while ((n = reader.read(buf)) != -1) {
                    sb.append(buf, 0, n);
                }
            }
        }
        conn.disconnect();
        return new MmHttpResponse(status, sb.toString());
    }

    private static String harvestMmUi(int tmdb, String type, int season, int episode, boolean forceRefresh) throws Exception {
        String key = type + ":" + tmdb + ":" + season + ":" + episode;
        if (!forceRefresh) {
            MmUiCacheEntry cached = MM_UI_CACHE.get(key);
            if (cached != null && (System.currentTimeMillis() - cached.ts) < MM_UI_TTL_MS) {
                return cached.ui;
            }
        }
        String embedUrl = buildMmEmbedUrl(tmdb, type, season, episode);
        MmHttpResponse htmlResp = mmHttpGet(
            embedUrl,
            "https://moviemaster.lat/",
            null,
            "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"
        );
        if (htmlResp.status >= 400) {
            throw new IllegalStateException("embed_http_" + htmlResp.status);
        }
        Matcher m = MM_PM_UI_PATTERN.matcher(htmlResp.body);
        if (!m.find()) {
            throw new IllegalStateException("pm_ui_not_found");
        }
        String ui = m.group(1);
        MM_UI_CACHE.put(key, new MmUiCacheEntry(ui, System.currentTimeMillis()));
        return ui;
    }

    private static String normalizeMmLang(String rawLang) {
        String upper = rawLang == null ? "" : rawLang.trim().toUpperCase(Locale.ROOT);
        if (upper.equals("LAT") || upper.equals("LATINO") || upper.contains("LAT")) return "latino";
        if (upper.equals("ESP") || upper.equals("CAS") || upper.equals("CASTELLANO") || upper.contains("CAST")) return "castellano";
        if (upper.equals("SUB") || upper.equals("ENG") || upper.equals("SUBTITULADO") || upper.contains("SUB")) return "subtitulado";
        return upper.isEmpty() ? "latino" : upper.toLowerCase(Locale.ROOT);
    }

    private static String resolveMmVideoUrl(String rawVideo) {
        if (rawVideo == null) return "";
        String trimmed = rawVideo.trim();
        if (trimmed.isEmpty()) return "";
        if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) return trimmed;
        try {
            return new URI(MM_ORIGIN + "/").resolve(trimmed).toString();
        } catch (Exception ignored) {
            if (trimmed.startsWith("/")) return MM_ORIGIN + trimmed;
            return MM_ORIGIN + "/" + trimmed;
        }
    }

    private static String fetchMmPlaylistText(String playlistUrl) {
        if (playlistUrl == null || playlistUrl.isEmpty()) return null;
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(playlistUrl).openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(3500);
            conn.setReadTimeout(3500);
            conn.setInstanceFollowRedirects(true);
            conn.setRequestProperty("User-Agent", MM_UA);
            conn.setRequestProperty("Referer", MM_ORIGIN + "/");
            conn.setRequestProperty("Origin", MM_ORIGIN);
            conn.setRequestProperty("Accept-Language", MM_ACCEPT_LANG);
            conn.setRequestProperty("Accept", "application/vnd.apple.mpegurl, application/x-mpegURL, */*");
            if (conn.getResponseCode() != 200) return null;
            try (InputStream is = conn.getInputStream();
                 BufferedReader reader = new BufferedReader(new InputStreamReader(is, StandardCharsets.UTF_8))) {
                StringBuilder sb = new StringBuilder();
                char[] buf = new char[2048];
                int n;
                while ((n = reader.read(buf)) > 0 && sb.length() < 32768) {
                    sb.append(buf, 0, n);
                }
                String text = sb.toString().trim();
                return text.startsWith("#EXTM3U") ? text : null;
            }
        } catch (Exception ignored) {
            return null;
        } finally {
            if (conn != null) {
                try { conn.disconnect(); } catch (Exception ignored) {}
            }
        }
    }

    private static String findFirstUriLine(String baseUrl, String m3uText) {
        if (m3uText == null || m3uText.isEmpty()) return "";
        String[] lines = m3uText.split("\\r?\\n");
        for (String raw : lines) {
            String line = raw == null ? "" : raw.trim();
            if (line.isEmpty() || line.startsWith("#")) continue;
            try {
                return new URI(baseUrl).resolve(line).toString();
            } catch (Exception ignored) {
                return line;
            }
        }
        return "";
    }

    private static String findBestHdVariantUri(String baseUrl, String m3uText) {
        if (m3uText == null || m3uText.isEmpty()) return "";
        String[] lines = m3uText.split("\\r?\\n");
        String bestHdUrl = "";
        int bestHdHeight = -1;
        long bestHdBw = -1;
        String fallbackUrl = "";
        int fallbackHeight = Integer.MAX_VALUE;
        long fallbackBw = Long.MAX_VALUE;

        for (int i = 0; i < lines.length; i++) {
            String line = lines[i] == null ? "" : lines[i].trim();
            if (!line.startsWith("#EXT-X-STREAM-INF:")) continue;
            int height = 0;
            long bw = 0;
            Matcher mr = MM_RES_PATTERN.matcher(line);
            if (mr.find()) {
                try { height = Integer.parseInt(mr.group(1)); } catch (Exception ignored) {}
            }
            Matcher mb = MM_BW_PATTERN.matcher(line);
            if (mb.find()) {
                try { bw = Long.parseLong(mb.group(1)); } catch (Exception ignored) {}
            }
            String uri = "";
            for (int j = i + 1; j < lines.length; j++) {
                String next = lines[j] == null ? "" : lines[j].trim();
                if (next.isEmpty() || next.startsWith("#")) continue;
                try {
                    uri = new URI(baseUrl).resolve(next).toString();
                } catch (Exception ignored) {
                    uri = next;
                }
                i = j;
                break;
            }
            if (uri.isEmpty()) continue;
            if (height <= 1080) {
                if (height > bestHdHeight || (height == bestHdHeight && bw > bestHdBw)) {
                    bestHdHeight = height;
                    bestHdBw = bw;
                    bestHdUrl = uri;
                }
            } else {
                if (height < fallbackHeight || (height == fallbackHeight && bw < fallbackBw)) {
                    fallbackHeight = height;
                    fallbackBw = bw;
                    fallbackUrl = uri;
                }
            }
        }
        if (!bestHdUrl.isEmpty()) return bestHdUrl;
        if (!fallbackUrl.isEmpty()) return fallbackUrl;
        return findFirstUriLine(baseUrl, m3uText);
    }

    private static List<String> extractAllUriLines(String baseUrl, String m3uText) {
        List<String> out = new ArrayList<>();
        if (m3uText == null || m3uText.isEmpty()) return out;
        String[] lines = m3uText.split("\\r?\\n");
        for (String raw : lines) {
            String line = raw == null ? "" : raw.trim();
            if (line.isEmpty() || line.startsWith("#")) continue;
            try {
                out.add(new URI(baseUrl).resolve(line).toString());
            } catch (Exception ignored) {
                out.add(line);
            }
        }
        return out;
    }

    private static boolean probeMmSegmentBytes(String segmentUrl) {
        if (segmentUrl == null || segmentUrl.isEmpty()) return false;
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(segmentUrl).openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(4000);
            conn.setReadTimeout(4500);
            conn.setInstanceFollowRedirects(true);
            conn.setRequestProperty("User-Agent", MM_UA);
            conn.setRequestProperty("Accept-Language", MM_ACCEPT_LANG);
            // Omitir Referer/Origin en segmentos /p/ de MovieMaster para evitar el video señuelo de ReyPelis (517 KB)
            if (!segmentUrl.toLowerCase(Locale.ROOT).contains("/p/")) {
                conn.setRequestProperty("Referer", MM_ORIGIN + "/");
                conn.setRequestProperty("Origin", MM_ORIGIN);
            }
            conn.setRequestProperty("Range", "bytes=0-16383");
            conn.setRequestProperty("Accept", "*/*");
            int status = conn.getResponseCode();
            if (status != 200 && status != 206) return false;
            String etag = conn.getHeaderField("ETag");
            String cr = conn.getHeaderField("Content-Range");
            long cl = conn.getContentLengthLong();
            if ((etag != null && etag.toLowerCase(Locale.ROOT).contains("6b25f06e-7e388"))
                    || cl == 517000L
                    || (cr != null && cr.trim().endsWith("/517000"))) {
                return false;
            }
            String ct = conn.getContentType();
            if (ct != null) {
                String lowerCt = ct.toLowerCase(Locale.ROOT);
                // Nota: no rechazar image/* porque CDNs como tiktokcdn sirven MPEG-TS real disfrazado con image/png
                if (lowerCt.contains("text/html") || lowerCt.contains("application/json")) {
                    return false;
                }
            }
            try (InputStream is = conn.getInputStream()) {
                byte[] buf = new byte[8192];
                int total = 0;
                int n;
                while (total < 8192 && (n = is.read(buf, total, 8192 - total)) > 0) {
                    total += n;
                }
                if (total < 8192) return false;
                int tsLimit = Math.min(1024, total - 189);
                for (int i = 0; i <= tsLimit; i++) {
                    if ((buf[i] & 0xFF) == 0x47 && (buf[i + 188] & 0xFF) == 0x47) {
                        return true;
                    }
                }
                String box = new String(buf, 4, 4, StandardCharsets.US_ASCII);
                return "ftyp".equals(box) || "styp".equals(box) || "moof".equals(box) || "mdat".equals(box);
            }
        } catch (Exception ignored) {
            return false;
        } finally {
            if (conn != null) {
                try { conn.disconnect(); } catch (Exception ignored) {}
            }
        }
    }

    private static boolean probeMmPlaylist(String playlistUrl) {
        if (playlistUrl == null || playlistUrl.isEmpty()) return false;
        String currentUrl = playlistUrl;
        List<String> segs = null;
        for (int hop = 0; hop < 3; hop++) {
            String text = fetchMmPlaylistText(currentUrl);
            if (text == null) return false;
            boolean isMaster = text.contains("#EXT-X-STREAM-INF");
            if (isMaster && hop < 2) {
                String nextVariant = findBestHdVariantUri(currentUrl, text);
                if (nextVariant.isEmpty()) return false;
                currentUrl = nextVariant;
                continue;
            }
            List<String> allUris = extractAllUriLines(currentUrl, text);
            if (allUris.isEmpty()) return false;
            if (hop < 2 && allUris.get(0).toLowerCase(Locale.ROOT).contains(".m3u8")) {
                currentUrl = allUris.get(0);
                continue;
            }
            segs = allUris;
            break;
        }
        if (segs == null || segs.isEmpty()) return false;
        List<String> probes = new ArrayList<>();
        if (segs.size() >= 4) {
            String midUrl = segs.get(segs.size() / 2);
            boolean isTiktokCdn = segs.get(0).toLowerCase(Locale.ROOT).contains("tiktokcdn.com");
            String[] candidates = isTiktokCdn
                ? new String[]{segs.get(0), segs.get(1), segs.get(2), midUrl}
                : new String[]{segs.get(0), segs.get(2), midUrl};
            for (String c : candidates) {
                if (c != null && !c.isEmpty() && !probes.contains(c)) {
                    probes.add(c);
                }
            }
        } else if (segs.size() >= 2) {
            probes.add(segs.get(0));
            String last = segs.get(segs.size() - 1);
            if (!last.equals(segs.get(0))) probes.add(last);
        } else {
            probes.add(segs.get(0));
        }
        for (String pUrl : probes) {
            if (!probeMmSegmentBytes(pUrl)) return false;
        }
        return true;
    }

    private static void probeServersParallel(List<JSObject> candidates, List<JSObject> verifiedOut, List<JSObject> deadOut) {
        if (candidates == null || candidates.isEmpty()) return;
        int limit = Math.min(candidates.size(), 10);
        List<Callable<Boolean>> tasks = new ArrayList<>(limit);
        for (int i = 0; i < limit; i++) {
            final String videoUrl = candidates.get(i).optString("video", "");
            tasks.add(() -> probeMmPlaylist(videoUrl));
        }
        try {
            List<Future<Boolean>> futures = MM_PROBE_EXECUTOR.invokeAll(tasks, 8500, TimeUnit.MILLISECONDS);
            for (int i = 0; i < limit; i++) {
                JSObject srv = candidates.get(i);
                boolean ok = false;
                try {
                    Future<Boolean> f = futures.get(i);
                    if (f != null && f.isDone() && !f.isCancelled()) {
                        ok = Boolean.TRUE.equals(f.get());
                    }
                } catch (Exception ignored) {}
                if (ok) {
                    srv.put("verifiedLive", true);
                    verifiedOut.add(srv);
                } else {
                    deadOut.add(srv);
                }
            }
        } catch (Exception ignored) {
            for (int i = 0; i < limit; i++) {
                deadOut.add(candidates.get(i));
            }
        }
        for (int i = limit; i < candidates.size(); i++) {
            deadOut.add(candidates.get(i));
        }
    }

    @PluginMethod
    public void resolveMovieMaster(PluginCall call) {
        final Integer tmdbObj = call.getInt("tmdb");
        if (tmdbObj == null || tmdbObj <= 0) {
            JSObject err = new JSObject();
            err.put("ok", false);
            err.put("error", "invalid_tmdb");
            call.resolve(err);
            return;
        }
        final int tmdb = tmdbObj;
        final String rawType = call.getString("type", "movie");
        final String type = ("tv".equalsIgnoreCase(rawType) || "series".equalsIgnoreCase(rawType)) ? "tv" : "movie";
        final Integer seasonObj = call.getInt("season", 1);
        final Integer episodeObj = call.getInt("episode", 1);
        final int season = seasonObj != null && seasonObj > 0 ? seasonObj : 1;
        final int episode = episodeObj != null && episodeObj > 0 ? episodeObj : 1;

        MM_EXECUTOR.submit(() -> {
            JSObject ret = new JSObject();
            try {
                String embedUrl = buildMmEmbedUrl(tmdb, type, season, episode);
                String ui = harvestMmUi(tmdb, type, season, episode, false);
                String serversUrl = MM_ORIGIN + "/servers?tmdb=" + tmdb
                    + "&type=" + URLEncoder.encode(type, "UTF-8")
                    + "&season=" + season
                    + "&episode=" + episode
                    + "&ui=" + URLEncoder.encode(ui, "UTF-8");

                MmHttpResponse resp = mmHttpGet(serversUrl, embedUrl, MM_ORIGIN, "application/json, */*");
                if (resp.status == 403 || resp.status == 401) {
                    ui = harvestMmUi(tmdb, type, season, episode, true);
                    serversUrl = MM_ORIGIN + "/servers?tmdb=" + tmdb
                        + "&type=" + URLEncoder.encode(type, "UTF-8")
                        + "&season=" + season
                        + "&episode=" + episode
                        + "&ui=" + URLEncoder.encode(ui, "UTF-8");
                    resp = mmHttpGet(serversUrl, embedUrl, MM_ORIGIN, "application/json, */*");
                }
                if (resp.status >= 400) {
                    ret.put("ok", false);
                    ret.put("status", resp.status);
                    ret.put("error", "servers_http_" + resp.status);
                    call.resolve(ret);
                    return;
                }

                JSONObject json = new JSONObject(resp.body);
                JSONArray rawServers = json.optJSONArray("servers");
                List<JSObject> parsedList = new ArrayList<>();
                if (rawServers != null) {
                    for (int i = 0; i < rawServers.length(); i++) {
                        JSONObject item = rawServers.optJSONObject(i);
                        if (item == null) continue;
                        String videoUrl = resolveMmVideoUrl(item.optString("video", ""));
                        if (videoUrl.isEmpty()) continue;
                        String rawLang = item.optString("lang", "");
                        JSObject srv = new JSObject();
                        srv.put("id", item.optString("id", "mm-native-" + tmdb + "-" + (i + 1)));
                        srv.put("name", item.optString("name", "Servidor " + (i + 1)));
                        srv.put("lang", normalizeMmLang(rawLang));
                        srv.put("rawLang", rawLang);
                        srv.put("site", item.optString("site", ""));
                        srv.put("video", videoUrl);
                        parsedList.add(srv);
                    }
                }
                List<JSObject> latList = new ArrayList<>();
                List<JSObject> casList = new ArrayList<>();
                List<JSObject> others = new ArrayList<>();
                for (JSObject srv : parsedList) {
                    String langVal = srv.optString("lang", "");
                    if ("latino".equals(langVal)) {
                        latList.add(srv);
                    } else if ("castellano".equals(langVal)) {
                        casList.add(srv);
                    } else {
                        others.add(srv);
                    }
                }
                latList.sort((a, b) -> Integer.compare(getMmSiteRank(a.optString("site", "")), getMmSiteRank(b.optString("site", ""))));
                casList.sort((a, b) -> Integer.compare(getMmSiteRank(a.optString("site", "")), getMmSiteRank(b.optString("site", ""))));

                List<JSObject> verifiedLat = new ArrayList<>();
                List<JSObject> deadLat = new ArrayList<>();
                probeServersParallel(latList, verifiedLat, deadLat);
                verifiedLat.sort((a, b) -> Integer.compare(getMmSiteRank(a.optString("site", "")), getMmSiteRank(b.optString("site", ""))));

                List<JSObject> casOut = casList;
                if (verifiedLat.isEmpty() && !casList.isEmpty()) {
                    List<JSObject> verifiedCas = new ArrayList<>();
                    List<JSObject> deadCas = new ArrayList<>();
                    probeServersParallel(casList, verifiedCas, deadCas);
                    verifiedCas.sort((a, b) -> Integer.compare(getMmSiteRank(a.optString("site", "")), getMmSiteRank(b.optString("site", ""))));
                    casOut = verifiedCas;
                }

                JSArray outServers = new JSArray();
                for (JSObject srv : verifiedLat) outServers.put(srv);
                for (JSObject srv : casOut) outServers.put(srv);
                for (JSObject srv : others) outServers.put(srv);
                if (outServers.length() == 0) {
                    ret.put("ok", false);
                    ret.put("error", "all_servers_dead");
                    call.resolve(ret);
                    return;
                }
                ret.put("ok", true);
                ret.put("servers", outServers);
                call.resolve(ret);
            } catch (Exception ex) {
                ret.put("ok", false);
                ret.put("error", ex.getMessage() != null ? ex.getMessage() : ex.getClass().getSimpleName());
                call.resolve(ret);
            }
        });
    }
}
