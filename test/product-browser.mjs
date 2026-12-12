import * as sdk from '../dist/index.js';

function eq(actual, expected, label) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw Error(label + ': ' + JSON.stringify(actual));
}
function gate() {
  let release;
  const ready = new Promise(resolve => { release = resolve; });
  return { wait:ready, release };
}
const input = job => ({
  projectId:'product-browser',exportId:job,
  profile:{renderer:'control-v1',encoder:'fixture-v1',width:640,height:360,fps:{numerator:30,denominator:1},
    sampleRate:48000,channels:2,container:'mp4',videoCodec:'avc',audioCodec:'aac',bitrate:1000000,audioBitrate:192000},
  segments:[{id:'a',startFrame:0,endFrameExclusive:30,dependencyKey:'a1'},
            {id:'b',startFrame:30,endFrameExclusive:60,dependencyKey:'b1'}],
});
const base = {
  async renderSegment(s) { return new Blob([s.id]); },
  async validateSegment(s, blob) { return await blob.text() === s.id; },
};
function run(job, config={}) {
  const events=[];
  const options = {
    ...base,
    signal: config.signal,
    onCheckpoint(p) { events.push(p.source + ':'+p.segment.id); },
    openAssembler() {
      events.push('open');
      const parts=[];
      return {
        async acceptSegment(segment, bytes) { events.push('feed:'+segment.id); parts.push(bytes); },
        async finish() {
          events.push('finish');
          if (config.throwFinalize) throw Error('injected mux failure');
          return new Blob(parts);
        },
        async discard() {
          events.push('discard');
          if (config.throwDiscard) throw Error('injected cleanup failure');
        },
      };
    },
    async verifyOutput(artifact, stats) {
      events.push('verify');
      eq(stats.renderedFrames + stats.reusedFrames,60,'all work accounted for');
      await config.whileVerifying?.();
      return await artifact.text()==='ab' && !config.rejectVerification;
    },
  };
  return {events, promise:sdk.exportVideo(config.plan ?? input(job), options)};
}
async function editCheckpoint(job,id,action) {
  const scope=new TextEncoder().encode(JSON.stringify(['product-browser',job]));
  const digest=await crypto.subtle.digest('SHA-256',scope);
  const namespace=Array.from(new Uint8Array(digest),n=>n.toString(16).padStart(2,'0')).join('');
  const db=await new Promise((yes,no)=>{
    const req=indexedDB.open('rve-checkpoints-v1',1);
    req.onsuccess=()=>yes(req.result);req.onerror=()=>no(req.error);
  });
  const key=namespace+':'+id;
  const tx=async (mode,fn)=>new Promise((yes,no)=>{
    const t=db.transaction('segments',mode,{durability:'strict'});
    const req=fn(t.objectStore('segments'));
    t.oncomplete=()=>yes(req.result);t.onabort=()=>no(t.error);
  });
  try {
    const entry=await tx('readonly',store=>store.get(key));
    if (!entry?.object) throw Error('Missing expected committed metadata');
    if (action==='old-format') {
      await tx('readwrite',store=>store.put({...entry,schema:0},key));
    } else {
      // Existing repair cases exercise a legacy record with no recovery copy.
      if (action!=='primary-only') {
        const {recovery,...legacy}=entry;
        await tx('readwrite',store=>store.put(legacy,key));
      }
      const root=await navigator.storage.getDirectory();
      const library=await root.getDirectoryHandle('rve-checkpoints-v1');
      const dir=await library.getDirectoryHandle(namespace);
      if (action==='missing'||action==='primary-only') await dir.removeEntry(entry.object);
      else {
        const handle=await dir.getFileHandle(entry.object);
        const writer=await handle.createWritable();
        await writer.write(new Blob(['x']));
        await writer.close();
      }
    }
  } finally {db.close();}
}

export function beginCrossTabHolder() {
  const reached=gate(), release=gate();
  const instance=run('cross-tab',{async whileVerifying(){reached.release();await release.wait;}});
  window.holderReached=reached.wait;
  window.holderRelease=release.release;
  window.holderResult=instance.promise.then(value=>value.kind);
}

export async function crossTabRival() {
  const rival=run('cross-tab');
  return {result:await rival.promise,events:rival.events};
}

