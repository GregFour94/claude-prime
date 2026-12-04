# Fiches modifiables de la boîte à outils (`outils.html`)

Chaque outil de `outils.html` peut être modifié (« Modifier la fiche ») et commenté
(« Ajouter un commentaire »). Les données sont gardées dans la base **Cloudflare D1** par un **Worker**,
et les modifications sont réservées aux personnes autorisées grâce à **Cloudflare Access**,
vérifié par le Worker lui-même.

Tant que la protection n'est pas configurée, la page reste en **lecture seule** : les boutons sont
désactivés et le Worker refuse toute modification (réponse 503).

## Fichiers

| Fichier | Rôle |
|---|---|
| `outils.html` | La page : en-tête, « Commencer ici », recherche, filtres, tableau, sources. |
| `outils.js` | Script de la page : liste, filtres, formulaires de fiche et de commentaire. |
| `outils-data.js` | Liste de départ des 71 outils, chacun avec son identifiant stable `outilId`. |
| `outils-schema.js` | Règles communes : types de champs, limites de longueur, validation des URL. |
| `worker/src/index.js` | Le Worker : lecture, initialisation, modification, commentaires. |
| `worker/src/acces.js` | Vérification du jeton Cloudflare Access et de l'autorisation. |
| `worker/migrations/` | Migrations de la base D1, appliquées dans l'ordre et une seule fois chacune. |
| `worker/schema.sql` | Schéma complet de la base, pour référence (un test vérifie qu'il correspond aux migrations). |
| `wrangler.jsonc`, `.assetsignore` | Configuration du Worker (sans secret) et fichiers non publiés. |
| `tests/` | Tests du Worker et de la page dans un navigateur. |
| `.github/workflows/outils-worker.yml` | Tests à chaque push ; déploiement sur `main` si les secrets existent. |

`index.html` et `README.md` ne sont pas modifiés.

## Données

Chaque outil a un `outilId` (ex. `o-d9c99e37`) tiré au hasard une fois pour toutes : il ne dépend
ni du nom, ni de l'URL, ni de la position dans la liste.

Dans la base D1 `claude-prime-db` (liaison `DB`) :

- table `fiches` : **une ligne par outil** (`id` = `outilId`). Les champs de base ont leur colonne
  (`titre` pour le nom, `url`, `description`, `categorie`, `type`) ; les champs personnalisés et leurs
  types sont dans `champs_perso` et `types_perso` (JSON). `slug` est tiré du nom à la création et ne
  change plus ; `auteur_email` est le dernier éditeur ;
- table `commentaires` : **une ligne par commentaire**, reliée à sa fiche par une clé étrangère.

L'ancien bucket R2 (liaison `FICHES`, `fiches/<outilId>.json` et `commentaires/<outilId>/…`) n'est plus
modifié : il n'est lu que par l'initialisation, qui copie son contenu dans D1. Il reste comme sauvegarde.

Dans le bucket privé `formation-s4-donnees-identifiant` (liaison `DATA`, juridiction UE), accessible
seulement par le Worker :

- `soumissions/<horodatage>-<id>.json` : **un objet par message** envoyé depuis le formulaire
  « Envoyer un message » de `outils.html` (`message`, `creeLe`, `auteur`).

Le Worker renvoie chaque fiche sous cette forme (`GET /api/fiches`) :

```json
{
  "outilId": "o-d9c99e37",
  "version": 2,
  "champs": { "nom": "Aider", "url": "https://…", "description": "…", "categorie": "code", "type": "CLI" },
  "types":  { "nom": "texte", "url": "url", "description": "texteLong", "categorie": "categorie", "type": "texte" },
  "creeLe": "…", "modifieLe": "…"
}
```

- **Champs de base** (présents dans chaque outil d'origine) : `nom` (texte, obligatoire, 80 caractères
  au maximum), `url` (http/https ou vide, 500 au maximum), `description` (obligatoire, 300 au maximum),
  `categorie` (une des 10 catégories), `type` (texte, obligatoire, 30 au maximum).
- **Champs personnalisés** : une fiche peut en contenir d'autres, avec leur type : `texte`,
  `texteLong`, `url`, `date` (AAAA-MM-JJ), `booleen`, `nombre`, `liste`. Le formulaire les affiche
  tous ; le Worker refuse qu'un champ existant disparaisse ou change de type.
- **Conflits** : chaque modification envoie la `version` de départ. Si la fiche a changé entre-temps,
  le Worker répond 409 et la page affiche un conflit au lieu d'écraser. La mise à jour SQL est aussi
  conditionnelle (`UPDATE … WHERE id = ? AND version = ?`) en cas de modifications simultanées.
- **Commentaires** : reliés à l'`outilId`, donc conservés si le nom ou l'URL change. Les adresses
  e-mail des éditeurs restent dans la base et ne sont jamais renvoyées publiquement.

## API du Worker

| Méthode et chemin | Accès | Rôle |
|---|---|---|
| `GET /api/fiches` | public | Fiches, commentaires et nombre de fiches pas encore initialisées. |
| `GET /edition/session` | Access | Indique si la personne connectée peut modifier. |
| `GET /edition/connexion` | Access | Passe par la connexion Access puis revient sur la page. |
| `POST /edition/initialisation` | Access | Ajoute **uniquement** les fiches absentes de D1 (copiées depuis R2 si elles y sont). |
| `PUT /edition/fiches/:outilId` | Access | Modifie une fiche (`version` obligatoire). |
| `POST /edition/fiches/:outilId/commentaires` | Access | Ajoute un commentaire (1000 caractères au maximum). |
| `POST /edition/soumissions` | Access | Enregistre un message (`{ "message": "…" }`, 1000 caractères au maximum) dans le bucket privé `DATA`. Répond `{ "ok": true }` seulement si l'écriture a réussi. |
| `GET /api/d1/fiches?categorie=…&page=…` | public | Base D1 : fiches par 20 (`LIMIT 20 OFFSET`), plus récentes d'abord (`updated_at DESC`), catégorie facultative. 400 si un paramètre est invalide. |
| `POST /edition/commentaires` | Access | Base D1 : ajoute `{ "ficheId": "…", "texte": "…" }` dans `commentaires` ; l'e-mail de l'auteur vient du jeton Access (201, 400, 404 si la fiche n'existe pas). |

Les requêtes D1 passent toutes par `prepare()` et `bind()` : aucune valeur de la requête n'est
recopiée dans le texte SQL.

Pour chaque route `/edition/*`, le Worker vérifie :

1. que `ACCESS_TEAM_DOMAIN` et `ACCESS_AUD` sont renseignés, sinon 503 ;
2. pour un envoi, que l'en-tête `Origin` est celui du Worker, sinon 403 ;
3. la signature du jeton `Cf-Access-Jwt-Assertion` (WebCrypto, sans bibliothèque), avec les clés de
   `https://<ACCESS_TEAM_DOMAIN>/cdn-cgi/access/certs`, sinon 401 ;
4. l'audience (`ACCESS_AUD`), l'émetteur (`https://<ACCESS_TEAM_DOMAIN>`) et l'expiration, sinon 401 ;
5. que le jeton porte une adresse e-mail (notée avec chaque modification, jamais affichée) et, si
   `EDITEURS` est renseigné, qu'elle y figure, sinon 403.

Aucun mot de passe ni jeton n'est présent dans le JavaScript de la page.

## Base D1 : migrations

Les tables sont créées et complétées par les fichiers de `worker/migrations/` (indiqués par
`migrations_dir` dans `wrangler.jsonc`) :

- `0001_schema_initial.sql` : tables `fiches` et `commentaires` de départ ;
- `0002_fiches_completes.sql` : lien, type, champs personnalisés, date de création, origine des
  commentaires importés.

Wrangler note chaque migration appliquée dans la table `d1_migrations` : une migration n'est jamais
rejouée. Les deux workflows de déploiement lancent `wrangler d1 migrations apply claude-prime-db --remote`
**avant** de déployer le code. Pour changer le schéma plus tard, ajoute un fichier `0003_….sql` (ne
modifie jamais une migration déjà appliquée) et mets `worker/schema.sql` à jour.

En local : `cd worker && npx wrangler d1 migrations apply claude-prime-db --local`.

## Initialisation et copie depuis R2 (une seule fois)

Après le déploiement, ouvre `https://<ton-worker>/outils.html`, clique sur « Se connecter »
(passage par `/edition/connexion`), puis sur **« Initialiser les 71 fiches manquantes »**.

Pour chaque outil absent de D1 :

- si sa fiche existe dans l'ancien bucket R2, elle est **copiée** telle quelle (version, champs
  personnalisés, dates, dernier éditeur), avec ses commentaires ;
- sinon elle est créée depuis la liste d'origine (version 1).

Une fiche déjà présente dans D1 n'est jamais modifiée ; le bucket R2 n'est que lu. Tout est écrit en
un seul `batch` D1 : soit tout est enregistré, soit rien. Relancer l'initialisation ne copie rien deux
fois. Une fiche R2 illisible ou invalide est recréée depuis la liste d'origine et signalée dans la
réponse (`r2Invalides`). Le chargement de la page et les redéploiements ne lancent jamais l'initialisation.

## Réglages à faire soi-même

### Cloudflare

1. **R2 et D1** : les buckets R2 sont créés au premier déploiement s'ils n'existent pas (noms dans
   `wrangler.jsonc`) ; la base D1 `claude-prime-db` existe déjà (son identifiant est dans `wrangler.jsonc`).
2. **Premier déploiement** : workflow « Déployer le Worker de formation ». Adresse du Worker :
   `https://claude-prime-outils.<ton-sous-domaine>.workers.dev`.
3. **Zero Trust** : tableau de bord Cloudflare > Zero Trust ; choisis un nom d'équipe et l'offre Free.
   Le **domaine d'équipe** est `<nom-d-équipe>.cloudflareaccess.com`. Vérifie qu'une méthode de
   connexion existe (le code à usage unique par e-mail, *One-time PIN*, est présent par défaut).
4. **Application Access sur `/edition`** : Zero Trust > Access controls > Applications >
   Create new application > Self-hosted and private > Add public hostname.
   - Adresse : celle du Worker, chemin `edition` (couvre aussi `/edition/...`).
   - Règle **Allow**, critère **Emails** : les adresses des éditeurs, une par une.
   - Note l'**Application Audience (AUD) Tag** de l'application.

   Le reste du site (pages, `GET /api/fiches`) reste public.
5. **Réglages dans `wrangler.jsonc`** (ce ne sont pas des secrets), puis redéploiement :
   - `ACCESS_TEAM_DOMAIN` = `<nom-d-équipe>.cloudflareaccess.com`, sans `https://` ;
   - `ACCESS_AUD` = l'AUD de l'étape 4.

   Tant qu'ils sont vides, les routes `/edition/...` répondent 503 (modifications désactivées).
6. **Facultatif**, dans le tableau de bord (Worker > Settings > Variables and Secrets, texte simple) :
   - `EDITEURS` : liste d'adresses autorisées, en plus de la règle Access (laissée hors du dépôt,
     car ce sont des données personnelles) ;
   - `ORIGINES_LECTURE` = `https://gregfour94.github.io`, voir plus bas.

   `"keep_vars": true` empêche un déploiement d'effacer ces deux variables.

