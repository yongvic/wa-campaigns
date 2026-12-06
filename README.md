# WA Campaigns

Dashboard de campagnes WhatsApp basé sur **GOWA** ([go-whatsapp-web-multidevice](https://github.com/aldinokemal/go-whatsapp-web-multidevice)), sans fork ni modification du code GOWA.

Dépôt : https://github.com/yongvic/wa-campaigns

Le navigateur ne parle jamais à GOWA. Il appelle uniquement `/api/*` sur le dashboard. GOWA reste sur le réseau Docker interne, protégé par Basic Auth, sans port publié.

## Architecture

```
Internet → (optionnel) Caddy HTTPS → dashboard (Vite UI + Express)
                                      └─ réseau Docker interne → gowa (image officielle, non exposée)
```

| Conteneur | Rôle |
|-----------|------|
| `gowa` | API WhatsApp officielle. Aucun port publié. Basic Auth interne. |
| `dashboard` | Interface React, login, file de campagnes SQLite, proxy GOWA (QR compris). |
| `caddy` | Reverse proxy HTTPS. Profil Docker `https`, désactivé par défaut. |

## Fonctionnalités

- Un seul compte dashboard (identifiant et mot de passe).
- Interface en français et en anglais, thème clair, sombre ou système.
- Connexion WhatsApp par QR, avec statut de session.
- Campagnes depuis des numéros collés, un CSV/TXT, ou le carnet WhatsApp.
- Vérification de chaque numéro (`/user/check`) avant l’envoi. Les absents de WhatsApp sont ignorés.
- File d’attente SQLite : un destinataire à la fois, délai aléatoire, annulation, reprise après redémarrage.

### Types de message

| Type | Pièces jointes | Envoi GOWA |
|------|----------------|------------|
| Texte | aucune | `/send/message` |
| Image | 1 à 10 photos JPG ou PNG | un `/send/image` par photo |
| Vidéo | un seul fichier MP4, MKV ou AVI | `/send/video` |
| Document | un seul fichier (PDF, Office, ZIP, texte…) | `/send/file` |

Les exécutables et scripts (`.exe`, `.bat`, `.js`, `.ps1`, `.sh`, etc.) sont refusés.

### Plusieurs photos

Une campagne image peut joindre jusqu’à **10 photos**, 16 Mo chacune. Elles ne partent pas en album WhatsApp : GOWA v9 n’a pas d’envoi groupé. Pour chaque destinataire, le worker envoie les photos dans l’ordre, avec environ 800 ms entre deux photos. La légende, si elle est renseignée, n’est mise que sur la première. Le délai de campagne (3–10 s par défaut) s’applique ensuite, avant le destinataire suivant.

Une seule photo, une vidéo ou un document suivent le chemin d’origine : un fichier, un appel. Les campagnes déjà enregistrées ainsi continuent de partir de cette façon.

Si une photo suivante échoue, le destinataire est marqué en échec, même s’il a déjà reçu les précédentes.

### Limites de taille

| Média | Maximum |
|-------|---------|
| Photo | 16 Mo par fichier, 10 fichiers |
| Vidéo | 100 Mo, un fichier |
| Document | 50 Mo, un fichier |
| Texte ou légende | 4 096 caractères |
| Upload brut | 100 Mo (`MEDIA_MAX_UPLOAD_BYTES`) |

Hors scope : modèles de message, plusieurs numéros WhatsApp.

## Prérequis

- Docker et Docker Compose, pour la prod et pour GOWA en local.
- Node.js 22 ou plus, pour le développement local de l’interface et de l’API.
- Un VPS n’est nécessaire que pour l’hébergement.

## Démarrage local

```bash
cp .env.example .env
# Éditer DASHBOARD_USER, DASHBOARD_PASSWORD, SESSION_SECRET, GOWA_BASIC_AUTH
```

Terminal 1, GOWA seul, exposé uniquement sur la machine de dev :

```bash
docker run --rm -p 3000:3000 \
  -e APP_BASIC_AUTH=gowa:secret \
  -e APP_UI_ENABLED=false \
  -v gowa_dev:/app/storages \
  aldinokemal2104/go-whatsapp-web-multidevice:v9.0.1 rest
```

Terminal 2, dashboard et API :

```bash
npm install
GOWA_BASE_URL=http://127.0.0.1:3000 GOWA_BASIC_AUTH=gowa:secret npm run dev
```

- Interface : http://127.0.0.1:5173
- API : http://127.0.0.1:8080

`APP_BASIC_AUTH` et `GOWA_BASIC_AUTH` doivent être identiques. En dev, `GOWA_DEVICE_ID` vaut `main` s’il n’est pas défini.

## Déploiement Docker

### Première installation

```bash
git clone https://github.com/yongvic/wa-campaigns.git /opt/wa-campaigns
cd /opt/wa-campaigns
cp .env.example .env
```

Renseigner au minimum `DASHBOARD_USER`, `DASHBOARD_PASSWORD`, `SESSION_SECRET` et `GOWA_BASIC_AUTH`. Laisser `DOMAIN` vide et `ENABLE_HTTPS=false` pour du HTTP simple.

```bash
docker compose up -d --build
```

Dashboard : `http://VPS_IP:8080`. GOWA n’est pas joignable depuis Internet.

Le `.env` reste sur le serveur. Il n’est pas versionné.

### HTTPS

Quand le DNS du domaine pointe vers le VPS :

```env
DOMAIN=campaigns.example.com
ACME_EMAIL=you@example.com
ENABLE_HTTPS=true
COOKIE_SECURE=true
```

`docker-compose.https.yml` retire le port public du dashboard. Seuls 80 et 443, tenus par Caddy, restent ouverts. Caddy obtient le certificat Let’s Encrypt.

```bash
docker compose -f docker-compose.yml -f docker-compose.https.yml --profile https up -d
```

### Mettre à jour GOWA

Ne pas utiliser le tag `latest`. La version est `GOWA_IMAGE` dans `.env` (actuellement `v9.0.1`).

```bash
# Après lecture du changelog GOWA, par exemple :
# GOWA_IMAGE=aldinokemal2104/go-whatsapp-web-multidevice:v9.0.x

docker compose pull gowa
docker compose up -d gowa
```

### Déploiement automatique

Chaque push sur `main` déclenche `.github/workflows/deploy.yml`. Le workflow se connecte en SSH au VPS, récupère `main` et reconstruit le dashboard.

Secrets à créer dans GitHub (`Settings → Secrets and variables → Actions`) :

| Secret | Description |
|--------|-------------|
| `VPS_HOST` | IP ou nom d’hôte du VPS |
| `VPS_USER` | Utilisateur SSH, par exemple `deploy` |
| `VPS_SSH_KEY` | Clé privée SSH, contenu PEM |
| `VPS_DEPLOY_PATH` | Chemin du clone, par exemple `/opt/wa-campaigns` |

Sur le VPS : la clé publique est dans `~/.ssh/authorized_keys`, Docker est installé, et le `.env` est déjà en place.

## Variables d’environnement

Le modèle complet est [`.env.example`](.env.example).

| Variable | Usage |
|----------|--------|
| `DASHBOARD_USER` / `DASHBOARD_PASSWORD` | Identifiants du dashboard |
| `SESSION_SECRET` | Signature du cookie de session |
| `GOWA_BASIC_AUTH` | Basic Auth interne, au format `user:pass` |
| `GOWA_BASE_URL` | URL de GOWA. En Compose : `http://gowa:3000` |
| `GOWA_IMAGE` | Image Docker GOWA, tag fixé |
| `GOWA_DEVICE_ID` | Slot utilisé pour le QR et l’envoi. Défaut `main`, créé s’il manque |
| `CAMPAIGN_DELAY_MIN_MS` / `CAMPAIGN_DELAY_MAX_MS` | Délai aléatoire entre destinataires. Défaut 3 000–10 000 |
| `MEDIA_MAX_UPLOAD_BYTES` | Taille max acceptée par l’upload. Défaut 100 Mo. Les plafonds par type restent appliqués |
| `DATA_DIR` | Base SQLite et fichiers des campagnes |
| `PORT` | Port d’écoute du dashboard. Défaut 8080 |
| `COOKIE_SECURE` | `true` derrière HTTPS |
| `DOMAIN` / `ACME_EMAIL` / `ENABLE_HTTPS` | Certificat Caddy. Laisser vides en HTTP simple |

## Sécurité

- GOWA n’a pas de port public et exige un Basic Auth.
- Le dashboard pose un cookie de session `httpOnly`.
- Les secrets vivent dans `.env` et dans les secrets GitHub, jamais dans le dépôt.
- Les médias de campagne restent sur le disque du serveur (`DATA_DIR`), hors de la réponse API.

## Structure

```
server/                      Express, SQLite, worker d’envoi, proxy GOWA
dashboard/                   Interface Vite + React
docker-compose.yml           gowa + dashboard, Caddy en profil https
docker-compose.https.yml     retire le port public du dashboard
Caddyfile
.github/workflows/deploy.yml
```

## Utiliser une campagne

1. Connecter WhatsApp (page Connexion, scan du QR).
2. Choisir les destinataires : collage, fichier, ou contacts. Seuls les numéros présents sur WhatsApp sont gardés.
3. Choisir le type de message. Pour les photos, ajouter jusqu’à 10 images. La légende est facultative.
4. Relire, puis lancer. La progression affiche envoyés, échecs, ignorés et restants. L’annulation stoppe la file.