export async function verify() {
  if (typeof sdk.exportVideo !== 'function') throw Error('Product finalization entry point missing');
  const completed=run('normal');
  const good=await completed.promise;
  eq([good.kind,good.renderedFrames,good.reusedFrames,await good.artifact.text()],
     ['completed',60,0,'ab'],'cold final artifact');
  eq(completed.events,['rendered:a','open','feed:a','rendered:b','feed:b','finish','verify'],'stable callback order');

  const reached=gate(), unblock=gate();
  const finalizing=run('shared',{async whileVerifying(){reached.release();await unblock.wait;}});
  await Promise.race([reached.wait,finalizing.promise.then(value=>{throw Error('Finalization did not wait '+value.kind);})]);
  try {
    const rival=run('shared');
    eq(await rival.promise,{kind:'busy'},'finalizer locks same scope');
    eq(rival.events,[],'busy does not initialize an assembler');
    eq(await sdk.maintainCheckpoints(input('shared'),'clear'),{kind:'busy'},'cleanup locked during final verification');
    eq((await run('independent').promise).kind,'completed','other scopes are independent');
  } finally {unblock.release();}
  eq((await finalizing.promise).kind,'completed','artifact released after verifier');

  const rejected=run('reject',{rejectVerification:true});
  const bad=await rejected.promise;
  eq([bad.kind,bad.stage,'artifact' in bad,rejected.events.at(-1)],['failed','verify',false,'discard'],'false success rejected');
  const retried=await run('reject').promise;
  eq([retried.kind,retried.renderedFrames,retried.reusedFrames],['completed',0,60],'failed verify retains valid work');

  const cleanup=run('throw',{throwFinalize:true,throwDiscard:true});
  const failure=await cleanup.promise;
  eq([failure.kind,failure.stage,failure.error.message,failure.cleanupError.message],
     ['failed','finalize','injected mux failure','injected cleanup failure'],'preserve primary and cleanup faults');

  const abort=new AbortController();
  const cancelled=run('cancel',{signal:abort.signal,whileVerifying(){abort.abort();}});
  const stopped=await cancelled.promise;
  eq([stopped.kind,'artifact' in stopped,cancelled.events.at(-1)],['cancelled',false,'discard'],'cancelled verify cannot publish');
  const again=await run('cancel').promise;
  eq([again.kind,again.renderedFrames,again.reusedFrames],['completed',0,60],'cancelled media can retry');

  // An asynchronous validator may decline a hit because the user cancelled.
  const cancelJob = 'cancel-during-cache-validation';
  eq((await run(cancelJob).promise).kind, 'completed', 'seed cancellation test');
  const validationAbort = new AbortController();
  const validationCancelled = await sdk.runCheckpointedExport(input(cancelJob), {
    signal: validationAbort.signal,
    async validateSegment() {
      await Promise.resolve();
      validationAbort.abort();
      return false;
    },
    async renderSegment() { throw Error('Cancelled attempt must not render'); },
    async consumeSegment() { throw Error('Cancelled attempt must not consume'); },
  });
  eq(validationCancelled.kind, 'cancelled', 'validator cancellation reported');
  eq((await sdk.inspectCheckpoints(input(cancelJob))).matchingFrames, 60, 'cancelled recheck keeps both checkpoints');
  eq((await run(cancelJob).promise).reusedFrames, 60, 'retry reuses both checkpoints');

  const recoveredJob='journal-recovery';
  eq((await run(recoveredJob).promise).kind,'completed','seed recovery copies');
  await editCheckpoint(recoveredJob,'a','primary-only');
  await editCheckpoint(recoveredJob,'b','primary-only');
  eq((await sdk.inspectCheckpoints(input(recoveredJob))).matchingFrames,60,'inspect both recovery copies');
  const recovered=await run(recoveredJob).promise;
  eq([recovered.kind,recovered.renderedFrames,recovered.reusedFrames,await recovered.artifact.text()],
    ['completed',0,60,'ab'],'recover both missing primary files');
  for (const condition of ['corrupt','missing','old-format']) {
    const job='repair-'+condition;
    eq((await run(job).promise).kind,'completed','seed repair control');
    await editCheckpoint(job,'a',condition);
    const rerun=run(job), outcome=await rerun.promise;
    eq([outcome.kind,outcome.renderedFrames,outcome.reusedFrames,await outcome.artifact.text()],
      ['completed',30,30,'ab'],condition+' rerenders only invalid chunk');
    eq(rerun.events.slice(0,4),['rendered:a','open','feed:a','reused:b'],condition+' timeline order');
  }

  if (typeof sdk.discardOutdatedCheckpoints === 'function') {
    const job='prune-edited', unchanged='prune-unrelated';
    eq((await run(job).promise).kind,'completed','seed edited job');
    eq((await run(unchanged).promise).kind,'completed','seed unrelated job');
    const plan=input(job);
    plan.segments[0].dependencyKey='a-edited';
    const exhausted=FileSystemFileHandle.prototype.createWritable;
    FileSystemFileHandle.prototype.createWritable=function(...args) {
      if(this.name.endsWith('.chunk')) throw new DOMException('Injected chunk quota failure','QuotaExceededError');
      return exhausted.apply(this,args);
    };
    try { eq(await run(job,{plan}).promise,{kind:'storage-full'},'edited checkpoint can hit quota'); }
    finally {FileSystemFileHandle.prototype.createWritable=exhausted;}
    eq(await sdk.discardOutdatedCheckpoints(plan),{kind:'cleaned',removedEntries:1,removedFiles:1},
       'prune reclaims obsolete generation only');
    const edited=await run(job,{plan}).promise;
    eq([edited.kind,edited.renderedFrames,edited.reusedFrames],['completed',30,30],'edited retry preserves valid segment');
    const other=await run(unchanged).promise;
    eq([other.kind,other.reusedFrames],['completed',60],'prune does not touch unrelated job');
  }

  const invalidVerdict = 'no-explicit-validator-verdict';
  eq((await run(invalidVerdict).promise).kind, 'completed', 'seed saved work');
  let renderedAfterInvalidVerdict = 0;
  let badVerdict;
  try {
    await sdk.runCheckpointedExport(input(invalidVerdict), {
      async validateSegment() { return undefined; },
      async renderSegment(s) { renderedAfterInvalidVerdict++; return base.renderSegment(s); },
      async consumeSegment() { throw Error('Invalid verdict must not consume bytes'); },
    });
  } catch (error) { badVerdict = error; }
  const retryInvalidVerdict = await run(invalidVerdict).promise;
  eq([badVerdict?.name, renderedAfterInvalidVerdict, retryInvalidVerdict.reusedFrames],
    ['TypeError', 0, 60], 'missing validator verdict preserves committed checkpoints');

  const nativeCreate=FileSystemFileHandle.prototype.createWritable;
  let calls=0;
  FileSystemFileHandle.prototype.createWritable=function(...args) {
    if(this.name.endsWith('.chunk') && ++calls===2) throw new DOMException('Injected quota failure','QuotaExceededError');
    return nativeCreate.apply(this,args);
  };
  try {
    const out=run('quota');
    eq(await out.promise,{kind:'storage-full'},'quota is distinct from unsupported');
    eq(out.events.at(-1),'discard','storage error discards staged output');
  } finally {FileSystemFileHandle.prototype.createWritable=nativeCreate;}
  const afterQuota=await run('quota').promise;
  eq([afterQuota.kind,afterQuota.renderedFrames,afterQuota.reusedFrames],['completed',30,30],'quota preserves first commit');

  const writable=Object.getOwnPropertyDescriptor(FileSystemFileHandle.prototype,'createWritable');
  Object.defineProperty(FileSystemFileHandle.prototype,'createWritable',{configurable:true,value:undefined});
  try {
    const unsupported=run('unsupported');
    eq(await unsupported.promise,{kind:'unsupported'},'unsupported runtime');
    eq(unsupported.events,[],'unsupported runtime opens nothing');
  } finally {Object.defineProperty(FileSystemFileHandle.prototype,'createWritable',writable);}
  return {passed:['journal recovery after both files disappear','cold completion','write ownership during verification','separate scope','invalid final artifact',
    'retry reuse','primary and cleanup errors','cancel before return','cancel during cached segment validation','corrupt bytes','missing bytes','obsolete record schema','invalid validator verdict preserves checkpoints','injected quota test','unsupported storage', ...(typeof sdk.discardOutdatedCheckpoints === 'function' ? ['plan-aware reclamation under injected quota'] : [])], chromium:navigator.userAgent};
}

