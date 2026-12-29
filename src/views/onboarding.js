import { Browser } from '@capacitor/browser';
import { h, icon, logo, toast } from '../ui.js';
import { createFlowBackground } from '../lib/flow-bg.js';
import { spotifyAuth, clearSpotifyCache, fetchMe } from '../lib/spotify.js';
import { sbmAuth } from '../lib/sbm.js';
import { importSessions } from '../lib/session-import.js';
import { cleanClientId, isClientId, LoginCancelled } from '../lib/oauth.js';

const BRAND_LOGO = 30;
const COPY_RESET_MS = 1800;
const CLIENT_ID_LENGTH = 32;

// `pcPath` : où trouver l'export dans SpotiRust sur le PC. `done` : la clé de state.connected qui valide l'étape.
const STEPS = [
  {
    done: 'spotify',
    auth: spotifyAuth,
    title: 'Connecte ton Spotify',
    lead: 'Pour retrouver ta bibliothèque, tes playlists et tes likes.',
    create: 'Crée une app sur Spotify, ou ouvre celle que tu utilises sur le PC.',
    open: 'Ouvrir le site de Spotify',
    uri: 'Dans « Redirect URIs », ajoute cette adresse. Coche aussi « Web API ».',
    pcPath: 'Réglages > Session > Exporter vers le téléphone',
  },
  {
    done: 'sbm',
    auth: sbmAuth,
    title: "Connecte ton SB'Music",
    lead: 'Pour le son : lecture, effets et vitesse sur ce téléphone.',
    create: "Crée une app sur SB'Music, ou ouvre celle que tu utilises sur le PC.",
    open: "Ouvrir le site de SB'Music",
    uri: 'Ajoute cette adresse de retour à ton app.',
    pcPath: 'Réglages > SB’Music > Copier vers le téléphone',
    skipNote: "Sans SB'Music, aucun titre ne se lance sur ce téléphone. Tu pourras le connecter dans les Réglages.",
  },
];

// Une app Spotify personnelle n'accepte que les comptes ajoutés à sa liste : la connexion passe, puis l'API répond 403.
async function checkAccess(step) {
  if (step.auth !== spotifyAuth) return;
  await clearSpotifyCache();
  try {
    await fetchMe();
  } catch (error) {
    if (error.status !== 403) {
      console.warn('Profil Spotify non vérifié', error);
      return;
    }
    await spotifyAuth.logout();
    throw new Error('Ce compte Spotify n’est pas autorisé sur cette app. Demande à être ajouté, ou choisis une autre option ci-dessous.');
  }
}

function actionButton(label, iconName = 'chevron', type = 'submit') {
  const text = h('span', {}, label);
  const node = h('button', { class: 'login-button', type }, text, icon(iconName, 16));
  return {
    node,
    setBusy(busy, busyLabel) {
      node.disabled = busy;
      node.classList.toggle('is-busy', busy);
      text.textContent = busy ? busyLabel : label;
    },
  };
}

function hintLine() {
  const node = h('p', { class: 'login-hint', role: 'status', 'aria-live': 'polite' });
  return {
    node,
    show(message, error = false) {
      node.textContent = message;
      node.classList.toggle('is-error', error);
    },
  };
}

function redirectUri(uri) {
  const text = h('code', { class: 'login-uri-text' }, uri);
  const label = h('span', {}, 'Copier');
  const copy = h('button', { class: 'login-copy', type: 'button', 'aria-label': 'Copier l’adresse de retour' }, icon('copy', 16), label);
  let reset;
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(uri);
      label.textContent = 'Copiée';
    } catch (error) {
      console.warn('Copie refusée par le système', error);
      getSelection().selectAllChildren(text);
      label.textContent = 'Sélectionnée';
    }
    clearTimeout(reset);
    reset = setTimeout(() => { label.textContent = 'Copier'; }, COPY_RESET_MS);
  });
  return h('div', { class: 'login-uri' }, text, copy);
}

