import { NativePlayer, nativePlayback } from './native-audio.js';
import workletUrl from './plugin-worklet.js?url&no-inline';

// Moteur des effets de plugins : dsp.rs sur iPhone, un nœud Web Audio sur Android. Même contrat, même description.
const ABI = 1;
const FAILURES_MS = 3000;
const MEMORY_MAX = 64 * 1024 * 1024;
const DESCRIPTION_MAX = 64 * 1024;
const REQUIRED = ['spotirust_abi', 'spotirust_describe', 'spotirust_buffer', 'spotirust_prepare', 'spotirust_set', 'spotirust_process'];
const PROCESSOR = 'spotirust-plugins';

function toBase64(bytes) {
  let text = '';
  for (let at = 0; at < bytes.length; at += 0x8000) text += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(text);
}

class NativeEngine {
  constructor(onFail) {
    this.onFail = onFail;
    this.timer = null;
  }

  async load(id, bytes) {
    const { description } = await NativePlayer.pluginLoad({ id, data: toBase64(bytes) });
    return JSON.parse(description);
  }

  unload(id) { return NativePlayer.pluginUnload({ id }); }

  async activate(ids) {
    await NativePlayer.pluginsActivate({ ids });
    clearInterval(this.timer);
    this.timer = ids.length ? setInterval(() => this.checkFailures(), FAILURES_MS) : null;
  }

  async checkFailures() {
    if (document.hidden) return;
    try {
      const { failures } = await NativePlayer.pluginFailures();
      for (const { id, reason } of failures) this.onFail(id, reason);
    } catch (error) {
      console.warn('État des effets de plugins illisible', error);
    }
  }

  set(id, index, value) { return NativePlayer.pluginSet({ id, index, value }); }
  clear(id) { return NativePlayer.pluginClear({ id }); }
  async outputs(id) { return (await NativePlayer.pluginOutputs({ id })).values; }
}

// Seuls les fichiers de la Boutique, à l'empreinte vérifiée, arrivent ici : le navigateur ne sait pas borner le temps d'un effet.
export async function describeModule(bytes) {
  const module = await WebAssembly.compile(bytes);
  if (WebAssembly.Module.imports(module).length) throw new Error('l’effet demande des fonctions extérieures');
  const { exports } = await WebAssembly.instantiate(module, {});
  const missing = REQUIRED.find((name) => typeof exports[name] !== 'function');
  if (missing || !(exports.memory instanceof WebAssembly.Memory)) throw new Error(`fonction « ${missing ?? 'memory'} » absente`);
  if (exports.spotirust_abi() !== ABI) throw new Error('l’effet est fait pour une autre version de SpotiRust');
  if (exports.memory.buffer.byteLength > MEMORY_MAX) throw new Error('l’effet demande trop de mémoire');
  const packed = BigInt.asUintN(64, exports.spotirust_describe());
  const pointer = Number(packed >> 32n);
  const length = Number(packed & 0xffffffffn);
  if (length > DESCRIPTION_MAX || pointer + length > exports.memory.buffer.byteLength) throw new Error('description illisible');
  const description = JSON.parse(new TextDecoder().decode(new Uint8Array(exports.memory.buffer, pointer, length)));
  return { module, description };
}

class WebEngine {
  constructor(onFail) {
    this.onFail = onFail;
    this.modules = new Map();
    this.values = new Map();
    this.latest = new Map();
    this.active = [];
    this.node = null;
  }

  // Appelé quand la chaîne d'effets existe : le nœud s'insère entre elle et les enceintes.
  async attach(ctx, from, to) {
    await ctx.audioWorklet.addModule(workletUrl);
    const node = new AudioWorkletNode(ctx, PROCESSOR, { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2], channelCount: 2, channelCountMode: 'explicit' });
    node.port.onmessage = ({ data }) => {
      if (data.type === 'outputs') this.latest.set(data.id, data.values);
      if (data.type === 'failed') this.onFail(data.id, data.reason);
    };
    node.onprocessorerror = () => {
      from.disconnect();
      from.connect(to);
      this.node = null;
      for (const id of this.active) this.onFail(id, 'le moteur de plugins a planté');
    };
    from.disconnect();
    from.connect(node).connect(to);
    this.node = node;
    for (const id of this.modules.keys()) this.sendModule(id);
    this.post({ type: 'activate', ids: this.active });
  }

  post(message) { this.node?.port.postMessage(message); }

  sendModule(id) {
    const { module, outputs } = this.modules.get(id);
    this.post({ type: 'load', id, module, outputs });
    for (const [index, value] of this.values.get(id) ?? []) this.post({ type: 'set', id, index, value });
  }

  async load(id, bytes) {
    const { module, description } = await describeModule(bytes);
    this.modules.set(id, { module, outputs: description.output_count ?? description.outputs?.length ?? 0 });
    this.values.set(id, new Map());
    this.sendModule(id);
    return description;
  }

  async unload(id) {
    this.modules.delete(id);
    this.values.delete(id);
    this.latest.delete(id);
    this.post({ type: 'unload', id });
  }

  async activate(ids) {
    this.active = ids;
    this.post({ type: 'activate', ids });
  }

  async set(id, index, value) {
    this.values.get(id)?.set(index, value);
    this.post({ type: 'set', id, index, value });
  }

  async clear(id) { this.post({ type: 'clear', id }); }

  async outputs(id) {
    this.post({ type: 'watch', id });
    return Array.from(this.latest.get(id) ?? []);
  }
}

let engine = null;
let waiting = null;

export function createEngine(onFail) {
  engine = nativePlayback ? new NativeEngine(onFail) : new WebEngine(onFail);
  if (waiting) engine.attach(...waiting).catch((error) => console.warn('Effets de plugins indisponibles', error));
  return engine;
}

// La chaîne d'effets et les plugins démarrent chacun de leur côté : le premier prêt attend l'autre.
export async function attachPluginEngine(ctx, output) {
  if (engine) await engine.attach(ctx, output, ctx.destination);
  else waiting = [ctx, output, ctx.destination];
}
