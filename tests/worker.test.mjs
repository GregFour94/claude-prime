// Tests du Worker (fiches + commentaires dans D1, protection des modifications).
// Lancement : npm run test:worker
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker/src/index.js';
import { OUTILS_INITIAUX } from '../outils-data.js';
import { R2Memoire } from './helpers/r2-memoire.mjs';
import { D1Memoire } from './helpers/d1-memoire.mjs';
import { preparerAcces, envProtege, EDITEUR, AUTRE_PERSONNE, AUD_TEST } from './helpers/acces.mjs';

const ORIGINE = 'https://outils.test';
const A = OUTILS_INITIAUX[0]; // Aider
const B = OUTILS_INITIAUX[1]; // Claude Code

let acces;
before(async () => { acces = await preparerAcces(); });
after(() => acces.restaurer());

async function appel(env, methode, chemin, { jeton, corps, origine = ORIGINE, entetes = {} } = {}) {
  const headers = { ...entetes };
  if (jeton) headers['Cf-Access-Jwt-Assertion'] = jeton;
  if (origine && methode !== 'GET') headers.Origin = origine;
  if (corps !== undefined && !headers['content-type']) headers['content-type'] = 'application/json';
  const req = new Request(ORIGINE + chemin, {
    method: methode,
    headers,
    body: corps === undefined ? undefined : (typeof corps === 'string' ? corps : JSON.stringify(corps))
  });
  const rep = await worker.fetch(req, env);
  const texte = await rep.text();
  let donnees = null;
  try { donnees = JSON.parse(texte); } catch (e) { /* réponse non JSON */ }
  return { status: rep.status, donnees, entetes: rep.headers };
}

const lire = env => appel(env, 'GET', '/api/fiches');
const ficheDe = (lecture, id) => lecture.donnees.fiches.find(f => f.outilId === id);

async function envInitialise() {
  const db = new D1Memoire();
  const env = envProtege(db);
  const r = await appel(env, 'POST', '/edition/initialisation', { jeton: await acces.jeton() });
  assert.equal(r.status, 200);
  return { db, env };
}

async function modifier(env, id, changements, { version, jeton } = {}) {
  const actuelle = ficheDe(await lire(env), id);
  return appel(env, 'PUT', `/edition/fiches/${id}`, {
    jeton: jeton || await acces.jeton(),
    corps: { version: version ?? actuelle.version, champs: { ...actuelle.champs, ...changements }, types: actuelle.types }
  });
}

describe('protection non configurée : modifications désactivées', () => {
  const manques = {
    'aucun réglage': { ACCESS_TEAM_DOMAIN: '', ACCESS_AUD: '', EDITEURS: '' },
    'ACCESS_TEAM_DOMAIN manquant': { ACCESS_TEAM_DOMAIN: '' },
    'ACCESS_TEAM_DOMAIN hors cloudflareaccess.com': { ACCESS_TEAM_DOMAIN: 'pirate.example.com' },
    'ACCESS_AUD manquant': { ACCESS_AUD: '' }
  };
  for (const [titre, extra] of Object.entries(manques)) {
    it(titre, async () => {
      const db = new D1Memoire();
      const env = envProtege(db, extra);
      const jeton = await acces.jeton();
      for (const [m, chemin, corps] of [
        ['GET', '/edition/session'],
        ['POST', '/edition/initialisation', {}],
        ['PUT', `/edition/fiches/${A.outilId}`, { version: 1, champs: {}, types: {} }],
        ['POST', `/edition/fiches/${A.outilId}/commentaires`, { texte: 'test' }]
      ]) {
        const r = await appel(env, m, chemin, { jeton, corps });
        assert.equal(r.status, 503, `${m} ${chemin}`);
        assert.equal(r.donnees.code, 'modifications_desactivees');
      }
      assert.equal(db.ecritures, 0);
      assert.equal((await lire(env)).status, 200, 'la lecture reste possible');
    });
  }
});

describe('EDITEURS facultatif : la règle Allow de l\'application Access décide', () => {
  it('EDITEURS vide : tout jeton valide est accepté, l\'e-mail est noté', async () => {
    const db = new D1Memoire();
    const env = envProtege(db, { EDITEURS: '' });
    const s = await appel(env, 'GET', '/edition/session', { jeton: await acces.jeton({ email: AUTRE_PERSONNE }) });
    assert.equal(s.status, 200);
    assert.equal(s.donnees.email, AUTRE_PERSONNE);
    assert.equal((await appel(env, 'POST', '/edition/initialisation', { jeton: await acces.jeton({ email: AUTRE_PERSONNE }) })).status, 200);
    const c = await appel(env, 'POST', `/edition/fiches/${A.outilId}/commentaires`, { jeton: await acces.jeton({ email: AUTRE_PERSONNE }), corps: { texte: 'ok' } });
    assert.equal(c.status, 201);
    assert.deepEqual(db.lignes('SELECT auteur_email FROM commentaires'), [{ auteur_email: AUTRE_PERSONNE }]);
    assert.equal(c.donnees.commentaire.auteur, undefined, 'e-mail non affiché');
  });

  it('jeton valide mais sans e-mail (jeton de service) : refusé', async () => {
    const env = envProtege(new D1Memoire(), { EDITEURS: '' });
    const r = await appel(env, 'GET', '/edition/session', { jeton: await acces.jeton({ email: null }) });
    assert.equal(r.status, 403);
  });

  it('mauvaise audience, jeton périmé, faux jeton : 401 même sans EDITEURS', async () => {
    const env = envProtege(new D1Memoire(), { EDITEURS: '' });
    for (const jeton of [await acces.jeton({ aud: 'autre' }), await acces.jeton({ exp: Math.floor(Date.now() / 1000) - 5 }), 'a.b.c', await acces.jeton({ cle: acces.pirate })]) {
      assert.equal((await appel(env, 'GET', '/edition/session', { jeton })).status, 401);
    }
  });
});