export async function verifyInspectionReceipt() {
  const inv = input('receipt');
  const details = (basis, invalidRecords=0, missingOrDamagedFiles=0, rejectedByValidator=0) =>
    ({basis,invalidRecords,missingOrDamagedFiles,rejectedByValidator});
  const check = (out, matchingFrames, changedEntries, unavailableEntries, expected) =>
    eq([out.kind,out.totalFrames,out.matchingFrames,out.changedEntries,out.unavailableEntries,out.details],
       ['inspected',60,matchingFrames,changedEntries,unavailableEntries,expected],'inspection receipt');
  const preAbort=new AbortController(); preAbort.abort();
  eq(await sdk.inspectCheckpoints(inv,{signal:preAbort.signal}),{kind:'cancelled'},'aborted inspection');
  eq(await sdk.checkpointPresence(inv),'empty','fresh scope');
  check(await sdk.inspectCheckpoints(inv),0,0,0,details('stored-bytes'));
  eq(await sdk.checkpointPresence(inv),'empty','inspection does not create saved work');
  eq((await run('receipt').promise).kind,'completed','writes valid test fixtures');
  check(await sdk.inspectCheckpoints(inv),60,0,0,details('stored-bytes'));
  check(await sdk.inspectCheckpoints(inv,{validateSegment:base.validateSegment}),60,0,0,details('caller-validator'));
  check(await sdk.inspectCheckpoints(inv,{validateSegment(s){return s.id==='a';}}),30,0,1,details('caller-validator',0,0,1));
  const changed = {...inv,segments:[{...inv.segments[0],dependencyKey:'different'},inv.segments[1]]};
  check(await sdk.inspectCheckpoints(changed),30,1,0,details('stored-bytes'));
  await editCheckpoint('receipt','a','corrupt');
  check(await sdk.inspectCheckpoints(inv),30,0,1,details('stored-bytes',0,1));
  await editCheckpoint('receipt','a','missing');
  check(await sdk.inspectCheckpoints(inv),30,0,1,details('stored-bytes',0,1));
  await editCheckpoint('receipt','b','old-format');
  check(await sdk.inspectCheckpoints(inv),0,0,2,details('stored-bytes',1,1));
  const out=await run('receipt').promise;
  eq([out.kind,out.reusedFrames,out.renderedFrames],['completed',0,60],'unusable work is rendered again');
  return {passed:12};
}
