// WU-034: shared, side-effect-free correction journal schema.
export const CATALOGUE_DESCRIPTION_REVISION_DDL = `
CREATE TABLE IF NOT EXISTS CatalogueDescriptionRevisionBatches (
  batch_id TEXT PRIMARY KEY NOT NULL CHECK (length(batch_id) = 36 AND batch_id NOT GLOB '*[^0-9a-f-]*'),
  contract TEXT NOT NULL CHECK (contract = 'mgpl-description-correction/2'),
  action TEXT NOT NULL CHECK (action IN ('apply', 'rollback')),
  rolls_back_batch_id TEXT REFERENCES CatalogueDescriptionRevisionBatches(batch_id),
  reason TEXT CHECK (reason IS NULL OR (length(reason) BETWEEN 1 AND 200 AND instr(reason, char(10)) = 0 AND instr(reason, char(13)) = 0)),
  plan_sha256 TEXT NOT NULL CHECK (length(plan_sha256) = 64 AND plan_sha256 NOT GLOB '*[^0-9a-f]*'),
  corrections_sha256 TEXT NOT NULL CHECK (length(corrections_sha256) = 64 AND corrections_sha256 NOT GLOB '*[^0-9a-f]*'),
  before_images_sha256 TEXT NOT NULL CHECK (length(before_images_sha256) = 64 AND before_images_sha256 NOT GLOB '*[^0-9a-f]*'),
  guards_sha256 TEXT NOT NULL CHECK (length(guards_sha256) = 64 AND guards_sha256 NOT GLOB '*[^0-9a-f]*'),
  approval_sha256 TEXT NOT NULL CHECK (length(approval_sha256) = 64 AND approval_sha256 NOT GLOB '*[^0-9a-f]*'),
  pilot_approval_sha256 TEXT NOT NULL CHECK (length(pilot_approval_sha256) = 64 AND pilot_approval_sha256 NOT GLOB '*[^0-9a-f]*'),
  approval_export_sha256 TEXT NOT NULL CHECK (length(approval_export_sha256) = 64 AND approval_export_sha256 NOT GLOB '*[^0-9a-f]*'),
  correction_accepted_by TEXT NOT NULL CHECK (length(trim(correction_accepted_by)) BETWEEN 1 AND 80 AND instr(correction_accepted_by, char(10)) = 0),
  factual_certification TEXT NOT NULL CHECK (factual_certification = 'none'),
  target_count INTEGER NOT NULL CHECK (typeof(target_count) = 'integer' AND target_count >= 1),
  guard_count INTEGER NOT NULL CHECK (typeof(guard_count) = 'integer' AND guard_count >= 0),
  pre_scope_sha256 TEXT NOT NULL CHECK (length(pre_scope_sha256) = 64 AND pre_scope_sha256 NOT GLOB '*[^0-9a-f]*'),
  scope_excl_sha256 TEXT NOT NULL CHECK (length(scope_excl_sha256) = 64 AND scope_excl_sha256 NOT GLOB '*[^0-9a-f]*'),
  backup_name TEXT NOT NULL CHECK (length(backup_name) BETWEEN 1 AND 255 AND backup_name GLOB '*.pre-[0-9]*Z.sqlite' AND instr(backup_name, '/') = 0 AND instr(backup_name, '\\') = 0),
  backup_sha256 TEXT NOT NULL CHECK (length(backup_sha256) = 64 AND backup_sha256 NOT GLOB '*[^0-9a-f]*'),
  backup_integrity TEXT NOT NULL CHECK (backup_integrity = 'ok'),
  embeddings_table_present INTEGER NOT NULL CHECK (embeddings_table_present IN (0, 1)),
  embedding_rows INTEGER NOT NULL CHECK (typeof(embedding_rows) = 'integer' AND embedding_rows >= 0),
  applied_at TEXT NOT NULL CHECK (length(applied_at) = 24 AND applied_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'),
  UNIQUE (plan_sha256, action),
  CHECK ((action = 'rollback') = (rolls_back_batch_id IS NOT NULL)),
  CHECK ((action = 'rollback') = (reason IS NOT NULL)),
  CHECK (embeddings_table_present = 1 OR embedding_rows = 0)
);

CREATE TABLE IF NOT EXISTS CatalogueDescriptionRevisions (
  batch_id TEXT NOT NULL REFERENCES CatalogueDescriptionRevisionBatches(batch_id),
  seq INTEGER NOT NULL CHECK (typeof(seq) = 'integer' AND seq >= 1),
  qid TEXT NOT NULL CHECK (qid GLOB 'Q[1-9]*' AND qid NOT GLOB 'Q*[^0-9]*'),
  kind TEXT NOT NULL CHECK (kind = 'description'),
  old_row TEXT NOT NULL CHECK (json_valid(old_row) AND json_type(old_row) = 'object'),
  old_row_sha256 TEXT NOT NULL CHECK (length(old_row_sha256) = 64 AND old_row_sha256 NOT GLOB '*[^0-9a-f]*'),
  old_text_sha256 TEXT NOT NULL CHECK (length(old_text_sha256) = 64 AND old_text_sha256 NOT GLOB '*[^0-9a-f]*'),
  new_value TEXT NOT NULL CHECK (json_valid(new_value) AND json_type(new_value) = 'object'),
  new_text_sha256 TEXT NOT NULL CHECK (length(new_text_sha256) = 64 AND new_text_sha256 NOT GLOB '*[^0-9a-f]*'),
  new_row_sha256 TEXT NOT NULL CHECK (length(new_row_sha256) = 64 AND new_row_sha256 NOT GLOB '*[^0-9a-f]*'),
  approval_ref TEXT CHECK (approval_ref IS NULL OR (length(approval_ref) BETWEEN 1 AND 120 AND instr(approval_ref, char(10)) = 0)),
  approval_sha256 TEXT CHECK (approval_sha256 IS NULL OR (length(approval_sha256) = 64 AND approval_sha256 NOT GLOB '*[^0-9a-f]*')),
  PRIMARY KEY (batch_id, qid),
  UNIQUE (batch_id, seq),
  CHECK ((approval_ref IS NULL) = (approval_sha256 IS NULL)),
  CHECK (old_text_sha256 <> new_text_sha256),
  CHECK (old_row_sha256 <> new_row_sha256)
);

CREATE INDEX IF NOT EXISTS idx_catalogue_description_revisions_qid ON CatalogueDescriptionRevisions(qid);

CREATE TRIGGER IF NOT EXISTS catalogue_description_revision_batches_no_update
  BEFORE UPDATE ON CatalogueDescriptionRevisionBatches
  BEGIN SELECT RAISE(ABORT, 'CatalogueDescriptionRevisionBatches is append-only'); END;
CREATE TRIGGER IF NOT EXISTS catalogue_description_revision_batches_no_delete
  BEFORE DELETE ON CatalogueDescriptionRevisionBatches
  BEGIN SELECT RAISE(ABORT, 'CatalogueDescriptionRevisionBatches is append-only'); END;
CREATE TRIGGER IF NOT EXISTS catalogue_description_revisions_no_update
  BEFORE UPDATE ON CatalogueDescriptionRevisions
  BEGIN SELECT RAISE(ABORT, 'CatalogueDescriptionRevisions is append-only'); END;
CREATE TRIGGER IF NOT EXISTS catalogue_description_revisions_no_delete
  BEFORE DELETE ON CatalogueDescriptionRevisions
  BEGIN SELECT RAISE(ABORT, 'CatalogueDescriptionRevisions is append-only'); END;
`;
