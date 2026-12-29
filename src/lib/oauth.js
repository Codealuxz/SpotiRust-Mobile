import { CapacitorHttp } from '@capacitor/core';
import { App } from '@capacitor/app';
import { Browser } from '@capacitor/browser';
import { readSecret, writeSecret, forgetSecret } from './secure.js';
import { ApiError, detailOf } from './api-error.js';

const EXPIRY_MARGIN_MS = 60_000;
// Android ferme l'onglet avant de livrer le lien de retour : on laisse au retour le temps d'arriver.
const BROWSER_CLOSE_GRACE_MS = 1500;
const CLIENT_ID_PATTERN = /^[0-9a-f]{32}$/;
const SECRET_MAX = 200;
const PROBE_VERIFIER = 'spotirust-verification-du-client-id-0000000000000';

export const cleanClientId = (value) => String(value ?? '').trim().toLowerCase();
export const isClientId = (value) => CLIENT_ID_PATTERN.test(value);

export class LoginCancelled extends Error {
  constructor() { super('Connexion annulée'); }
}

const parseBody = (data) => {
  if (typeof data !== 'string') return data;
  try { return JSON.parse(data); } catch { return null; }
};

const sendForm = (url, fields) => CapacitorHttp.post({
  url,
  headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  data: new URLSearchParams(fields).toString(),
});

function base64url(bytes) {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function pkcePair() {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(48)));
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return { verifier, challenge: base64url(new Uint8Array(digest)) };
}

function waitForRedirect(redirectUri) {
  return new Promise((resolve, reject) => {
    let listeners = [];
    let settled = false;
    const cleanup = () => listeners.forEach((l) => l.remove());
    Promise.all([
      App.addListener('appUrlOpen', ({ url }) => {
        if (settled || !url.startsWith(redirectUri)) return;
        settled = true;
        cleanup();
        Browser.close().catch(() => {});
        resolve(new URL(url));
      }),
      Browser.addListener('browserFinished', () => {
        setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new LoginCancelled());
        }, BROWSER_CLOSE_GRACE_MS);
      }),
    ]).then((handles) => { listeners = handles; });
  });
}

// invalid_grant : session révoquée ou utilisée ailleurs (le PC a fait un refresh avec le même jeton).
const GRANT_HINTS = { invalid_grant: 'session révoquée ou expirée, reconnecte-toi', invalid_client: 'identifiant d’app refusé (client ID ou secret incorrect)' };

async function postForm(url, fields, service, action) {
  let res;
  try {
    res = await sendForm(url, fields);
  } catch (error) {
    throw new ApiError({ service, action, status: 0, detail: error.message });
  }
  if (res.status !== 200) {
    const body = parseBody(res.data);
    throw new ApiError({ service, action, status: res.status, detail: GRANT_HINTS[body?.error] ?? detailOf(res.data) });
  }
  return typeof res.data === 'string' ? JSON.parse(res.data) : res.data;
}

export class OAuthClient {
  constructor({ name, clientId, dashboardUrl, authorizeUrl, tokenUrl, redirectUri, scopes, secretKey }) {
    Object.assign(this, { name, clientId, dashboardUrl, authorizeUrl, tokenUrl, redirectUri, scopes, secretKey });
    this.storageKey = `oauth.${name}`;
    this.appKey = `oauth.app.${name}`;
    this.appId = null;
    this.session = null;
    this.refreshing = null;
  }

  // Une session reste liée à l'app qui l'a ouverte (celle du PC si elle en vient), même si une autre est reliée depuis.
  async clientFields(clientId = this.session?.clientId ?? this.clientId ?? this.appId) {
    const fields = { client_id: clientId };
    if (this.secretKey) {
      const secret = await readSecret(this.secretKey);
      if (secret) fields.client_secret = secret;
    }
    return fields;
  }

  async load() {
    this.appId = await readSecret(this.appKey);
    this.session = await readSecret(this.storageKey);
    return Boolean(this.session?.refreshToken || this.session?.accessToken);
  }

  // Un code factice suffit : le serveur répond « invalid_client » pour une app inconnue, « invalid_grant » pour une vraie.
  async checkApp(clientId, secret) {
    let res;
    try {
      res = await sendForm(this.tokenUrl, {
        grant_type: 'authorization_code', code: 'verification', redirect_uri: this.redirectUri, client_id: clientId, code_verifier: PROBE_VERIFIER,
        ...(secret ? { client_secret: secret } : {}),
      });
    } catch (error) {
      console.warn(`App ${this.name} non vérifiée`, error);
      return;
    }
    if (parseBody(res.data)?.error !== 'invalid_client') return;
    throw new Error(this.secretKey
      ? `${this.name} refuse cette app : vérifie le Client ID, et le secret si ton app en a un`
      : `${this.name} ne connaît pas ce Client ID : recopie-le depuis la page de ton app`);
  }

