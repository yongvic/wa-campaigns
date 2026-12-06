# WA Campaigns

Dashboard web pour envoyer des campagnes WhatsApp (texte, photos, vidéo ou document) à une liste de numéros, depuis votre propre numéro WhatsApp.

L'envoi passe par **GOWA** ([go-whatsapp-web-multidevice](https://github.com/aldinokemal/go-whatsapp-web-multidevice)), utilisé tel quel en image Docker. Le navigateur ne parle jamais à GOWA : il n'appelle que `/api/*` sur le dashboard, et GOWA reste sur un réseau Docker interne, sans port publié.

> **Avant tout envoi.** N'écrivez qu'à des personnes qui ont accepté de recevoir vos messages. WhatsApp bannit les numéros qui envoient en masse des messages non sollicités, et ses conditions d'utilisation interdisent l'automatisation non autorisée. Ce projet réduit le risque (pauses aléatoires, limite quotidienne, liste d'exclusion) sans pouvoir le supprimer : utilisez un numéro que vous acceptez de perdre.

## Sommaire

- [Aperçu](#aperçu)
- [Démarrage local (Docker)](#démarrage-local-docker)
- [Utilisation](#utilisation)
- [Ce que garantit l'envoi](#ce-que-garantit-lenvoi)
- [Limites](#limites)
- [Configuration](#configuration)
- [Commandes utiles](#commandes-utiles)
- [Développement](#développement)
- [Mise à jour depuis la version 1](#mise-à-jour-depuis-la-version-1)
- [Déploiement sur un serveur](#déploiement-sur-un-serveur)
- [Architecture](#architecture)

## Aperçu

| Campagnes | Suivi d'une campagne |
| --- | --- |
| ![Liste des campagnes, avec la progression de chacune](docs/screenshots/campagnes.png) | ![Détail d'une campagne en cours : envoyés, échoués, ignorés, restants, pause et annulation](docs/screenshots/campagne-detail.png) |
| **Nouvelle campagne** | **Liste d'exclusion** |
| ![Assistant de création, étape Message : texte, photos, vidéo ou document](docs/screenshots/nouvelle-campagne.png) | ![Liste des numéros qui ne reçoivent plus rien](docs/screenshots/exclusions.png) |
| **Connexion WhatsApp** | |
| ![Connexion WhatsApp : QR code à scanner, ou état connecté](docs/screenshots/connexion.png) | |

## Démarrage local (Docker)

Prérequis : [Docker Desktop](https://www.docker.com/products/docker-desktop/) démarré, et ce dépôt cloné.

**1. Créez le fichier `.env`** à partir du modèle :

```powershell
Copy-Item .env.example .env
```

**2. Remplacez les 4 secrets** dans `.env`. Le dashboard refuse de démarrer tant qu'ils gardent les valeurs d'exemple :

| Variable | Règle |
|----------|-------|
| `DASHBOARD_USER` | votre identifiant de connexion |
| `DASHBOARD_PASSWORD` | 12 caractères minimum |
| `SESSION_SECRET` | 32 caractères aléatoires minimum |
| `GOWA_BASIC_AUTH` | `utilisateur:motdepasse`, valeur libre (seul le dashboard s'en sert) |

Pour générer un `SESSION_SECRET` :

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

**3. Réglez le pays par défaut** si vos listes contiennent des numéros sans indicatif, par exemple `DEFAULT_COUNTRY=TG` pour le Togo (`FR`, `CI`, `SN`, `BJ`…). Sinon, chaque numéro doit commencer par `+`, `00` ou l'indicatif du pays.

**4. Lancez :**

```powershell
docker compose up -d --build
```

Le premier lancement télécharge les images et compile le dashboard (quelques minutes).

**5. Ouvrez http://localhost:8080**, connectez-vous, puis allez dans **Connexion** et scannez le QR code avec le téléphone qui enverra les messages (WhatsApp → Appareils connectés → Connecter un appareil).

Si la page ne s'ouvre pas, regardez les journaux :

```powershell
docker compose logs dashboard
```

Un secret manquant ou trop court y est indiqué ligne par ligne (`refusing to start, fix these settings in .env`).

Par défaut, le dashboard n'est accessible que depuis cet ordinateur. Pour l'ouvrir depuis un autre appareil du réseau local, mettez `DASHBOARD_BIND=0.0.0.0` dans `.env`, relancez `docker compose up -d`, puis utilisez `http://IP-DE-CET-ORDINATEUR:8080`.

## Utilisation

### Créer une campagne

**Campagnes → Nouvelle campagne**, en trois étapes. Rien ne part avant la dernière.

1. **Destinataires.** Collez des numéros (un par ligne), importez un CSV/TXT (numéros en première colonne), ou cochez des contacts WhatsApp. **Vérifier ces numéros** affiche les numéros valides, les doublons retirés, les lignes illisibles et les numéros exclus.
2. **Message.** Texte seul, ou photos (jusqu'à 10), vidéo ou document, avec un texte facultatif. Avec des fichiers, choisissez l'**ordre d'envoi** : visuels d'abord et texte en dernier (par défaut), texte d'abord puis visuels, ou texte en légende du premier visuel. Pour plusieurs photos, **glissez-déposez** la liste (ou utilisez ↑ ↓) : celle du haut part en premier.
3. **Lancement.** Relisez le nombre de destinataires, la durée estimée et le message, puis lancez.

Une campagne peut être préparée même si WhatsApp n'est pas connecté : elle attend la connexion pour partir.

### Suivre et piloter

**Campagnes** liste l'historique. Chaque campagne ouvre une page de détail, mise à jour en direct, avec :

- la progression et les compteurs (envoyés, échoués, ignorés, annulés, restants) ;
- **Mettre en pause** / **Reprendre** ;
- **Annuler la campagne** : les numéros restants ne reçoivent rien (définitif) ;
- **Renvoyer les échecs** : renvoie uniquement aux numéros dont l'échec est sûr (voir plus bas) ;
- **Exporter en CSV** : chaque numéro avec son état et la raison d'un échec ;
- **Supprimer**, une fois la campagne terminée ou annulée (destinataires et fichiers compris) ;
- la liste des destinataires, filtrable par état.

Les campagnes partent **l'une après l'autre**, dans l'ordre de création. Une campagne en attente indique combien passent avant elle.

### Liste d'exclusion

**Exclusions** contient les numéros qui ne doivent plus rien recevoir. Ajoutez-y toute personne qui demande d'arrêter. Un numéro exclu est ignoré dans toutes les campagnes, y compris celles déjà en cours.

### Numéros acceptés

Chaque numéro est validé côté serveur avec les règles de numérotation de son pays ([libphonenumber](https://github.com/catamphetamine/libphonenumber-js)) :

| Saisie | Lu comme |
|--------|----------|
| `+228 90 12 34 56` | international |
| `0022890123456` | international (`00` = `+`) |
| `90 12 34 56` | numéro du pays `DEFAULT_COUNTRY` |
| `22890123456` | international si aucun pays par défaut n'est réglé |

Les espaces, tirets, points et parenthèses sont ignorés. Un numéro impossible est refusé au lieu d'être envoyé au hasard.

## Ce que garantit l'envoi

- **Un message par numéro, au plus.** Si l'issue d'un envoi est inconnue (coupure réseau en plein envoi, arrêt brutal du serveur), le numéro est marqué en échec et **n'est jamais renvoyé automatiquement** : un doublon serait pire qu'un manque.
- **Pause et annulation immédiates.** Elles prennent effet avant le numéro suivant ; un numéro en cours de vérification n'est pas envoyé.
- **WhatsApp déconnecté = pause automatique**, pas une série d'échecs. La campagne reprend seule après la reconnexion.
- **Limite sur 24 h** (`CAMPAIGN_DAILY_LIMIT`) : la campagne se met en pause en l'atteignant et reprend seule plus tard.
- **Redémarrage sans perte.** Au redémarrage, les campagnes reprennent où elles en étaient. Un arrêt propre (`docker compose stop`) laisse le message en cours se terminer.
- **Chaque numéro est vérifié sur WhatsApp** juste avant l'envoi ; les absents sont ignorés.

Raisons d'échec affichées pour chaque numéro :

| Raison | Renvoyé par « Renvoyer les échecs » ? |
|--------|---------------------------------------|
| Pas sur WhatsApp | non (ignoré) |
| Dans la liste d'exclusion | non (ignoré) |
| Vérification impossible | oui |
| Envoi refusé par WhatsApp | oui |
| Résultat inconnu | non, pour éviter un doublon |
| Interrompu par un redémarrage | non, pour éviter un doublon |
| Photos envoyées en partie | non, pour éviter un doublon |

## Limites

| Élément | Maximum |
|---------|---------|
| Destinataires par campagne | 10 000 |
| Texte seul | 4 096 caractères |
| Texte en légende d'un fichier | 1 024 caractères (limite WhatsApp) ; 4 096 s'il part en message séparé |
| Photos | 10 par campagne, 16 Mo chacune, JPG ou PNG |
| Vidéo | 1 fichier, 100 Mo, MP4, MKV ou AVI |
| Document | 1 fichier, 50 Mo : PDF, Word, Excel, PowerPoint, OpenDocument, ZIP, TXT, CSV |
| Pause entre deux numéros | 2 s minimum |

Le contenu de chaque fichier est contrôlé : un fichier dont le contenu ne correspond pas à son extension est refusé.

Plusieurs photos ne partent pas en album (GOWA ne le permet pas) : chaque destinataire reçoit les messages l'un après l'autre (photos et texte séparé), avec environ 0,8 s d'écart, dans l'ordre choisi.

Non disponible : envoi programmé à une date, personnalisation du message par destinataire, plusieurs numéros WhatsApp.

## Configuration

Toutes les variables sont dans [`.env.example`](.env.example), commentées.

| Variable | Défaut | Rôle |
|----------|--------|------|
| `DASHBOARD_USER` / `DASHBOARD_PASSWORD` | obligatoires | Connexion au dashboard |
| `SESSION_SECRET` | obligatoire | Signature des sessions (32 caractères min.) |
| `GOWA_BASIC_AUTH` | obligatoire | Mot de passe interne entre dashboard et GOWA |
| `GOWA_IMAGE` | `…:v9.0.1` | Version de GOWA (jamais `latest`) |
| `GOWA_DEVICE_ID` | `main` | Appareil GOWA utilisé |
| `DEFAULT_COUNTRY` | vide | Pays des numéros sans indicatif (`TG`, `FR`…) |
| `CAMPAIGN_DELAY_MIN_MS` / `CAMPAIGN_DELAY_MAX_MS` | 3000 / 10000 | Pause aléatoire entre deux numéros (2000 min.) |
| `CAMPAIGN_DAILY_LIMIT` | 0 | Messages envoyés max. sur 24 h glissantes, toutes campagnes confondues (0 = sans limite) |
| `MEDIA_MAX_UPLOAD_BYTES` | 100 Mo | Taille max. d'un fichier envoyé au dashboard |
| `DASHBOARD_HOST_PORT` | 8080 | Port sur votre machine |
| `DASHBOARD_BIND` | `127.0.0.1` | `0.0.0.0` pour l'ouvrir au réseau local |
| `COOKIE_SECURE` | false | `true` uniquement derrière HTTPS |
| `TRUST_PROXY` | false | `1` derrière un reverse proxy |

Après une modification de `.env` : `docker compose up -d`.

Les connexions au dashboard sont limitées à 10 échecs par 15 minutes et par adresse IP.

## Commandes utiles

```powershell
docker compose ps
```

```powershell
docker compose logs -f dashboard
```

```powershell
docker compose stop
```

```powershell
docker compose up -d
```

Après avoir récupéré une nouvelle version du code :

```powershell
docker compose up -d --build
```

Les données (base SQLite, fichiers des campagnes) sont dans le volume Docker `dashboard_data` ; la session WhatsApp est dans `gowa_storages`. `docker compose down` les conserve ; **`docker compose down -v` les efface** (historique perdu et QR à rescanner).

## Développement

Prérequis : Node.js 22 ou plus.

```powershell
npm install
```

GOWA seul, exposé uniquement sur la machine (un autre terminal) :

```powershell
docker run --rm -p 127.0.0.1:3000:3000 -e APP_BASIC_AUTH=gowa:dev-secret -e APP_UI_ENABLED=false -v gowa_dev:/app/storages aldinokemal2104/go-whatsapp-web-multidevice:v9.0.1 rest
```

Dashboard et API en mode développement :

```powershell
$env:GOWA_BASE_URL = "http://127.0.0.1:3000"; $env:GOWA_BASIC_AUTH = "gowa:dev-secret"; $env:DEFAULT_COUNTRY = "TG"; npm run dev
```

Interface : http://localhost:5173 (API sur le port 8080). Hors production, l'identifiant `admin` / `changeme` est accepté avec un avertissement, et les données vont dans `server/data`.

Vérifications (lint, types, tests, build) :

```powershell
npm run check
```

Les tests (`server/test`) tournent contre un faux GOWA : aucun message réel n'est envoyé. Ils couvrent le worker (pause, annulation, déconnexion, crash, limite quotidienne, photos), l'API HTTP, la sécurité des fichiers, les numéros et la migration de base.

## Mise à jour depuis la version 1

La base est migrée automatiquement au premier démarrage : campagnes, destinataires et fichiers sont conservés.

À vérifier dans votre `.env` avant de relancer :

- les 4 secrets doivent respecter les règles ci-dessus, sinon le dashboard refuse de démarrer ;
- `CAMPAIGN_DELAY_MIN_MS` doit valoir au moins 2000 ;
- `ENABLE_HTTPS` n'est plus utilisé ;
- nouvelles variables facultatives : `DEFAULT_COUNTRY`, `CAMPAIGN_DAILY_LIMIT`, `DASHBOARD_BIND`, `TRUST_PROXY`.

## Déploiement sur un serveur

Cette version a été préparée et vérifiée pour un **usage local**. Les fichiers d'hébergement (`Caddyfile`, `docker-compose.https.yml`, `.github/workflows/deploy.yml`) sont ceux de la version 1 et n'ont pas été revus.

Attention : le workflow `deploy.yml` redéploie le serveur à **chaque push sur `main`**. Avant de pousser cette version, vérifiez le `.env` du serveur (secrets et délai minimum, voir la section précédente), sinon le dashboard du serveur ne redémarrera pas.

## Architecture

```
Navigateur ──/api──▶ dashboard (Express + React, port 8080)
                        │  SQLite : campagnes, destinataires, sessions, exclusions
                        │  worker : un destinataire à la fois
                        └─ réseau Docker interne ──▶ gowa (WhatsApp, sans port publié)
```

```
server/      API Express, base SQLite et migrations, worker d'envoi, client GOWA, tests
dashboard/   interface React (Vite), français et anglais
docker-compose.yml          gowa + dashboard (+ caddy en profil https)
docker-compose.https.yml    variante HTTPS (non revue dans cette version)
```