describe('accès non autorisé', () => {
  let db, env, ecrituresAvant;
  beforeEach(async () => {
    ({ db, env } = await envInitialise());
    ecrituresAvant = db.ecritures;
  });
  const routes = () => [
    ['PUT', `/edition/fiches/${A.outilId}`, { version: 1, champs: { ...ficheInitialeDe(A).champs, nom: 'Piraté' }, types: ficheInitialeDe(A).types }],
    ['POST', `/edition/fiches/${A.outilId}/commentaires`, { texte: 'pirate' }],
    ['POST', '/edition/initialisation', {}]
  ];
  const cas = {
    'sans jeton': [async () => undefined, 401],
    'jeton illisible': [async () => 'pas.un.jeton', 401],
    'signé avec une autre clé': [async () => acces.jeton({ cle: acces.pirate }), 401],
    'mauvaise audience': [async () => acces.jeton({ aud: 'autre-application' }), 401],
    'mauvais émetteur': [async () => acces.jeton({ iss: 'https://pirate.cloudflareaccess.com' }), 401],
    'expiré': [async () => acces.jeton({ exp: Math.floor(Date.now() / 1000) - 10 }), 401],
    'pas encore valable': [async () => acces.jeton({ nbf: Math.floor(Date.now() / 1000) + 3600 }), 401],
    'clé inconnue': [async () => acces.jeton({ kid: 'kid-inconnu' }), 401],
    'connecté mais non autorisé': [async () => acces.jeton({ email: AUTRE_PERSONNE }), 403]
  };
  for (const [titre, [fabrique, attendu]] of Object.entries(cas)) {
    it(`${titre} → ${attendu}, rien n'est écrit`, async () => {
      const jeton = await fabrique();
      for (const [m, chemin, corps] of routes()) {
        const r = await appel(env, m, chemin, { jeton, corps });
        assert.equal(r.status, attendu, `${m} ${chemin}`);
      }
      assert.equal(db.ecritures, ecrituresAvant);
      assert.equal(ficheDe(await lire(env), A.outilId).champs.nom, A.nom);
    });
  }
  it('jeton « alg: none » refusé', async () => {
    const b = o => Buffer.from(JSON.stringify(o)).toString('base64url');
    const faux = b({ alg: 'none', kid: 'cle-test-1' }) + '.' + b({ aud: [AUD_TEST], email: EDITEUR, exp: 9999999999 }) + '.';
    const r = await appel(env, 'POST', `/edition/fiches/${A.outilId}/commentaires`, { jeton: faux, corps: { texte: 'x' } });
    assert.equal(r.status, 401);
    assert.equal(db.ecritures, ecrituresAvant);
  });
  it('envoi depuis un autre site (Origin étrangère ou absente) → 403', async () => {
    const jeton = await acces.jeton();
    for (const origine of ['https://site-pirate.example', null]) {
      const r = await appel(env, 'POST', `/edition/fiches/${A.outilId}/commentaires`, { jeton, corps: { texte: 'x' }, origine });
      assert.equal(r.status, 403);
      assert.equal(r.donnees.code, 'origine_refusee');
    }
    assert.equal(db.ecritures, ecrituresAvant);
  });
  it('session : éditeur autorisé reconnu', async () => {
    const r = await appel(env, 'GET', '/edition/session', { jeton: await acces.jeton({ email: 'PROF@ecole.example' }) });
    assert.equal(r.status, 200);
    assert.deepEqual(r.donnees, { modificationsActives: true, autorise: true, email: EDITEUR });
  });
});

function ficheInitialeDe(outil) {
  return {
    champs: { nom: outil.nom, url: outil.url, description: outil.description, categorie: outil.categorie, type: outil.type },
    types: { nom: 'texte', url: 'url', description: 'texteLong', categorie: 'categorie', type: 'texte' }
  };
}

const initialiser = async env => appel(env, 'POST', '/edition/initialisation', { jeton: await acces.jeton() });

