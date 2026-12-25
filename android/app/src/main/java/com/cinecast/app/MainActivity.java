package com.cinecast.app;

import android.content.SharedPreferences;
import android.content.pm.ActivityInfo;
import android.content.res.Configuration;
import android.os.Build;
import android.os.Bundle;
import android.os.SystemClock;
import android.view.MotionEvent;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.graphics.Bitmap;
import android.os.Message;
import androidx.activity.OnBackPressedCallback;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebChromeClient;
import com.getcapacitor.BridgeWebViewClient;
import java.io.ByteArrayInputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

public class MainActivity extends BridgeActivity {
    // Contador de peticiones tipo segmento de video (.ts/.m4s/.mp4...) vistas por el WebView.
    // Sirve de prueba de reproduccion real dentro de iframes cross-origin (no se puede mirar su DOM).
    private static volatile int mediaSegHits = 0;
    private boolean isLandscapeLocked = false;
    private boolean webViewConfigured = false;
    private boolean preLoadConfigured = false;
    private boolean pendingUpdateCacheClear = false;
    private static final List<String> AD_HOST_KEYWORDS = Arrays.asList(
            "quickcore.fun", "sapphirebet", "doubleclick.net", "googlesyndication",
            "imasdk.googleapis.com", "adservice.google", "googletagmanager.com", "google-analytics.com",
            "adsterra", "adsterratools", "highperformanceformat", "topcreativeformat",
            "exoclick", "exosrv.com", "realsrv.com", "syndication.realsrv",
            "popads", "popcash", "propellerads", "propush.me", "in-page-push",
            "hilltopads", "monetag", "montag", "trafficjunky", "trafficstars",
            "tsyndicate", "juicyads", "clickadu", "galaksion", "magsrv",
            "acscdn.com", "onclickalgo", "onclickads", "pushame", "pushwhy",
            "adsco.re", "dtscout", "vidazoo", "springserve", "spotxchange",
            "connatix", "aniview", "shein.com", "1xbet", "betwinner",
            "melbet", "mostbet", "stake.com", "cafecito.app", "orobet",
            "bet365", "betano", "codere", "bplay", "betsson",
            "roobet", "bc.game", "arkitedauber", "popunder", "popmyads",
            "adcash", "admaven", "richpush", "evadav", "a-ads.com",
            "mgid.com", "taboola", "outbrain", "revcontent", "bidvertiser",
            "infolinks", "chromewebstore", "chaturbate", "stripchat", "bongacams",
            "livejasmin", "xhamster", "pornhub", "xnxx", "xvideos",
            "bestporn", "adnxs.com", "cpmstar", "histats.com", "llvpn.com",
            "waust.at", "aclib.js", "mcafee-renew", "norton-alert", "virus-detected",
            "system-infected", "clean-your-pc", "protect-device", "yandex.ru/ads",
            "rubiconproject.com", "pubmatic.com", "openx.net", "casalemedia.com",
            "criteo.com", "scorecardresearch.com", "quantserve.com", "chartbeat.com",
            "hotjar.com", "zedo.com", "adroll.com", "sharethrough.com",
            "teads.tv", "smartadserver.com", "triplelift.com", "33across.com",
            "mediavine.com", "adthrive.com", "ezoic.net", "viglink.com",
            "skimlinks.com", "adf.ly", "shorte.st", "ouo.io", "linkvertise.com",
            "alexametrics.com", "amung.us", "whos.amung", "bebi.com", "yllix.com",
            "trafficfactory", "ero-advertising", "plugrush", "exdynsrv.com",
            "betteradsystem", "notifpush", "puhtml.com", "profitablecpmrate",
            "effectivegatecpm", "pemsrv.com", "liveadexchanger", "creative.aprtn",
            "cloudfront.net/ad", "jsdelivr.net/gh/aclib", "disable-devtool",
            "franecki.net", "franeski.net", "latgw.fun", "adskeeper",
            "pushnotifications", "clickadilla", "popcdn",
            "monetag", "ad-maven", "admaven", "richads", "evadav",
            "rollerads", "pushtimizer", "notifpush", "alwingulla",
            "onclkds", "shink.in", "ouo.io", "linkvertise", "exoclick",
            "aliexpress.", "temu.com", "shopee.", "mercadolibre.", "mercadolivre.",
            "alibaba.com", "dhgate.com",
            "my3cloud.com", "whitebit.com", "binance.com", "bybit.com",
            "bingx.com", "bitget.com", "kucoin.com", "okx.com");

