# Fiches modifiables de la boîte à outils (`outils.html`)

Chaque outil de `outils.html` peut être modifié (« Modifier la fiche ») et commenté
(« Ajouter un commentaire »). Les données sont gardées dans **Cloudflare R2** par un **Worker**,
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
| `wrangler.jsonc`, `.assetsignore` | Configuration du Worker (sans secret) et fichiers non publiés. |
| `tests/` | Tests du Worker et de la page dans un navigateur. |
| `.github/workflows/outils-worker.yml` | Tests à chaque push ; déploiement sur `main` si les secrets existent. |

`index.html` et `README.md` ne sont pas modifiés.

## Données

Chaque outil a un `outilId` (ex. `o-d9c99e37`) tiré au hasard une fois pour toutes : il ne dépend
ni du nom, ni de l'URL, ni de la position dans la liste.

Dans le bucket R2 :

- `fiches/<outilId>.json` : **une fiche par outil** ;
- `commentaires/<outilId>/<horodatage>-<id>.json` : **un objet par commentaire**.

Dans le bucket privé `formation-s4-donnees-identifiant` (liaison `DATA`, juridiction UE), accessible
seulement par le Worker :

- `soumissions/<horodatage>-<id>.json` : **un objet par message** envoyé depuis le formulaire
  « Envoyer un message » de `outils.html` (`message`, `creeLe`, `auteur`).

```json
{
  "outilId": "o-d9c99e37",
  "version": 2,
  "champs": { "nom": "Aider", "url": "https://…", "description": "…", "categorie": "code", "type": "CLI" },
  "types":  { "nom": "texte", "url": "url", "description": "texteLong", "categorie": "categorie", "type": "texte" },
  "creeLe": "…", "modifieLe": "…", "modifiePar": "…"
}
```

- **Champs de base** (présents dans chaque outil d'origine) : `nom` (texte, obligatoire, 80 caractères
  au maximum), `url` (http/https ou vide, 500 au maximum), `description` (obligatoire, 300 au maximum),
  `categorie` (une des 10 catégories), `type` (texte, obligatoire, 30 au maximum).
- **Champs personnalisés** : une fiche peut en contenir d'autres, avec leur type : `texte`,
  `texteLong`, `url`, `date` (AAAA-MM-JJ), `booleen`, `nombre`, `liste`. Le formulaire les affiche
  tous ; le Worker refuse qu'un champ existant disparaisse ou change de type.
- **Conflits** : chaque modification envoie la `version` de départ. Si la fiche a changé entre-temps,
  le Worker répond 409 et la page affiche un conflit au lieu d'écraser. L'écriture R2 est aussi
  conditionnelle (`onlyIf.etagMatches`) en cas de modifications simultanées.
- **Commentaires** : rangés par `outilId`, donc conservés si le nom ou l'URL change. Les adresses
  e-mail des éditeurs restent dans R2 et ne sont pas renvoyées publiquement.

## API du Worker

| Méthode et chemin | Accès | Rôle |
|---|---|---|
| `GET /api/fiches` | public | Fiches, commentaires et nombre de fiches pas encore initialisées. |
| `GET /edition/session` | Access | Indique si la personne connectée peut modifier. |
| `GET /edition/connexion` | Access | Passe par la connexion Access puis revient sur la page. |
| `POST /edition/initialisation` | Access | Crée **uniquement** les fiches absentes. |
| `PUT /edition/fiches/:outilId` | Access | Modifie une fiche (`version` obligatoire). |
| `POST /edition/fiches/:outilId/commentaires` | Access | Ajoute un commentaire (1000 caractères au maximum). |
| `POST /edition/soumissions` | Access | Enregistre un message (`{ "message": "…" }`, 1000 caractères au maximum) dans le bucket privé `DATA`. Répond `{ "ok": true }` seulement si l'écriture a réussi. |
| `GET /api/d1/fiches?categorie=…&page=…` | public | Base D1 : fiches par 20 (`LIMIT 20 OFFSET`), plus récentes d'abord (`updated_at DESC`), catégorie facultative. 400 si un paramètre est invalide. |
| `POST /edition/commentaires` | Access | Base D1 : ajoute `{ "ficheId": "…", "texte": "…" }` dans `commentaires` ; l'e-mail de l'auteur vient du jeton Access (201, 400, 404 si la fiche n'existe pas). |

Les requêtes D1 passent toutes par `prepare()` et `bind()` : aucune valeur de la requête n'est
recopiée dans le texte SQL (schéma : `worker/schema.sql`).

Pour chaque route `/edition/*`, le Worker vérifie :

1. que `ACCESS_TEAM_DOMAIN` et `ACCESS_AUD` sont renseignés, sinon 503 ;
2. pour un envoi, que l'en-tête `Origin` est celui du Worker, sinon 403 ;
3. la signature du jeton `Cf-Access-Jwt-Assertion` (WebCrypto, sans bibliothèque), avec les clés de
   `https://<ACCESS_TEAM_DOMAIN>/cdn-cgi/access/certs`, sinon 401 ;
4. l'audience (`ACCESS_AUD`), l'émetteur (`https://<ACCESS_TEAM_DOMAIN>`) et l'expiration, sinon 401 ;
5. que le jeton porte une adresse e-mail (notée avec chaque modification, jamais affichée) et, si
   `EDITEURS` est renseigné, qu'elle y figure, sinon 403.

Aucun mot de passe ni jeton n'est présent dans le JavaScript de la page.

## Initialisation (une seule fois)

Après la configuration d'Access, ouvre `https://<ton-worker>/outils.html`, clique sur
« Se connecter » (passage par `/edition/connexion`), puis clique sur **« Initialiser les 71 fiches manquantes »**.

L'initialisation ne crée que les fiches absentes et ne remplace jamais une fiche existante.
Le chargement de la page et les redéploiements ne l'exécutent jamais.

## Réglages à faire soi-même

### Cloudflare

1. **R2** : les buckets sont créés au premier déploiement s'ils n'existent pas (noms dans `wrangler.jsonc`).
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

- `CLOUDFLARE_API_TOKEN` : jeton API Cloudflare créé avec le modèle « Edit Cloudflare Workers » ;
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
npm test                          # Worker (55) + boîte à outils dans Chromium (12) + pages, accessibilité et pied de page (9)
node tests/helpers/serveur.mjs    # essai manuel : données en mémoire, éditeur fictif connecté
```

Les tests utilisent un R2 en mémoire et un Access simulé (clés de test générées à chaque lancement) :
aucun compte ni secret réel n'est nécessaire.

## Limites connues

- Le chargement lit toutes les fiches et tous les commentaires en une fois : c'est adapté à quelques
  centaines d'objets, pas à des milliers.
- L'initialisation vérifie l'absence de chaque fiche avant de l'écrire. Deux initialisations lancées
  exactement en même temps pendant qu'un éditeur modifie la même fiche pourraient, en théorie, se
  croiser : lance-la une seule fois.
- Pas de suppression ni de modification de commentaire, ni d'ajout de nouvel outil depuis la page.
