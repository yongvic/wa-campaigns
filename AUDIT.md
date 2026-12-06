# Audit wa-campaigns — 6 décembre 2026

> **État après la version 2.0 (même jour).** Cet audit décrit la version 1.0. Corrigés et couverts par des tests : #1, #2, #4 à #9, #11 à #14, #16 à #22, #24 à #29, #31, #32. Partiels : #15 (fichiers supprimés avec la campagne, pas de purge automatique), #23 (`npm ci`, mais image toujours en root avec les compilateurs), #30 (toasts et statut `failed` traités, classes CSS mortes de la v1 encore présentes). **Non traités, hébergement mis de côté pour un usage local** : #3 (HTTPS / Caddy) et #10 (déploiement automatique sans tests).

Commit audité : `84f9284` (main). Aucun fichier du projet n'a été modifié. Ce fichier est non suivi par git.

Légende : **[VÉRIFIÉ]** = reproduit en exécutant le serveur réel contre un faux GOWA, ou lu sans ambiguïté dans le code. **[HYPOTHÈSE]** = déduit du code, non exécuté. **[OPINION]** = jugement d'ingénierie.

---

## Plan d'attaque et périmètre

- Lecture intégrale de tout le code TypeScript (serveur ≈ 1 200 lignes, dashboard ≈ 1 900 lignes), de toute la config (Docker, Compose, Caddy, CI, Vite, TS) et du README.
- Build complet (`npm ci && npm run build`) : **compile sans erreur**.
- `npm audit --omit=dev`.
- Exécution du serveur compilé contre un faux GOWA (scratchpad, hors dépôt) pour reproduire 5 scénarios : annulation pendant la vérification, redémarrage pendant un envoi, déconnexion WhatsApp en pleine campagne, entrées invalides, déconnexion du dashboard.
- Les CSS ont été mesurées (classes jamais référencées), pas relues ligne à ligne.

**Ce que le mandat demande et qui n'existe pas dans ce projet** (je le dis une fois, et je ne le traite plus) : pas d'argent, pas de rôles multiples, pas de server actions, pas de temps réel (uniquement du polling), pas de migrations versionnées, pas de seed, pas de tests, pas de lint. Les phases correspondantes sont donc courtes.

---

## Phase 1 — Inventaire

### Serveur (`server/src`)

| Fichier | Exports / routes |
|---|---|
| `index.ts` | Bootstrap : `initDb()`, `resumeInterruptedCampaigns()`, CORS, `express.json`, session, montage des routers, statique SPA, handler d'erreur |
| `config.ts` | `config` (port, secrets, GOWA, délais, version) |
| `auth.ts` | `validateCredentials`, `requireAuth` |
| `db.ts` | `getDb`, `initDb`, `listCampaignMedia`, `nowIso`, `recountCampaign`, types `CampaignStatus`, `RecipientStatus`, `CampaignRow`, `CampaignMediaRow`, `RecipientRow` |
| `media.ts` | `mediaRoot`, `tmpRoot`, `classifyMedia`, `maxBytesForKind`, `mimeForSend`, `assertAllowedUpload`, `safeExt`, `persistCampaignMedia`, `persistCampaignImage`, `removeCampaignMedia`, `MAX_UPLOAD_BYTES` (mort), `MAX_CAMPAIGN_IMAGES` |
| `worker.ts` | `createCampaign`, `toPublicCampaign`, `getCampaign`, `listCampaigns`, `cancelCampaign`, `kickWorker`, `resumeInterruptedCampaigns` ; internes `createImageSetCampaign`, `setCampaignStatus`, `nextRecipient`, `updateRecipient`, `pickActiveCampaign`, `processOne`, `sendCampaignImages`, `workerLoop` |
| `gowa.ts` | `GowaError`, `getStatus`, `getLoginQr`, `logoutDevice`, `checkUser`, `checkUsers`, `listContacts`, `sendTextMessage`, `sendMediaMessage`, `fetchGowaBinary`, `pingGowa` ; internes `gowaFetch`, `gowaJson(Once)`, résolution du device (`listDevices`, `createDevice`, `pickExistingDevice`, `resolveDeviceId`, `ensureDeviceId`) |

Routes HTTP :

| Méthode | Route | Garde |
|---|---|---|
| GET | `/api/health` | **aucune** |
| POST | `/api/auth/login` | aucune (normal) |
| POST | `/api/auth/logout` | aucune |
| GET | `/api/auth/me` | session |
| GET | `/api/whatsapp/status`, `/qr`, `/qr-image`, `/contacts` | session |
| POST | `/api/whatsapp/check`, `/logout` | session |
| GET | `/api/campaigns`, `/api/campaigns/:id` | session |
| POST | `/api/campaigns`, `/api/campaigns/:id/cancel` | session |
| GET | `/*` hors `/api` | aucune (SPA) |

### Base SQLite (`server/src/db.ts:20-86`)

- `campaigns` : id, message, status (TEXT libre), delay_min_ms, delay_max_ms, total, sent, failed, skipped, pending, error, created_at, updated_at, started_at, finished_at, + colonnes ajoutées à chaud media_kind, media_path, media_name, media_mime, media_size.
- `recipients` : id, campaign_id (FK cascade), phone, status (TEXT libre), error, created_at, updated_at, sent_at. Index `(campaign_id, status)`.
- `campaign_media` : id, campaign_id (FK cascade), position, kind, path, name, mime, size. Index `(campaign_id, position)`.

### Dashboard (`dashboard/src`)

