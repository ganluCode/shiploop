export const INTEGRATION_REVERIFICATION_MIGRATION_SQL = `
CREATE TABLE integration_reverification_attempts (
  project_id TEXT NOT NULL, attempt_id TEXT NOT NULL, operation_id TEXT NOT NULL, run_id TEXT NOT NULL,
  head TEXT NOT NULL CHECK(length(head) IN (40,64) AND head NOT GLOB '*[^0-9a-f]*'),
  tree TEXT NOT NULL CHECK(length(tree) IN (40,64) AND tree NOT GLOB '*[^0-9a-f]*'),
  input_digest TEXT NOT NULL CHECK(length(input_digest)=64 AND input_digest NOT GLOB '*[^0-9a-f]*'),
  policy_digest TEXT NOT NULL CHECK(length(policy_digest)=64 AND policy_digest NOT GLOB '*[^0-9a-f]*'),
  source_plan_revision INTEGER NOT NULL CHECK(source_plan_revision >= 1),
  owner_id TEXT NOT NULL, owner_version INTEGER NOT NULL CHECK(owner_version >= 1),
  started_at INTEGER NOT NULL CHECK(started_at >= 1),
  result TEXT CHECK(result IS NULL OR (json_valid(result) AND json_type(result)='object')),
  PRIMARY KEY(project_id,attempt_id),
  FOREIGN KEY(project_id,operation_id) REFERENCES integration_execution_claims(project_id,operation_id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX integration_reverification_one_active ON integration_reverification_attempts(project_id,operation_id) WHERE result IS NULL;
CREATE TRIGGER integration_reverification_identity BEFORE UPDATE ON integration_reverification_attempts
WHEN NEW.project_id IS NOT OLD.project_id OR NEW.attempt_id IS NOT OLD.attempt_id
  OR NEW.operation_id IS NOT OLD.operation_id OR NEW.run_id IS NOT OLD.run_id
  OR NEW.head IS NOT OLD.head OR NEW.tree IS NOT OLD.tree OR NEW.input_digest IS NOT OLD.input_digest
  OR NEW.policy_digest IS NOT OLD.policy_digest OR NEW.source_plan_revision IS NOT OLD.source_plan_revision
  OR NEW.owner_id IS NOT OLD.owner_id OR NEW.owner_version IS NOT OLD.owner_version OR NEW.started_at IS NOT OLD.started_at
  OR (OLD.result IS NOT NULL AND NEW.result IS NOT OLD.result)
BEGIN SELECT RAISE(ABORT,'integration reverification identity immutable'); END;
CREATE TRIGGER integration_reverification_retained BEFORE DELETE ON integration_reverification_attempts
BEGIN SELECT RAISE(ABORT,'integration reverification retained'); END;
`;
