/** Offline, opt-in GC for unreferenced process-only workspace evidence. */
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, closeSync,
  readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync, rmdirSync, statfsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const DAY = 86400000;
const MAX_BODY = 16 * 1024 * 1024;
const sha = value => createHash('sha256').update(value).digest('hex');
const quote = value => '"' + value.replaceAll('"', '""') + '"';

export function processOnly(body) {
  if (!body || Object.keys(body).sort().join(',') !== 'processIdentity,schemaVersion' || body.schemaVersion !== 1) return false;
  const p = body.processIdentity;
  return p && Object.keys(p).sort().join(',') === 'launchId,pid,processGroupId,startTime'
    && ID.test(p.launchId) && Number.isSafeInteger(p.pid) && p.pid > 0
    && Number.isSafeInteger(p.processGroupId) && p.processGroupId > 0
    && (typeof p.startTime === 'string' || Number.isFinite(p.startTime));
}

function managed(root, path) {
  if (path !== root && !path.startsWith(root + '/')) throw new Error('path_escape');
  let current = root;
  for (const part of path.slice(root.length + 1).split('/')) {
    current = join(current, part);
    if (lstatSync(current).isSymbolicLink()) throw new Error('symlink_rejected');
  }
  return path;
}
function contentPath(root, row) {
  if (!ID.test(row.id) || !ID.test(row.project_id)) throw new Error('invalid_artifact_identity');
  return join(root, 'projects', row.project_id, 'artifacts', row.id, 'content');
}
function readBody(root, row) {
  const path = managed(root, contentPath(root, row));
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== row.size_bytes || stat.size > MAX_BODY) throw new Error('body_identity_unknown');
    const body = readFileSync(fd);
    if (sha(body) !== row.content_hash || fstatSync(fd).mtimeMs !== stat.mtimeMs) throw new Error('body_digest_changed');
    return { body, stat };
  } finally { closeSync(fd); }
}
function assertIdle(db) {
  for (const [table, statuses] of [
    ['runs', ['succeeded','failed','cancelled']],
    ['attempts', ['succeeded','failed','cancelled','interrupted']],
    ['sessions', ['ended','stopped']],
  ]) {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)
      && db.prepare(`SELECT 1 FROM ${table} WHERE status NOT IN (${statuses.map(()=>'?').join(',')}) LIMIT 1`).get(...statuses)) throw new Error(`active_${table}`);
  }
}

