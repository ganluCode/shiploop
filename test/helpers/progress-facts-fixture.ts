import Database from 'better-sqlite3';

export function progressFactsDatabase(path = ':memory:'): Database.Database {
  const db = new Database(path);
  db.exec(`
    CREATE TABLE state_events(sequence INTEGER,id TEXT,project_id TEXT,event_type TEXT,aggregate_type TEXT,aggregate_id TEXT,
      run_id TEXT,attempt_id TEXT,execution_stage TEXT,payload TEXT,occurred_at INTEGER);
    CREATE TABLE projects(id TEXT,display_name TEXT); CREATE TABLE phases(id TEXT,project_id TEXT,title TEXT);
    CREATE TABLE features(id TEXT,project_id TEXT,phase_id TEXT,title TEXT);
    CREATE TABLE tasks(id TEXT,project_id TEXT,feature_id TEXT,title TEXT,kind TEXT,status TEXT);
    CREATE TABLE entity_display_codes(project_id TEXT,entity_kind TEXT,entity_id TEXT,code TEXT);
    CREATE TABLE runs(id TEXT,project_id TEXT,feature_id TEXT,status TEXT,reason TEXT,created_at INTEGER,batch_id TEXT);
    CREATE TABLE attempts(id TEXT,project_id TEXT,run_id TEXT,task_id TEXT,status TEXT,execution_stage TEXT,session_id TEXT,created_at INTEGER,feature_id TEXT);
    CREATE TABLE sessions(id TEXT,project_id TEXT,attempt_id TEXT,status TEXT,started_at INTEGER,recording_watermark INTEGER);
    CREATE TABLE session_messages(session_id TEXT,sequence INTEGER,kind TEXT,recorded_at INTEGER);
    CREATE TABLE workspace_leases(owner_id TEXT,state TEXT);
    INSERT INTO projects VALUES ('p','Project'); INSERT INTO phases VALUES ('ph','p','Phase');
    INSERT INTO features VALUES ('f','p','ph','Feature'); INSERT INTO tasks VALUES ('t','p','f','Task','coding','running');
    INSERT INTO entity_display_codes VALUES ('p','feature','f','P09-F02'),('p','task','t','P09-F02-T002');
    INSERT INTO runs VALUES ('old','p','f','succeeded',NULL,1000,'batch-old');
    INSERT INTO runs VALUES ('new','p','f','succeeded',NULL,2000,'batch-new');
    INSERT INTO attempts VALUES ('old-attempt','p','old','t','succeeded','runtime',NULL,1000,'f');
    INSERT INTO attempts VALUES ('new-attempt','p','new','t','succeeded','runtime',NULL,2000,'f');
  `);
  return db;
}