describe('initialisation unique des fiches', () => {
  it('lecture avant initialisation : aucune fiche, 71 manquantes, rien n\'est écrit', async () => {
    const db = new D1Memoire();
    const env = envProtege(db);
    const r = await lire(env);
    assert.equal(r.status, 200);
    assert.deepEqual(r.donnees.fiches, []);
    assert.equal(r.donnees.manquantes, OUTILS_INITIAUX.length);
    assert.equal(db.ecritures, 0);
  });

  it('crée une ligne par outil avec son outilId (un seul batch), puis ne recrée rien', async () => {
    const { db, env } = await envInitialise();
    assert.equal(db.ecritures, 1, 'toutes les fiches en une requête');
    assert.equal(db.lignes('SELECT COUNT(*) AS n FROM fiches')[0].n, OUTILS_INITIAUX.length);
    for (const o of OUTILS_INITIAUX) {
      const f = db.lireFiche(o.outilId);
      assert.equal(f.version, 1);
      assert.deepEqual(f.champs, ficheInitialeDe(o).champs);
      assert.equal(f.modifiePar, null);
    }
    const encore = await initialiser(env);
    assert.deepEqual(encore.donnees, { creees: 0, importees: 0, dejaPresentes: OUTILS_INITIAUX.length, commentairesImportes: 0, r2Invalides: [] });
    assert.equal(db.ecritures, 1);
    assert.equal((await lire(env)).donnees.manquantes, 0);
  });

  it('slugs uniques tirés du nom, sans accents', async () => {
    const { db } = await envInitialise();
    const slugs = db.lignes('SELECT slug FROM fiches').map(l => l.slug);
    assert.equal(new Set(slugs).size, OUTILS_INITIAUX.length);
    assert.ok(slugs.every(x => /^[a-z0-9]+(-[a-z0-9]+)*$/.test(x)), slugs.join(' '));
    assert.equal(db.lignes('SELECT slug FROM fiches WHERE id = ?', B.outilId)[0].slug, 'claude-code');
  });

  it('slug déjà pris par une autre fiche : suffixé par l\'identifiant', async () => {
    const db = new D1Memoire();
    db.ecrireFiche({ outilId: 'o-autre000', slug: 'claude-code', version: 1, ...ficheInitialeDe(A) });
    await initialiser(envProtege(db));
    assert.equal(db.lignes('SELECT slug FROM fiches WHERE id = ?', B.outilId)[0].slug, `claude-code-${B.outilId}`);
  });

  it('n\'écrase jamais une fiche modifiée (nouvelle initialisation, nouveaux chargements)', async () => {
    const { db, env } = await envInitialise();
    assert.equal((await modifier(env, A.outilId, { nom: 'Aider modifié' })).status, 200);
    const empreinte = db.empreinte(A.outilId);
    await initialiser(env);
    await lire(env);
    await lire(env);
    assert.equal(db.empreinte(A.outilId), empreinte);
    const f = ficheDe(await lire(env), A.outilId);
    assert.equal(f.champs.nom, 'Aider modifié');
    assert.equal(f.version, 2);
  });

  it('complète seulement les fiches manquantes', async () => {
    const db = new D1Memoire();
    const env = envProtege(db);
    db.ecrireFiche({ outilId: A.outilId, version: 7, champs: { ...ficheInitialeDe(A).champs, nom: 'Déjà là' }, types: ficheInitialeDe(A).types });
    const r = await initialiser(env);
    assert.equal(r.donnees.creees, OUTILS_INITIAUX.length - 1);
    assert.equal(r.donnees.dejaPresentes, 1);
    assert.equal(db.lireFiche(A.outilId).champs.nom, 'Déjà là');
    assert.equal(db.lireFiche(A.outilId).version, 7);
  });
});

