-- Schéma de la base D1 « claude-prime-db » (liaison DB dans wrangler.jsonc).
--
-- Appliquer le schéma, depuis le dossier worker/ :
--   npx wrangler d1 execute claude-prime-db --local  --file schema.sql   (base locale de test)
--   npx wrangler d1 execute claude-prime-db --remote --file schema.sql   (base en ligne)
-- Le fichier peut être rejoué sans risque : rien n'est recréé s'il existe déjà.
--
-- D1 applique les clés étrangères par défaut (comme PRAGMA foreign_keys = on en SQLite) :
-- supprimer une fiche supprime donc ses commentaires (ON DELETE CASCADE).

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
