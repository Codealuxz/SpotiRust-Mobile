import { Preferences } from '@capacitor/preferences';

// Mix DJ : enchaînements calés sur le tempo, joués par le lecteur natif (crossing.rs). Réglages au format du bureau pour la synchro.
export const MIX_KEY = 'mix';
export const MIX_FADES = [
  { id: 'auto', label: 'Auto' },
  { id: '4', label: '4 s' },
  { id: '6', label: '6 s' },
  { id: '8', label: '8 s' },
  { id: '10', label: '10 s' },
  { id: '12', label: '12 s' },
];
export const MIX_KINDS = { plain: 'Fondu', blend: 'Mélange', rise: 'Montée', sink: 'Plongée', echo: 'Écho', brake: 'Freinage' };

export const isMixFade = (value) => MIX_FADES.some((fade) => fade.id === value);

class MixPrefs extends EventTarget {
  constructor() {
    super();
    this.on = false;
    this.fade = 'auto';
    this.touched = false;
    Preferences.get({ key: MIX_KEY }).then(({ value }) => {
      if (!value || this.touched) return;
      const stored = JSON.parse(value);
      this.apply({ on: stored.on, fade: stored.fade }, { fromRemote: true, persist: false });
    }).catch((error) => console.warn('Réglage du Mix illisible', error));
  }

  // 0 : durée choisie par le lecteur selon les deux titres.
  get seconds() { return this.fade === 'auto' ? 0 : Number(this.fade); }

  extras() { return { mix: this.on, mixFade: this.fade }; }

  set(patch) { this.apply(patch); }

  applyRemote(prefs) {
    const patch = {};
    if (typeof prefs?.mix === 'boolean') patch.on = prefs.mix;
    if (typeof prefs?.mixFade === 'string') patch.fade = prefs.mixFade;
    this.apply(patch, { fromRemote: true });
  }

  apply({ on = this.on, fade = this.fade }, { fromRemote = false, persist = true } = {}) {
    this.touched = true;
    const nextOn = Boolean(on);
    const nextFade = isMixFade(fade) ? fade : this.fade;
    if (nextOn === this.on && nextFade === this.fade) return;
    this.on = nextOn;
    this.fade = nextFade;
    if (persist) Preferences.set({ key: MIX_KEY, value: JSON.stringify({ on: this.on, fade: this.fade }) }).catch((error) => console.warn('Réglage du Mix non sauvegardé', error));
    this.dispatchEvent(new CustomEvent('change', { detail: { fromRemote } }));
  }
}

export const mix = new MixPrefs();
