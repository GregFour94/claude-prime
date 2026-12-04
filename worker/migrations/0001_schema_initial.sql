-- Migration 0001 : schéma de départ de la base D1 « claude-prime-db ».
-- Identique au premier schema.sql (déjà appliqué en ligne) ; IF NOT EXISTS le rend sans effet sur
-- une base qui a déjà ces tables.

-- Fiches outils
CREATE TABLE IF NOT EXISTS fiches (
  id           TEXT PRIMARY KEY,                   -- identifiant stable (outilId, ex. o-d9c99e37)
  slug         TEXT NOT NULL UNIQUE,               -- identifiant lisible pour les adresses
  titre        TEXT NOT NULL,
  description  TEXT NOT NULL,
  categorie    TEXT NOT NULL,
  auteur_email TEXT,                               -- dernier éditeur ; jamais affiché sur le site
  version      INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),  -- contrôle des modifications concurrentes
  updated_at   TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP           -- à remettre à jour à chaque UPDATE
);

-- Commentaires, reliés à leur fiche
CREATE TABLE IF NOT EXISTS commentaires (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  fiche_id     TEXT NOT NULL REFERENCES fiches(id) ON DELETE CASCADE,
  auteur_email TEXT,                               -- jamais affiché sur le site
  texte        TEXT NOT NULL,
  created_at   TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Index de performance
CREATE INDEX IF NOT EXISTS idx_fiches_categorie ON fiches (categorie);           -- filtre par catégorie
CREATE INDEX IF NOT EXISTS idx_commentaires_fiche_id ON commentaires (fiche_id); -- commentaires d'une fiche
