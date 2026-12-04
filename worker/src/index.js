// Worker de la boîte à outils : fiches outils et commentaires stockés dans la base D1.
//
// Lecture publique :
//   GET  /api/fiches                              toutes les fiches + leurs commentaires (D1)
//   GET  /api/d1/fiches?categorie=…&page=…        fiches par 20, plus récentes d'abord
// Modifications (Cloudflare Access + vérification du jeton ici, voir acces.js) :
//   GET  /edition/session                       qui est connecté, peut-il modifier ?
//   GET  /edition/connexion                     passe par la connexion Access puis revient sur outils.html
//   POST /edition/initialisation                ajoute dans D1 les fiches manquantes : copiées depuis R2
//                                               si elles y existent (avec leurs commentaires), sinon
//                                               depuis la liste d'origine. N'écrase jamais rien.
//   PUT  /edition/fiches/:outilId               modifie une fiche (version attendue obligatoire)
//   POST /edition/fiches/:outilId/commentaires  ajoute un commentaire
//   POST /edition/commentaires                  ajoute un commentaire ({ ficheId, texte })
//   POST /edition/soumissions                   enregistre un message dans le bucket privé DATA
//
// Base D1 (liaison DB ; tables créées par worker/migrations/, résumé dans worker/schema.sql) :
//   fiches        une ligne par outil ; champs personnalisés et leurs types en JSON
//   commentaires  une ligne par commentaire, reliée à sa fiche (clé étrangère)
// Toutes les valeurs venant de la requête passent par prepare() + bind(), jamais dans le texte SQL.
// Les adresses e-mail des éditeurs sont notées en base et ne sont jamais renvoyées.
//
// Ancien stockage R2 (liaison FICHES, lu seulement par l'initialisation, jamais modifié) :
//   fiches/<outilId>.json, commentaires/<outilId>/<horodatage>-<id>.json
//
// Stockage R2 privé (liaison DATA, juridiction UE) :
//   soumissions/<horodatage>-<id>.json             un objet par message envoyé

import { CATEGORIES, OUTILS_INITIAUX } from '../../outils-data.js';
import { ID_OUTIL, CHAMPS_DE_BASE, validerFiche, validerCommentaire, ficheInitiale } from '../../outils-schema.js';
import { verifierAcces, protectionManquante } from './acces.js';

const MAX_CORPS = 32 * 1024;
const PREFIXE_SOUMISSIONS = 'soumissions/';
const CATEGORIES_VALIDES = Object.keys(CATEGORIES);

// Horodatage des commentaires strictement croissant (au sein d'une même instance du Worker),
// pour que deux commentaires envoyés dans la même milliseconde gardent leur ordre.
let dernierHorodatage = 0;
function horodatage() {
  dernierHorodatage = Math.max(Date.now(), dernierHorodatage + 1);
  return dernierHorodatage;
}

function json(donnees, status = 200, entetes = {}) {
  return new Response(JSON.stringify(donnees), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...entetes
    }
  });
}

const erreur = (status, code, message, extra = {}) => json({ code, message, ...extra }, status);

async function lireCorpsJson(request) {
  if (!(request.headers.get('content-type') || '').toLowerCase().startsWith('application/json')) {
    return { erreur: erreur(415, 'type_contenu', 'Corps JSON attendu.') };
  }
  const texte = await request.text();
  if (texte.length > MAX_CORPS) return { erreur: erreur(413, 'trop_gros', 'Envoi trop volumineux.') };
  try {
    const corps = JSON.parse(texte);
    if (corps === null || typeof corps !== 'object' || Array.isArray(corps)) throw new Error();
    return { corps };
  } catch (e) {
    return { erreur: erreur(400, 'json_invalide', 'JSON invalide.') };
  }
}

// En-têtes CORS des lectures publiques : seulement pour les origines déclarées dans ORIGINES_LECTURE.
function corsLecture(request, env) {
  const origine = request.headers.get('Origin');
  const autorisees = String(env.ORIGINES_LECTURE || '').split(/[\s,]+/).filter(Boolean);
  return origine && autorisees.includes(origine)
    ? { 'access-control-allow-origin': origine, vary: 'Origin' }
    : { vary: 'Origin' };
}

