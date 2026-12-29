// Effets de plugins sur Android : même contrat que le moteur Rust (plugins.rs), exécuté par le WebAssembly du navigateur.
const BLOCK = 128;
const SAMPLE_LIMIT = 4;
const OUTPUTS_MAX = 256;
const PUBLISH_FRAMES = 1600;
const BAD_BLOCKS = 40;

class PluginRack extends AudioWorkletProcessor {
  constructor() {
    super();
    this.loaded = new Map();
    this.chain = [];
    this.sincePublish = 0;
    this.port.onmessage = ({ data }) => this.receive(data);
  }

  receive(message) {
    const entry = this.loaded.get(message.id);
    switch (message.type) {
      case 'load': return this.load(message);
      case 'unload':
        this.loaded.delete(message.id);
        this.chain = this.chain.filter((id) => id !== message.id);
        return undefined;
      case 'activate':
        this.chain = message.ids.filter((id) => this.loaded.has(id));
        return undefined;
      case 'set': return entry && this.guard(message.id, () => entry.exports.spotirust_set(message.index, message.value));
      case 'clear': return entry && this.guard(message.id, () => entry.exports.spotirust_reset?.());
      case 'watch':
        if (entry) entry.watchedUntil = currentTime + 1;
        return undefined;
      default: return undefined;
    }
  }

  load({ id, module, outputs }) {
    this.guard(id, () => {
      const { exports } = new WebAssembly.Instance(module, {});
      exports.spotirust_prepare(sampleRate);
      this.loaded.set(id, { exports, pointer: exports.spotirust_buffer(), outputs: Math.min(OUTPUTS_MAX, outputs), bad: 0, watchedUntil: 0 });
    });
  }

  guard(id, action) {
    try {
      return action();
    } catch (error) {
      this.fail(id, String(error?.message ?? error));
      return undefined;
    }
  }

  fail(id, reason) {
    this.loaded.delete(id);
    this.chain = this.chain.filter((other) => other !== id);
    this.port.postMessage({ type: 'failed', id, reason });
  }

  run(entry, left, right) {
    const { exports, pointer } = entry;
    // La vue est refaite à chaque bloc : un effet qui agrandit sa mémoire détache l'ancienne.
    let view = new Float32Array(exports.memory.buffer, pointer, BLOCK * 2);
    for (let i = 0; i < BLOCK; i++) { view[i * 2] = left[i]; view[i * 2 + 1] = right[i]; }
    exports.spotirust_process(BLOCK);
    if (view.length === 0) view = new Float32Array(exports.memory.buffer, pointer, BLOCK * 2);
    let clean = true;
    for (let i = 0; i < BLOCK * 2; i++) if (!Number.isFinite(view[i])) clean = false;
    if (!clean) { entry.bad++; return; }
    entry.bad = 0;
    for (let i = 0; i < BLOCK; i++) {
      left[i] = Math.max(-SAMPLE_LIMIT, Math.min(SAMPLE_LIMIT, view[i * 2]));
      right[i] = Math.max(-SAMPLE_LIMIT, Math.min(SAMPLE_LIMIT, view[i * 2 + 1]));
    }
  }

  publish() {
    for (const id of this.chain) {
      const entry = this.loaded.get(id);
      if (!entry?.outputs || entry.watchedUntil < currentTime || !entry.exports.spotirust_outputs) continue;
      this.guard(id, () => {
        const values = new Float32Array(entry.exports.memory.buffer, entry.exports.spotirust_outputs(), entry.outputs).slice();
        this.port.postMessage({ type: 'outputs', id, values }, [values.buffer]);
      });
    }
  }

  process([input], [output]) {
    const left = output[0];
    const right = output[1] ?? output[0];
    if (input.length) {
      left.set(input[0]);
      if (output[1]) right.set(input[1] ?? input[0]);
    }
    if (left.length !== BLOCK) return true;
    for (const id of [...this.chain]) {
      const entry = this.loaded.get(id);
      if (!entry) continue;
      this.guard(id, () => this.run(entry, left, right));
      if (entry.bad >= BAD_BLOCKS) this.fail(id, 'son illisible');
    }
    this.sincePublish += BLOCK;
    if (this.sincePublish >= PUBLISH_FRAMES) {
      this.sincePublish = 0;
      this.publish();
    }
    return true;
  }
}

registerProcessor('spotirust-plugins', PluginRack);