- Pages : `Login`, `Campaigns` (assistant 3 étapes + écran de progression + écran final), `Connection` (QR, statut, déconnexion WhatsApp).
- Routes : `/` → `/campaigns`, `/campaigns`, `/connection`, `*` → `/campaigns`.
- Composants : `Layout`, `PageHeader`, `ScreenStatus`, `ErrorBoundary`, `CustomSelect`, `Toast` (+ `ToastProvider`, `useToast`).
- Hooks : `useDocumentTitle`, `useOnlineStatus`, `useTheme`.
- Utils : `campaignContacts` (`parsePhoneNumbers`, `parseContactsFile`, `estimateCampaignMinutes`), `chunkReload`, `lazyWithRetry`.
- Services : `api.ts` (`authApi`, `whatsappApi`, `campaignsApi`, `healthApi`).
- i18n : `en.json`, `fr.json` (170 lignes chacun).

### Infra

`Dockerfile`, `docker-compose.yml`, `docker-compose.https.yml`, `Caddyfile`, `.github/workflows/deploy.yml`, `.env.example`, `.gitignore`. Pas de `.dockerignore`. Aucun test, aucun linter, aucun formatteur.

---

## Phase 2 — Flux de bout en bout

### F1. Créer et envoyer une campagne

1. L'utilisateur colle des numéros → `parsePhoneNumbers` (`campaignContacts.ts:6`) → `POST /api/whatsapp/check` → `checkUsers` (`gowa.ts:272`, 6 requêtes parallèles à GOWA) → la liste « sur WhatsApp » devient `phones` (`Campaigns.tsx:220`).
   - ⚠ Rupture silencieuse : si l'utilisateur modifie ensuite le texte collé, `phones` garde l'ancienne liste et « Suivant » reste actif (`Campaigns.tsx:725`).
   - ⚠ Plus de 2 000 numéros → refus (`whatsapp.ts:73`). Pas de découpage.
2. Message / médias → `POST /api/campaigns` (multipart si média) → multer écrit dans `DATA_DIR/tmp` → `createCampaign` (`worker.ts:54`) : normalisation des numéros, fichiers déplacés dans `DATA_DIR/media/<id>`, INSERT en transaction → `kickWorker()`.
3. Le worker (`workerLoop`, `worker.ts:450`) prend la campagne la plus ancienne en `queued|running`, puis pour chaque destinataire : `checking` → `checkUser` (2ᵉ vérification du même numéro) → `sending` → envoi GOWA → `sent|failed|skipped` → `recountCampaign` → pause aléatoire.
4. Le navigateur interroge `GET /api/campaigns/:id` toutes les 2 s (`Campaigns.tsx:159`).
   - ⚠ Rupture silencieuse : l'id de campagne n'existe que dans l'état React (`Campaigns.tsx:126`). Recharger la page, ou cliquer sur « Connexion » dans le menu, **perd définitivement le suivi** : aucun écran ne liste les campagnes (`campaignsApi.list` n'est jamais appelé, `api.ts:125`). La campagne continue côté serveur, invisible et **impossible à annuler depuis l'interface**.
   - ⚠ Erreurs de polling avalées (`Campaigns.tsx:153`) : serveur tombé = chiffres figés, sans aucun signal.

### F2. Annuler

`Annuler` (sans confirmation) → `POST /:id/cancel` → `cancelCampaign` (`worker.ts:281`) passe la campagne en `cancelled` et les destinataires `pending|checking|sending` en `failed/cancelled`.
- ⚠ Rupture : le worker ne relit pas le statut entre la vérification et l'envoi (`worker.ts:364-407`). **[VÉRIFIÉ]** Annulation pendant la vérification : l'API répond `cancelled sent=0 failed=1`, puis le message part quand même et le compteur devient `sent=1 failed=0`.

### F3. Redémarrage du serveur

`resumeInterruptedCampaigns` (`worker.ts:502`) remet tous les destinataires `checking|sending` en `pending`.
- ⚠ **[VÉRIFIÉ]** Tué pendant un envoi : au redémarrage, le même numéro reçoit le message **une deuxième fois**. Chaque `push` sur `main` redémarre le conteneur (`deploy.yml:22`), donc chaque déploiement pendant une campagne peut créer un doublon.
- ⚠ **[VÉRIFIÉ]** Toutes les sessions du dashboard sont perdues au redémarrage (MemoryStore, `index.ts:32`).

### F4. WhatsApp se déconnecte en pleine campagne

- **[VÉRIFIÉ]** GOWA renvoie une erreur : chaque destinataire restant est marqué `failed`, l'un après l'autre, et la campagne finit en `completed` (6 destinataires : 2 envoyés, 4 « échoués »). Il n'existe aucune pause automatique et aucun moyen de relancer les échecs.

### F5. Connexion WhatsApp

`Connection.tsx` interroge le statut toutes les 3 s et redemande un QR toutes les 25 s (`Connection.tsx:47`) → `/api/whatsapp/qr` → GOWA `/devices/<id>/login`, puis `/qr-image` sert l'image via le serveur. Le bouton « Déconnecter WhatsApp » n'a ni confirmation ni gestion d'erreur (`Connection.tsx:51-60`), et ne prévient pas qu'une campagne est en cours.

---

## Phase 3 — Audit logique, fonction par fonction

Les fonctions non citées ont été lues et sont correctes pour leur rôle. Je ne les liste pas une par une : une ligne « RAS » par fonction ne changerait aucune décision.

