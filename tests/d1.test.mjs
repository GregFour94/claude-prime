// Tests des routes SQL de la base D1 (liaison DB).
// Lancement : node --test tests/d1.test.mjs
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker/src/index.js';
import { readFileSync } from 'node:fs';
import { D1Memoire, MIGRATIONS } from './helpers/d1-memoire.mjs';
import { preparerAcces, envProtege, EDITEUR, AUTRE_PERSONNE } from './helpers/acces.mjs';

const ORIGINE = 'https://outils.test';
let acces;
before(async () => { acces = await preparerAcces(); });
after(() => acces.restaurer());

async function appel(env, methode, chemin, { jeton, corps, origine = ORIGINE, entetes = {} } = {}) {
  const headers = { ...entetes };
  if (jeton) headers['Cf-Access-Jwt-Assertion'] = jeton;
  if (origine && methode !== 'GET') headers.Origin = origine;
  if (corps !== undefined) headers['content-type'] = 'application/json';
  const rep = await worker.fetch(new Request(ORIGINE + chemin, {
    method: methode, headers, body: corps === undefined ? undefined : (typeof corps === 'string' ? corps : JSON.stringify(corps))
  }), env);
  const texte = await rep.text();
  let donnees = null;
  try { donnees = JSON.parse(texte); } catch (e) { /* non JSON */ }
  return { status: rep.status, donnees, entetes: rep.headers };
}

// 25 fiches : 15 « code », 10 « ui », dates toutes différentes (la fiche 25 est la plus récente).
function baseRemplie() {
  const db = new D1Memoire();
  for (let i = 1; i <= 25; i++) {
    const n = String(i).padStart(2, '0');
    db.executer(
      'INSERT INTO fiches (id, slug, titre, description, categorie, auteur_email, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      `o-${n}`, `outil-${n}`, `Outil ${n}`, `Description ${n}`, i <= 15 ? 'code' : 'ui', 'prof@ecole.example', `2026-12-${n} 10:00:00`
    );
  }
  return db;
}
const envD1 = (db, extra = {}) => envProtege(db, extra);

describe('GET /api/d1/fiches : lecture filtrée et paginée', () => {
  it('page 1 : 20 fiches, des plus récentes aux plus anciennes, JSON, sans e-mail', async () => {
    const r = await appel(envD1(baseRemplie()), 'GET', '/api/d1/fiches');
    assert.equal(r.status, 200);
    assert.match(r.entetes.get('content-type'), /^application\/json/);
    assert.equal(r.donnees.fiches.length, 20);
    assert.deepEqual(r.donnees.fiches.map(f => f.id).slice(0, 3), ['o-25', 'o-24', 'o-23']);
    assert.equal(r.donnees.fiches.at(-1).id, 'o-06');
    assert.deepEqual(Object.keys(r.donnees.fiches[0]).sort(), ['categorie', 'description', 'id', 'slug', 'titre', 'updated_at', 'version']);
    assert.deepEqual({ page: r.donnees.page, parPage: r.donnees.parPage, categorie: r.donnees.categorie }, { page: 1, parPage: 20, categorie: null });
  });

  it('page 2 : les 5 suivantes ; page au-delà : liste vide', async () => {
    const env = envD1(baseRemplie());
    const p2 = await appel(env, 'GET', '/api/d1/fiches?page=2');
    assert.deepEqual(p2.donnees.fiches.map(f => f.id), ['o-05', 'o-04', 'o-03', 'o-02', 'o-01']);
    const p9 = await appel(env, 'GET', '/api/d1/fiches?page=9');
    assert.equal(p9.status, 200);
    assert.deepEqual(p9.donnees.fiches, []);
  });

  it('filtre par catégorie, avec pagination', async () => {
    const env = envD1(baseRemplie());
    const ui = await appel(env, 'GET', '/api/d1/fiches?categorie=ui');
    assert.equal(ui.donnees.fiches.length, 10);
    assert.ok(ui.donnees.fiches.every(f => f.categorie === 'ui'));
    assert.equal(ui.donnees.fiches[0].id, 'o-25');
    const code = await appel(env, 'GET', '/api/d1/fiches?categorie=code&page=1');
    assert.equal(code.donnees.fiches.length, 15);
    assert.deepEqual([code.donnees.fiches[0].id, code.donnees.fiches.at(-1).id], ['o-15', 'o-01']);
    const vide = await appel(env, 'GET', '/api/d1/fiches?categorie=learning');
    assert.deepEqual(vide.donnees.fiches, []);
  });

  it('paramètres invalides : 400, sans requête SQL', async () => {
    const db = baseRemplie();
    const env = envD1(db);
    for (const q of ['categorie=inconnue', "categorie=code'%20OR%20'1'%3D'1", 'categorie=', 'page=0', 'page=-1', 'page=abc', 'page=1.5', 'page=1%3BDROP%20TABLE%20fiches', 'page=99999']) {
      const r = await appel(env, 'GET', `/api/d1/fiches?${q}`);
      assert.equal(r.status, 400, q);
      assert.equal(r.donnees.code, 'invalide', q);
    }
    assert.deepEqual(db.requetes, []);
    assert.equal(db.lignes('SELECT COUNT(*) AS n FROM fiches')[0].n, 25);
  });

  it('les valeurs de la requête ne sont jamais recopiées dans le texte SQL', async () => {
    const db = baseRemplie();
    await appel(envD1(db), 'GET', '/api/d1/fiches?categorie=ui&page=2');
    assert.equal(db.requetes.length, 1);
    assert.match(db.requetes[0], /WHERE categorie = \?1 ORDER BY updated_at DESC, id LIMIT 20 OFFSET \?2$/);
    assert.ok(!db.requetes[0].includes("'ui'") && !/OFFSET \d/.test(db.requetes[0]));
  });

  it('liaison DB absente : 503 ; mauvaise méthode : 405 ; CORS des lectures publiques', async () => {
    assert.equal((await appel(envProtege(undefined), 'GET', '/api/d1/fiches')).status, 503);
    assert.equal((await appel(envD1(baseRemplie()), 'POST', '/api/d1/fiches', { corps: {} })).status, 405);
    const r = await appel(envD1(baseRemplie()), 'GET', '/api/d1/fiches', { entetes: { Origin: 'https://gregfour94.github.io' } });
    assert.equal(r.entetes.get('access-control-allow-origin'), 'https://gregfour94.github.io');
  });
});