/** Caller must hold the Host writer lock for the entire operation. */
export async function collectProcessEvidence({ root, operationId, apply = false, compact = false, now = Date.now(), livePids = new Set(), liveGroups = new Set(), report = console.log }) {
  if (realpathSync(root) !== root || !ID.test(operationId)) throw new Error('unsafe_operation');
  const work = join(root, 'maintenance', 'process-evidence-gc', operationId);
  for(const path of [join(root,'maintenance'),join(root,'maintenance','process-evidence-gc'),work]) {
    if(existsSync(path))managed(root,path);
    else mkdirSync(path,{mode:0o700});
  }
  managed(root, work);
  const planPath = join(work, 'plan.sqlite');
  if (existsSync(planPath)) managed(root, planPath);
  const plan = new Database(planPath);
  const db = new Database(managed(root,join(root, 'core.sqlite')), { readonly: !apply, fileMustExist: true });
  db.pragma('foreign_keys=ON');
  db.pragma('busy_timeout=1000');
  if (apply) db.pragma('synchronous=FULL');
  plan.pragma('journal_mode=WAL');
  plan.pragma('synchronous=FULL');
  plan.exec(`CREATE TABLE IF NOT EXISTS candidates(id TEXT PRIMARY KEY,project_id TEXT,revision INTEGER,
    digest TEXT,bytes INTEGER,launch_id TEXT,dev INTEGER,ino INTEGER,mtime REAL,state TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS refs(id TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS metadata(key TEXT PRIMARY KEY,value TEXT);`);
  const emit = value => report(JSON.stringify({ operationId, ...value }));
  const summary = { examined: 0, candidates: 0, retained: 0, deleted: 0, bytesDeleted: 0, unknown: 0 };
  const maintenanceIndexes=[];
  let attachmentGuard;
  try {
    assertIdle(db);
    if(apply){
      const guard=db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='recording_attachment_delete_guard'").get();
      if(guard){
        const old=plan.prepare("SELECT value FROM metadata WHERE key='attachment_guard'").get();
        const original=old?.value??guard.sql;
        const optimized=original.replace("WHERE json_extract(a.value, '$.artifactId') = OLD.id",
          "WHERE m.attachment_refs <> '[]' AND json_extract(a.value, '$.artifactId') = OLD.id");
        if(optimized===original||![original,optimized].includes(guard.sql))throw new Error('attachment_guard_unrecognized');
        plan.prepare("INSERT INTO metadata VALUES('attachment_guard',?) ON CONFLICT(key) DO NOTHING").run(original);
        attachmentGuard=original;
        db.transaction(()=>{
          db.exec("CREATE INDEX IF NOT EXISTS maintenance_gc_nonempty_attachments ON session_messages(id) WHERE attachment_refs <> '[]'");
          db.exec('DROP TRIGGER recording_attachment_delete_guard');db.exec(optimized);
        })();
      }
      for(const {name} of db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()){
        const groups=new Map();
        for(const fk of db.prepare(`PRAGMA foreign_key_list(${quote(name)})`).all())if(fk.table==='artifacts'){
          const list=groups.get(fk.id)??[];list.push(fk);groups.set(fk.id,list);
        }
        for(const group of groups.values()){
          const cols=group.sort((a,b)=>a.seq-b.seq).map(x=>x.from);
          const covered=db.prepare(`PRAGMA index_list(${quote(name)})`).all().filter(x=>!x.partial)
            .some(index=>{const fields=db.prepare(`PRAGMA index_info(${quote(index.name)})`).all().map(x=>x.name);
              return cols.every((c,i)=>fields[i]===c);});
          const index='maintenance_gc_'+sha(JSON.stringify([name,cols])).slice(0,20);
          if(!covered){
            db.exec(`CREATE INDEX ${quote(index)} ON ${quote(name)}(${cols.map(quote).join(',')})`);
            maintenanceIndexes.push(index);emit({stage:'reference_index',table:name});
          }else if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name=?").get(index))maintenanceIndexes.push(index);
        }
      }
    }
    // Repair interrupted quarantine before redoing the reference proof.
    for (const row of plan.prepare("SELECT * FROM candidates WHERE state='staged'").all()) {
      const staged = join(work, row.id + '.content');
      const source = contentPath(root, row);
      const live = db.prepare('SELECT * FROM artifacts WHERE id=?').get(row.id);
      if (live && existsSync(staged)) {
        if (live.revision !== row.revision || live.content_hash !== row.digest || existsSync(source)) throw new Error('quarantine_conflict');
        managed(root, staged); managed(root, join(root,'projects',row.project_id,'artifacts',row.id));
        renameSync(staged, source);
      } else if (!live && existsSync(staged)) { managed(root, staged); unlinkSync(staged); }
      else if (live && !existsSync(source)) throw new Error('quarantine_missing');
      plan.prepare('UPDATE candidates SET state=? WHERE id=?').run(live?'pending':'deleted', row.id);
    }
    plan.exec("DELETE FROM candidates WHERE state!='deleted'; DELETE FROM refs;");
    const add = plan.prepare('INSERT INTO refs(id) VALUES (?) ON CONFLICT DO NOTHING');
    const tokens = value => {
      if (typeof value === 'string') {
        for (const token of value.match(UUID) ?? []) add.run(token.toLowerCase());
        const t = value.trim();
        if (t.startsWith('{') || t.startsWith('[') || t.startsWith('"')) {
          let parsed; try { parsed = JSON.parse(value); } catch { return; }
          if (parsed !== value) tokens(parsed);
        }
      } else if (Array.isArray(value)) for (const item of value) tokens(item);
      else if (value && typeof value === 'object') for (const [key,item] of Object.entries(value)) { tokens(key); tokens(item); }
    };
    const put = plan.prepare(`INSERT INTO candidates VALUES (?,?,?,?,?,?,?,?,?,'pending')`);
    let buffered = [],bufferedBytes=0;
    const flush = plan.transaction(rows => {
      for (const {row,body,stat,leaf} of rows) {
        if (leaf) put.run(row.id,row.project_id,row.revision,row.content_hash,row.size_bytes,
          leaf.launchId,stat.dev,stat.ino,stat.mtimeMs);
        else tokens(body.toString('utf8'));
      }
    });
    for (const row of db.prepare('SELECT * FROM artifacts ORDER BY id').iterate()) {
      if (row.status !== 'ready') {
        // A never-published failure has no readable body and cannot be a body reference source.
        if (row.status === 'failed' && row.content_hash === null && row.size_bytes === null
          && !existsSync(contentPath(root,row))) continue;
        summary.unknown++; continue;
      }
      try {
        const {body,stat} = readBody(root,row);
        let parsed; try { parsed=JSON.parse(body.toString('utf8')); } catch { /* Non-JSON bodies still receive conservative token scanning. */ }
        const leaf = row.kind === 'workspace_evidence' && row.updated_at <= now-DAY
          && /^evidence\/[0-9a-f-]{36}\.json$/i.test(row.storage_locator)
          && processOnly(parsed) && row.storage_locator === `evidence/${parsed.processIdentity.launchId}.json`
          && !livePids.has(parsed.processIdentity.pid) && !liveGroups.has(parsed.processIdentity.processGroupId)
          ? parsed.processIdentity : undefined;
        buffered.push({row,body,stat,leaf});bufferedBytes+=body.length;
        if (buffered.length>=500||bufferedBytes>=8*1024*1024) { flush(buffered); buffered=[];bufferedBytes=0; }
      } catch (error) { summary.unknown++; emit({stage:'unreadable_artifact',artifactId:row.id,reason:error.code??error.message}); }
      if (++summary.examined % 10000 === 0) { emit({stage:'artifact_scan',...summary}); await new Promise(r=>setImmediate(r)); }
    }
    if (buffered.length) flush(buffered);
    // All stored text, including JSON and operation identities, is conservatively searched.
    for (const table of db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()) {
      if (['artifacts','retention_operations','retention_operation_items'].includes(table.name)) continue;
      let count=0,rows=[];
      const scanRows=plan.transaction(values=>{for(const row of values)for(const value of Object.values(row))tokens(value);});
      for (const row of db.prepare(`SELECT * FROM ${quote(table.name)}`).iterate()) {
        rows.push(row); if(rows.length>=500){scanRows(rows);rows=[];}
        if(++count%10000===0) await new Promise(r=>setImmediate(r));
      }
      if(rows.length)scanRows(rows);
      emit({stage:'reference_table',table:table.name,rows:count});
    }
    plan.exec(`UPDATE candidates SET state='retained' WHERE state='pending' AND
      (EXISTS(SELECT 1 FROM refs WHERE refs.id=candidates.id) OR EXISTS(SELECT 1 FROM refs WHERE refs.id=candidates.launch_id));`);
    summary.candidates=plan.prepare("SELECT count(*) AS n FROM candidates WHERE state='pending'").get().n;
    summary.retained=plan.prepare("SELECT count(*) AS n FROM candidates WHERE state='retained'").get().n;
    const previous=plan.prepare("SELECT count(*) AS n,coalesce(sum(bytes),0) AS bytes FROM candidates WHERE state='deleted'").get();
    summary.deleted=previous.n;summary.bytesDeleted=previous.bytes;
    emit({stage:'preview',...summary});
    writeFileSync(join(work,'summary.json'),JSON.stringify(summary,null,2),{mode:0o600});
    if(summary.unknown)throw new Error(`reference_proof_incomplete:${summary.unknown}`);
    if(!apply)return summary;
    const deletion=db.transaction(rows=>{
      const remove=db.prepare('DELETE FROM artifacts WHERE id=? AND project_id=? AND revision=? AND content_hash=?');
      for(const row of rows)if(remove.run(row.id,row.project_id,row.revision,row.digest).changes!==1)throw new Error('artifact_cas_conflict');
    });
    let cursor='';
    for(;;){
      const batch=plan.prepare("SELECT * FROM candidates WHERE state='pending' AND id>? ORDER BY id LIMIT 500").all(cursor);
      if(!batch.length)break;
      assertIdle(db);
      try{
        for(const row of batch){
          const live=db.prepare('SELECT * FROM artifacts WHERE id=?').get(row.id);
          if(!live||live.revision!==row.revision||live.content_hash!==row.digest)throw new Error('artifact_cas_conflict');
          const {stat}=readBody(root,live);
          if(stat.dev!==row.dev||stat.ino!==row.ino||stat.mtimeMs!==row.mtime)throw new Error('artifact_file_changed');
        }
        plan.transaction(rows=>{const stage=plan.prepare("UPDATE candidates SET state='staged' WHERE id=?");for(const row of rows)stage.run(row.id);})(batch);
        for(const row of batch){
          renameSync(contentPath(root,row),join(work,row.id+'.content'));
        }
        deletion(batch);
      }catch(error){
        for(const row of batch){const path=join(work,row.id+'.content');if(existsSync(path)){managed(root,path);renameSync(path,contentPath(root,row));}}
        plan.prepare("UPDATE candidates SET state='pending' WHERE state='staged'").run();
        throw error;
      }
      // Metadata is committed first. Crash leftovers are settled by the recovery loop.
      for(const row of batch){
        unlinkSync(join(work,row.id+'.content'));
        try { rmdirSync(join(root,'projects',row.project_id,'artifacts',row.id)); }
        catch(error){ if(!['ENOTEMPTY','EEXIST'].includes(error.code))throw error; }
        summary.deleted++;summary.bytesDeleted+=row.bytes;
      }
      plan.transaction(rows=>{for(const row of rows)plan.prepare("UPDATE candidates SET state='deleted' WHERE id=?").run(row.id);})(batch);
      cursor=batch.at(-1).id;
      emit({stage:'deleting',...summary});
      await new Promise(r=>setImmediate(r));
    }
    if(db.pragma('foreign_key_check').length)throw new Error('foreign_key_check_failed');
    if(db.pragma('integrity_check',{simple:true})!=='ok')throw new Error('integrity_check_failed');
    if(attachmentGuard){db.transaction(()=>{db.exec('DROP TRIGGER recording_attachment_delete_guard');db.exec(attachmentGuard);
      db.exec('DROP INDEX maintenance_gc_nonempty_attachments');})();attachmentGuard=undefined;}
    for(const index of maintenanceIndexes)db.exec(`DROP INDEX ${quote(index)}`);
    maintenanceIndexes.length=0;
    if(compact){
      const disk=statfsSync(root),required=db.pragma('page_count',{simple:true})*db.pragma('page_size',{simple:true})*2;
      if(disk.bavail*disk.bsize<required)throw new Error('compact_space_insufficient');
      emit({stage:'compacting'});db.exec('VACUUM');
      if(db.pragma('integrity_check',{simple:true})!=='ok')throw new Error('compact_integrity_failed');
    }
    writeFileSync(join(work,'summary.json'),JSON.stringify(summary,null,2),{mode:0o600});
    emit({stage:'completed',...summary});
    return summary;
  } finally {try{
    if(attachmentGuard)db.transaction(()=>{db.exec('DROP TRIGGER recording_attachment_delete_guard');db.exec(attachmentGuard);
      db.exec('DROP INDEX IF EXISTS maintenance_gc_nonempty_attachments');})();
    for(const index of maintenanceIndexes)db.exec(`DROP INDEX IF EXISTS ${quote(index)}`);
  }finally{db.close();plan.close();} }
}