### `worker.ts`

- **`createCampaign` (54)**
  - Délais non validés (107-108) : **[VÉRIFIÉ]** `delayMinMs: -5000` est accepté et enregistré, et `"abc"` → HTTP 500 avec le message SQLite brut (`NOT NULL constraint failed`). Un délai à 0 envoie aussi vite que GOWA le permet, ce qui est le meilleur moyen de faire bannir le numéro.
  - Normalisation des numéros (93-100) : chiffres seulement, au moins 8. Aucun indicatif pays n'est ajouté, aucun `0` initial n'est retiré, aucun plafond de longueur. Un numéro local (`90 12 34 56` au Togo, `06…` en France) part tel quel. **[HYPOTHÈSE]** Résultat le plus probable : il est classé « absent de WhatsApp ». Pire cas : il correspond au numéro réel de quelqu'un d'autre dans un autre pays.
  - Les fichiers sont déplacés avant la transaction (124-126). En cas d'échec, le nettoyage existe (163). Correct.
  - Aucune limite sur le nombre de destinataires côté serveur. La limite de 2 000 n'existe que sur `/check`.
- **`toPublicCampaign` (177)** : une requête `campaign_media` par campagne, appelée à chaque poll et 20 fois par liste (N+1). Coût négligeable à cette échelle. C'est surtout le symptôme des deux modèles de média (Phase 6).
- **`listCampaigns` (275)** : `LIMIT 20` sans pagination. Les campagnes plus anciennes deviennent inaccessibles. De toute façon, personne n'appelle cette fonction côté interface.
- **`cancelCampaign` (281)**
  - Course avec le worker : voir F2 **[VÉRIFIÉ]**.
  - Pour une campagne multi-photos, `sendCampaignImages` renvoie `false` et le destinataire est marqué `failed/cancelled` (387-391) alors qu'il a déjà reçu la première photo et la légende. Le rapport ment.
  - Idempotent pour les statuts terminaux (284). Correct.
- **`processOne` (357)**
  - Pas de nouvelle lecture du statut après `checkUser` (381) : cause racine de F2.
  - Toute erreur GOWA est traitée comme un échec définitif du destinataire (366-372, 410-415). Aucune distinction entre « numéro invalide » (définitif) et « WhatsApp déconnecté / GOWA en panne » (transitoire) : cause racine de F4.
  - Timeout d'envoi de 180 s (`gowa.ts:391`) : si GOWA envoie réellement mais répond après 180 s, le destinataire est marqué `failed` alors qu'il a reçu le message. **[HYPOTHÈSE]**
- **`sendCampaignImages` (420)** : si la photo n°3 échoue, le destinataire est `failed` alors qu'il a reçu les photos 1 et 2. Le README le documente (ligne 48). C'est documenté, et ça reste faux du point de vue de l'utilisateur.
- **`workerLoop` (450)**
  - Toute exception non attrapée (par exemple une erreur SQLite `SQLITE_BUSY` ou disque plein dans `updateRecipient`) tue la boucle (488-492). La campagne reste `running` indéfiniment, et rien ne relance la boucle avant la création d'une nouvelle campagne ou un redémarrage. Aucune alerte.
  - Une seule campagne à la fois, FIFO (`pickActiveCampaign`, 346). Une campagne de 5 000 numéros bloque une campagne urgente de 10 numéros pendant environ 9 h. **[OPINION]** Acceptable pour un seul compte WhatsApp, mais l'interface ne le dit nulle part.
- **`resumeInterruptedCampaigns` (502)** : envoi « au moins une fois » au lieu de « au plus une fois » → doublons **[VÉRIFIÉ]** (F3). Pour de la messagerie commerciale, je préfère perdre un envoi plutôt que d'en doubler un : à la reprise, un destinataire `sending` devrait passer en `failed/« interrompu »`, pas revenir en `pending`.
- Le statut de campagne `failed` n'est jamais écrit nulle part. C'est une valeur morte de l'union, mais l'interface la gère quand même.

### `gowa.ts`

- **`resolveDeviceId` / `pickExistingDevice` (`gowa.ts:141-177`)** : si le slot `main` n'existe pas, le code prend **n'importe quel** appareil connecté, sinon le premier de la liste. Sur un GOWA partagé avec un autre projet, les campagnes partiraient du numéro de quelqu'un d'autre. **[HYPOTHÈSE]** Sans risque avec le Compose fourni, où GOWA est dédié. Dangereux sinon.
- **`ensureDeviceId` (181)** : l'id résolu est gardé en cache à vie. Ce cache n'est invalidé que sur deux codes d'erreur précis.
- **`checkUsers` (272)** : 6 requêtes en parallèle, jusqu'à 2 000 numéros, tout dans une seule requête HTTP synchrone. Si chaque `checkUser` atteint son timeout de 20 s, la requête peut durer 2 000/6 × 20 s ≈ 1 h 50, sans délai ni plafond de débit. Martèlement de `/user/check` = signal de bannissement connu chez WhatsApp. **[HYPOTHÈSE]** sur l'effet anti-bannissement.
- **`listContacts` (322)** : les contacts au format `@lid` sont ignorés (`gowa.ts:313`). Sur les comptes récents, une partie du carnet peut donc manquer, sans aucun message. **[HYPOTHÈSE]**
- **`sendMediaMessage` (362)** : la vidéo entière (100 Mo) est lue en mémoire à chaque destinataire (372). 1 000 destinataires = 100 Go relus depuis le disque. Ce n'est pas bloquant, c'est du gaspillage.
- **`fetchGowaBinary` (394)** : aucun timeout (413). Si GOWA bloque, la requête `/qr-image` bloque aussi.
- **`gowaJson` (94)** : rejoue la requête une fois si l'appareil est introuvable. C'est sûr ici, puisque l'envoi n'a pas eu lieu.

