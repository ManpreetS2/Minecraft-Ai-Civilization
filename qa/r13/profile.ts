import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CivilizationStore } from '../../packages/agent-core/src/store.js';
import { communityPhysicalState, physicalBlockKey } from '../../packages/agent-core/src/community-physical-state.js';
const dir=mkdtempSync(join(tmpdir(),'r13-profile-'));const db=join(dir,'db.sqlite');
const s=new CivilizationStore(db);const audit={actor:'orchestrator-config' as const,reason:'profile'};s.upsertCommunity('north','North',audit);
for(const id of ['citizen_atlas','citizen_maya'])s.addCommunityMember('north',id,audit);
const v=communityPhysicalState(s).forCitizen('citizen_atlas');v.registerAsset('chest','overworld',{x:12,y:64,z:8});v.grantAsset(physicalBlockKey('overworld',{x:12,y:64,z:8}),'citizen_maya');s.close();
await Promise.all(['citizen_atlas','citizen_maya'].map(id=>new Promise<void>((resolve,reject)=>{
 const start=performance.now();const code=`const start=performance.now();const {CivilizationStore}=await import('./packages/agent-core/src/store.ts');const {communityPhysicalState,physicalBlockKey}=await import('./packages/agent-core/src/community-physical-state.ts');const imported=performance.now();const s=new CivilizationStore(${JSON.stringify(db)});const opened=performance.now();const v=communityPhysicalState(s).forCitizen(${JSON.stringify(id)});const ok=v.recordContainerObservation(physicalBlockKey('overworld',{x:12,y:64,z:8}),{bread:1},{expectedRevision:0});const written=performance.now();s.close();console.log(JSON.stringify({id:${JSON.stringify(id)},ok,importMs:imported-start,openMs:opened-imported,writeMs:written-opened}));`;
 const child=spawn(process.execPath,['--import','tsx','--input-type=module','-e',code],{stdio:['ignore','pipe','pipe']});let stdout='',stderr='';child.stdout.on('data',c=>stdout+=c);child.stderr.on('data',c=>stderr+=c);child.on('close',exit=>{console.log(JSON.stringify({exit,totalMs:performance.now()-start,stdout,stderr}));if (exit) reject(Error(stderr)); else resolve();});
})));
rmSync(dir,{recursive:true,force:true});
