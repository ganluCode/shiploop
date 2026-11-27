/** Keep every authorization; stopped failures may be retried under a new command. */
export const INTEGRATION_REPAIR_RETRY_MIGRATION_SQL = `
DROP INDEX integration_repair_authorizations_operation_unique;
CREATE INDEX integration_repair_authorizations_operation_index ON integration_repair_authorizations(project_id,operation_id);
`;