    private static final String EMBED_AD_SHIELD_JS = "(function(){" +
            "try{" +
            "var h=location.hostname||'';" +
            "if(!h||h==='localhost'||h==='127.0.0.1'||!/^https?:$/.test(location.protocol))return;" +
            "if(window.__cineAndroidShield)return;window.__cineAndroidShield=true;" +
            "try{window.cRAds=true;window.canRunAds=true;window.isAdBlockActive=false;window.adblock=false;window.noAdBlock=true;}catch(_){}"
            +
            "window.open=function(){return {closed:false,focus:function(){},close:function(){},location:{href:'about:blank'}};};"
            +
            "try{if(typeof Notification!=='undefined'){Notification.requestPermission=function(){return Promise.resolve('denied');};Object.defineProperty(Notification,'permission',{get:function(){return 'denied';},configurable:true});}}catch(_){}"
            +
            "try{if(navigator.permissions&&navigator.permissions.query){var _oq=navigator.permissions.query.bind(navigator.permissions);navigator.permissions.query=function(p){if(p&&p.name==='notifications'){return Promise.resolve({state:'denied'});}return _oq(p);};}}catch(_){}"
            +
            "var REAL_CAPTCHA_HOST_RE=/challenges\\.cloudflare\\.com|turnstile|recaptcha|hcaptcha|altcha/i;" +
            "var IS_REAL_CAPTCHA_HOST=REAL_CAPTCHA_HOST_RE.test(location.href);" +
            "var FAKE_VERIF_RE=/(?:confirm you'?re not a robot[\\s\\S]{0,180}(?:enter the verification code|resend code\\s*\\d+:\\d+)|comprobando la seguridad de la conexi[oó]n[\\s\\S]{0,220}no soy un robot)/i;" +
            "var RE=/un paso m[aá]s|vaya a captcha|no soy un robot|ad\\s*blocker|desbloquear el contenido|instala la extensi[oó]n|agregar extensi[oó]n|disable adblock|desactiva tu adblock|mayor de 18|eres mayor de 18|confirma que eres|clic en \"?permitir\"?|pulsa permitir|click allow|allow notifications|permitir notificaciones|notificaciones push|confirm you are 18|tu dispositivo est[aá] infectado|live sex|bestporn|orobet|1xbet|betano|bet365|casino|apuestas|confirm you'?re not a robot|enter the verification code|resend code\\s*\\d+:\\d+/i;" +
            "function hasRealCaptchaWidget(el){try{if(!el||!el.querySelector)return false;return Boolean(el.querySelector('iframe[src*=\"turnstile\"],iframe[src*=\"challenges.cloudflare\"],iframe[src*=\"recaptcha\"],iframe[src*=\"hcaptcha\"],iframe[src*=\"altcha\"],.altcha-widget,.cf-turnstile,.g-recaptcha,.h-captcha'));}catch(_){return false;}}" +
            "window.addEventListener('message',function(ev){try{if(!ev||!ev.data||ev.data.type!=='cinecast-quarantine-scare-frame')return;var frames=document.querySelectorAll('iframe');for(var fi=0;fi<frames.length;fi++){var fr=frames[fi];var fsrc=String(fr.getAttribute('src')||'');if(REAL_CAPTCHA_HOST_RE.test(fsrc))continue;if(fr.contentWindow===ev.source){quarantine(fr);break;}}}catch(_){}});"
            +
            "var SKIP_RE=/^(saltar|skip|omitir|continue|continuar)(\\s+(anuncio|ad|video))?$/i;" +
            "function getQ(){" +
            "var q=document.getElementById('__cine_ad_quarantine');if(q)return q;" +
            "q=document.createElement('div');q.id='__cine_ad_quarantine';q.setAttribute('aria-hidden','true');" +
            "q.style.cssText='position:fixed!important;left:-99999px!important;top:-99999px!important;width:1px!important;height:1px!important;opacity:0!important;pointer-events:none!important;overflow:hidden!important;visibility:hidden!important;z-index:-9999!important;';"
            +
            "(document.body||document.documentElement).appendChild(q);return q;" +
            "}" +
            "function quarantine(el){" +
            "try{if(!el||el.id==='__cine_ad_quarantine'||(el.closest&&el.closest('#__cine_ad_quarantine')))return;" +
            "if(el.querySelector&&el.querySelector('video'))return;" +
            "var q=getQ();if(el.parentNode&&el.parentNode!==q)q.appendChild(el);" +
            "el.style.setProperty('opacity','0','important');el.style.setProperty('pointer-events','none','important');"
            +
            "}catch(_){}" +
            "}" +
            "function tryAutoPlayMM(){" +
            "if(!h.includes('moviemaster.lat')||window.__cineMmClicked)return;" +
            "var v0=document.querySelector('video');if(v0&&v0.readyState>=2)return;" +
            "var btn=document.getElementById('go')||Array.from(document.querySelectorAll('button,a,[role=button]')).find(function(b){var t=((b.innerText||b.getAttribute('aria-label')||'')+'').trim().toLowerCase();return /reproducir/.test(t)&&!b.disabled&&b.offsetParent!==null;});"
            +
            "if(btn){window.__cineMmClicked=true;try{btn.click();}catch(_){}}" +
            "}" +
            "var DEAD_RE=/content restricted|dmca|file (?:was )?(?:not found|removed|deleted)|no longer available|video removed|unable to load player|access blocked on this domain|system is under maintenance|file was deleted|file is no longer available|video not found|this video has been deleted|contenido no disponible|no est[a\\u00e1] disponible|a[u\\u00fa]n no est[a\\u00e1] disponible|ninguna opci[o\\u00f3]n responde|a[u\\u00fa]n no hay opciones|video no encontrado|archivo eliminado|archivo no encontrado|404 not found|file not found|media could not be loaded|error loading media|cannot load m3u8|source not found|this file does not exist|temporarily unavailable|video unavailable|el video ha sido eliminado|no se pudo reproducir/i;"
            +
            "function bindEndMonitor(v){" +
            "try{if(!v||v.__cineEndHook)return;v.__cineEndHook=true;" +
            "var notifyEnd=function(){if(window.__cineEndedSent)return;if(!(v.duration>60))return;window.__cineEndedSent=true;try{window.top.postMessage({type:'cinecast-embed-ended',host:h,url:location.href,currentTime:v.currentTime||0,duration:v.duration||0},'*');}catch(_){}};"
            +
            "v.addEventListener('ended',notifyEnd);" +
            "v.addEventListener('timeupdate',function(){try{if(v.duration>60&&v.currentTime>0&&(v.duration-v.currentTime)<=1.5)notifyEnd();}catch(_){}});"
            +
            "}catch(_){}" +
            "}" +
            "function sweep(){" +
            "try{" +
            "tryAutoPlayMM();" +
            "var vids=Array.from(document.querySelectorAll('video'));" +
            "vids.forEach(bindEndMonitor);" +
            "var vw=window.innerWidth,vh=window.innerHeight;" +
            "var hasVid=vids.some(function(v){return v.readyState>=2||v.currentTime>0.5||v.videoWidth>0;});" +
            "for(var vi=0;vi<vids.length;vi++){var vv=vids[vi];if(vv.duration>60&&(vv.ended||(vv.currentTime>0&&(vv.duration-vv.currentTime)<=1.5))&&!window.__cineEndedSent){window.__cineEndedSent=true;try{window.top.postMessage({type:'cinecast-embed-ended',host:h,url:location.href,currentTime:vv.currentTime||0,duration:vv.duration||0},'*');}catch(_){}}}"
            +
            "if(!hasVid&&!window.__cineDeadSent){" +
            "var waitDead=h.includes('moviemaster.lat')&&(typeof performance!=='undefined'&&performance.now()<8000);" +
            "var bodyTxt=(document.body?document.body.innerText:'').slice(0,800);" +
            "if(!waitDead&&bodyTxt&&DEAD_RE.test(bodyTxt)){window.__cineDeadSent=true;try{window.top.postMessage({type:'cinecast-embed-dead',host:h,reason:'embed-error-page'},'*');}catch(_){}}"
            +
            "}" +
            "if(!IS_REAL_CAPTCHA_HOST&&!hasVid&&window.parent&&window.parent!==window){" +
            "var fullTxt=(document.body?document.body.innerText:'').slice(0,700);" +
            "if(fullTxt&&FAKE_VERIF_RE.test(fullTxt)&&!hasRealCaptchaWidget(document.body)){" +
            "try{document.documentElement.style.setProperty('display','none','important');document.documentElement.style.setProperty('opacity','0','important');document.documentElement.style.setProperty('pointer-events','none','important');document.documentElement.style.setProperty('visibility','hidden','important');}catch(_){}" +
            "try{window.parent.postMessage({type:'cinecast-quarantine-scare-frame'},'*');}catch(_){}" +
            "return;}}" +
            "var nodes=document.querySelectorAll('div,section,aside,iframe,a,button');" +
            "for(var i=0;i<nodes.length;i++){" +
            "var el=nodes[i];if(!el||el.id==='__cine_ad_quarantine'||(el.closest&&el.closest('#__cine_ad_quarantine')))continue;"
            +
            "if(el.querySelector&&el.querySelector('video'))continue;" +
            "var tag=el.tagName;" +
            "if((tag==='BUTTON'||tag==='A')&&!el.disabled&&el.offsetParent!==null){" +
            "var bt=(el.innerText||'').trim();var gTxt=(document.body?document.body.innerText:'').slice(0,600);if(bt&&bt.length<=24&&SKIP_RE.test(bt)&&!/(?:altcha|adex|human|robot|captcha)/i.test(gTxt)){try{el.click();}catch(_){}continue;}"
            +
            "}" +
            "if(tag==='A'||tag==='IFRAME'){" +
            "var u=(el.href||el.src||'')+'';if(RE.test(u)){quarantine(el);continue;}" +
            "}" +
            "if(el.id==='adbd'){quarantine(el);continue;}" +
            "var cs=window.getComputedStyle(el);" +
            "if(cs.position!=='fixed'&&cs.position!=='absolute')continue;" +
            "var txt=(el.innerText||'').slice(0,600);" +
            "var clsId=((el.className||'')+' '+(el.id||'')).toLowerCase();" +
            "var isPlayerCtrl=/\\b(jw-|vjs-|plyr__|shaka-|art-)/.test(clsId);" +
            "if(!IS_REAL_CAPTCHA_HOST&&!isPlayerCtrl&&!hasRealCaptchaWidget(el)&&txt&&(RE.test(txt)||FAKE_VERIF_RE.test(txt))){quarantine(el);continue;}" +
            "var z=parseInt(cs.zIndex,10)||0;if(z<20)continue;" +
            "if(!window.__cineDeadSent&&txt&&/(?:c[oó]digo de error:\\s*|error code:\\s*)(?:232011|224003|224002|102630)|este archivo de video no se puede reproducir|this video file cannot be played/i.test(txt)){window.__cineDeadSent=true;try{window.top.postMessage({type:'cinecast-embed-dead',host:location.hostname||'',reason:'player-error-code'},'*');}catch(_){}}" +
            "var bgCol=String(cs.backgroundColor||'').replace(/\\s+/g,'');var opVal=parseFloat(cs.opacity);var isTransparentLayer=(isFinite(opVal)&&opVal<=0.15)||bgCol==='transparent'||bgCol==='rgba(0,0,0,0)'||/^rgba\\(0,0,0,0?\\.0\\d*\\)$/.test(bgCol);" +
            "if(!IS_REAL_CAPTCHA_HOST&&!isPlayerCtrl&&z>=9999&&!hasRealCaptchaWidget(el)){var r=el.getBoundingClientRect();if(r.width>=vw*0.65&&r.height>=vh*0.65&&!txt.trim()&&!el.querySelector('button,input,select')&&(hasVid||isTransparentLayer)){quarantine(el);continue;}}"
            +
            "if(!isPlayerCtrl&&z>=20){var rc=el.getBoundingClientRect();if(rc.width>=150&&rc.height>=120&&rc.width<vw*0.92&&rc.top<vh*0.85){var hasClose=Boolean(el.querySelector('button,[role=button],.close,[class*=close]'));var hasAdEl=Boolean(el.querySelector('img,a[target=_blank],iframe,svg'));if((hasClose&&hasAdEl)||/ad|promo|popup|modal|banner|vast|scare/.test(clsId)){quarantine(el);}}}"
            +
            "}" +
            "}catch(_){}" +
            "}" +
            "function _blockExtLink(ev){" +
            "try{" +
            "if(IS_REAL_CAPTCHA_HOST)return;" +
            "var a=ev.target&&ev.target.closest?ev.target.closest('a[href]'):null;" +
            "if(!a||hasRealCaptchaWidget(a))return;" +
            "var href=String(a.getAttribute('href')||'').trim();" +
            "var tgt=String(a.getAttribute('target')||'').toLowerCase();" +
            "if(tgt==='_blank'||(/^https?:\\/\\//i.test(href)&&href.indexOf(location.hostname)===-1)){" +
            "ev.preventDefault();ev.stopPropagation();ev.stopImmediatePropagation();" +
            "}" +
            "}catch(_){}" +
            "}" +
            "['click','pointerdown','mousedown','touchstart'].forEach(function(en){document.addEventListener(en,_blockExtLink,true);});" +
            "try{if(!IS_REAL_CAPTCHA_HOST&&typeof HTMLFormElement!=='undefined'){var _osub=HTMLFormElement.prototype.submit;HTMLFormElement.prototype.submit=function(){if(String(this.getAttribute('target')||'').toLowerCase()==='_blank')return;return _osub.apply(this,arguments);};}}catch(_){}" +
            "try{if(!document.getElementById('cine-ad-css-android')){var _st=document.createElement('style');_st.id='cine-ad-css-android';_st.textContent='div[style*=\"z-index: 2147483647\"]:not(:has(video,iframe)),div[style*=\"z-index:2147483647\"]:not(:has(video,iframe)){display:none!important;pointer-events:none!important;opacity:0!important;}';(document.head||document.documentElement).appendChild(_st);}}catch(_){}" +
            "var t=null;function sched(){if(t)return;t=setTimeout(function(){t=null;sweep();},180);}" +
            "document.addEventListener('DOMContentLoaded',function(){" +
            "try{new MutationObserver(sched).observe(document.documentElement,{childList:true,subtree:true});}catch(_){}"
            +
            "sweep();" +
            "});" +
            "setInterval(sweep,700);" +
            "}catch(_){}" +
            "})();";