describe('migration des fiches R2 vers D1 (initialisation)', () => {
  const perso = {
    champs: { gratuit: false, note: 0, testeLe: '2026-11-01', langages: ['Python', 'Go'], remarque: 'Ligne 1\nLigne 2' },
    types: { gratuit: 'booleen', note: 'nombre', testeLe: 'date', langages: 'liste', remarque: 'texteLong' }
  };
  // Ancien bucket R2 tel que l'écrivait la version précédente du Worker.
  function ancienR2() {
    const r2 = new R2Memoire();
    const base = ficheInitialeDe(A);
    r2.ecrireJson(`fiches/${A.outilId}.json`, {
      outilId: A.outilId, version: 4,
      champs: { ...base.champs, nom: 'Aider (modifié dans R2)', ...perso.champs }, types: { ...base.types, ...perso.types },
      creeLe: '2026-11-01T08:00:00.000Z', modifieLe: '2026-11-20T09:30:00.000Z', modifiePar: EDITEUR
    });
    r2.ecrireJson(`fiches/${B.outilId}.json`, { outilId: B.outilId, version: 1, ...ficheInitialeDe(B), creeLe: '2026-11-01T08:00:00.000Z', modifieLe: '2026-11-01T08:00:00.000Z' });
    const commentaire = (id, texte, creeLe, auteur) => r2.ecrireJson(`commentaires/${A.outilId}/${Date.parse(creeLe)}-${id}.json`, { commentaireId: id, outilId: A.outilId, texte, creeLe, auteur });
    commentaire('c-2', 'Second', '2026-11-22T10:00:00.000Z', AUTRE_PERSONNE);
    commentaire('c-1', 'Premier', '2026-11-21T10:00:00.000Z', EDITEUR);
    return r2;
  }

  it('copie les fiches R2 (version, champs personnalisés, dates, éditeur) et leurs commentaires ; R2 n\'est pas modifié', async () => {
    const r2 = ancienR2();
    const ecrituresR2 = r2.ecritures;
    const db = new D1Memoire();
    const env = envProtege(db, { FICHES: r2 });
    const r = await initialiser(env);
    assert.equal(r.status, 200);
    assert.deepEqual(r.donnees, { creees: OUTILS_INITIAUX.length - 2, importees: 2, dejaPresentes: 0, commentairesImportes: 2, r2Invalides: [] });
    assert.equal(r2.ecritures, ecrituresR2, 'R2 seulement lu');

    const l = await lire(env);
    const f = ficheDe(l, A.outilId);
    assert.equal(f.version, 4);
    assert.deepEqual(f.champs, { ...ficheInitialeDe(A).champs, nom: 'Aider (modifié dans R2)', ...perso.champs });
    assert.deepEqual(f.types, { ...ficheInitialeDe(A).types, ...perso.types });
    assert.strictEqual(f.champs.gratuit, false);
    assert.strictEqual(f.champs.note, 0);
    assert.equal(f.creeLe, '2026-11-01T08:00:00.000Z');
    assert.equal(f.modifieLe, '2026-11-20T09:30:00.000Z');
    assert.equal(f.modifiePar, undefined, 'e-mail jamais renvoyé');
    assert.equal(db.lireFiche(A.outilId).modifiePar, EDITEUR, 'mais conservé en base');
    assert.deepEqual(l.donnees.commentaires[A.outilId].map(c => c.texte), ['Premier', 'Second'], 'ordre chronologique');
    assert.deepEqual(db.lignes('SELECT auteur_email, source_id FROM commentaires ORDER BY created_at'), [
      { auteur_email: EDITEUR, source_id: 'r2:c-1' }, { auteur_email: AUTRE_PERSONNE, source_id: 'r2:c-2' }
    ]);
    assert.equal(l.donnees.manquantes, 0);

    // La fiche importée se modifie normalement, à partir de sa version R2.
    const m = await modifier(env, A.outilId, { note: 5 });
    assert.equal(m.status, 200);
    assert.equal(m.donnees.fiche.version, 5);
  });

  it('relancer l\'initialisation ne copie rien deux fois', async () => {
    const db = new D1Memoire();
    const env = envProtege(db, { FICHES: ancienR2() });
    await initialiser(env);
    const encore = await initialiser(env);
    assert.deepEqual(encore.donnees, { creees: 0, importees: 0, dejaPresentes: OUTILS_INITIAUX.length, commentairesImportes: 0, r2Invalides: [] });
    assert.equal(db.lignes('SELECT COUNT(*) AS n FROM commentaires')[0].n, 2);
  });

  it('une fiche déjà dans D1 garde sa version D1 ; ses commentaires R2 ne sont pas recopiés', async () => {
    const db = new D1Memoire();
    db.ecrireFiche({ outilId: A.outilId, version: 9, champs: { ...ficheInitialeDe(A).champs, nom: 'Version D1' }, types: ficheInitialeDe(A).types });
    const r = await initialiser(envProtege(db, { FICHES: ancienR2() }));
    assert.equal(r.donnees.importees, 1, 'seulement B');
    assert.equal(r.donnees.commentairesImportes, 0);
    assert.equal(db.lireFiche(A.outilId).champs.nom, 'Version D1');
    assert.equal(db.lireFiche(A.outilId).version, 9);
  });

  it('fiche R2 illisible ou invalide : créée depuis la liste d\'origine et signalée', async () => {
    const r2 = new R2Memoire();
    r2.objets.set(`fiches/${A.outilId}.json`, { corps: '{pas du json', etag: 'x', uploaded: new Date() });
    r2.ecrireJson(`fiches/${B.outilId}.json`, { outilId: B.outilId, version: 2, champs: { nom: '' }, types: { nom: 'texte' } });
    const C = OUTILS_INITIAUX[2];
    r2.ecrireJson(`fiches/${C.outilId}.json`, { outilId: A.outilId, version: 3, ...ficheInitialeDe(A) }); // rangée sous le mauvais identifiant
    const db = new D1Memoire();
    const r = await initialiser(envProtege(db, { FICHES: r2 }));
    assert.deepEqual(r.donnees.r2Invalides.sort(), [A.outilId, B.outilId, C.outilId].sort());
    assert.equal(r.donnees.creees, OUTILS_INITIAUX.length);
    assert.equal(db.lireFiche(C.outilId).champs.nom, C.nom);
    assert.equal(db.lireFiche(A.outilId).champs.nom, A.nom);
    assert.equal(db.lireFiche(B.outilId).version, 1);
  });

  it('commentaires R2 invalides ignorés, les autres importés', async () => {
    const r2 = ancienR2();
    r2.ecrireJson(`commentaires/${A.outilId}/0-vide.json`, { commentaireId: 'c-vide', outilId: A.outilId, texte: '   ' });
    r2.ecrireJson(`commentaires/${A.outilId}/0-autre.json`, { commentaireId: 'c-autre', outilId: B.outilId, texte: 'mauvais outil' });
    const db = new D1Memoire();
    const r = await initialiser(envProtege(db, { FICHES: r2 }));
    assert.equal(r.donnees.commentairesImportes, 2);
  });

  it('échec en cours d\'écriture : rien n\'est enregistré (tout ou rien)', async () => {
    const db = new D1Memoire();
    // Erreur SQL forcée sur la 2e requête du batch (commentaires) : la 1re (fiches) doit être annulée.
    db.avantEcriture = async () => { db.db.exec('DROP TABLE commentaires'); };
    const erreurConsole = console.error;
    console.error = () => {};
    try {
      const r = await initialiser(envProtege(db, { FICHES: ancienR2() }));
      assert.equal(r.status, 500);
    } finally {
      console.error = erreurConsole;
    }
    assert.equal(db.lignes('SELECT COUNT(*) AS n FROM fiches')[0].n, 0);
  });

  it('sans ancien bucket R2 relié : création depuis la liste d\'origine', async () => {
    const db = new D1Memoire();
    const r = await initialiser(envProtege(db));
    assert.equal(r.donnees.creees, OUTILS_INITIAUX.length);
  });
});