### Routes

- `routes/campaigns.ts:130-133` : toute exception sans `status` renvoie un 500 **avec `err.message` brut** au client (fuite de messages SQLite et système de fichiers, **[VÉRIFIÉ]**).
- `routes/campaigns.ts:76` : message figé `max 100 MB` alors que la limite est configurable (`MEDIA_MAX_UPLOAD_BYTES`).
- `routes/campaigns.ts:22-25` : nom de fichier temporaire `Date.now()-nom`. Deux envois du même fichier dans la même milliseconde s'écrasent. Probabilité quasi nulle avec un seul utilisateur.
- `routes/campaigns.ts:112-123` et `worker.ts:80-85` : même validation faite deux fois.
- `routes/auth.ts:28` : **[VÉRIFIÉ]** la déconnexion efface `connect.sid` alors que le cookie s'appelle `wa_campaigns.sid` (`index.ts:34`). La session serveur est bien détruite, donc l'impact est faible, mais c'est du code copié sans être relu.
- `routes/auth.ts:6` : aucune limite de tentatives sur le login.
- `routes/whatsapp.ts:17` : `lastQrLink` est une variable globale du module. Acceptable avec un seul utilisateur.

### Dashboard

- `Campaigns.tsx:404-409` : `cancelCampaign` n'a ni `try/catch` ni confirmation. Si l'appel échoue, la promesse est rejetée sans que rien ne s'affiche.
- `Campaigns.tsx:460` : affiche `Statut : running`, c'est-à-dire le code brut, en anglais, dans l'interface française.
- `Campaigns.tsx:486-488` : l'écran final affiche une coche verte et « Campagne terminée » même pour une campagne annulée.
- `Campaigns.tsx:178-184` : l'estimation de durée est figée à 6,5 s par destinataire. Elle ignore les délais configurés et le temps de vérification.
- `Campaigns.tsx:623` : pendant l'import d'un fichier, le compteur affiche `phones.length`, donc la liste précédente.
- `Connection.tsx:47` : demande un nouveau QR toutes les 25 s sans tenir compte de `qrDuration` renvoyé par GOWA.
- **Double clic sur « Lancer »** : protégé par `disabled={starting}` (`Campaigns.tsx:853`). Correct pour un humain. Il n'y a en revanche aucune clé d'idempotence côté serveur : un rejeu réseau crée deux campagnes. **[HYPOTHÈSE]**

### Temps

Les dates sont stockées en ISO UTC (`db.ts:160`). **Aucune date n'est affichée nulle part dans l'interface.** Pas de problème de fuseau, puisque le sujet n'est jamais traité.

---

## Phase 4 — Audit des fonctionnalités

| Fonctionnalité | Verdict | Pourquoi |
|---|---|---|
| Envoi texte / photo / vidéo / document | Utile | C'est le cœur du produit et ça fonctionne sur le chemin nominal. |
| Connexion par QR | Utile | Correct. |
| Vérification des numéros avant envoi | Redondante | Faite deux fois : par lot à l'étape 1, puis par destinataire dans le worker. Ça double la charge sur `/user/check`. |
| Import de contacts WhatsApp | À moitié faite | Contacts `@lid` ignorés sans message. « Tout sélectionner » + envoi = arrosage de tout le carnet, sans garde-fou. |
| Suivi de progression | À moitié faite | Perdu au rechargement, aucun détail par destinataire, erreurs serveur invisibles. |
| Annulation | Dangereuse | Course de concurrence **[VÉRIFIÉ]**, aucune confirmation, aucune gestion d'erreur. |
| Reprise après redémarrage | Dangereuse | Envoie des doublons **[VÉRIFIÉ]**. |
| Délais configurables par API | Dangereuse | Aucune borne, 0 et valeurs négatives acceptés **[VÉRIFIÉ]**. |
| Documents « tout type sauf liste noire » | Dangereuse | `.html`, `.svg`, `.apk`, `.jar`, `.docm`, `.lnk` passent (`media.ts:11-24`). Le dashboard peut servir à diffuser du contenu piégé depuis un numéro de confiance. |
| Système de toasts | Morte | `ToastProvider` monté (`App.tsx:87`), `useToast` jamais appelé : 178 lignes de TSX et 111 de CSS inutiles. |
| `campaignsApi.list`, `GET /api/campaigns` | Morte côté interface | Endpoint jamais consommé. |
| 7 palettes de couleurs + 3 thèmes | Superflue **[OPINION]** | Du vernis pour un outil de 2 écrans, alors que l'historique des campagnes n'existe pas. |
| Statut de campagne `failed`, `ScreenStatus` `forbidden/offline/error`, `MAX_UPLOAD_BYTES` | Morts | Jamais produits ou jamais utilisés. |

