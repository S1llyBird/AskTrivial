import { mkdir, readFile, writeFile, rename, open, unlink, access } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { runCase } from './runner.mjs';
import { sha256 } from './case.mjs';
import { errorDetails } from './errors.mjs';
import { aggregateRecords, metricRecord, renderMetrics } from './metrics.mjs';

const readJson=async path=>JSON.parse(await readFile(path,'utf8'));
async function exists(path){try{await access(path);return true;}catch(e){if(e.code==='ENOENT')return false;throw e;}}
async function save(path,value){
  await writeFile(path+'.tmp',JSON.stringify(value,null,2)+'\n',{mode:0o600});await rename(path+'.tmp',path);
}

/** Same bytes/hash as the old whole-batch JSON, without one enormous string. */
export function batchFingerprint(tasks, provenance) {
  const hash = createHash('sha256');
  hash.update('{"tasks":[');
  tasks.forEach((task, index) => {
    if (index) hash.update(',');
    hash.update(JSON.stringify(task));
  });
  hash.update(']');
  const serializedProvenance = JSON.stringify(provenance);
  if (serializedProvenance !== undefined) hash.update(',"provenance":' + serializedProvenance);
  hash.update('}');
  return hash.digest('hex');
}

export function aggregate(tasks, reports) {
  return aggregateRecords(tasks.map(t => ({ id: t.id, source: t.origin,
    ...metricRecord(t.prepared, reports[t.id]) })));
}
export const renderBatchSummary = renderMetrics;

/** Read-only, fixed planned set from state.json, including unfinished cases. */
export async function readSavedBatchRecords({batchDir,runsDir}){
  const state=await readJson(join(batchDir,'state.json'));
  if (!Array.isArray(state.cases) || !state.cases.length || new Set(state.cases.map(r => r.id)).size !== state.cases.length) throw new Error('Invalid planned batch');
  const runIds = state.cases.map(r => r.run_id).filter(Boolean);
  if (new Set(runIds).size !== runIds.length || runIds.some(id => !/^[A-Za-z0-9_-]+$/.test(id))) throw new Error('Invalid or reused run id');
  const records = [];
  for (const row of state.cases) {
    if (!['user', 'agent', 'tool'].includes(row.origin)) throw new Error('Invalid source role');
    let prepared, report, caseHash;
    if (row.run_id) {
      const run = join(runsDir, row.run_id);
      if (await exists(join(run, 'report.json'))) {
        report = await readJson(join(run, 'report.json'));
        const caseBytes = await readFile(join(run, 'case.json'));
        caseHash = sha256(caseBytes);
        prepared = JSON.parse(caseBytes);
        if (prepared.experiment?.case_id && prepared.experiment.case_id !== row.id) throw new Error('Run/case identity mismatch');
        if (prepared.target?.answer_source && prepared.target.answer_source !== row.origin) throw new Error('Run/source mismatch');
      }
    }
    // Release each long history immediately; offline metrics need only scalars.
    records.push({ id: row.id, source: row.origin, case_sha256: caseHash,
      cell: prepared?.experiment?.opq?.cell ?? prepared?.experiment?.cell,
      ...metricRecord(prepared, report) });
  }
  return { state, records };
}

export async function readSavedBatchSummary(options) {
  const { state, records } = await readSavedBatchRecords(options);
  return { ...aggregateRecords(records), batch_state: state.status, cases: state.cases };
}

async function acquireLock(path){
  let handle;
  try{handle=await open(path,'wx',0o600);}catch(e){
    if(e.code!=='EEXIST')throw e;
    const previous=await readJson(path);
    if(!Number.isSafeInteger(previous.pid)||previous.pid<=0)throw new Error('Invalid batch lock; check lock.json.');
    try{process.kill(previous.pid,0);throw new Error('A process is already running this batch; do not start another.');}
    catch(err){if(err.code!=='ESRCH')throw err;}
    await unlink(path);handle=await open(path,'wx',0o600);
  }
  await handle.writeFile(JSON.stringify({pid:process.pid,at:new Date().toISOString()}));await handle.close();
}

