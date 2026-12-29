package fr.codealuxz.spotirust;

import android.content.Context;
import android.media.AudioDeviceCallback;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.os.Handler;
import android.os.Looper;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

// Même réponse que le plugin iOS (AudioRoutePlugin.swift) : la sortie que la musique utilise.
@CapacitorPlugin(name = "AudioRoute")
public class AudioRoutePlugin extends Plugin {

    private static final String PHONE = "phone";
    private static final String PHONE_NAME = "Haut-parleur du téléphone";

    private AudioManager audio;
    private AudioDeviceCallback callback;

    @Override
    public void load() {
        audio = (AudioManager) getContext().getSystemService(Context.AUDIO_SERVICE);
        callback = new AudioDeviceCallback() {
            @Override
            public void onAudioDevicesAdded(AudioDeviceInfo[] added) {
                notifyListeners("routeChange", describe());
            }

            @Override
            public void onAudioDevicesRemoved(AudioDeviceInfo[] removed) {
                notifyListeners("routeChange", describe());
            }
        };
        audio.registerAudioDeviceCallback(callback, new Handler(Looper.getMainLooper()));
    }

    @Override
    protected void handleOnDestroy() {
        audio.unregisterAudioDeviceCallback(callback);
    }

    // Android envoie la musique au Bluetooth d'abord, puis au filaire, puis au haut-parleur.
    private static int priority(String kind) {
        switch (kind) {
            case "headphones": return 3;
            case "wired": return 2;
            case "display": return 1;
            default: return 0;
        }
    }

    private static String kind(int type) {
        switch (type) {
            case AudioDeviceInfo.TYPE_BLUETOOTH_A2DP:
            case AudioDeviceInfo.TYPE_BLE_HEADSET:
            case AudioDeviceInfo.TYPE_BLE_SPEAKER:
            case AudioDeviceInfo.TYPE_HEARING_AID:
                return "headphones";
            case AudioDeviceInfo.TYPE_WIRED_HEADPHONES:
            case AudioDeviceInfo.TYPE_WIRED_HEADSET:
            case AudioDeviceInfo.TYPE_USB_DEVICE:
            case AudioDeviceInfo.TYPE_USB_HEADSET:
            case AudioDeviceInfo.TYPE_LINE_ANALOG:
                return "wired";
            case AudioDeviceInfo.TYPE_HDMI:
                return "display";
            default:
                return PHONE;
        }
    }

    private JSObject describe() {
        String kind = PHONE;
        String name = PHONE_NAME;
        for (AudioDeviceInfo device : audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS)) {
            String candidate = kind(device.getType());
            if (priority(candidate) <= priority(kind)) continue;
            kind = candidate;
            name = "wired".equals(candidate) ? "Sortie filaire" : String.valueOf(device.getProductName());
        }
        JSObject route = new JSObject();
        route.put("name", name);
        route.put("kind", kind);
        route.put("uid", kind + ":" + name);
        return route;
    }

    @PluginMethod
    public void current(PluginCall call) {
        call.resolve(describe());
    }

    @PluginMethod
    public void show(PluginCall call) {
        call.unavailable("Le choix de la sortie se fait dans les réglages d'Android");
    }
}
