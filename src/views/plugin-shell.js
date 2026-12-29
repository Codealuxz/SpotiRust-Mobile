import { h, toast } from '../ui.js';
import { pageHeader } from './common.js';
import { promptSheet, openSheet } from './sheet.js';

// Points d'ancrage du bureau, posés sur les morceaux équivalents de l'écran du téléphone. « titlebar » n'existe pas ici.
export const SLOT_NAMES = ['shell', 'sidebar', 'nav', 'main', 'player', 'player-now', 'player-controls', 'player-side', 'side-panel'];
const ANCHORS = {
  shell: '#app', sidebar: '.tabbar', main: '.stage', player: '.mini', 'player-now': '.mini-now', 'player-controls': '.np-transport', 'player-side': '.np-device-row', 'side-panel': '.np-pane-queue',
};

export function createPluginShell({ push, back, openTarget, selectTab }) {
  const injections = new Set();
  const tabs = new Set();
  const settingsPages = new Set();
  const pageListeners = new Set();
  const changes = new EventTarget();
  const buttons = h('div', { class: 'plugin-slot', 'data-slot': 'plugins' });
  const emit = () => changes.dispatchEvent(new Event('change'));

  function anchorOf(slot) {
    return document.querySelector(`[data-slot="${slot}"]`) ?? (slot === 'nav' ? document.querySelector('.tabbar') : null);
  }

  function place({ slot, node, position }) {
    const anchor = anchorOf(slot);
    if (!anchor) return;
    if (!['append', 'prepend', 'before', 'after'].includes(position)) throw new Error(`position « ${position} » inconnue`);
    anchor[position](node);
  }

  // Les ancres n'existent qu'une fois l'app affichée : ce qui a été demandé avant est posé à ce moment-là.
  function mount() {
    for (const [slot, selector] of Object.entries(ANCHORS)) {
      const node = document.querySelector(selector);
      if (node) node.dataset.slot = slot;
    }
    document.querySelector('.np-device-row')?.append(buttons);
    for (const entry of injections) if (!entry.node.isConnected) place(entry);
  }

  function hostPage(plugin, title, render) {
    return (container) => {
      const view = h('div', { class: 'plugin-view', 'data-plugin': plugin });
      const holder = h('div', { class: 'plugin-page', 'data-slot': 'main' }, view);
      container.append(pageHeader(title, { onBack: back }), holder);
      let dispose = null;
      try {
        dispose = render(view);
      } catch (error) {
        console.error(`[plugin ${plugin}]`, error);
        view.replaceChildren(h('p', { class: 'settings-hint plugin-crash' }, 'Cette page de plugin a planté.'));
      }
      return () => {
        try {
          if (typeof dispose === 'function') dispose();
        } catch (error) {
          console.error(`[plugin ${plugin}] fermeture`, error);
        }
      };
    };
  }

  const add = (set, entry) => {
    set.add(entry);
    emit();
    return () => {
      set.delete(entry);
      emit();
    };
  };

  return {
    slotNames: SLOT_NAMES,
    mount,
    changes,
    inject(entry) {
      place(entry);
      injections.add(entry);
      return () => {
        injections.delete(entry);
        entry.node.remove();
      };
    },
    addButton(node) {
      buttons.append(node);
      return () => node.remove();
    },
    addTab: (entry) => add(tabs, entry),
    addSettingsPage: (entry) => add(settingsPages, entry),
    tabsOf: (id = null) => [...tabs].filter((entry) => id === null || entry.plugin === id),
    settingsOf: (id) => [...settingsPages].find((entry) => entry.plugin === id) ?? null,
    openTab: (entry) => push(hostPage(entry.plugin, entry.title, entry.render)),
    onPage(listener) {
      pageListeners.add(listener);
      return () => pageListeners.delete(listener);
    },
    pageShown(route, view) {
      for (const listener of pageListeners) listener(route, view);
    },
    navigate(route) {
      const name = typeof route === 'string' ? route : route?.name;
      if (['home', 'search', 'library', 'fx'].includes(name)) return selectTab(name);
      if (['album', 'artist', 'playlist', 'liked'].includes(name)) return openTarget({ kind: name, id: route.id });
      return toast('Cette page n’existe pas sur téléphone', 'error');
    },
    // Contenu libre sans champ : feuille simple ; sinon le formulaire habituel de l'app.
    async dialog({ title, message = '', fields = [], body = null, confirmLabel = 'Valider' }) {
      if (body && !fields.length && !confirmLabel) return new Promise((resolve) => { openSheet(title, body, { onClose: () => resolve(null) }); });
      return promptSheet({ title, message, fields, confirmLabel, extra: body });
    },
  };
}