export async function executeBatch({tasks,batchDir,runsDir,complete,compactHistory,provenance,concurrency=1,log=console.log}){
  if(!tasks.length||new Set(tasks.map(t=>t.id)).size!==tasks.length)throw new Error('Batch tasks must be nonempty and have unique ids.');
  if(!Number.isSafeInteger(concurrency)||concurrency<1||concurrency>32)throw new Error('concurrency must be an integer between 1 and 32.');
  await mkdir(batchDir,{recursive:true});await mkdir(runsDir,{recursive:true});
  const lock=join(batchDir,'lock.json');await acquireLock(lock);
  try{
    const fingerprint=batchFingerprint(tasks,provenance);
    const statePath=join(batchDir,'state.json');
    let state;
    if(await exists(statePath)){
      state=await readJson(statePath);
      if(state.fingerprint!==fingerprint)throw new Error('Batch data, configuration or dependencies have changed; use a new batch directory.');
    }else{
      state={fingerprint,created_at:new Date().toISOString(),status:'pending',cases:tasks.map(t=>({id:t.id,origin:t.origin,status:'pending',run_id:null}))};
      await save(statePath,state);
    }
    const reports={};
    for(const row of state.cases){
      if(row.run_id&&await exists(join(runsDir,row.run_id,'report.json'))){
        reports[row.id]=await readJson(join(runsDir,row.run_id,'report.json'));
      }
    }
    // Scheduling controls may change on resume; they do not alter case inputs
    // or the legacy fingerprint. All shared state/summary writes are serialized.
    state.concurrency=concurrency;
    async function summarize(){
      const summary={...aggregate(tasks,reports),batch_state:state.status,concurrency,updated_at:new Date().toISOString(),
        cases:state.cases.map(r=>({id:r.id,origin:r.origin,status:r.status,run_id:r.run_id,
          report:r.run_id?join(runsDir,r.run_id,'report.json'):null}))};
      await save(join(batchDir,'summary.json'),summary);
      await writeFile(join(batchDir,'summary.md'),renderBatchSummary(summary),{mode:0o600});
      return summary;
    }
    let writes=Promise.resolve();
    function persist(){
      const operation=writes.then(async()=>{await save(statePath,state);return summarize();});
      writes=operation.catch(()=>{});
      return operation;
    }
    const rows=new Map(state.cases.map(row=>[row.id,row]));
    const pending=[];
    for(const [index,task]of tasks.entries()){
      const row=rows.get(task.id);
      if(reports[row.id]){row.status=reports[row.id].status;delete row.error;log(`[${index+1}/${tasks.length}] ${row.id}: Results already exist; skipping model requests`);}
      else pending.push({index,task,row});
    }
    state.status=pending.length?'running':state.status;
    await persist();
    let next=0,firstError=null;
    async function worker(){
      while(!firstError&&next<pending.length){
        // Claim synchronously before any await: each case has exactly one owner.
        const {index,task,row}=pending[next++];
        try{
          if(!row.run_id)row.run_id=`${new Date().toISOString().replace(/[^0-9TZ]/g,'')}-${task.id}-${randomBytes(3).toString('hex')}`;
          row.status='running';delete row.error;await persist();
          const runDir=join(runsDir,row.run_id);
          const resume=await exists(join(runDir,'manifest.json'));
          log(`[${index+1}/${tasks.length}] ${row.id}: ${resume?'Resuming':'Starting'}; ${runDir}`);
          reports[row.id]=await runCase({prepared:task.prepared,config:task.config,runDir,resume,complete,compactHistory,provenance});
          row.status=reports[row.id].status;await persist();
          const resultFor = type => reports[row.id].results?.find(result => result.type === type);
          const valueFor = type => {
            const result = resultFor(type);
            if (typeof reports[row.id].primary_metrics?.[`${type}_accuracy`] === 'number') {
              return reports[row.id].primary_metrics[`${type}_accuracy`];
            }
            return typeof result?.compact?.correct === 'boolean' ? Number(result.compact.correct) : 'Incomplete';
          };
          log(`${row.id}: Recall=${valueFor('recall')}, Use=${valueFor('use')}`);
        }catch(error){
          // Stop dispatching new cases; allow the other active cases to finish
          // and persist before releasing the batch lock or returning the error.
          if(!firstError){firstError=error;log(`${row.id}: Error: stopping new cases and waiting for active cases to save their results.`);}
          row.status='failed';row.error=errorDetails(error);state.status='stopped_on_error';
          await persist();
        }
      }
    }
    const workers=await Promise.allSettled(Array.from({length:Math.min(concurrency,pending.length)},()=>worker()));
    await writes;
    if(firstError)throw firstError;
    const failedWorker=workers.find(result=>result.status==='rejected');
    if(failedWorker)throw failedWorker.reason;
    state.status=Object.values(reports).some(r=>r.status==='needs_manual_scoring')?'partial_or_incomplete':'completed';
    return await persist();
  }finally{await unlink(lock);}
}
