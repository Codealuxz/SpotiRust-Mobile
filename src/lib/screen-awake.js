import { Capacitor, registerPlugin } from '@capacitor/core';

// Plugins natifs ScreenAwakePlugin.swift et ScreenAwakePlugin.java.
const ScreenAwake = registerPlugin('ScreenAwake');
let asked = null;

export function keepScreenOn(on) {
  if (on === asked || !Capacitor.isNativePlatform()) return;
  asked = on;
  ScreenAwake.set({ on }).catch((error) => {
    asked = null;
    console.warn('Mise en veille non réglée', error);
  });
}