  // Un secret vide garde celui déjà enregistré, sauf si l'app change.
  async saveApp(rawClientId, rawSecret = '') {
    const clientId = cleanClientId(rawClientId);
    if (!isClientId(clientId)) throw new Error('Client ID invalide : il faut 32 caractères, chiffres et lettres de a à f');
    const typed = rawSecret.trim();
    if (typed.length > SECRET_MAX || /\s/.test(typed)) throw new Error('Client secret invalide : recopie-le en entier, sans espace');
    const known = this.appId ?? this.session?.clientId ?? this.clientId;
    const secret = typed || (this.secretKey && known === clientId ? await readSecret(this.secretKey) : null);
    await this.checkApp(clientId, secret);
    if (this.secretKey) await (secret ? writeSecret(this.secretKey, secret) : forgetSecret(this.secretKey));
    await writeSecret(this.appKey, clientId);
    this.appId = clientId;
  }

  // Retour à l'app fournie : le secret de l'app personnelle n'a plus lieu d'être.
  async forgetApp() {
    if (this.secretKey) await forgetSecret(this.secretKey);
    await forgetSecret(this.appKey);
    this.appId = null;
  }

  async login() {
    const clientId = this.appId ?? this.clientId;
    if (!clientId) throw new Error(`Aucune app ${this.name} dans ce build : relie la tienne`);
    const { verifier, challenge } = await pkcePair();
    const state = base64url(crypto.getRandomValues(new Uint8Array(16)));
    const url = new URL(this.authorizeUrl);
    url.search = new URLSearchParams({
      response_type: 'code', client_id: clientId, redirect_uri: this.redirectUri, scope: this.scopes,
      state, code_challenge: challenge, code_challenge_method: 'S256',
    }).toString();

    const redirect = waitForRedirect(this.redirectUri);
    await Browser.open({ url: url.toString(), presentationStyle: 'popover' });
    const back = await redirect;
    if (back.searchParams.get('state') !== state) throw new Error('Réponse de connexion invalide');
    const code = back.searchParams.get('code');
    if (!code) throw new Error(back.searchParams.get('error') ?? 'Connexion refusée');

    const token = await postForm(this.tokenUrl, {
      grant_type: 'authorization_code', code, redirect_uri: this.redirectUri, code_verifier: verifier, ...(await this.clientFields(clientId)),
    }, this.name, 'connexion');
    await this.store(token, clientId);
  }

  // Session reprise d'un autre appareil : vérifiée par un refresh si elle a expiré, puis gardée telle quelle.
  async importSession(session) {
    const previous = this.session;
    this.session = { ...session };
    try {
      await this.accessToken();
      await writeSecret(this.storageKey, this.session);
    } catch (error) {
      this.session = previous;
      throw new Error(`${this.name} refuse cette session (${error.message})`);
    }
  }

  async store(token, clientId = this.session?.clientId ?? null) {
    this.session = {
      accessToken: token.access_token,
      refreshToken: token.refresh_token ?? this.session?.refreshToken ?? null,
      expiresAt: Date.now() + (token.expires_in ?? 3600) * 1000,
      ...(clientId ? { clientId } : {}),
    };
    await writeSecret(this.storageKey, this.session);
  }

  async refresh() {
    if (!this.session?.refreshToken) throw new Error(`Reconnecte-toi à ${this.name}`);
    this.refreshing ??= postForm(this.tokenUrl, {
      grant_type: 'refresh_token', refresh_token: this.session.refreshToken, ...(await this.clientFields()),
    }, this.name, 'renouvellement de la session').then((token) => this.store(token)).finally(() => { this.refreshing = null; });
    await this.refreshing;
  }

  async accessToken() {
    if (!this.session) throw new Error(`Non connecté à ${this.name} : connecte-le dans les Réglages`);
    if (Date.now() > this.session.expiresAt - EXPIRY_MARGIN_MS) await this.refresh();
    return this.session.accessToken;
  }

  async logout() {
    this.session = null;
    await forgetSecret(this.storageKey);
  }
}
