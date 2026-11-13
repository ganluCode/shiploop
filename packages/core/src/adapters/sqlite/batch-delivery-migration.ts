/** Batch candidates outlive coding Runs; process evidence must not claim a successor Run slot. */
export const BATCH_DELIVERY_MIGRATION_SQL = `
CREATE TABLE batch_delivery_processes (
  project_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  launch_id TEXT NOT NULL,
  process_identity TEXT NOT NULL,
  stopped INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(project_id,operation_id,launch_id),
  FOREIGN KEY(project_id,operation_id) REFERENCES git_operations(project_id,id) ON DELETE RESTRICT,
  CONSTRAINT batch_delivery_processes_identity_json_check CHECK(json_valid(process_identity) AND json_type(process_identity)='object'),
  CONSTRAINT batch_delivery_processes_stopped_check CHECK(stopped IN (0,1))
);
CREATE TRIGGER batch_delivery_processes_bound BEFORE INSERT ON batch_delivery_processes
WHEN NOT EXISTS(SELECT 1 FROM git_operations g JOIN phase_delivery_candidates c
  ON c.project_id=g.project_id AND c.id=json_extract(g.budget_snapshot,'$.batchCandidateId')
  WHERE g.project_id=NEW.project_id AND g.id=NEW.operation_id AND g.operation_type='integration')
BEGIN SELECT RAISE(ABORT,'batch delivery process must bind candidate'); END;
CREATE TRIGGER batch_delivery_processes_identity BEFORE UPDATE ON batch_delivery_processes
WHEN OLD.project_id<>NEW.project_id OR OLD.operation_id<>NEW.operation_id OR OLD.launch_id<>NEW.launch_id
  OR OLD.process_identity<>NEW.process_identity OR OLD.created_at<>NEW.created_at OR NEW.stopped<OLD.stopped
BEGIN SELECT RAISE(ABORT,'batch delivery process identity immutable'); END;
CREATE TRIGGER batch_delivery_processes_retained BEFORE DELETE ON batch_delivery_processes
WHEN NOT EXISTS (
  SELECT 1 FROM project_delete_operations o JOIN maintenance_occupancy m ON m.operation_id=o.id
  WHERE o.target_project_id=OLD.project_id AND o.status='purging' AND m.state='held' AND m.operation='project_delete'
    AND m.owner_id=o.owner_id AND m.fence=o.fence
)
BEGIN SELECT RAISE(ABORT,'batch delivery process evidence retained'); END;
CREATE TABLE batch_delivery_repair_authorizations (
  project_id TEXT NOT NULL,
  authorization_id TEXT NOT NULL,
  candidate_id TEXT NOT NULL,
  command_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  material TEXT NOT NULL,
  result TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(project_id,authorization_id),
  FOREIGN KEY(project_id,candidate_id) REFERENCES phase_delivery_candidates(project_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(project_id,operation_id) REFERENCES git_operations(project_id,id) ON DELETE RESTRICT,
  CONSTRAINT batch_delivery_repair_authorizations_material_check CHECK(json_valid(material) AND json_type(material)='object'),
  CONSTRAINT batch_delivery_repair_authorizations_result_check CHECK(json_valid(result) AND json_type(result)='object')
);
CREATE UNIQUE INDEX batch_repair_candidate_unique ON batch_delivery_repair_authorizations(project_id,candidate_id);
CREATE UNIQUE INDEX batch_repair_command_unique ON batch_delivery_repair_authorizations(project_id,command_id);
CREATE TRIGGER batch_delivery_repair_authorizations_bound BEFORE INSERT ON batch_delivery_repair_authorizations
WHEN NOT EXISTS(SELECT 1 FROM phase_delivery_candidates c JOIN git_operations g
  ON g.project_id=c.project_id AND json_extract(g.budget_snapshot,'$.batchCandidateId')=c.id
  WHERE c.project_id=NEW.project_id AND c.id=NEW.candidate_id AND c.status='blocked'
    AND g.id=NEW.operation_id AND g.status='failed'
    AND json_extract(NEW.result,'$.authorizationId')=NEW.authorization_id
    AND json_extract(NEW.result,'$.projectId')=NEW.project_id
    AND json_extract(NEW.result,'$.candidateId')=NEW.candidate_id
    AND json_extract(NEW.result,'$.candidateRevision')=c.revision)
BEGIN SELECT RAISE(ABORT,'batch repair requires current conflict candidate'); END;
CREATE TRIGGER batch_delivery_repair_authorizations_immutable BEFORE UPDATE ON batch_delivery_repair_authorizations
BEGIN SELECT RAISE(ABORT,'batch repair authorization immutable'); END;
CREATE TRIGGER batch_delivery_repair_authorizations_retained BEFORE DELETE ON batch_delivery_repair_authorizations
WHEN NOT EXISTS (
  SELECT 1 FROM project_delete_operations o JOIN maintenance_occupancy m ON m.operation_id=o.id
  WHERE o.target_project_id=OLD.project_id AND o.status='purging' AND m.state='held' AND m.operation='project_delete'
    AND m.owner_id=o.owner_id AND m.fence=o.fence
)
BEGIN SELECT RAISE(ABORT,'batch repair authorization retained'); END;
CREATE TABLE batch_repair_events (
  id TEXT NOT NULL UNIQUE,
  project_id TEXT NOT NULL,
  authorization_id TEXT NOT NULL,
  event_key TEXT NOT NULL,
  payload TEXT NOT NULL CONSTRAINT batch_repair_events_payload_check CHECK(json_valid(payload) AND json_type(payload)='object'),
  created_at INTEGER NOT NULL,
  PRIMARY KEY(project_id,authorization_id,event_key),
  FOREIGN KEY(project_id,authorization_id) REFERENCES batch_delivery_repair_authorizations(project_id,authorization_id) ON DELETE RESTRICT
);
CREATE TRIGGER batch_repair_events_immutable BEFORE UPDATE ON batch_repair_events
BEGIN SELECT RAISE(ABORT,'batch repair event immutable'); END;
CREATE TRIGGER batch_repair_events_retained BEFORE DELETE ON batch_repair_events
WHEN NOT EXISTS (
  SELECT 1 FROM project_delete_operations o JOIN maintenance_occupancy m ON m.operation_id=o.id
  WHERE o.target_project_id=OLD.project_id AND o.status='purging' AND m.state='held' AND m.operation='project_delete'
    AND m.owner_id=o.owner_id AND m.fence=o.fence
)
BEGIN SELECT RAISE(ABORT,'batch repair evidence retained'); END;
`;