**Manquant, par ordre de valeur métier [OPINION argumentée] :**
1. **Historique des campagnes** et reprise du suivi après rechargement. Sans ça, l'outil n'est pas pilotable.
2. **Détail par destinataire** (numéro, statut, erreur) et **export CSV**. Les données existent déjà en base (`recipients.error`), elles ne sont simplement jamais exposées.
3. **Pause automatique quand WhatsApp se déconnecte** et **relance des échecs transitoires**.
4. **Indicatif pays par défaut** (par exemple 228) pour normaliser les numéros locaux.
5. **Liste d'exclusion (STOP / désinscription)**. C'est aussi une exigence légale dans la plupart des pays, et une protection contre le bannissement.
6. **Plafond journalier d'envois** et délais minimaux imposés côté serveur, contre le bannissement.
7. Personnalisation `{nom}`, planification, suppression d'une campagne et de ses médias.

---

## Phase 5 — Accès et confidentialité

Un seul compte, toutes les routes métier passent par `requireAuth` (vérifié pour chaque router). Il n'y a pas d'objets appartenant à des utilisateurs différents, donc pas de risque IDOR possible. Le jeton GOWA reste côté serveur. Les médias ne sont jamais renvoyés au navigateur. Ces points sont corrects.

Problèmes :

- **Identifiants par défaut silencieux** (`config.ts:14-16`) : sans variable d'environnement, le login est `admin` / `changeme` et le secret de session `dev-only-change-me`. **[VÉRIFIÉ]** Le login fonctionne avec ces valeurs. Avec Compose, une ligne `DASHBOARD_PASSWORD=` laissée vide dans `.env` donne une chaîne vide, et `'' || 'changeme'` → `changeme`. Le serveur démarre en production sans le moindre avertissement. Quiconque devine ces valeurs prend le contrôle d'un numéro WhatsApp et de tout son carnet.
- **HTTP en clair par défaut** : le README et `.env.example` recommandent `http://VPS_IP:8080` pour le premier démarrage. Mot de passe et cookie de session circulent en clair sur Internet.
- **HTTPS cassé** : `Caddyfile` place le bloc de site `{$DOMAIN} { … }` *à l'intérieur* du bloc d'options globales, et utilise `$email` au lieu de `email`. **[HYPOTHÈSE à haute confiance]**, Caddy non exécuté : Caddy refuse ce fichier, donc le profil HTTPS ne peut pas démarrer, et tout le monde reste en HTTP. `ENABLE_HTTPS` n'est lu nulle part.
- **Pas de limite sur le login** (`routes/auth.ts:6`) : force brute illimitée, combinée au HTTP en clair.
- **Sessions en mémoire** (`index.ts:32`) : perdues à chaque redémarrage **[VÉRIFIÉ]**. Fuite mémoire connue de MemoryStore, avertie par express-session.
- **`express.json` avant l'authentification** (`index.ts:30`) : l'avis body-parser (déni de service via les octets traînants d'un corps compressé) est atteignable sans être connecté. **[HYPOTHÈSE]** sur l'exploitabilité réelle.
- **`/api/health` publique** : expose la version et l'état de GOWA. Faible.
- **CSRF** : `sameSite: 'lax'` (`index.ts:40`) bloque les POST inter-sites. Correct tant que le dashboard n'est pas sur un sous-domaine partagé.
- **Uploads** : le type MIME annoncé par le client est cru (`media.ts:44`), et la validation repose sur une liste noire au lieu d'une liste blanche (voir Phase 4).

---

## Phase 6 — Données

- `status` en `TEXT` libre sans contrainte `CHECK` (`db.ts:24`, `db.ts:43`). Les unions TypeScript ne protègent rien en base. Coût du correctif : faible.
- **Deux modèles de média concurrents** : les colonnes `campaigns.media_*` (un fichier) et la table `campaign_media` (plusieurs photos). Une campagne multi-photos remplit *aussi* `media_kind`/`media_name` avec la première photo (`worker.ts:230`), et `toPublicCampaign` réconcilie les deux (177-191). **[OPINION]** C'est mal conçu : tout devrait passer par `campaign_media`, avec une migration unique.
- Compteurs dénormalisés (`total`, `sent`…) recalculés par `recountCampaign` après chaque transition : cohérents, mais au prix de 3 à 4 `COUNT` par destinataire. Acceptable.
- Pas d'`UNIQUE(campaign_id, phone)` : le dédoublonnage n'existe que dans le code (`worker.ts:93-100`).
- « Migrations » : un `ALTER TABLE` conditionnel (`db.ts:75-86`), sans numéro de version. Le prochain changement de schéma n'aura aucun cadre.
- **Médias jamais supprimés** : `removeCampaignMedia` n'est appelé qu'en cas d'échec de création. Chaque campagne vidéo laisse jusqu'à 100 Mo sur le disque, pour toujours. `DATA_DIR/tmp` garde des fichiers orphelins si le processus meurt pendant un upload.
- Aucune sauvegarde de la base SQLite (un volume Docker, rien d'autre).

---

## Phase 7 — Temps réel et rafraîchissement

Il n'y a pas de temps réel, uniquement du polling : statut WhatsApp toutes les 3 s sur Connexion et toutes les 5 s sur Campagnes (même clé de cache), campagne toutes les 2 s, QR toutes les 25 s. Le coût est négligeable avec un seul utilisateur. **[OPINION]** Le polling est le bon choix ici, et je ne le remplacerais pas par des WebSockets. Le vrai problème n'est pas le mécanisme, c'est que **l'état suivi vit dans le composant** au lieu de l'URL ou du serveur (F1).

---

## Phase 8 — Expérience et interface

- L'assistant en 3 étapes est clair, et chaque écran a un objectif unique. Correct.
- Aucun historique, aucune date, aucun détail des échecs : après une campagne, l'utilisateur ne sait ni qui a reçu, ni qui n'a pas reçu, ni pourquoi.
- Les messages d'erreur du serveur sont **toujours en anglais** (`Too many numbers (max 2000)`, `File too large…`) dans une interface française.
- Pluriels i18n absents (`fr.json:106` → « 1 numéros sur WhatsApp »).
- Le bandeau hors ligne (`fr.json:20`) dit « L'envoi reprendra une fois reconnecté ». C'est faux : l'envoi se fait côté serveur et ne s'arrête jamais quand le navigateur perd le réseau.
- Annuler une campagne ou déconnecter WhatsApp : aucune confirmation, alors que ces deux actions sont irréversibles.
- Le titre de l'onglet affiche « | OpenWA » (`useDocumentTitle.ts:10`), un reste d'un autre projet.
- Styles inline massifs dans `Connection.tsx` et dans les écrans de progression, alors que des fichiers CSS de 750 à 900 lignes existent à côté.
- Accessibilité : les cases de contacts sont de vrais `<label>` + `<input>` (correct). L'alerte d'erreur a `role="alert"` (correct). La barre de progression n'a ni `role="progressbar"` ni `aria-valuenow`. Les menus `role="menu"` n'ont pas de navigation clavier.
- **[NON VÉRIFIÉ]** Rendu mobile réel, contraste, lecteur d'écran : je n'ai pas lancé l'interface dans un navigateur.

---

## Phase 9 — Santé du code

- **TypeScript strict** des deux côtés, build propre. Correct.
- **Zéro test.** `chunkReload.ts` a même été écrit avec injection de dépendances « pour être testable » (`ChunkReloadDeps`), mais sans aucun test. Tests à écrire, par ordre de valeur :
  1. `processOne` + `cancelCampaign` : annulation pendant `checkUser` → aucun envoi (empêche le bug F2).
  2. `resumeInterruptedCampaigns` : un destinataire `sending` ne doit pas être renvoyé (empêche le bug F3).
  3. `workerLoop` avec GOWA « non connecté » → campagne en pause, destinataires restants toujours `pending` (empêche le bug F4).
  4. `createCampaign` : délais hors bornes ou NaN → 400 (empêche l'envoi en rafale et le 500).
  5. `parsePhoneNumbers` / normalisation avec indicatif par défaut (une fois la fonctionnalité ajoutée).
- **CSS morte** : environ 133 classes sur 258 ne sont référencées dans aucun `.tsx`/`.ts` (Connection.css : 53/71, Campaigns.css : 47/85, index.css : 12/23). Mesure par recherche de mot exact. Les classes construites dynamiquement (`screen-status--${kind}`) peuvent fausser le compte de quelques unités. C'est l'héritage visible d'OpenWA.
- **Duplications** : liste noire d'extensions (`media.ts:11` et `Campaigns.tsx:47`), plafonds par type (`media.ts:49` et `Campaigns.tsx:72`), classification des médias (`media.ts:41` et `Campaigns.tsx:54`), normalisation des numéros (`worker.ts:93`, `gowa.ts:272`, `campaignContacts.ts:6`, `campaignContacts.ts:18`), validation des images (route et worker).
- `Campaigns.tsx` fait 864 lignes : 20 `useState`, trois écrans et toute la logique dans un seul composant.
- **Dépendances** : `npm audit` signale 5 avis. Ceux de react-router concernent le rendu serveur (non utilisé ici), ceux de multer concernent `fileFilter` (non utilisé), celui de qs concerne `stringify` (non utilisé). Seul l'avis body-parser est pertinent (Phase 5).
- **Dockerfile** : `npm install` au lieu de `npm ci` (versions non reproductibles, le lockfile est ignoré). Compilateurs `python3 make g++` laissés dans l'image finale. Dépendances React installées dans l'image serveur. Processus lancé en root. Pas de `.dockerignore`.
- **CI** : `deploy.yml` déploie en production à chaque push, **sans build, sans typecheck, sans test**, avec `git reset --hard` sur le serveur. Un push qui ne compile pas casse la production. Un push pendant une campagne provoque un doublon (F3).

---

## Phase 10 — Verdict

**Note : 4/10.**

Pourquoi pas moins : le chemin nominal fonctionne, le code est typé strictement et lisible, GOWA est correctement isolé du navigateur, et la file SQLite est une bonne décision pour ce volume.

Pourquoi pas plus : quatre défauts **[VÉRIFIÉS]** touchent directement la promesse du produit, qui est d'envoyer le bon message, une fois, aux bonnes personnes, et de savoir ce qui s'est passé :
- doublons au redémarrage ;
- envoi après annulation ;
- liste entière brûlée quand WhatsApp se déconnecte ;
- suivi perdu au rechargement.

À cela s'ajoute un déploiement par défaut non sécurisé : HTTP en clair, identifiants par défaut silencieux, HTTPS probablement cassé.

**Les trois choses à réparer en premier :**
1. **Sécurité du déploiement** : refuser de démarrer en production sans `DASHBOARD_PASSWORD` et `SESSION_SECRET` forts, réparer le `Caddyfile`, limiter les tentatives de login, stocker les sessions dans SQLite.
2. **Exactitude des envois** : « au plus une fois » à la reprise, relecture du statut avant chaque envoi, pause automatique quand WhatsApp se déconnecte (sans brûler la liste), bornes serveur sur les délais.
3. **Pilotage** : page historique, détail par destinataire avec export, URL `/campaigns/:id` pour retrouver une campagne, relance des échecs.

**Ce que je ferais différemment en réécrivant aujourd'hui [OPINION] :**
- Même pile (Express + SQLite + GOWA + React) : elle est adaptée. Je ne changerais pas de framework.
- Une machine à états explicite par destinataire (`pending → checking → sending → sent|failed|skipped`, avec `interrupted`), centralisée dans une seule fonction de transition testée, au lieu d'`UPDATE` éparpillés.
- Un seul modèle de média (`campaign_media`), et un module `phone.ts` partagé entre serveur et client.
- Une seule vérification des numéros, faite dans le worker. L'étape 1 de l'interface se contenterait d'un aperçu sur un échantillon.
- L'interface construite autour de la liste des campagnes, avec l'assistant comme simple bouton « Nouvelle campagne ». Le thème et les 7 palettes passeraient bien après.
- Une CI qui exécute build et tests avant tout déploiement, et un déploiement qui attend qu'aucun envoi ne soit en cours.

---

## Livrable 2 — Tableau des problèmes

| # | Gravité | Problème | Preuve | Effort | Risque de régression |
|---|---|---|---|---|---|
| 1 | BLOQUANT | Doublon d'envoi après redémarrage ou déploiement | `worker.ts:505-510`, `deploy.yml:22` [VÉRIFIÉ] | S | Faible |
| 2 | BLOQUANT | Identifiants et secret de session par défaut acceptés en production | `config.ts:14-16` [VÉRIFIÉ] | S | Faible |
| 3 | BLOQUANT | HTTP en clair par défaut + profil HTTPS cassé | `Caddyfile:1-11`, `README.md:107-113` | S | Faible |
| 4 | BLOQUANT | Message envoyé après annulation, compteurs faux | `worker.ts:364-409` [VÉRIFIÉ] | S | Faible |
| 5 | GRAVE | Déconnexion WhatsApp = liste restante marquée en échec, campagne « terminée » | `worker.ts:366-372, 410-415` [VÉRIFIÉ] | M | Moyen |
| 6 | GRAVE | Suivi perdu au rechargement, campagne impossible à annuler ensuite | `Campaigns.tsx:126`, `api.ts:125` | M | Faible |
| 7 | GRAVE | Délais sans bornes (0, négatif) → rafale, risque de bannissement | `routes/campaigns.ts:90-97`, `worker.ts:107` [VÉRIFIÉ] | S | Faible |
| 8 | GRAVE | Aucun détail par destinataire exposé : on ne sait pas qui a reçu quoi | `routes/campaigns.ts:55-66` | M | Faible |
| 9 | GRAVE | Pas de limite de tentatives sur le login | `routes/auth.ts:6` | S | Faible |
| 10 | GRAVE | Déploiement automatique sans build ni test | `deploy.yml:17-24` | S | Faible |
| 11 | GRAVE | Numéros locaux sans indicatif envoyés tels quels | `worker.ts:93-100` [HYPOTHÈSE sur l'effet] | M | Moyen |
| 12 | MOYEN | Boucle du worker morte en silence sur exception | `worker.ts:488-492` | S | Faible |
| 13 | MOYEN | Sessions en mémoire, perdues au redémarrage | `index.ts:32` [VÉRIFIÉ] | S | Faible |
| 14 | MOYEN | Liste noire d'extensions au lieu d'une liste blanche, MIME client cru | `media.ts:11-24, 44` | S | Moyen (refus de fichiers légitimes) |
| 15 | MOYEN | Médias jamais supprimés, disque qui grossit sans fin | `media.ts:115`, `worker.ts:163` | M | Faible |
| 16 | MOYEN | Annuler / déconnecter sans confirmation ni gestion d'erreur | `Campaigns.tsx:404-409`, `Connection.tsx:51-60` | S | Faible |
| 17 | MOYEN | Double vérification des numéros (charge, risque de bannissement) | `whatsapp.ts:66`, `worker.ts:364` | M | Moyen |
| 18 | MOYEN | 500 avec message d'erreur interne brut | `routes/campaigns.ts:130-133` [VÉRIFIÉ] | S | Faible |
| 19 | MOYEN | Rapport faux pour les envois multi-photos partiels | `worker.ts:387-391` | S | Faible |
| 20 | MOYEN | `/check` synchrone jusqu'à environ 2 h, limité à 2 000 numéros | `gowa.ts:272`, `whatsapp.ts:73` | M | Moyen |
| 21 | MOYEN | Liste de numéros obsolète si le texte est modifié après vérification | `Campaigns.tsx:220, 725` | S | Faible |
| 22 | MOYEN | Repli silencieux sur un autre appareil GOWA | `gowa.ts:141-177` [HYPOTHÈSE] | S | Faible |
| 23 | MOYEN | Image Docker non reproductible, en root, avec les compilateurs | `Dockerfile:10, 23-28` | S | Faible |
| 24 | COSMÉTIQUE | Statut brut « running », écran final « terminée » même si annulée | `Campaigns.tsx:460, 486-488` | S | Nul |
| 25 | COSMÉTIQUE | Erreurs serveur en anglais, pluriels absents, bandeau hors ligne faux | `fr.json:20, 106` | S | Nul |
| 26 | COSMÉTIQUE | Mauvais cookie effacé à la déconnexion | `routes/auth.ts:28` [VÉRIFIÉ] | S | Nul |
| 27 | COSMÉTIQUE | « OpenWA » dans le titre, estimation de durée figée | `useDocumentTitle.ts:10`, `Campaigns.tsx:180` | S | Nul |
| 28 | DETTE | Deux modèles de média concurrents | `db.ts:54-86`, `worker.ts:177-191` | M | Moyen |
| 29 | DETTE | Aucun test, aucun lint | — | M | — |
| 30 | DETTE | Environ la moitié des classes CSS mortes, système de toasts mort, statut `failed` mort | Phase 9 | S | Faible |
| 31 | DETTE | Logique dupliquée client/serveur (extensions, tailles, numéros) | Phase 9 | S | Faible |
| 32 | DETTE | Statuts en TEXT libre, pas d'`UNIQUE(campaign_id, phone)`, migrations non versionnées | `db.ts:20-86` | S | Faible |

Effort : S < ½ jour, M = 1 à 3 jours.

---

## Livrable 3 — Plan de correction par lots (chacun livrable seul)

- **Lot 1 — Sécurité du déploiement** (#2, #3, #9, #13, #18, #26, #23) : refus de démarrer sans secrets forts en production, `Caddyfile` réparé et testé (`caddy validate`), limite de tentatives sur le login, sessions stockées dans SQLite, erreurs 500 génériques, bon cookie effacé, Dockerfile en `npm ci` + utilisateur non root. Environ 1 jour.
- **Lot 2 — Exactitude des envois** (#1, #4, #5, #7, #12, #19) : statut `interrupted` à la reprise, relecture du statut avant chaque envoi, classement des erreurs GOWA (transitoire → pause de la campagne, définitive → échec), bornes serveur sur les délais (par exemple 2 s minimum), relance automatique du worker. Avec les tests 1 à 4 de la Phase 9. 2 à 3 jours.
- **Lot 3 — Pilotage** (#6, #8, #16, #24) : route `/campaigns/:id`, page historique, `GET /api/campaigns/:id/recipients` + export CSV, bouton « Relancer les échecs », confirmations. 2 à 3 jours.
- **Lot 4 — Numéros** (#11, #17, #20, #21) : indicatif pays par défaut, module de normalisation partagé, une seule vérification (dans le worker), plus de limite artificielle à 2 000. 1 à 2 jours.
- **Lot 5 — CI et dette** (#10, #28-#32, #14, #15, #25, #27) : CI qui build et teste avant de déployer, un seul modèle de média, liste blanche d'extensions, purge des médias, nettoyage CSS et toasts, i18n. 2 à 3 jours.

---

## Livrable 4 — Questions qui demandent ta décision

1. **Quel pays par défaut ?** Faut-il ajouter automatiquement un indicatif (228 ? 33 ?) aux numéros saisis sans indicatif ?
2. **Doublon ou trou ?** À la reprise après un crash, je propose « au plus une fois » : un destinataire interrompu en plein envoi est marqué « interrompu », sans renvoi. D'accord ?
3. **Déconnexion WhatsApp** : mettre la campagne en pause et attendre la reconnexion (ma recommandation), ou l'arrêter ?
4. **Quels types de documents** autoriser (liste blanche) ? PDF, images et Office suffisent-ils, ou faut-il garder ZIP et APK ?
5. **Délai minimal imposé** entre deux destinataires, et plafond journalier ?
6. **Liste d'exclusion STOP** : faut-il la gérer (réponse « STOP » détectée via GOWA) ? Cela demande les webhooks GOWA.
7. **Thème et palettes** : les garder ou les supprimer pour alléger ?
8. **Domaine HTTPS** : en as-tu un pour la production ? Sinon, il faut au minimum restreindre l'accès au port 8080.

---

## Livrable 5 — Ce que je n'ai PAS pu vérifier

- **Comportement réel de WhatsApp / GOWA v9.0.1** : numéros locaux, contacts `@lid`, seuils de bannissement, timeouts réels. Tout a été testé contre un faux GOWA. Il faudrait un vrai numéro de test.
- **Caddy** : non exécuté. Le diagnostic du `Caddyfile` repose sur la syntaxe documentée, avec une confiance élevée, sans validation par `caddy validate`.
- **Image Docker et Compose** : non construites ni lancées (pas de Docker utilisé ici).
- **Interface dans un navigateur** : rendu mobile, contraste, clavier, lecteur d'écran non testés.
- **Production** : je n'ai pas accès au VPS, donc je ne sais pas si le `.env` réel contient des secrets forts ni si HTTPS est actif.
- **CSS** : mesure automatique des classes non référencées, sans relecture règle par règle.

---

## Auto-critique

- **Ce que j'ai survolé par confort** : les 3 000 lignes de CSS (mesurées, pas lues), `CustomSelect.tsx` et `Toast.tsx` (lus en diagonale, puisque peu ou pas utilisés), et l'accessibilité réelle.
- **Où je me suis fié à une apparence** : le `Caddyfile` (je n'ai pas exécuté Caddy), l'effet réel des numéros locaux chez WhatsApp, et l'exploitabilité de l'avis body-parser.
- **Le problème que j'étais tenté de ne pas signaler** : la question légale et éthique. Cet outil envoie des messages en masse depuis un compte WhatsApp personnel via une API non officielle. C'est contraire aux conditions d'utilisation de WhatsApp, avec un risque de bannissement définitif du numéro. Sans opt-in ni opt-out, c'est aussi probablement contraire aux règles de prospection de nombreux pays. J'étais tenté de ne pas le signaler parce que ce n'est pas du code. Mais c'est le premier risque métier du projet : aucune correction technique ne protège le numéro si les destinataires signalent les messages comme spam.