describe('modifier chaque champ puis recharger', () => {
  const nouvellesValeurs = {
    nom: 'Aider (renommé)',
    url: 'https://aider.chat/',
    description: 'Nouvelle description,\navec un retour à la ligne.',
    categorie: 'learning',
    type: 'Terminal'
  };
  for (const [champ, valeur] of Object.entries(nouvellesValeurs)) {
    it(`champ « ${champ} »`, async () => {
      const { env } = await envInitialise();
      const r = await modifier(env, A.outilId, { [champ]: valeur });
      assert.equal(r.status, 200);
      assert.equal(r.donnees.fiche.version, 2);
      const f = ficheDe(await lire(env), A.outilId); // relecture depuis R2
      assert.equal(f.champs[champ], valeur);
      for (const [autre, v] of Object.entries(ficheInitialeDe(A).champs)) {
        if (autre !== champ) assert.equal(f.champs[autre], v, `${autre} ne doit pas changer`);
      }
    });
  }

  it('URL vidée (outil sans lien) acceptée', async () => {
    const { env } = await envInitialise();
    assert.equal((await modifier(env, A.outilId, { url: '' })).status, 200);
    assert.equal(ficheDe(await lire(env), A.outilId).champs.url, '');
  });

  it('tous les champs d\'un coup, versions successives', async () => {
    const { env } = await envInitialise();
    assert.equal((await modifier(env, A.outilId, nouvellesValeurs)).status, 200);
    assert.equal((await modifier(env, A.outilId, { nom: 'Encore' })).donnees.fiche.version, 3);
    const f = ficheDe(await lire(env), A.outilId);
    assert.deepEqual(f.champs, { ...nouvellesValeurs, nom: 'Encore' });
  });

  describe('champs personnalisés : conservés et types préservés', () => {
    const typesPerso = { gratuit: 'booleen', note: 'nombre', testeLe: 'date', langages: 'liste', remarque: 'texteLong', alias: 'texte', documentation: 'url' };
    const valeursPerso = { gratuit: false, note: 0, testeLe: '2026-11-01', langages: ['Python', 'JavaScript'], remarque: 'Ligne 1\nLigne 2', alias: 'aider-chat', documentation: 'https://aider.chat/docs/' };

    async function envAvecPerso() {
      const ctx = await envInitialise();
      const base = ficheInitialeDe(A);
      ctx.db.ecrireFiche({
        outilId: A.outilId, version: 1,
        champs: { ...base.champs, ...valeursPerso }, types: { ...base.types, ...typesPerso },
        creeLe: '2026-11-01T00:00:00.000Z', modifieLe: '2026-11-01T00:00:00.000Z'
      });
      return ctx;
    }

    it('modifier chaque champ personnalisé, recharger, vérifier valeur et type', async () => {
      const { env } = await envAvecPerso();
      const modifs = { gratuit: true, note: 4.5, testeLe: '2026-12-24', langages: ['Go'], remarque: 'Remarque', alias: 'autre', documentation: 'http://exemple.org/doc' };
      for (const [champ, valeur] of Object.entries(modifs)) {
        assert.equal((await modifier(env, A.outilId, { [champ]: valeur })).status, 200, champ);
      }
      const f = ficheDe(await lire(env), A.outilId);
      assert.deepEqual(f.champs, { ...ficheInitialeDe(A).champs, ...modifs });
      assert.deepEqual(f.types, { ...ficheInitialeDe(A).types, ...typesPerso });
      assert.equal(typeof f.champs.gratuit, 'boolean');
      assert.equal(typeof f.champs.note, 'number');
      assert.ok(Array.isArray(f.champs.langages));
    });

    it('false, 0 et liste vide restent false, 0 et []', async () => {
      const { env } = await envAvecPerso();
      assert.equal((await modifier(env, A.outilId, { nom: 'X', langages: [] })).status, 200);
      const f = ficheDe(await lire(env), A.outilId);
      assert.strictEqual(f.champs.gratuit, false);
      assert.strictEqual(f.champs.note, 0);
      assert.deepEqual(f.champs.langages, []);
    });

    it('supprimer un champ personnalisé est refusé', async () => {
      const { db, env } = await envAvecPerso();
      const f = ficheDe(await lire(env), A.outilId);
      const { gratuit, ...champs } = f.champs;
      const { gratuit: t, ...types } = f.types;
      const r = await appel(env, 'PUT', `/edition/fiches/${A.outilId}`, { jeton: await acces.jeton(), corps: { version: f.version, champs, types } });
      assert.equal(r.status, 400);
      assert.ok(r.donnees.erreurs.some(e => e.champ === 'gratuit'));
      assert.strictEqual(db.lireFiche(A.outilId).champs.gratuit, false);
    });

    it('changer le type d\'un champ existant est refusé', async () => {
      const { env } = await envAvecPerso();
      const f = ficheDe(await lire(env), A.outilId);
      const r = await appel(env, 'PUT', `/edition/fiches/${A.outilId}`, {
        jeton: await acces.jeton(),
        corps: { version: f.version, champs: { ...f.champs, gratuit: 'oui' }, types: { ...f.types, gratuit: 'texte' } }
      });
      assert.equal(r.status, 400);
    });
  });
});

