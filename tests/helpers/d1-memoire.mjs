// Imitation de la liaison D1 pour les tests : vrai moteur SQLite (node:sqlite) en mémoire,
// construit avec les migrations de worker/migrations/ (comme la base en ligne), clés étrangères
// appliquées comme sur D1.
// Même forme d'appel que D1 : prepare(sql).bind(...valeurs).all() / first() / run(), et batch([...])
// (toutes les requêtes d'un batch réussissent ou aucune, comme sur D1).
// Chaque texte SQL reçu est gardé dans `requetes`, pour vérifier qu'aucune valeur venue de la
// requête HTTP n'y est recopiée (protection contre les injections).
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const DOSSIER = new URL('../../worker/migrations/', import.meta.url);
export const MIGRATIONS = readdirSync(DOSSIER).filter(f => f.endsWith('.sql')).sort()
  .map(f => readFileSync(new URL(f, DOSSIER), 'utf8'));

const ECRITURE = /^\s*(INSERT|UPDATE|DELETE|REPLACE)\b/i;
const CHAMPS_BASE = ['nom', 'url', 'description', 'categorie', 'type'];
const TYPES_BASE = { nom: 'texte', url: 'url', description: 'texteLong', categorie: 'categorie', type: 'texte' };

export class D1Memoire {
  constructor({ schema = null } = {}) {
    this.db = new DatabaseSync(':memory:');
    this.db.exec('PRAGMA foreign_keys = ON;');
    for (const sql of schema ? [schema] : MIGRATIONS) this.db.exec(sql);
    this.requetes = [];
    this.ecritures = 0;        // requêtes d'écriture reçues du Worker
    this.avantEcriture = null; // appelé (une fois) juste avant la prochaine écriture : simule une écriture concurrente
  }

  async #executer(sql, valeurs, mode, colonne) {
    if (ECRITURE.test(sql)) {
      if (this.avantEcriture) {
        const f = this.avantEcriture;
        this.avantEcriture = null;
        await f();
      }
      this.ecritures++;
    }
    const st = this.db.prepare(sql);
    if (mode === 'all') return { results: st.all(...valeurs), success: true, meta: {} };
    if (mode === 'first') {
      const ligne = st.get(...valeurs) ?? null;
      return ligne && colonne ? ligne[colonne] : ligne;
    }
    const r = st.run(...valeurs);
    return { success: true, results: [], meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
  }

  prepare(sql) {
    this.requetes.push(sql);
    const lier = (valeurs) => ({
      sql, valeurs,
      bind: (...v) => lier(v),
      all: () => this.#executer(sql, valeurs, 'all'),
      first: colonne => this.#executer(sql, valeurs, 'first', colonne),
      run: () => this.#executer(sql, valeurs, 'run')
    });
    return lier([]);
  }

  async batch(requetes) {
    this.db.exec('BEGIN');
    try {
      const resultats = [];
      for (const r of requetes) {
        resultats.push(/^\s*(SELECT|WITH)\b/i.test(r.sql) || /\bRETURNING\b/i.test(r.sql)
          ? await this.#executer(r.sql, r.valeurs, 'all')
          : await this.#executer(r.sql, r.valeurs, 'run'));
      }
      this.db.exec('COMMIT');
      return resultats;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  // --- Raccourcis pour les tests (accès direct, hors Worker, non comptés dans `ecritures`) ---

  executer(sql, ...valeurs) {
    return this.db.prepare(sql).run(...valeurs);
  }

  lignes(sql, ...valeurs) {
    return this.db.prepare(sql).all(...valeurs).map(l => ({ ...l }));
  }

  // Fiche au format de l'API ({ outilId, version, champs, types, … }) lue directement dans la table.
  lireFiche(id) {
    const l = this.db.prepare('SELECT * FROM fiches WHERE id = ?').get(id);
    if (!l) return null;
    return {
      outilId: l.id, version: l.version,
      champs: { nom: l.titre, url: l.url, description: l.description, categorie: l.categorie, type: l.type, ...JSON.parse(l.champs_perso) },
      types: { ...TYPES_BASE, ...JSON.parse(l.types_perso) },
      creeLe: l.created_at, modifieLe: l.updated_at, modifiePar: l.auteur_email
    };
  }

  // Écrit (ou remplace) une fiche donnée au format de l'API, directement dans la table.
  ecrireFiche(f) {
    const perso = Object.fromEntries(Object.entries(f.champs).filter(([k]) => !CHAMPS_BASE.includes(k)));
    const typesPerso = Object.fromEntries(Object.entries(f.types).filter(([k]) => !CHAMPS_BASE.includes(k)));
    const date = f.modifieLe || '2026-11-01T00:00:00.000Z';
    this.db.prepare(`INSERT INTO fiches (id, slug, titre, description, categorie, url, type, champs_perso, types_perso, version, auteur_email, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET titre = excluded.titre, description = excluded.description, categorie = excluded.categorie,
        url = excluded.url, type = excluded.type, champs_perso = excluded.champs_perso, types_perso = excluded.types_perso,
        version = excluded.version, auteur_email = excluded.auteur_email, updated_at = excluded.updated_at`)
      .run(f.outilId, f.slug || f.outilId, f.champs.nom, f.champs.description, f.champs.categorie, f.champs.url ?? '', f.champs.type ?? '',
        JSON.stringify(perso), JSON.stringify(typesPerso), f.version ?? 1, f.modifiePar ?? null, f.creeLe || date, date);
  }

  // Empreinte d'une ligne : change dès que la fiche est réécrite.
  empreinte(id) {
    return JSON.stringify(this.db.prepare('SELECT * FROM fiches WHERE id = ?').get(id) ?? null);
  }
}