async function main(){
  const args=process.argv.slice(2),rootIndex=args.indexOf('--data-root'),operationIndex=args.indexOf('--operation-id');
  if(rootIndex<0||!args[rootIndex+1]||operationIndex<0||!ID.test(args[operationIndex+1]??''))throw new Error('usage: --data-root PATH --operation-id UUID [--apply]');
  const root=realpathSync(resolve(args[rootIndex+1]));
  const {acquireWriterLock}=await import('../packages/host/dist/locking/writer-lock.js');
  const lock=await acquireWriterLock({canonicalRoot:root,timeoutMs:0});
  try{
    const livePids=new Set(),liveGroups=new Set();
    for(const line of execFileSync('/bin/ps',['-axo','pid=,pgid='],{encoding:'utf8'}).trim().split('\n')){
      const [pid,pgid]=line.trim().split(/\s+/).map(Number);if(!pid||!pgid)throw new Error('process_census_invalid');livePids.add(pid);liveGroups.add(pgid);
    }
    await collectProcessEvidence({root,operationId:args[operationIndex+1],apply:args.includes('--apply'),compact:args.includes('--compact'),livePids,liveGroups});
  }finally{lock.releaseAfterWritesClosed();}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){main().catch(error=>{console.error(error.message);process.exitCode=1;});}