describe('commentaires', () => {
  it('commenter A sans toucher B', async () => {
    const { db, env } = await envInitialise();
    const etagA = db.empreinte(A.outilId), etagB = db.empreinte(B.outilId);
    const r = await appel(env, 'POST', `/edition/fiches/${A.outilId}/commentaires`, { jeton: await acces.jeton(), corps: { texte: 'Très utile en terminal.' } });
    assert.equal(r.status, 201);
    const l = await lire(env);
    assert.equal(l.donnees.commentaires[A.outilId].length, 1);
    assert.equal(l.donnees.commentaires[A.outilId][0].texte, 'Très utile en terminal.');
    assert.equal(l.donnees.commentaires[B.outilId], undefined);
    assert.equal(db.empreinte(A.outilId), etagA, 'la fiche A n\'est pas réécrite');
    assert.equal(db.empreinte(B.outilId), etagB, 'la fiche B n\'est pas touchée');
    assert.equal(ficheDe(l, A.outilId).version, 1);
    assert.deepEqual(db.lignes('SELECT fiche_id, texte FROM commentaires'), [{ fiche_id: A.outilId, texte: 'Très utile en terminal.' }],
      'une ligne séparée par commentaire, reliée à la fiche A');
  });

  it('changer l\'URL (et le nom) de A ne perd pas ses commentaires', async () => {
    const { env } = await envInitialise();
    const jeton = await acces.jeton();
    for (const texte of ['Premier', 'Second']) {
      assert.equal((await appel(env, 'POST', `/edition/fiches/${A.outilId}/commentaires`, { jeton, corps: { texte } })).status, 201);
    }
    const avant = (await lire(env)).donnees.commentaires[A.outilId];
    assert.equal((await modifier(env, A.outilId, { url: 'https://nouvelle-adresse.example/', nom: 'Nouveau nom' })).status, 200);
    const l = await lire(env);
    assert.equal(ficheDe(l, A.outilId).champs.url, 'https://nouvelle-adresse.example/');
    assert.deepEqual(l.donnees.commentaires[A.outilId], avant);
    assert.deepEqual(avant.map(c => c.texte), ['Premier', 'Second']);
  });

  it('le texte est conservé tel quel (y compris du HTML), sans adresse e-mail publique', async () => {
    const { db, env } = await envInitialise();
    const texte = '<img src=x onerror="alert(1)"> <b>gras</b>';
    await appel(env, 'POST', `/edition/fiches/${A.outilId}/commentaires`, { jeton: await acces.jeton(), corps: { texte } });
    await modifier(env, A.outilId, { nom: 'Aider 2' });
    const l = await lire(env);
    const c = l.donnees.commentaires[A.outilId][0];
    assert.equal(c.texte, texte);
    assert.equal(c.auteur, undefined);
    assert.equal(ficheDe(l, A.outilId).modifiePar, undefined);
    assert.equal(db.lignes('SELECT auteur_email FROM commentaires')[0].auteur_email, EDITEUR, 'l\'auteur reste enregistré en base');
    assert.equal(db.lireFiche(A.outilId).modifiePar, EDITEUR);
  });

  it('commentaire sur un outil sans fiche → 404', async () => {
    const { env } = await envInitialise();
    const r = await appel(env, 'POST', '/edition/fiches/o-00000000/commentaires', { jeton: await acces.jeton(), corps: { texte: 'x' } });
    assert.equal(r.status, 404);
  });
});