describe('POST /edition/commentaires : commentaire dans D1', () => {
  const nb = db => db.lignes('SELECT COUNT(*) AS n FROM commentaires')[0].n;

  it('commentaire valide : 201, e-mail tiré du jeton et noté en base, absent de la réponse', async () => {
    const db = baseRemplie();
    const r = await appel(envD1(db), 'POST', '/edition/commentaires', {
      jeton: await acces.jeton(), corps: { ficheId: 'o-03', texte: 'Très utile.' }
    });
    assert.equal(r.status, 201);
    assert.match(r.entetes.get('content-type'), /^application\/json/);
    assert.deepEqual(Object.keys(r.donnees.commentaire).sort(), ['creeLe', 'ficheId', 'id', 'texte']);
    assert.equal(r.donnees.commentaire.ficheId, 'o-03');
    assert.match(r.donnees.commentaire.creeLe, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, 'date ISO');
    const lignes = db.lignes('SELECT fiche_id, auteur_email, texte FROM commentaires');
    assert.deepEqual(lignes.map(l => ({ ...l })), [{ fiche_id: 'o-03', auteur_email: EDITEUR, texte: 'Très utile.' }]);
  });

  it('un e-mail fourni dans le corps est ignoré : seul le jeton compte', async () => {
    const db = baseRemplie();
    await appel(envD1(db), 'POST', '/edition/commentaires', {
      jeton: await acces.jeton(), corps: { ficheId: 'o-03', texte: 'x', auteur_email: 'usurpateur@pirate.example', email: 'usurpateur@pirate.example' }
    });
    assert.equal(db.lignes('SELECT auteur_email FROM commentaires')[0].auteur_email, EDITEUR);
  });

  it('champs obligatoires manquants ou invalides : 400, rien n\'est écrit', async () => {
    const db = baseRemplie();
    const env = envD1(db);
    const jeton = await acces.jeton();
    const cas = [
      [{}, ['ficheId', 'texte']],
      [{ texte: 'sans fiche' }, ['ficheId']],
      [{ ficheId: 'o-03' }, ['texte']],
      [{ ficheId: 'o-03', texte: '   ' }, ['texte']],
      [{ ficheId: 'o-03', texte: 'c'.repeat(1001) }, ['texte']],
      [{ ficheId: 42, texte: 'x' }, ['ficheId']],
      [{ ficheId: "o-03' OR '1'='1", texte: 'x' }, ['ficheId']]
    ];
    for (const [corps, champs] of cas) {
      const r = await appel(env, 'POST', '/edition/commentaires', { jeton, corps });
      assert.equal(r.status, 400, JSON.stringify(corps).slice(0, 40));
      assert.deepEqual(r.donnees.erreurs.map(e => e.champ), champs);
    }
    assert.equal((await appel(env, 'POST', '/edition/commentaires', { jeton, corps: '{pas du json' })).status, 400);
    assert.equal(nb(db), 0);
  });

  it('fiche inconnue : 404 (clé étrangère), rien n\'est écrit', async () => {
    const db = baseRemplie();
    const r = await appel(envD1(db), 'POST', '/edition/commentaires', { jeton: await acces.jeton(), corps: { ficheId: 'o-99', texte: 'x' } });
    assert.equal(r.status, 404);
    assert.equal(nb(db), 0);
  });

  it('tentative d\'injection dans le texte : enregistrée telle quelle, tables intactes', async () => {
    const db = baseRemplie();
    const piege = "x'); DROP TABLE fiches; --";
    const r = await appel(envD1(db), 'POST', '/edition/commentaires', { jeton: await acces.jeton(), corps: { ficheId: 'o-03', texte: piege } });
    assert.equal(r.status, 201);
    assert.equal(db.lignes('SELECT texte FROM commentaires')[0].texte, piege);
    assert.equal(db.lignes('SELECT COUNT(*) AS n FROM fiches')[0].n, 25);
    assert.ok(db.requetes.every(sql => !sql.includes(piege) && !sql.includes(EDITEUR)));
  });

  it('accès refusé : sans jeton 401, compte non autorisé 403, autre site 403 ; rien n\'est écrit', async () => {
    const db = baseRemplie();
    const env = envD1(db);
    const corps = { ficheId: 'o-03', texte: 'x' };
    assert.equal((await appel(env, 'POST', '/edition/commentaires', { corps })).status, 401);
    assert.equal((await appel(env, 'POST', '/edition/commentaires', { jeton: await acces.jeton({ aud: 'autre' }), corps })).status, 401);
    assert.equal((await appel(env, 'POST', '/edition/commentaires', { jeton: await acces.jeton({ email: AUTRE_PERSONNE }), corps })).status, 403);
    assert.equal((await appel(env, 'POST', '/edition/commentaires', { jeton: await acces.jeton(), corps, origine: 'https://pirate.example' })).status, 403);
    assert.equal((await appel(envD1(db, { ACCESS_AUD: '' }), 'POST', '/edition/commentaires', { jeton: await acces.jeton(), corps })).status, 503);
    assert.equal(nb(db), 0);
    assert.deepEqual(db.requetes, []);
  });

  it('liaison DB absente : 503 ; mauvaise méthode : 405', async () => {
    assert.equal((await appel(envProtege(undefined), 'POST', '/edition/commentaires', { jeton: await acces.jeton(), corps: { ficheId: 'o-03', texte: 'x' } })).status, 503);
    assert.equal((await appel(envD1(baseRemplie()), 'GET', '/edition/commentaires', { jeton: await acces.jeton() })).status, 405);
  });
});

