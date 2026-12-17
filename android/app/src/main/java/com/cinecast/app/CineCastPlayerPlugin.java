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
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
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
    private static final long MM_UI_TTL_MS = 30L * 60L * 1000L;
    private static final ExecutorService MM_EXECUTOR = Executors.newFixedThreadPool(2);
    private static final ConcurrentHashMap<String, MmUiCacheEntry> MM_UI_CACHE = new ConcurrentHashMap<>();
    private static final Pattern MM_PM_UI_PATTERN = Pattern.compile("PM_UI\\s*=\\s*[\"']([^\"']{16,})[\"']");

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
        conn.setRequestProperty("Accept-Language", "es-419,es;q=0.9,en;q=0.8");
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

    private static boolean probeMmPlaylist(String playlistUrl) {
        if (playlistUrl == null || playlistUrl.isEmpty()) return false;
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(playlistUrl).openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(4000);
            conn.setReadTimeout(4000);
            conn.setInstanceFollowRedirects(true);
            conn.setRequestProperty("User-Agent", MM_UA);
            conn.setRequestProperty("Referer", MM_ORIGIN + "/");
            conn.setRequestProperty("Origin", MM_ORIGIN);
            conn.setRequestProperty("Accept", "application/vnd.apple.mpegurl, application/x-mpegURL, */*");
            int status = conn.getResponseCode();
            if (status != 200) return false;
            try (BufferedReader reader = new BufferedReader(new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8))) {
                char[] buf = new char[256];
                int n = reader.read(buf);
                if (n <= 0) return false;
                String head = new String(buf, 0, n).trim();
                return head.startsWith("#EXTM3U");
            }
        } catch (Exception ignored) {
            return false;
        } finally {
            if (conn != null) {
                try { conn.disconnect(); } catch (Exception ignored) {}
            }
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
                List<JSObject> verifiedLat = new ArrayList<>();
                List<JSObject> others = new ArrayList<>();
                List<JSObject> deadLat = new ArrayList<>();
                int probedLatCount = 0;
                for (JSObject srv : parsedList) {
                    String langVal = srv.optString("lang", "");
                    if ("latino".equals(langVal) && probedLatCount < 3) {
                        probedLatCount++;
                        if (probeMmPlaylist(srv.optString("video", ""))) {
                            srv.put("verifiedLive", true);
                            verifiedLat.add(srv);
                        } else {
                            deadLat.add(srv);
                        }
                    } else {
                        others.add(srv);
                    }
                }
                JSArray outServers = new JSArray();
                for (JSObject srv : verifiedLat) outServers.put(srv);
                for (JSObject srv : others) outServers.put(srv);
                if (verifiedLat.isEmpty() && others.isEmpty()) {
                    for (JSObject srv : deadLat) outServers.put(srv);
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