// --- Base D1 : fiches et commentaires ---

const CHAMPS_BASE = Object.keys(CHAMPS_DE_BASE);
const TYPES_BASE = Object.fromEntries(Object.entries(CHAMPS_DE_BASE).map(([cle, def]) => [cle, def.type]));
const COLONNES_FICHE = 'id, titre, description, categorie, url, type, champs_perso, types_perso, version, created_at, updated_at';
const baseAbsente = () => erreur(503, 'base_absente', 'La base D1 (liaison DB) n\'est pas reliée au Worker.');

// Ligne de la table fiches → fiche au format de l'API (sans l'e-mail de l'auteur).
function ficheDepuisLigne(l) {
  return {
    outilId: l.id,
    version: l.version,
    champs: { nom: l.titre, url: l.url, description: l.description, categorie: l.categorie, type: l.type, ...JSON.parse(l.champs_perso) },
    types: { ...TYPES_BASE, ...JSON.parse(l.types_perso) },
    creeLe: l.created_at || l.updated_at,
    modifieLe: l.updated_at
  };
}

// Fiche au format de l'API → valeurs des colonnes (champs de base dans leurs colonnes, le reste en JSON).
function colonnesDepuisFiche({ champs, types }) {
  const perso = {}, typesPerso = {};
  for (const cle of Object.keys(champs)) {
    if (CHAMPS_BASE.includes(cle)) continue;
    perso[cle] = champs[cle];
    typesPerso[cle] = types[cle];
  }
  return {
    titre: champs.nom, description: champs.description, categorie: champs.categorie,
    url: champs.url, type: champs.type,
    champs_perso: JSON.stringify(perso), types_perso: JSON.stringify(typesPerso)
  };
}

const commentaireDepuisLigne = l => ({ commentaireId: String(l.id), outilId: l.fiche_id, texte: l.texte, creeLe: l.created_at });

// Identifiant lisible tiré du nom (« Claude Code » → « claude-code »), fixé à la création.
function slugDe(nom) {
  return String(nom).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'outil';
}

async function routeLecture(request, env) {
  const cors = corsLecture(request, env);
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: { ...cors, 'access-control-allow-methods': 'GET', 'access-control-max-age': '86400' } });
  }
  if (request.method !== 'GET') return erreur(405, 'methode', 'Méthode non autorisée.');
  if (!env.DB) return baseAbsente();

  // Les deux lectures dans un même batch : une vue cohérente de la base.
  const [fiches, commentaires] = await env.DB.batch([
    env.DB.prepare(`SELECT ${COLONNES_FICHE} FROM fiches ORDER BY id`),
    env.DB.prepare('SELECT id, fiche_id, texte, created_at FROM commentaires ORDER BY created_at, id')
  ]);
  const presentes = new Set(fiches.results.map(l => l.id));
  const parOutil = {};
  for (const l of commentaires.results) (parOutil[l.fiche_id] ||= []).push(commentaireDepuisLigne(l));
  return json({
    fiches: fiches.results.map(ficheDepuisLigne),
    commentaires: parOutil,
    manquantes: OUTILS_INITIAUX.filter(o => !presentes.has(o.outilId)).length
  }, 200, cors);
}

// --- Lecture de l'ancien stockage R2 (pour l'initialisation) ---

