package com.cinecast.app;

import android.app.Activity;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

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
}
