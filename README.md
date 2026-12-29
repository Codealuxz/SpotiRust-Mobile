# SpotiRust Mobile

Version iPhone, Apple Watch et Android de [SpotiRust](https://github.com/Codealuxz/SpotiRust), le client Spotify léger avec effets audio, paroles mot par mot et radios.

- Une seule interface (Capacitor, JS natif) pour l'iPhone et Android.
- iPhone : lecteur audio natif en Swift et effets DSP écrits en Rust.
- Android : lecture et effets dans la WebView (Web Audio), connexion et synchro de compte identiques à l'iPhone.
- Lecture du son via Crossfade, bibliothèque et pilotage des appareils via l'API Spotify.
- Télécommande Spotify Connect : un titre lancé sur le PC suit sur l'écran verrouillé.
- App Apple Watch : lecture en cours, Accueil, Bibliothèque, choix de l'appareil, et lecture directe sur la montre avec des écouteurs Bluetooth.
- Reprise de la session Spotify du PC : Réglages > Comptes > « Coller une session ».

## Ce qu'il faut

- Node.js 20+ et [pnpm](https://pnpm.io)
- Une app Spotify sur le [dashboard développeur](https://developer.spotify.com/dashboard), avec l'URI de redirection `fr.codealuxz.spotirust://spotify-callback`
- Une app Crossfade publique sur le [dashboard développeur](https://dev.cf-music.fr/dashboard), avec l'URI de redirection `fr.codealuxz.spotirust://sbm-callback`
- iPhone : un compte Apple (gratuit ou payant) et un iPhone en mode développeur
- Android : JDK 21 et le SDK Android (Android Studio ou les outils en ligne de commande)

Le moteur d'effets Rust est déjà compilé dans `ios/App/SpotiRustDSP.xcframework` : Rust n'est utile que pour le modifier (`native-dsp/build-ios.sh`, sur macOS).

## Préparer le projet

```bash
pnpm install
cp .env.example .env
```

Remplir dans `.env` au minimum `VITE_SPOTIFY_CLIENT_ID` et `VITE_SBM_CLIENT_ID`, puis construire l'interface et la copier dans le projet iOS :

```bash
pnpm build
pnpm exec cap sync ios
```

À refaire après chaque modification de `src/`.

## Builder avec xtool

[xtool](https://github.com/xtool-org/xtool) remplace Xcode pour builder et installer une app iOS, y compris depuis Linux ou Windows (WSL).

Ce projet est un projet Xcode : il faut **xtool 2.0** (en bêta), la seule version qui sait builder un `.xcodeproj`. La version 1.x ne builde que des paquets SwiftPM.

### 1. Installer xtool 2.0

macOS :

```bash
brew install xtool-org/tap/xtool@beta
```

Linux : prendre l'AppImage de la dernière version `2.0.0-beta` sur la [page des releases](https://github.com/xtool-org/xtool/releases), avec Swift 6 ([swift.org/install/linux](https://www.swift.org/install/linux)) et usbmuxd :

```bash
sudo apt-get install usbmuxd
chmod +x xtool-*.AppImage
sudo mv xtool-*.AppImage /usr/local/bin/xtool
```

Windows : passer par WSL avec le partage USB (usbipd), puis suivre les étapes Linux.

### 2. Configurer xtool

```bash
xtool setup
```

Choisir la connexion par mot de passe pour un compte Apple gratuit, ou par clé d'API pour un compte développeur payant. Sur Linux et WSL, xtool demande aussi le chemin d'un `Xcode.xip` (à télécharger sur [developer.apple.com](https://developer.apple.com/download/all/)) pour en extraire le SDK iOS.

### 3. Builder et installer sur l'iPhone

iPhone branché en USB, déverrouillé, mode développeur activé :

```bash
cd ios/App
xtool dev --scheme App
```

Au premier lancement, accepter « Faire confiance » sur l'iPhone, puis autoriser le développeur dans Réglages > Général > VPN et gestion de l'appareil.

### Limites de xtool à connaître

- **Pas d'Apple Watch avec xtool** : la bêta 2.0 ne builde pas encore les apps watchOS. Pour l'app montre, il faut Xcode sur un Mac (voir plus bas).
- **Sur Linux et WSL**, les catalogues d'assets ne sont pas encore compilés : l'app s'installe sans son icône.
- **Avec un compte Apple gratuit**, l'app expire au bout de 7 jours : relancer `xtool dev` pour la réinstaller. xtool préfixe aussi l'identifiant de l'app (`XTL-….fr.codealuxz.spotirust`).
- xtool 2.0 est une bêta : si une commande change, la doc à jour est sur [xtool.sh](https://xtool.sh).

## Builder avec Xcode (iPhone + Apple Watch)

Sur un Mac avec Xcode :

```bash
pnpm exec cap open ios
```

Dans Xcode, choisir son équipe dans Signing & Capabilities pour les cibles `App` et `SpotiRustWatch` (l'équipe enregistrée dans le projet est celle de l'auteur), puis lancer le schéma `App` sur l'iPhone. L'app montre s'installe avec elle.

Pour que la montre apparaisse comme destination, l'activer dans Xcode une première fois (schéma `SpotiRustWatch`, montre choisie comme destination) : c'est ce qui fait apparaître le mode développeur sur la montre.

## Android

### Installer l'APK

Chaque release contient `SpotiRust-Android-<version>.apk` (signée) et son empreinte `.sha256`. Sur le téléphone, ouvrir l'APK et autoriser l'installation d'apps inconnues pour le navigateur ou le gestionnaire de fichiers. Les mises à jour s'installent par-dessus.

### Builder soi-même

```bash
pnpm build
pnpm exec cap sync android
pnpm exec cap run android
```

`cap run` compile et lance l'app sur un émulateur ou un téléphone branché (débogage USB activé). Pour seulement compiler : `cd android && ./gradlew assembleDebug`, l'APK sort dans `android/app/build/outputs/apk/debug/`.

### Limites sur Android

- Les effets s'appliquent au son Crossfade. Ils ne peuvent pas s'appliquer au son de l'app Spotify elle-même : Android ne permet pas de remplacer le son d'une autre app.
- Pas encore de notification de lecture ni de contrôles sur l'écran verrouillé, et Android peut couper la lecture écran éteint au bout de quelques minutes.
- Pas d'équivalent à la Musique tactile, au choix de sortie AirPlay ni à l'app montre.

### Build par GitHub

`.github/workflows/apk.yml` compile l'APK à chaque push sur `main` (artefacts du run) et la joint à la release pour un tag `v*`. Il lit dans les réglages du dépôt :

| Nom | Type | Contenu |
|---|---|---|
| `ANDROID_KEYSTORE_BASE64` | secret | Clé de signature, en base64 |
| `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_PASSWORD` | secret | Mots de passe de la clé |
| `ANDROID_KEY_ALIAS` | secret | Alias de la clé |
| `VITE_SPOTIFY_CLIENT_ID`, `VITE_SBM_CLIENT_ID` | variable | Client ID publics (aussi utilisés par l'IPA) |

Sans clé, le workflow sort une APK de debug, et refuse de publier une release.

## Organisation

| Dossier | Contenu |
|---|---|
| `src/` | Interface (JS natif) : vues, lecteur, API Spotify et Crossfade |
| `ios/App/App/` | Plugins natifs Swift : lecteur audio, écran verrouillé, barre d'onglets, relais montre |
| `ios/App/SpotiRustWatch/` | App Apple Watch (SwiftUI) |
| `android/` | Projet Android (Capacitor) |
| `native-dsp/` | Effets audio en Rust, compilés en `SpotiRustDSP.xcframework` |