Les adresses de version (*preview URLs*) sont désactivées dans `wrangler.jsonc` (`"preview_urls": false`) :
elles ne seraient pas couvertes par l'application Access.

### GitHub (déploiement automatique, facultatif)

Dans *Settings > Secrets and variables > Actions*, ajoute :

- `CLOUDFLARE_API_TOKEN` : jeton API Cloudflare créé avec le modèle « Edit Cloudflare Workers »,
  plus la permission **Account > D1 > Edit** (pour les migrations) ;
- `CLOUDFLARE_ACCOUNT_ID` : l'identifiant de ton compte Cloudflare.

Sans ces secrets, le workflow lance seulement les tests.

### GitHub (déploiement manuel, environnement « formation »)

Le workflow `.github/workflows/deploy-worker.yml` déploie le Worker à la demande
(onglet *Actions* > « Déployer le Worker de formation » > *Run workflow*, branche `main` uniquement).
Il installe la version de Wrangler fixée dans `worker/package.json` et `worker/package-lock.json`,
puis déploie avec la configuration `wrangler.jsonc` de la racine.

Dans *Settings > Environments*, crée l'environnement `formation` et ajoute-lui :

- le secret `CLOUDFLARE_API_TOKEN` (*Environment secrets*) : le même type de jeton que ci-dessus ;
- la variable `CLOUDFLARE_ACCOUNT_ID` (*Environment variables*) : l'identifiant du compte, qui n'est pas secret.