describe('envois invalides refusés sans rien écrire', () => {
  const invalides = {
    'URL javascript:': { url: 'javascript:alert(1)' },
    'URL ftp:': { url: 'ftp://exemple.org/' },
    'URL sans schéma': { url: 'exemple.org' },
    'URL avec identifiants': { url: 'https://moi:secret@exemple.org/' },
    'URL trop longue': { url: 'https://exemple.org/' + 'a'.repeat(500) },
    'nom vide': { nom: '   ' },
    'nom trop long': { nom: 'n'.repeat(81) },
    'description trop longue': { description: 'd'.repeat(301) },
    'type trop long': { type: 't'.repeat(31) },
    'catégorie inconnue': { categorie: 'inconnue' },
    'nom non textuel': { nom: 42 },
    'nom avec caractère de contrôle': { nom: 'Ai\u0000der' }
  };
  for (const [titre, changement] of Object.entries(invalides)) {
    it(titre, async () => {
      const { db, env } = await envInitialise();
      const n = db.ecritures;
      const r = await modifier(env, A.outilId, changement);
      assert.equal(r.status, 400);
      assert.equal(r.donnees.code, 'invalide');
      assert.ok(r.donnees.erreurs.length > 0);
      assert.equal(db.ecritures, n);
    });
  }

  it('types personnalisés mal formés', async () => {
    const { db, env } = await envInitialise();
    const base = ficheInitialeDe(A);
    db.ecrireFiche({ outilId: A.outilId, version: 1, champs: { ...base.champs, gratuit: true, note: 1, testeLe: '2026-01-01', langages: ['a'] }, types: { ...base.types, gratuit: 'booleen', note: 'nombre', testeLe: 'date', langages: 'liste' } });
    const n = db.ecritures;
    for (const changement of [{ gratuit: 'true' }, { note: '3' }, { note: Infinity }, { testeLe: '2026-02-30' }, { testeLe: '01/02/2026' }, { langages: [1] }, { langages: 'a' }, { langages: Array(51).fill('x') }]) {
      const r = await modifier(env, A.outilId, changement);
      assert.equal(r.status, 400, JSON.stringify(changement));
    }
    assert.equal(db.ecritures, n);
  });

  it('corps mal formés', async () => {
    const { db, env } = await envInitialise();
    const jeton = await acces.jeton();
    const n = db.ecritures;
    const chemin = `/edition/fiches/${A.outilId}`;
    assert.equal((await appel(env, 'PUT', chemin, { jeton, corps: '{pas du json' })).status, 400);
    assert.equal((await appel(env, 'PUT', chemin, { jeton, corps: '[]' })).status, 400);
    assert.equal((await appel(env, 'PUT', chemin, { jeton, corps: { champs: {}, types: {} } })).status, 400, 'version manquante');
    assert.equal((await appel(env, 'PUT', chemin, { jeton, corps: 'x', entetes: { 'content-type': 'text/plain' } })).status, 415);
    assert.equal((await appel(env, 'PUT', chemin, { jeton, corps: { version: 1, x: 'a'.repeat(40000) } })).status, 413);
    assert.equal((await appel(env, 'PUT', '/edition/fiches/..%2Fsecret', { jeton, corps: { version: 1 } })).status, 400);
    assert.equal((await appel(env, 'PUT', '/edition/fiches/o-00000000', { jeton, corps: { version: 1, ...ficheInitialeDe(A) } })).status, 404);
    for (const texte of ['', '   ', 'c'.repeat(1001), 12]) {
      const r = await appel(env, 'POST', `${chemin}/commentaires`, { jeton, corps: { texte } });
      assert.equal(r.status, 400, JSON.stringify(texte).slice(0, 20));
    }
    assert.equal(db.ecritures, n);
  });
});

describe('éditions concurrentes', () => {
  it('deux personnes partent de la même version : la seconde reçoit un conflit', async () => {
    const { db, env } = await envInitialise();
    const premier = await modifier(env, A.outilId, { nom: 'Version de Prof' }, { version: 1 });
    assert.equal(premier.status, 200);
    const second = await modifier(env, A.outilId, { nom: 'Version de l\'autre éditeur', description: 'Autre' }, {
      version: 1, jeton: await acces.jeton({ email: 'autre-editeur@ecole.example' })
    });
    assert.equal(second.status, 409);
    assert.equal(second.donnees.code, 'conflit');
    assert.equal(second.donnees.fiche.version, 2);
    assert.equal(second.donnees.fiche.champs.nom, 'Version de Prof');
    assert.equal(db.lireFiche(A.outilId).champs.nom, 'Version de Prof');
  });

  it('écriture concurrente entre la lecture et l\'écriture : conflit, pas d\'écrasement', async () => {
    const { db, env } = await envInitialise();
    const f = ficheDe(await lire(env), A.outilId);
    db.avantEcriture = async () => {
      db.ecrireFiche({ ...db.lireFiche(A.outilId), version: 2, champs: { ...f.champs, nom: 'Écrit pendant ce temps' } });
    };
    const r = await appel(env, 'PUT', `/edition/fiches/${A.outilId}`, {
      jeton: await acces.jeton(), corps: { version: 1, champs: { ...f.champs, nom: 'Mon nom' }, types: f.types }
    });
    assert.equal(r.status, 409);
    assert.equal(db.lireFiche(A.outilId).champs.nom, 'Écrit pendant ce temps');
  });
});