    private boolean isAdOrPrerollUrl(String url) {
        if (url == null || url.isEmpty())
            return false;
        String lower = url.toLowerCase();
        for (String kw : AD_HOST_KEYWORDS) {
            if (lower.contains(kw))
                return true;
        }
        if (lower.contains("/vast") || lower.contains("vast.xml") || lower.contains("vmap") || lower.contains("preroll")
                || lower.contains("/popunder") || lower.contains("/pop.js") || lower.contains("/ads.js")
                || lower.contains("/ad.js") || lower.contains("/assets/jquery/hg-function.js")
                || lower.contains("disable-devtool")) {
            return true;
        }
        return false;
    }

    @Override
    protected void load() {
        // Configurar User-Agent ("CineCastTV"), script de arranque y puente JS ANTES de
        // que Capacitor llame a webView.loadUrl()
        configureWebViewBeforeLoad();
        super.load();
        // Aplicar WebChromeClient y bloqueo de popups DESPUES de super.load(), cuando
        // this.bridge ya existe y seguimos dentro de onCreate() (antes de STARTED,
        // requisito de Activity.registerForActivityResult() en BridgeWebChromeClient).
        configureWebViewAfterLoad();
    }

    private void configureWebViewBeforeLoad() {
        if (preLoadConfigured)
            return;
        WebView wv = findViewById(com.getcapacitor.android.R.id.webview);
        if (wv == null)
            return;
        preLoadConfigured = true;
        if (pendingUpdateCacheClear) {
            try {
                wv.clearCache(true);
            } catch (Exception ignored) {
            }
            pendingUpdateCacheClear = false;
        }
        WebSettings settings = wv.getSettings();
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        settings.setDomStorageEnabled(true);
        if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            try {
                WebViewCompat.addDocumentStartJavaScript(
                        wv,
                        EMBED_AD_SHIELD_JS,
                        Collections.singleton("*"));
            } catch (Exception ignored) {
            }
        }
        if (BuildConfig.IS_TV) {
            String ua = settings.getUserAgentString();
            if (ua != null && !ua.contains("CineCastTV")) {
                settings.setUserAgentString(ua + " CineCastTV");
            }
            if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
                try {
                    WebViewCompat.addDocumentStartJavaScript(
                            wv,
                            "window.__cinecastTvMode = true;",
                            Collections.singleton("*"));
                } catch (Exception ignored) {
                }
            }
        }
        wv.addJavascriptInterface(new AndroidBridge(), "CineCastAndroid");
    }

    private void configureWebViewAfterLoad() {
        if (this.bridge == null || this.bridge.getWebView() == null)
            return;
        WebView wv = this.bridge.getWebView();
        WebSettings settings = wv.getSettings();
        settings.setSupportMultipleWindows(true);
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        wv.setWebChromeClient(new BridgeWebChromeClient(this.bridge) {
            @Override
            public boolean onCreateWindow(WebView view, boolean isDialog, boolean isUserGesture, Message resultMsg) {
                // Rechazar popups target="_blank" en vez de recargarlos dentro del propio iframe
                return false;
            }
        });
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        // Limpiar caché y cookies de servidores externos al detectar una actualización de versión (conserva sesión/perfiles/historial)
        try {
            SharedPreferences prefs = getSharedPreferences("cinecast_update_prefs", MODE_PRIVATE);
            if (prefs.getInt("last_version_code", -1) != BuildConfig.VERSION_CODE) {
                CookieManager cm = CookieManager.getInstance();
                cm.removeAllCookies(null);
                cm.flush();
                CineCastPlayerPlugin.clearCaches();
                pendingUpdateCacheClear = true;
                prefs.edit().putInt("last_version_code", BuildConfig.VERSION_CODE).apply();
            }
        } catch (Exception ignored) {
        }
        // Registrar plugin nativo ANTES de super.onCreate() para que esté disponible
        // desde la primera carga del WebView
        registerPlugin(CineCastPlayerPlugin.class);
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        if (BuildConfig.IS_TV) {
            setImmersiveMode(true);
        } else {
            // En celular, el catálogo siempre vive en vertical para que nunca se rompa al
            // rotar
            setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_PORTRAIT);
        }
        configureWebViewOnce();

        // Interceptar botón físico / gesto Atrás de Android para navegar dentro de
        // CineCast en vez de cerrar la app
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                if (bridge != null && bridge.getWebView() != null) {
                    bridge.getWebView().evaluateJavascript(
                            "(function(){ return typeof window.__cinecastHandleBack === 'function' ? Boolean(window.__cinecastHandleBack()) : false; })()",
                            value -> {
                                if (!"true".equals(value)) {
                                    moveTaskToBack(true);
                                }
                            });
                } else {
                    moveTaskToBack(true);
                }
            }
        });
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus && (BuildConfig.IS_TV || isLandscapeLocked)) {
            setImmersiveMode(true);
        }
    }

    @Override
    public void onStart() {
        super.onStart();
        configureWebViewOnce();
    }

    private void configureWebViewOnce() {
        if (webViewConfigured)
            return;
        if (this.bridge != null && this.bridge.getWebView() != null) {
            webViewConfigured = true;
            WebView wv = this.bridge.getWebView();
            configureWebViewBeforeLoad();

            // Bloquear popups, intent:// (Shein, Play Store, casinos), anuncios
            // VAST/pre-roll y redirecciones externas
            wv.setWebViewClient(new BridgeWebViewClient(this.bridge) {
                @Override
                public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                    if (request != null && request.getUrl() != null) {
                        String urlStr = request.getUrl().toString();
                        if (isAdOrPrerollUrl(urlStr)) {
                            String lower = urlStr.toLowerCase();
                            Map<String, String> okHeaders = new HashMap<>();
                            okHeaders.put("Access-Control-Allow-Origin", "*");
                            if (lower.contains("vast") || lower.contains("vmap") || lower.endsWith(".xml")) {
                                return new WebResourceResponse(
                                        "application/xml",
                                        "utf-8",
                                        200,
                                        "OK",
                                        okHeaders,
                                        new ByteArrayInputStream(
                                                "<VAST version=\"3.0\"/>".getBytes(StandardCharsets.UTF_8)));
                            }
                            if (lower.contains(".js") || lower.contains("hg-function") || lower.contains("disable-devtool") || lower.contains("popunder")) {
                                return new WebResourceResponse(
                                        "application/javascript",
                                        "utf-8",
                                        200,
                                        "OK",
                                        okHeaders,
                                        new ByteArrayInputStream("/*ok*/".getBytes(StandardCharsets.UTF_8)));
                            }
                            if (lower.contains(".css")) {
                                return new WebResourceResponse(
                                        "text/css",
                                        "utf-8",
                                        200,
                                        "OK",
                                        okHeaders,
                                        new ByteArrayInputStream("".getBytes(StandardCharsets.UTF_8)));
                            }
                            if (lower.matches(".*\\.(png|gif|jpe?g|webp|svg)(\\?.*)?$")) {
                                return new WebResourceResponse(
                                        "image/gif",
                                        null,
                                        200,
                                        "OK",
                                        okHeaders,
                                        new ByteArrayInputStream(new byte[]{71,73,70,56,57,97,1,0,1,0,-128,0,0,0,0,0,-1,-1,-1,33,-7,4,1,0,0,0,0,44,0,0,0,0,1,0,1,0,0,2,2,68,1,0,59}));
                            }
                            return new WebResourceResponse(
                                    "text/plain",
                                    "utf-8",
                                    200,
                                    "OK",
                                    okHeaders,
                                    new ByteArrayInputStream(new byte[0]));
                        }
                        String lower = urlStr.toLowerCase();
                        try {
                            int q = lower.indexOf('?');
                            String pth = q >= 0 ? lower.substring(0, q) : lower;
                            Map<String, String> hdrs = request.getRequestHeaders();
                            boolean hasRange = hdrs != null && (hdrs.containsKey("Range") || hdrs.containsKey("range"));
                            if (pth.endsWith(".ts") || pth.endsWith(".m4s") || pth.endsWith(".mp4")
                                    || pth.endsWith(".aac") || pth.endsWith(".m4a") || pth.contains("/seg")
                                    || pth.contains("segment") || pth.contains("/frag") || (hasRange && !pth.endsWith(".js")
                                    && !pth.endsWith(".css") && !pth.endsWith(".jpg") && !pth.endsWith(".png"))) {
                                mediaSegHits++;
                            }
                        } catch (Exception ignored) {
                        }
                        boolean isUqloadStream = lower.contains("uqload.")
                                && (lower.contains(".m3u8") || lower.contains(".ts") || lower.contains("/hls")
                                        || lower.contains(".mp4"));
                        boolean isZillaStream = lower.contains("zilla-networks.com")
                                && (lower.contains("/m3u8/") || lower.contains("/segs/") || lower.contains(".m3u8")
                                        || lower.contains(".ts") || lower.contains(".html"));
                        boolean isVidcacheStream = lower.contains("vidcache.net")
                                && lower.contains(".mp4");
                        boolean isMovieMasterStream = lower.contains("api-encrypted.moviemaster.lat")
                                || (lower.contains("moviemaster.lat")
                                        && (lower.contains("/video") || lower.contains("/s/") || lower.contains("/p/")
                                                || lower.contains(".m3u8") || lower.contains(".ts")));
                        if ((lower.startsWith("http://") || lower.startsWith("https://"))
                                && (isUqloadStream || isZillaStream || isVidcacheStream || isMovieMasterStream)) {
                            if ("OPTIONS".equalsIgnoreCase(request.getMethod())) {
                                Map<String, String> optHeaders = new HashMap<>();
                                optHeaders.put("Access-Control-Allow-Origin", "*");
                                optHeaders.put("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
                                optHeaders.put("Access-Control-Allow-Headers", "*");
                                return new WebResourceResponse("text/plain", "utf-8", 204, "No Content", optHeaders,
                                        new ByteArrayInputStream(new byte[0]));
                            }
                            try {
                                HttpURLConnection conn = (HttpURLConnection) new URL(urlStr).openConnection();
                                conn.setInstanceFollowRedirects(true);
                                conn.setConnectTimeout(8000);
                                conn.setReadTimeout(15000);
                                Map<String, String> reqHeaders = request.getRequestHeaders();
                                String ua = isMovieMasterStream
                                        ? "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
                                        : (reqHeaders != null ? reqHeaders.get("User-Agent") : null);
                                conn.setRequestProperty("User-Agent", ua != null ? ua
                                        : "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/128.0.0.0 Mobile Safari/537.36");
                                boolean isMmSegment = isMovieMasterStream && lower.contains("/p/");
                                if (!isMmSegment) {
                                    String refBase = isZillaStream
                                            ? "https://player.zilla-networks.com/"
                                            : (isVidcacheStream
                                                    ? "https://www.yourupload.com/"
                                                    : (isMovieMasterStream ? "https://api.moviemaster.lat/"
                                                            : "https://uqload.vc/"));
                                    String origBase = isZillaStream
                                            ? "https://player.zilla-networks.com"
                                            : (isVidcacheStream
                                                    ? "https://www.yourupload.com"
                                                    : (isMovieMasterStream ? "https://api.moviemaster.lat"
                                                            : "https://uqload.vc"));
                                    conn.setRequestProperty("Referer", refBase);
                                    conn.setRequestProperty("Origin", origBase);
                                    if (isZillaStream || isMovieMasterStream) {
                                        conn.setRequestProperty("Sec-Fetch-Dest", "empty");
                                        conn.setRequestProperty("Sec-Fetch-Mode", "cors");
                                        conn.setRequestProperty("Sec-Fetch-Site",
                                                isMovieMasterStream ? "same-site" : "same-origin");
                                    }
                                }
                                conn.setRequestProperty("Accept", "*/*");
                                if (isMovieMasterStream) {
                                    conn.setRequestProperty("Accept-Language", "es-419,es;q=0.9");
                                }
                                String range = reqHeaders != null ? reqHeaders.get("Range") : null;
                                if (range != null && !range.isEmpty()) {
                                    conn.setRequestProperty("Range", range);
                                }
                                int code = conn.getResponseCode();
                                if (code == 200 || code == 206) {
                                    if (isMovieMasterStream) {
                                        String etag = conn.getHeaderField("ETag");
                                        String crCheck = conn.getHeaderField("Content-Range");
                                        long clCheck = conn.getContentLengthLong();
                                        boolean isReyPelisDecoy = (etag != null
                                                && etag.toLowerCase(java.util.Locale.ROOT).contains("6b25f06e-7e388"))
                                                || clCheck == 517000L
                                                || (crCheck != null && crCheck.trim().endsWith("/517000"));
                                        if (isReyPelisDecoy) {
                                            conn.disconnect();
                                            Map<String, String> decoyHeaders = new HashMap<>();
                                            decoyHeaders.put("Access-Control-Allow-Origin", "*");
                                            return new WebResourceResponse("text/plain", "utf-8", 502,
                                                    "Bad Gateway", decoyHeaders,
                                                    new java.io.ByteArrayInputStream(new byte[0]));
                                        }
                                    }
                                    String ct = conn.getContentType();
                                    String mime = (lower.contains(".m3u8") || lower.contains("/m3u8/")
                                            || (isMovieMasterStream
                                                    && (lower.contains("/video") || lower.contains("/s/"))))
                                                            ? "application/vnd.apple.mpegurl"
                                                            : (lower.contains(".ts")
                                                                    || (isMovieMasterStream && lower.contains("/p/")))
                                                                    ? "video/mp2t"
                                                                    : lower.contains(".mp4")
                                                                            ? "video/mp4"
                                                                            : lower.contains("/segs/")
                                                                                    ? "application/octet-stream"
                                                                                    : (ct != null
                                                                                            ? ct.split(";")[0].trim()
                                                                                            : "application/octet-stream");
                                    Map<String, String> respHeaders = new HashMap<>();
                                    respHeaders.put("Access-Control-Allow-Origin", "*");
                                    respHeaders.put("Access-Control-Allow-Headers", "*");
                                    String cr = conn.getHeaderField("Content-Range");
                                    if (cr != null)
                                        respHeaders.put("Content-Range", cr);
                                    String ar = conn.getHeaderField("Accept-Ranges");
                                    if (ar != null)
                                        respHeaders.put("Accept-Ranges", ar);
                                    InputStream is = conn.getInputStream();
                                    String reason = code == 206 ? "Partial Content" : "OK";
                                    return new WebResourceResponse(mime, "utf-8", code, reason, respHeaders, is);
                                } else if (isMovieMasterStream) {
                                    Map<String, String> errHeaders = new HashMap<>();
                                    errHeaders.put("Access-Control-Allow-Origin", "*");
                                    errHeaders.put("Access-Control-Allow-Headers", "*");
                                    conn.disconnect();
                                    return new WebResourceResponse("text/plain", "utf-8", code >= 400 ? code : 502,
                                            "Upstream Error", errHeaders, new ByteArrayInputStream(new byte[0]));
                                }
                            } catch (Exception ignored) {
                                if (isMovieMasterStream) {
                                    Map<String, String> errHeaders = new HashMap<>();
                                    errHeaders.put("Access-Control-Allow-Origin", "*");
                                    errHeaders.put("Access-Control-Allow-Headers", "*");
                                    return new WebResourceResponse("text/plain", "utf-8", 502, "Upstream Error",
                                            errHeaders, new ByteArrayInputStream(new byte[0]));
                                }
                            }
                        }
                    }
                    return super.shouldInterceptRequest(view, request);
                }

                @Override
                public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                    // Si Android mató el proceso WebView tras estar en segundo plano, recrear la
                    // Activity
                    // en vez de dejar la pantalla en negro permanentemente.
                    runOnUiThread(() -> recreate());
                    return true;
                }

                @Override
                public void onPageStarted(WebView view, String url, Bitmap favicon) {
                    super.onPageStarted(view, url, favicon);
                    if (!WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
                        try { view.evaluateJavascript(EMBED_AD_SHIELD_JS, null); } catch (Exception ignored) {}
                    }
                }

                @Override
                public void onPageFinished(WebView view, String url) {
                    super.onPageFinished(view, url);
                    if (!WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
                        try { view.evaluateJavascript(EMBED_AD_SHIELD_JS, null); } catch (Exception ignored) {}
                    }
                }

                @Override
                public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                    if (request != null && request.getUrl() != null) {
                        String fullUrl = request.getUrl().toString();
                        String lowerFull = fullUrl.toLowerCase();
                        String scheme = request.getUrl().getScheme();
                        String host = request.getUrl().getHost();
                        if (scheme != null && !scheme.equalsIgnoreCase("http") && !scheme.equalsIgnoreCase("https")) {
                            // Bloquear intent://, market://, shein://, etc.
                            return true;
                        }
                        if (request.isForMainFrame() && host != null && !host.equalsIgnoreCase("localhost")
                                && !host.equalsIgnoreCase("127.0.0.1")) {
                            // Nunca permitir que un anuncio saque el frame principal de CineCast
                            return true;
                        }
                        // Bloquear redirects publicitarios/casinos dentro de sub-iframes (preservando CAPTCHAs reales)
                        boolean isRealCaptcha = lowerFull.contains("challenges.cloudflare.com")
                                || lowerFull.contains("turnstile")
                                || lowerFull.contains("recaptcha")
                                || lowerFull.contains("hcaptcha")
                                || lowerFull.contains("altcha");
                        if (!request.isForMainFrame() && !isRealCaptcha && isAdOrPrerollUrl(fullUrl)) {
                            return true;
                        }
                    }
                    return super.shouldOverrideUrlLoading(view, request);
                }
            });
            if (BuildConfig.IS_TV) {
                wv.evaluateJavascript("window.__cinecastTvMode = true;", null);
            }
        }
    }

    private void setImmersiveMode(boolean enable) {
        runOnUiThread(() -> {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                WindowManager.LayoutParams lp = getWindow().getAttributes();
                lp.layoutInDisplayCutoutMode = enable
                        ? WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
                        : WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_DEFAULT;
                getWindow().setAttributes(lp);
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                WindowInsetsController controller = getWindow().getInsetsController();
                if (controller != null) {
                    if (enable) {
                        controller.hide(WindowInsets.Type.statusBars() | WindowInsets.Type.navigationBars());
                        controller.setSystemBarsBehavior(
                                WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
                    } else {
                        controller.show(WindowInsets.Type.statusBars() | WindowInsets.Type.navigationBars());
                    }
                }
            } else {
                View decor = getWindow().getDecorView();
                if (enable) {
                    decor.setSystemUiVisibility(
                            View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                                    | View.SYSTEM_UI_FLAG_FULLSCREEN
                                    | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                                    | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                                    | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                                    | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN);
                } else {
                    decor.setSystemUiVisibility(View.SYSTEM_UI_FLAG_VISIBLE);
                }
            }
        });
    }

    public boolean isCurrentlyLandscape() {
        return getResources().getConfiguration().orientation == Configuration.ORIENTATION_LANDSCAPE;
    }

    public void enterPlayerLandscapeNative() {
        if (BuildConfig.IS_TV)
            return;
        runOnUiThread(() -> {
            isLandscapeLocked = true;
            setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE);
            setImmersiveMode(true);
        });
    }

    public void enterPlayerPortraitNative() {
        if (BuildConfig.IS_TV)
            return;
        runOnUiThread(() -> {
            isLandscapeLocked = false;
            setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_PORTRAIT);
            setImmersiveMode(false);
        });
    }

    public void exitPlayerFullscreenNative() {
        if (BuildConfig.IS_TV)
            return;
        runOnUiThread(() -> {
            isLandscapeLocked = false;
            setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_PORTRAIT);
            setImmersiveMode(false);
        });
    }

    public boolean toggleOrientationNative() {
        if (BuildConfig.IS_TV)
            return true;
        boolean currentlyLandscape = isLandscapeLocked || isCurrentlyLandscape();
        if (currentlyLandscape) {
            enterPlayerPortraitNative();
            return false;
        } else {
            enterPlayerLandscapeNative();
            return true;
        }
    }

    public void tapPointNative(float normalizedX, float normalizedY) {
        runOnUiThread(() -> {
            if (this.bridge == null || this.bridge.getWebView() == null)
                return;
            WebView wv = this.bridge.getWebView();
            int w = wv.getWidth();
            int h = wv.getHeight();
            if (w <= 0 || h <= 0)
                return;
            float clampedX = Math.max(0.05f, Math.min(0.95f, normalizedX));
            float clampedY = Math.max(0.05f, Math.min(0.95f, normalizedY));
            float x = w * clampedX;
            float y = h * clampedY;
            long downTime = SystemClock.uptimeMillis();
            MotionEvent down = MotionEvent.obtain(downTime, downTime, MotionEvent.ACTION_DOWN, x, y, 0);
            MotionEvent up = MotionEvent.obtain(downTime, downTime + 45, MotionEvent.ACTION_UP, x, y, 0);
            try {
                wv.dispatchTouchEvent(down);
                wv.dispatchTouchEvent(up);
            } catch (Exception ignored) {
            } finally {
                down.recycle();
                up.recycle();
            }
        });
    }

    public void tapScreenCenterNative() {
        tapPointNative(0.5f, 0.5f);
    }

    private class AndroidBridge {
        @JavascriptInterface
        public int getMediaHits() {
            return mediaSegHits;
        }

        @JavascriptInterface
        public void tapScreenCenter() {
            tapScreenCenterNative();
        }

        @JavascriptInterface
        public void tapPoint(float normalizedX, float normalizedY) {
            tapPointNative(normalizedX, normalizedY);
        }

        @JavascriptInterface
        public void enterPlayerLandscape() {
            enterPlayerLandscapeNative();
        }

        @JavascriptInterface
        public void enterPlayerPortrait() {
            enterPlayerPortraitNative();
        }

        @JavascriptInterface
        public void exitPlayerFullscreen() {
            exitPlayerFullscreenNative();
        }

        @JavascriptInterface
        public void toggleOrientation() {
            toggleOrientationNative();
        }

        @JavascriptInterface
        public void minimizeApp() {
            runOnUiThread(() -> moveTaskToBack(true));
        }
    }
}
