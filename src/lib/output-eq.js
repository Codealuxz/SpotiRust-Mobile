import { currentCurve, withCurve, cleanCurve } from './fx.js';
import { audioRoute } from './devices.js';

// Égaliseur par sortie audio, comme au bureau (output-eq.js) : la courbe réglée pendant qu'une sortie joue
// est gardée pour elle, et revient dès que cette sortie est de nouveau utilisée.
export const OUTPUT_EQ_KEY = 'spotirust.output-eq';
const SAVE_DELAY_MS = 400;
const MAX_OUTPUTS = 40;
const NAME_LIMIT = 80;

function read() {
  try {
    const raw = JSON.parse(localStorage.getItem(OUTPUT_EQ_KEY));
    const curves = Object.entries(raw?.curves ?? {})
      .filter(([uid, entry]) => uid && typeof entry?.name === 'string' && Array.isArray(entry.curve))
      .slice(-MAX_OUTPUTS)
      .map(([uid, entry]) => [uid, { name: entry.name.slice(0, NAME_LIMIT), curve: cleanCurve(entry.curve) }]);
    return { enabled: raw?.enabled === true, curves: Object.fromEntries(curves) };
  } catch (error) {
    console.warn('Égaliseur par sortie illisible', error);
    return { enabled: false, curves: {} };
  }
}

export class OutputEq extends EventTarget {
  constructor({ getSettings, applySettings, route = audioRoute }) {
    super();
    Object.assign(this, { getSettings, applySettings, route, saved: read(), current: null, saveTimer: null });
  }

  get supported() { return this.route.supported; }
  get enabled() { return this.saved.enabled; }
  get outputs() { return Object.entries(this.saved.curves).map(([uid, { name }]) => ({ uid, name, current: uid === this.current?.uid })); }

  async start() {
    if (!this.supported) return;
    await this.route.onChange((route) => this.follow(route));
    this.follow(await this.route.current());
  }

  store() {
    localStorage.setItem(OUTPUT_EQ_KEY, JSON.stringify(this.saved));
    this.dispatchEvent(new Event('change'));
  }

  remember(output) {
    const curve = currentCurve(this.getSettings());
    if (JSON.stringify(this.saved.curves[output.uid]?.curve) === JSON.stringify(curve)) return;
    // Remise en fin de liste : quand elle est pleine, c'est la sortie réglée il y a le plus longtemps qui part.
    delete this.saved.curves[output.uid];
    this.saved.curves[output.uid] = { name: output.name, curve };
    for (const uid of Object.keys(this.saved.curves).slice(0, -MAX_OUTPUTS)) delete this.saved.curves[uid];
    this.store();
  }

  flush() {
    if (this.saveTimer === null) return;
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    this.remember(this.current);
  }

  follow(route) {
    if (!route?.uid || !route.name || route.uid === this.current?.uid) return;
    // Un réglage fait juste avant le changement revient encore à l'ancienne sortie.
    this.flush();
    this.current = { uid: route.uid, name: route.name.slice(0, NAME_LIMIT) };
    if (this.enabled) this.recall();
    this.dispatchEvent(new Event('change'));
  }

  // Sortie encore jamais réglée : elle part de la courbe en cours, qui devient la sienne.
  recall() {
    const known = this.saved.curves[this.current.uid];
    if (known) this.applySettings(withCurve(this.getSettings(), known.curve));
    else this.remember(this.current);
  }

  settingsChanged() {
    if (!this.enabled || !this.current) return;
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.flush(), SAVE_DELAY_MS);
  }

  setEnabled(on) {
    if (on === this.enabled) return;
    this.flush();
    this.saved.enabled = on;
    this.store();
    if (on && this.current) this.recall();
  }

  forget(uid) {
    delete this.saved.curves[uid];
    this.store();
  }
}