describe('lecture publique et routes', () => {
  it('CORS en lecture seule pour les origines déclarées', async () => {
    const { env } = await envInitialise();
    const ok = await appel(env, 'GET', '/api/fiches', { entetes: { Origin: 'https://gregfour94.github.io' } });
    assert.equal(ok.entetes.get('access-control-allow-origin'), 'https://gregfour94.github.io');
    assert.equal(ok.entetes.get('access-control-allow-credentials'), null);
    const ko = await appel(env, 'GET', '/api/fiches', { entetes: { Origin: 'https://site-pirate.example' } });
    assert.equal(ko.entetes.get('access-control-allow-origin'), null);
    const admin = await appel(env, 'GET', '/edition/session', { jeton: await acces.jeton(), entetes: { Origin: 'https://gregfour94.github.io' } });
    assert.equal(admin.entetes.get('access-control-allow-origin'), null, 'aucun CORS sur les routes de modification');
  });

  it('routes inconnues et mauvaises méthodes', async () => {
    const { env } = await envInitialise();
    const jeton = await acces.jeton();
    assert.equal((await appel(env, 'GET', '/api/inconnu')).status, 404);
    assert.equal((await appel(env, 'POST', '/api/fiches', { corps: {} })).status, 405);
    assert.equal((await appel(env, 'GET', `/edition/fiches/${A.outilId}`, { jeton })).status, 405);
    assert.equal((await appel(env, 'GET', '/edition/inconnu', { jeton })).status, 404);
  });

  it('les clés publiques Access sont mises en cache', () => {
    assert.ok(acces.appelsCles() >= 1);
    assert.ok(acces.appelsCles() < 10, `appels: ${acces.appelsCles()}`);
  });
});

describe('soumissions dans le bucket privé DATA', () => {
  const chemin = '/edition/soumissions';
  const contexte = () => {
    const fiches = new D1Memoire(), data = new R2Memoire();
    return { fiches, data, env: envProtege(fiches, { DATA: data }) };
  };

  it('message valide : un objet JSON écrit dans DATA, réponse « OK », FICHES non touché', async () => {
    const { fiches, data, env } = contexte();
    const r = await appel(env, 'POST', chemin, { jeton: await acces.jeton(), corps: { message: 'Bonjour,\nvoici mon retour.' } });
    assert.equal(r.status, 201);
    assert.equal(r.donnees.ok, true);
    const cles = [...data.objets.keys()];
    assert.equal(cles.length, 1);
    assert.match(cles[0], /^soumissions\/\d{15}-[0-9a-f-]{36}\.json$/);
    assert.deepEqual(data.lireJson(cles[0]), {
      soumissionId: r.donnees.soumissionId, message: 'Bonjour,\nvoici mon retour.', creeLe: r.donnees.creeLe, auteur: EDITEUR
    });
    assert.equal(data.typeContenu(cles[0]), 'application/json');
    assert.equal(fiches.ecritures, 0);
  });

  it('message invalide : refusé, rien n\'est écrit', async () => {
    const { data, env } = contexte();
    const jeton = await acces.jeton();
    for (const corps of [{}, { message: '' }, { message: '   ' }, { message: 'm'.repeat(1001) }, { message: 42 }, { message: 'a\u0000b' }]) {
      const r = await appel(env, 'POST', chemin, { jeton, corps });
      assert.equal(r.status, 400, JSON.stringify(corps).slice(0, 30));
    }
    assert.equal((await appel(env, 'POST', chemin, { jeton, corps: 'pas du json' })).status, 400);
    assert.equal(data.ecritures, 0);
  });

  it('accès non autorisé : refusé, rien n\'est écrit', async () => {
    const { data, env } = contexte();
    const corps = { message: 'Tentative' };
    assert.equal((await appel(env, 'POST', chemin, { corps })).status, 401);
    assert.equal((await appel(env, 'POST', chemin, { jeton: await acces.jeton({ email: AUTRE_PERSONNE }), corps })).status, 403);
    assert.equal((await appel(env, 'POST', chemin, { jeton: await acces.jeton(), corps, origine: 'https://site-pirate.example' })).status, 403);
    assert.equal((await appel(env, 'GET', chemin, { jeton: await acces.jeton() })).status, 405);
    assert.equal((await appel(envProtege(new D1Memoire(), { DATA: data, ACCESS_AUD: '' }), 'POST', chemin, { jeton: await acces.jeton(), corps })).status, 503);
    assert.equal(data.ecritures, 0);
  });

  it('pas de liaison DATA : 503, aucun « OK »', async () => {
    const r = await appel(envProtege(new D1Memoire()), 'POST', chemin, { jeton: await acces.jeton(), corps: { message: 'x' } });
    assert.equal(r.status, 503);
    assert.equal(r.donnees.code, 'stockage_absent');
  });

  it('écriture en échec : 500, jamais « OK »', async () => {
    const { data, env } = contexte();
    data.avantPut = async () => { throw new Error('R2 indisponible'); };
    const erreurConsole = console.error;
    console.error = () => {};
    try {
      const r = await appel(env, 'POST', chemin, { jeton: await acces.jeton(), corps: { message: 'Bonjour' } });
      assert.equal(r.status, 500);
      assert.notEqual(r.donnees.ok, true);
    } finally {
      console.error = erreurConsole;
    }
    assert.equal(data.objets.size, 0);
  });
});