Les deux workflows déploient le même Worker : le déploiement automatique (secrets du dépôt) et le
déploiement manuel (environnement `formation`) peuvent coexister.

## Site GitHub Pages

La copie publiée par GitHub Pages (`gregfour94.github.io/claude-prime/outils.html`) ne peut pas
utiliser la connexion Access, car elle n'est pas servie à la même adresse que le Worker. Elle affiche
donc la liste d'origine en lecture seule. **Les modifications se font depuis l'adresse du Worker.**

Comme Access ne protège que `/edition`, `GET /api/fiches` est lisible sans connexion. Pour que
GitHub Pages affiche aussi les données enregistrées, il suffit de renseigner l'adresse du Worker
dans `<meta name="outils-api">` de `outils.html` et dans `ORIGINES_LECTURE`.

## Tests

```bash
npm ci
npx playwright install chromium   # une seule fois
npm test                          # Worker et base D1, boîte à outils dans Chromium, pages, accessibilité, consentement
node tests/helpers/serveur.mjs    # essai manuel : données en mémoire, éditeur fictif connecté
```

Les tests utilisent une vraie base SQLite en mémoire construite avec les migrations (`node:sqlite`,
comme D1), un R2 en mémoire pour l'ancien stockage et un Access simulé (clés de test générées à chaque
lancement) : aucun compte ni secret réel n'est nécessaire.

## Limites connues

- Le chargement lit toutes les fiches et tous les commentaires en une fois : c'est adapté à quelques
  centaines d'objets, pas à des milliers.
- L'initialisation n'écrase jamais une fiche (`ON CONFLICT DO NOTHING`) ; lance-la tout de même une
  seule fois, après le déploiement.
- Pas de suppression ni de modification de commentaire, ni d'ajout de nouvel outil depuis la page.