describe('schéma : migrations et schema.sql', () => {
  const structure = db => Object.fromEntries(['fiches', 'commentaires'].map(table => [table, {
    colonnes: db.lignes(`PRAGMA table_info(${table})`),
    index: db.lignes(`PRAGMA index_list(${table})`).map(i => ({ ...i, colonnes: db.lignes(`PRAGMA index_info(${i.name})`).map(c => c.name) }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    clesEtrangeres: db.lignes(`PRAGMA foreign_key_list(${table})`)
  }]));

  it('les migrations donnent exactement les tables décrites dans worker/schema.sql', () => {
    const schema = readFileSync(new URL('../worker/schema.sql', import.meta.url), 'utf8');
    assert.deepEqual(structure(new D1Memoire()), structure(new D1Memoire({ schema })));
  });

  it('la migration 0002 s\'applique sur une base déjà remplie (comme la base en ligne)', () => {
    const db = new D1Memoire({ schema: MIGRATIONS[0] });
    db.executer("INSERT INTO fiches (id, slug, titre, description, categorie) VALUES ('o-01', 'outil-01', 'Outil', 'Desc', 'code')");
    db.executer("INSERT INTO commentaires (fiche_id, texte) VALUES ('o-01', 'Bonjour')");
    for (const m of MIGRATIONS.slice(1)) db.db.exec(m);
    assert.deepEqual(db.lignes('SELECT titre, url, type, champs_perso, types_perso, created_at FROM fiches'),
      [{ titre: 'Outil', url: '', type: '', champs_perso: '{}', types_perso: '{}', created_at: null }]);
    assert.deepEqual(db.lignes('SELECT texte, source_id FROM commentaires'), [{ texte: 'Bonjour', source_id: null }]);
    assert.throws(() => db.executer("UPDATE fiches SET champs_perso = 'pas du json'"), /CHECK constraint failed/);
  });
});
