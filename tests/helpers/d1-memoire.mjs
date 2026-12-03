// Imitation de la liaison D1 pour les tests : vrai moteur SQLite (node:sqlite) en mémoire,
// schéma worker/schema.sql, clés étrangères appliquées comme sur D1.
// Même forme d'appel que D1 : prepare(sql).bind(...valeurs).all() / first() / run().
// Chaque texte SQL reçu est gardé dans `requetes`, pour vérifier qu'aucune valeur venue de la
// requête HTTP n'y est recopiée (protection contre les injections).
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = readFileSync(new URL('../../worker/schema.sql', import.meta.url), 'utf8');

export class D1Memoire {
  constructor() {
    this.db = new DatabaseSync(':memory:');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec(SCHEMA);
    this.requetes = [];
  }

  prepare(sql) {
    this.requetes.push(sql);
    const db = this.db;
    const lier = (valeurs) => ({
      bind: (...v) => lier(v),
      async all() {
        return { results: db.prepare(sql).all(...valeurs), success: true, meta: {} };
      },
      async first(colonne) {
        const ligne = db.prepare(sql).get(...valeurs) ?? null;
        return ligne && colonne ? ligne[colonne] : ligne;
      },
      async run() {
        const r = db.prepare(sql).run(...valeurs);
        return { success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
      }
    });
    return lier([]);
  }

  // Raccourcis pour les tests (accès direct, hors Worker).
  executer(sql, ...valeurs) {
    return this.db.prepare(sql).run(...valeurs);
  }

  lignes(sql, ...valeurs) {
    return this.db.prepare(sql).all(...valeurs);
  }
}
