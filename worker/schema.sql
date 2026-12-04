-- Schéma complet de la base D1 « claude-prime-db » (liaison DB dans wrangler.jsonc), pour référence.
--
-- La base est construite par les migrations du dossier worker/migrations/, appliquées dans l'ordre
-- et une seule fois chacune (Wrangler note celles déjà faites dans la table d1_migrations) :
--   npx wrangler d1 migrations apply claude-prime-db --local    (base locale de test)
--   npx wrangler d1 migrations apply claude-prime-db --remote   (base en ligne ; fait par le workflow)
-- Un test vérifie que ce fichier et les migrations donnent exactement les mêmes tables.
--
-- D1 applique les clés étrangères par défaut (comme PRAGMA foreign_keys = on en SQLite) :
-- supprimer une fiche supprime donc ses commentaires (ON DELETE CASCADE).
-- Les dates écrites par le Worker sont au format ISO 8601 (2026-12-04T10:00:00.000Z).

-- Fiches outils (une par outil de outils.html)
CREATE TABLE IF NOT EXISTS fiches (
  id           TEXT PRIMARY KEY,                   -- identifiant stable (outilId, ex. o-d9c99e37)
  slug         TEXT NOT NULL UNIQUE,               -- identifiant lisible, tiré du nom à la création
  titre        TEXT NOT NULL,                      -- champ « nom » de la fiche
  description  TEXT NOT NULL,
  categorie    TEXT NOT NULL,
  auteur_email TEXT,                               -- dernier éditeur ; jamais affiché sur le site
  version      INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),  -- contrôle des modifications concurrentes
  updated_at   TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,          -- remis à jour à chaque modification
  url          TEXT NOT NULL DEFAULT '',           -- lien de l'outil (vide si aucun)
  type         TEXT NOT NULL DEFAULT '',           -- ex. « CLI », « Extension »
  champs_perso TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(champs_perso)), -- champs ajoutés (JSON)
  types_perso  TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(types_perso)),  -- leurs types (JSON)
  created_at   TEXT
);

-- Commentaires, reliés à leur fiche
CREATE TABLE IF NOT EXISTS commentaires (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  fiche_id     TEXT NOT NULL REFERENCES fiches(id) ON DELETE CASCADE,
  auteur_email TEXT,                               -- jamais affiché sur le site
  texte        TEXT NOT NULL,
  created_at   TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  source_id    TEXT                                -- identifiant R2 d'un commentaire importé
);

-- Index
CREATE INDEX IF NOT EXISTS idx_fiches_categorie ON fiches (categorie);                    -- filtre par catégorie
CREATE INDEX IF NOT EXISTS idx_commentaires_fiche_id ON commentaires (fiche_id);          -- commentaires d'une fiche
CREATE UNIQUE INDEX IF NOT EXISTS idx_commentaires_source_id ON commentaires (source_id); -- import R2 une seule fois
CREATE INDEX IF NOT EXISTS idx_commentaires_fiche_date ON commentaires (fiche_id, created_at, id);