export function showOnboarding(root, { state, refreshConnections, onDone }) {
  const missing = () => STEPS.filter((step) => !state.connected[step.done]);
  // Ce qui a été tapé survit à un retour en arrière.
  const drafts = new Map();
  const card = h('div', { class: 'login-card' });
  root.replaceChildren(h('main', { class: 'login' }, createFlowBackground('login-flow'), card));

  function show(...content) {
    card.replaceChildren(h('div', { class: 'login-body' }, ...content));
    root.firstElementChild.scrollTo({ top: 0 });
  }

  async function advance() {
    await refreshConnections();
    const [next] = missing();
    if (next) showStep(next);
    else await onDone();
  }

  function progress(step, onBack) {
    const position = STEPS.indexOf(step) + 1;
    return h('div', { class: 'login-top' },
      onBack
        ? h('button', { class: 'icon-btn login-back', type: 'button', 'aria-label': 'Retour', onclick: onBack }, icon('back', 22))
        : h('span', { class: 'login-brand' }, logo(BRAND_LOGO)),
      h('span', { class: 'login-count' }, `Étape ${position} sur ${STEPS.length}`),
      h('span', { class: 'login-bars', 'aria-hidden': 'true' }, STEPS.map((_, index) => h('span', { class: `login-bar ${index < position ? 'is-on' : ''}` }))));
  }

  function showStep(step) {
    const { auth } = step;
    const hint = hintLine();
    const connect = actionButton(`Continuer avec ${auth.name}`, 'chevron', 'button');
    connect.node.addEventListener('click', async () => {
      hint.show('');
      connect.setBusy(true, 'Connexion…');
      try {
        await auth.login();
        await checkAccess(step);
        await advance();
      } catch (error) {
        console.error(error);
        hint.show(error.message, true);
      } finally {
        connect.setBusy(false);
      }
    });

    show(
      progress(step),
      h('h1', {}, step.title),
      h('p', {}, step.lead),
      h('div', { class: 'login-actions' },
        connect.node,
        hint.node,
        h('span', { class: 'login-or' }, 'ou'),
        h('button', { class: 'login-button is-second', type: 'button', onclick: () => showPc(step) }, icon('computer', 18), h('span', {}, 'Reprendre depuis le PC'))),
      h('p', { class: 'login-note' }, `La connexion se fait sur la page de ${auth.name}. Ton mot de passe ne passe pas par SpotiRust.`),
      h('div', { class: 'login-foot' },
        h('button', { class: 'login-link is-quiet', type: 'button', onclick: () => showOwnApp(step) }, auth.appId ? 'Ton app est utilisée' : 'Utiliser ma propre app'),
        step.skipNote ? h('button', { class: 'login-link is-quiet', type: 'button', onclick: () => onDone() }, 'Plus tard') : null),
      step.skipNote ? h('p', { class: 'login-note' }, step.skipNote) : null);
  }

  // Pour ceux qui ont leur propre app développeur : la leur remplace celle du build.
  function showOwnApp(step) {
    const { auth } = step;
    const draft = drafts.get(step) ?? { clientId: auth.appId ?? '', secret: '' };
    drafts.set(step, draft);
    const hint = hintLine();
    const submit = actionButton('Se connecter');
    const input = h('input', {
      class: 'field-input login-input', type: 'text', value: draft.clientId, maxLength: 40, placeholder: 'Client ID', 'aria-label': `Client ID de ton app ${auth.name}`,
      autocomplete: 'off', autocapitalize: 'off', autocorrect: 'off', spellcheck: false,
    });
    const secret = auth.secretKey ? h('input', {
      class: 'field-input login-input', type: 'password', value: draft.secret, maxLength: 200, placeholder: 'Client secret, si ton app en a un', 'aria-label': `Client secret de ton app ${auth.name}`,
      autocomplete: 'off', autocapitalize: 'off', spellcheck: false,
    }) : null;

    const check = () => {
      const value = cleanClientId(input.value);
      const valid = isClientId(value);
      draft.clientId = input.value;
      submit.node.disabled = !valid;
      input.classList.toggle('is-valid', valid);
      if (!value || valid) hint.show('');
      else if (value.length === CLIENT_ID_LENGTH) hint.show('Un Client ID ne contient que des chiffres et des lettres de a à f');
      else hint.show(`${value.length} caractères sur ${CLIENT_ID_LENGTH}`);
    };
    input.addEventListener('input', check);
    secret?.addEventListener('input', () => { draft.secret = secret.value; });

    const fields = h('fieldset', { class: 'login-fields' }, input, secret);
    const form = h('form', { class: 'login-form' }, fields, hint.node, submit.node);
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (submit.node.disabled) return;
      document.activeElement?.blur();
      fields.disabled = true;
      hint.show('');
      submit.setBusy(true, 'Connexion…');
      try {
        await auth.saveApp(input.value, secret?.value);
        await auth.login();
        await checkAccess(step);
        await advance();
      } catch (error) {
        console.error(error);
        hint.show(error instanceof LoginCancelled
          ? 'Connexion annulée. Si la page parlait de « redirect URI », vérifie que l’adresse ci-dessus est bien enregistrée dans ton app.'
          : error.message, true);
      } finally {
        fields.disabled = false;
        submit.setBusy(false);
      }
    });

    show(
      progress(step, () => showStep(step)),
      h('h1', {}, `Ton app ${auth.name}`),
      h('ol', { class: 'login-guide' },
        h('li', {}, h('span', {}, step.create),
          h('button', { class: 'login-link', type: 'button', onclick: () => Browser.open({ url: auth.dashboardUrl }).catch((error) => hint.show(error.message, true)) }, h('span', {}, step.open), icon('link', 16))),
        h('li', {}, h('span', {}, step.uri), redirectUri(auth.redirectUri)),
        h('li', {}, h('span', {}, auth.secretKey ? 'Colle ici le Client ID de ton app, et son secret si elle en a un.' : 'Colle ici le Client ID de ton app. Aucun secret n’est demandé.'))),
      form,
      auth.appId && auth.clientId ? h('button', { class: 'login-link is-quiet', type: 'button', onclick: () => auth.forgetApp().then(() => { drafts.delete(step); showStep(step); }, (error) => hint.show(error.message, true)) }, 'Revenir à l’app fournie') : null);
    check();
  }

  function showPc(step) {
    const hint = hintLine();
    const submit = actionButton('Reprendre', 'check');
    const field = h('textarea', {
      class: 'field-input field-area login-area', rows: 3, placeholder: 'Colle ici le texte copié sur le PC', 'aria-label': 'Texte copié sur le PC',
      autocomplete: 'off', autocapitalize: 'off', autocorrect: 'off', spellcheck: false,
    });
    submit.node.disabled = true;
    field.addEventListener('input', () => {
      submit.node.disabled = !field.value.trim();
      hint.show('');
    });

    const paste = h('button', { class: 'login-link', type: 'button' }, icon('copy', 16), h('span', {}, 'Coller'));
    paste.addEventListener('click', async () => {
      try {
        field.value = await navigator.clipboard.readText();
        field.dispatchEvent(new Event('input'));
      } catch (error) {
        // Android ne laisse pas une WebView lire le presse-papiers : l'appui long reste possible.
        console.warn('Presse-papiers illisible', error);
        field.focus();
        hint.show('Reste appuyé dans le champ, puis choisis « Coller »');
      }
    });

    const form = h('form', { class: 'login-form' }, field, paste, hint.node, submit.node);
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (submit.node.disabled) return;
      field.disabled = true;
      hint.show('');
      submit.setBusy(true, 'Vérification…');
      try {
        const imported = await importSessions(field.value);
        const names = STEPS.filter(({ done }) => imported[done]).map(({ auth }) => auth.name);
        toast(`${names.join(' et ')} : repris depuis le PC`);
        await advance();
      } catch (error) {
        console.error(error);
        hint.show(error.message, true);
      } finally {
        field.disabled = false;
        submit.setBusy(false);
      }
    });

    show(
      progress(step, () => showStep(step)),
      h('h1', {}, `Reprendre ${step.auth.name} depuis le PC`),
      h('ol', { class: 'login-guide' },
        h('li', {}, h('span', {}, 'Dans SpotiRust sur le PC, ouvre ', h('b', {}, step.pcPath), '.')),
        h('li', {}, h('span', {}, 'Envoie-toi le texte copié. Il donne accès à ton compte : ne le partage avec personne.')),
        h('li', {}, h('span', {}, 'Colle-le ici.'))),
      form,
      h('p', { class: 'login-note' }, 'Le PC devra peut-être se reconnecter ensuite.'));
  }

  showStep(missing()[0]);
}