async function listerCles(env, prefixe) {
  const cles = [];
  let cursor;
  do {
    const page = await env.FICHES.list({ prefix: prefixe, cursor, limit: 1000 });
    cles.push(...page.objects.map(o => o.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return cles;
}

async function lireJsonR2(env, cle) {
  const objet = await env.FICHES.get(cle);
  if (!objet) return null;
  try { return JSON.parse(await objet.text()); } catch (e) { return undefined; }
}

const estTexte = v => typeof v === 'string' && v.length > 0;

// Fiche R2 d'un outil, si elle existe et reste valide ; sinon null (absente) ou undefined (invalide).
async function ficheR2(env, outilId) {
  const f = await lireJsonR2(env, `fiches/${outilId}.json`);
  if (f === null) return null;
  const valide = f && f.outilId === outilId && Number.isInteger(f.version) && f.version >= 1 &&
    validerFiche({ champs: f.champs, types: f.types }, { categories: CATEGORIES_VALIDES }).length === 0;
  return valide ? f : undefined;
}

async function commentairesR2(env, outilId) {
  const cles = await listerCles(env, `commentaires/${outilId}/`);
  const lus = await Promise.all(cles.map(cle => lireJsonR2(env, cle)));
  return lus.filter(c => c && c.outilId === outilId && estTexte(c.commentaireId) && !validerCommentaire(c.texte))
    .map(c => ({
      ficheId: outilId, texte: c.texte, sourceId: `r2:${c.commentaireId}`,
      auteur: typeof c.auteur === 'string' ? c.auteur : null,
      creeLe: estTexte(c.creeLe) ? c.creeLe : new Date().toISOString()
    }));
}

// POST /edition/initialisation : ajoute dans D1 chaque fiche de la liste d'origine qui n'y est pas.
// - si la fiche existe dans l'ancien bucket R2, elle est copiée telle quelle (version, champs
//   personnalisés, dates, dernier éditeur) avec ses commentaires ;
// - sinon elle est créée depuis la liste d'origine (version 1).
// Une fiche déjà présente dans D1 n'est jamais modifiée. Le bucket R2 n'est que lu.
// Fiches et commentaires sont écrits dans un seul batch : tout est enregistré, ou rien.
async function initialiser(env) {
  const { results: existantes } = await env.DB.prepare('SELECT id, slug FROM fiches').all();
  const presentes = new Set(existantes.map(l => l.id));
  const slugs = new Set(existantes.map(l => l.slug));
  const manquants = OUTILS_INITIAUX.filter(o => !presentes.has(o.outilId));
  const maintenant = new Date().toISOString();

  const lignes = [], commentaires = [], r2Invalides = [];
  let creees = 0, importees = 0;
  for (let i = 0; i < manquants.length; i += 10) {
    const lot = await Promise.all(manquants.slice(i, i + 10).map(async o => {
      const depuisR2 = env.FICHES ? await ficheR2(env, o.outilId) : null;
      return { o, depuisR2, comms: depuisR2 ? await commentairesR2(env, o.outilId) : [] };
    }));
    for (const { o, depuisR2, comms } of lot) {
      if (depuisR2 === undefined) r2Invalides.push(o.outilId);
      const fiche = depuisR2 || ficheInitiale(o, maintenant);
      if (depuisR2) importees++; else creees++;
      let slug = slugDe(o.nom);
      if (slugs.has(slug)) slug = `${slug}-${o.outilId}`;
      slugs.add(slug);
      lignes.push({
        id: o.outilId, slug, ...colonnesDepuisFiche(fiche),
        version: fiche.version,
        auteur_email: depuisR2 && typeof depuisR2.modifiePar === 'string' ? depuisR2.modifiePar : null,
        created_at: estTexte(fiche.creeLe) ? fiche.creeLe : maintenant,
        updated_at: estTexte(fiche.modifieLe) ? fiche.modifieLe : maintenant
      });
      commentaires.push(...comms);
    }
  }

  if (lignes.length) {
    const colonne = nom => `json_extract(value, '$.${nom}')`;
    const requetes = [env.DB.prepare(
      `INSERT INTO fiches (id, slug, titre, description, categorie, url, type, champs_perso, types_perso, version, auteur_email, created_at, updated_at)
       SELECT ${['id', 'slug', 'titre', 'description', 'categorie', 'url', 'type', 'champs_perso', 'types_perso', 'version', 'auteur_email', 'created_at', 'updated_at'].map(colonne).join(', ')}
       FROM json_each(?1) WHERE true
       ON CONFLICT(id) DO NOTHING`
    ).bind(JSON.stringify(lignes))];
    if (commentaires.length) {
      // INSERT OR IGNORE : un commentaire déjà importé (même source_id) n'est pas recopié.
      requetes.push(env.DB.prepare(
        `INSERT OR IGNORE INTO commentaires (fiche_id, auteur_email, texte, created_at, source_id)
         SELECT ${['ficheId', 'auteur', 'texte', 'creeLe', 'sourceId'].map(colonne).join(', ')}
         FROM json_each(?1)`
      ).bind(JSON.stringify(commentaires)));
    }
    await env.DB.batch(requetes);
  }
  return json({ creees, importees, dejaPresentes: presentes.size, commentairesImportes: commentaires.length, r2Invalides });
}

async function modifierFiche(request, env, id, email) {
  const { corps, erreur: e } = await lireCorpsJson(request);
  if (e) return e;
  if (!Number.isInteger(corps.version)) return erreur(400, 'invalide', 'Version de la fiche attendue.', { erreurs: [{ champ: null, message: 'version manquante' }] });

  const lireLigne = () => env.DB.prepare(`SELECT ${COLONNES_FICHE} FROM fiches WHERE id = ?1`).bind(id).first();
  const ligne = await lireLigne();
  if (!ligne) return erreur(404, 'fiche_absente', 'Cette fiche n\'existe pas encore dans la base (initialisation à faire).');
  const actuelle = ficheDepuisLigne(ligne);
  if (corps.version !== actuelle.version) {
    return erreur(409, 'conflit', 'La fiche a été modifiée entre-temps.', { fiche: actuelle });
  }
  const erreurs = validerFiche({ champs: corps.champs, types: corps.types }, {
    categories: CATEGORIES_VALIDES,
    anciensTypes: actuelle.types
  });
  if (erreurs.length) return erreur(400, 'invalide', 'Fiche invalide.', { erreurs });

  // Écriture conditionnelle : la clause « version = ?11 » fait échouer la mise à jour si la fiche
  // a changé depuis la lecture ci-dessus (pas d'écrasement en cas de modifications simultanées).
  const c = colonnesDepuisFiche({ champs: corps.champs, types: corps.types });
  const nouvelle = await env.DB.prepare(
    `UPDATE fiches SET titre = ?1, description = ?2, categorie = ?3, url = ?4, type = ?5,
       champs_perso = ?6, types_perso = ?7, auteur_email = ?8, updated_at = ?9, version = version + 1
     WHERE id = ?10 AND version = ?11
     RETURNING ${COLONNES_FICHE}`
  ).bind(c.titre, c.description, c.categorie, c.url, c.type, c.champs_perso, c.types_perso, email, new Date().toISOString(), id, actuelle.version).first();
  if (!nouvelle) {
    const recente = await lireLigne();
    return erreur(409, 'conflit', 'La fiche a été modifiée entre-temps.', { fiche: recente ? ficheDepuisLigne(recente) : null });
  }
  return json({ fiche: ficheDepuisLigne(nouvelle) });
}

// Insère un commentaire ; renvoie la ligne créée, ou null si la fiche n'existe pas (clé étrangère).
async function insererCommentaire(env, ficheId, email, texte) {
  try {
    return await env.DB.prepare(
      'INSERT INTO commentaires (fiche_id, auteur_email, texte, created_at) VALUES (?1, ?2, ?3, ?4) RETURNING id, fiche_id, texte, created_at'
    ).bind(ficheId, email, texte, new Date(horodatage()).toISOString()).first();
  } catch (err) {
    if (/FOREIGN KEY constraint failed/i.test(String(err && err.message))) return null;
    throw err;
  }
}

async function ajouterCommentaire(request, env, id, email) {
  const { corps, erreur: e } = await lireCorpsJson(request);
  if (e) return e;
  const message = validerCommentaire(corps.texte);
  if (message) return erreur(400, 'invalide', 'Commentaire invalide.', { erreurs: [{ champ: 'texte', message }] });
  const ligne = await insererCommentaire(env, id, email, corps.texte);
  if (!ligne) return erreur(404, 'fiche_absente', 'Cette fiche n\'existe pas encore dans la base.');
  return json({ commentaire: commentaireDepuisLigne(ligne) }, 201);
}

// Un message libre, mêmes règles qu'un commentaire (texte non vide, 1000 caractères au maximum).
async function enregistrerSoumission(request, env, email) {
  if (!env.DATA) return erreur(503, 'stockage_absent', 'Le bucket des soumissions (liaison DATA) n\'est pas relié au Worker.');
  const { corps, erreur: e } = await lireCorpsJson(request);
  if (e) return e;
  const message = validerCommentaire(corps.message);
  if (message) return erreur(400, 'invalide', 'Soumission invalide.', { erreurs: [{ champ: 'message', message }] });

  const instant = horodatage();
  const soumission = { soumissionId: crypto.randomUUID(), message: corps.message, creeLe: new Date(instant).toISOString(), auteur: email };
  const cle = `${PREFIXE_SOUMISSIONS}${String(instant).padStart(15, '0')}-${soumission.soumissionId}.json`;
  // Écriture seulement après les contrôles ci-dessus. Si elle échoue, put lève une erreur :
  // le try/catch de fetch répond 500, jamais « OK ».
  await env.DATA.put(cle, JSON.stringify(soumission), {
    httpMetadata: { contentType: 'application/json' }
  });
  return json({ ok: true, soumissionId: soumission.soumissionId, creeLe: soumission.creeLe }, 201);
}

// --- Lecture paginée ---

const PAR_PAGE = 20;
const PAGE_MAX = 10000;

// GET /api/d1/fiches : lecture publique, filtrée par catégorie (facultative) et paginée.
async function routeLectureD1(request, env) {
  const cors = corsLecture(request, env);
  if (request.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: { ...cors, 'access-control-allow-methods': 'GET', 'access-control-max-age': '86400' } });
  }
  if (request.method !== 'GET') return erreur(405, 'methode', 'Méthode non autorisée.');
  if (!env.DB) return baseAbsente();

  const params = new URL(request.url).searchParams;
  const categorie = params.get('categorie');
  const pageTexte = params.get('page') ?? '1';
  const erreurs = [];
  if (categorie !== null && !CATEGORIES_VALIDES.includes(categorie)) erreurs.push({ champ: 'categorie', message: `catégorie inconnue (valeurs : ${CATEGORIES_VALIDES.join(', ')})` });
  if (!/^[1-9]\d{0,4}$/.test(pageTexte) || Number(pageTexte) > PAGE_MAX) erreurs.push({ champ: 'page', message: `entier de 1 à ${PAGE_MAX} attendu` });
  if (erreurs.length) return erreur(400, 'invalide', 'Paramètres invalides.', { erreurs });

  const page = Number(pageTexte);
  const decalage = (page - 1) * PAR_PAGE;
  // L'e-mail de l'auteur n'est jamais renvoyé. Le tri par id départage les dates égales (pagination stable).
  const colonnes = 'SELECT id, slug, titre, description, categorie, version, updated_at FROM fiches';
  const requete = categorie === null
    ? env.DB.prepare(`${colonnes} ORDER BY updated_at DESC, id LIMIT ${PAR_PAGE} OFFSET ?1`).bind(decalage)
    : env.DB.prepare(`${colonnes} WHERE categorie = ?1 ORDER BY updated_at DESC, id LIMIT ${PAR_PAGE} OFFSET ?2`).bind(categorie, decalage);
  const { results } = await requete.all();
  return json({ fiches: results, page, parPage: PAR_PAGE, categorie }, 200, cors);
}

// POST /edition/commentaires : { ficheId, texte } ; l'e-mail vient du jeton Access déjà vérifié.
async function ajouterCommentaireD1(request, env, email) {
  if (!env.DB) return baseAbsente();
  const { corps, erreur: e } = await lireCorpsJson(request);
  if (e) return e;
  const erreurs = [];
  if (typeof corps.ficheId !== 'string' || !ID_OUTIL.test(corps.ficheId)) erreurs.push({ champ: 'ficheId', message: 'identifiant de fiche obligatoire' });
  const message = validerCommentaire(corps.texte);
  if (message) erreurs.push({ champ: 'texte', message });
  if (erreurs.length) return erreur(400, 'invalide', 'Commentaire invalide.', { erreurs });

  // La clé étrangère refuse un commentaire vers une fiche inexistante.
  const ligne = await insererCommentaire(env, corps.ficheId, email, corps.texte);
  if (!ligne) return erreur(404, 'fiche_absente', 'Cette fiche n\'existe pas dans la base D1.');
  return json({ commentaire: { id: ligne.id, ficheId: ligne.fiche_id, texte: ligne.texte, creeLe: ligne.created_at } }, 201);
}

async function routeAdmin(request, env, chemin) {
  const manque = protectionManquante(env);
  if (manque) {
    return erreur(503, 'modifications_desactivees', `Modifications désactivées : ${manque}.`);
  }

  // Les envois doivent venir de la page servie par ce même Worker (protection contre les
  // requêtes forgées depuis un autre site avec le cookie Access de la personne).
  if (request.method !== 'GET') {
    const origine = request.headers.get('Origin');
    if (!origine || origine !== new URL(request.url).origin) {
      return erreur(403, 'origine_refusee', 'Requête refusée : origine non autorisée.');
    }
  }

  const acces = await verifierAcces(request, env);
  if (!acces.ok) return erreur(acces.status, acces.code, acces.message, acces.email ? { email: acces.email } : {});

  if (chemin === '/edition/session' && request.method === 'GET') {
    return json({ modificationsActives: true, autorise: true, email: acces.email });
  }
  if (chemin === '/edition/connexion' && request.method === 'GET') {
    return new Response(null, { status: 302, headers: { location: '/outils.html', 'cache-control': 'no-store' } });
  }
  if (chemin === '/edition/initialisation' && request.method === 'POST') {
    return initialiser(env);
  }
  if (chemin === '/edition/commentaires') {
    return request.method === 'POST' ? ajouterCommentaireD1(request, env, acces.email) : erreur(405, 'methode', 'Méthode non autorisée.');
  }
  if (chemin === '/edition/soumissions') {
    return request.method === 'POST' ? enregistrerSoumission(request, env, acces.email) : erreur(405, 'methode', 'Méthode non autorisée.');
  }
  const m = chemin.match(/^\/edition\/fiches\/([^/]+)(\/commentaires)?$/);
  if (m) {
    const id = decodeURIComponent(m[1]);
    if (!ID_OUTIL.test(id)) return erreur(400, 'invalide', 'Identifiant d\'outil invalide.');
    if (!m[2] && request.method === 'PUT') return modifierFiche(request, env, id, acces.email);
    if (m[2] && request.method === 'POST') return ajouterCommentaire(request, env, id, acces.email);
    return erreur(405, 'methode', 'Méthode non autorisée.');
  }
  return erreur(404, 'introuvable', 'Route inconnue.');
}

export default {
  async fetch(request, env) {
    const chemin = new URL(request.url).pathname;
    try {
      if (chemin === '/api/fiches') return await routeLecture(request, env);
      if (chemin === '/api/d1/fiches') return await routeLectureD1(request, env);
      if (chemin.startsWith('/edition/')) return await routeAdmin(request, env, chemin);
      if (chemin.startsWith('/api/')) return erreur(404, 'introuvable', 'Route inconnue.');
      return env.ASSETS ? env.ASSETS.fetch(request) : new Response('Introuvable', { status: 404 });
    } catch (e) {
      console.error(e);
      return erreur(500, 'erreur_interne', 'Erreur interne.');
    }
  }
};
