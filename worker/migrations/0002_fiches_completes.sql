-- Migration 0002 : tout ce qu'il faut pour que la boîte à outils (outils.html) lise et écrive dans D1.
--
-- fiches : lien, type, champs personnalisés et date de création.
--   champs_perso : valeurs des champs ajoutés à la fiche, en JSON  (ex. {"gratuit": true})
--   types_perso  : type de chacun de ces champs, en JSON         (ex. {"gratuit": "booleen"})
ALTER TABLE fiches ADD COLUMN url          TEXT NOT NULL DEFAULT '';
ALTER TABLE fiches ADD COLUMN type         TEXT NOT NULL DEFAULT '';
ALTER TABLE fiches ADD COLUMN champs_perso TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(champs_perso));
ALTER TABLE fiches ADD COLUMN types_perso  TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(types_perso));
ALTER TABLE fiches ADD COLUMN created_at   TEXT;

-- commentaires : identifiant d'origine d'un commentaire importé depuis R2.
-- L'index unique empêche d'importer deux fois le même commentaire (NULL pour les nouveaux).
ALTER TABLE commentaires ADD COLUMN source_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_commentaires_source_id ON commentaires (source_id);

-- Liste des commentaires d'une fiche dans l'ordre d'écriture.
CREATE INDEX IF NOT EXISTS idx_commentaires_fiche_date ON commentaires (fiche_id, created_at, id);
