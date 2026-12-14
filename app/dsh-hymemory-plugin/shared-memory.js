import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {memoryNamespace,qqIdentity} from './identity.js';
const evidenceFile=()=>path.join(process.env.QQBOT_EVIDENCE_DIR||'data/evidence','qq-evidence.sqlite3');
export function accountSharingEnabled(){try{return JSON.parse(fs.readFileSync(path.join(process.env.QQBOT_COMPANION_DIR||'data/companion','memory-sharing.json'),'utf8').replace(/^\uFEFF/,'')).mode==='account';}catch(error){if(error.code==='ENOENT')return false;throw error;}}
export function validatePoolProof(identity,proof){
 const current=qqIdentity(identity);
 if(!Array.isArray(proof)||!proof.length||proof.length>64)throw Error('SharedMemoryProofInvalid');
 const seen=new Set();
 for(const origin of proof){
  if(origin.appId!==current.appId||!/^qq-[a-f0-9]{64}$/.test(origin.namespace)||!['group','c2c'].includes(origin.scope)||origin.namespace!==memoryNamespace(origin)||!Number.isSafeInteger(origin.version)||origin.version<0||seen.has(origin.namespace))throw Error('SharedMemoryOriginRejected');
  seen.add(origin.namespace);
 }
 if(!seen.has(memoryNamespace(current)))throw Error('SharedMemoryCurrentOriginMissing');
 return proof.map(({namespace,appId,scope,peerId,version})=>({namespace,appId,scope,peerId,version}));
}
export function assertPoolProof(identity,proof){
 proof=validatePoolProof(identity,proof);
 const file=path.join(process.env.QQBOT_PRIVACY_DIR||'.privacy','lifecycle.sqlite3');
 if(!fs.existsSync(file)){if(proof.some(p=>p.version))throw Error('SharedPrivacyAuthorityMissing');return;}
 const db=new DatabaseSync(file,{readOnly:true});try{
  for(const p of proof){const version=db.prepare('SELECT version FROM privacy_spaces WHERE namespace=?').get(p.namespace)?.version||0;
   if(version!==p.version||db.prepare("SELECT 1 FROM privacy_operations WHERE namespace=? AND status!='complete' LIMIT 1").get(p.namespace))throw Error('SharedMemoryOriginExpired');
  }
 }finally{db.close();}
}
export function attachPoolProof(context,proof){
 if(!context?.identity)throw Error('SharedMemoryContextRequired');
 const clean=validatePoolProof(context.identity,proof);assertPoolProof(context.identity,clean);
 context.poolProof=clean;
 if(clean.some(p=>p.namespace!==memoryNamespace(context.identity)))context.sharedDerived=true;
 if(context.sessionId){
  const db=new DatabaseSync(evidenceFile());try{
   const insert=db.prepare('INSERT OR REPLACE INTO shared_memory_sessions VALUES(?,?,?,?,?)');
   for(const p of clean)insert.run(p.namespace,context.namespace,context.sessionId,p.version,JSON.stringify(p));
  }finally{db.close();}
 }
}
export function restorePoolProof(context){
 if(!context?.sessionId||!fs.existsSync(evidenceFile()))return;
 const db=new DatabaseSync(evidenceFile(),{readOnly:true});try{
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE name='shared_memory_sessions'").get())return;
  const proof=db.prepare('SELECT proof_json FROM shared_memory_sessions WHERE session_namespace=? AND session_id=?').all(context.namespace,context.sessionId).map(r=>JSON.parse(r.proof_json));
  if(proof.length){context.poolProof=validatePoolProof(context.identity,proof);assertPoolProof(context.identity,proof);if(proof.some(p=>p.namespace!==context.namespace))context.sharedDerived=true;}
 }finally{db.close();}
}
export function sharedSessionEpoch(identity,sessionId){
 if(!fs.existsSync(evidenceFile()))return 0;
 const db=new DatabaseSync(evidenceFile(),{readOnly:true});let proof;
 try{if(!db.prepare("SELECT 1 FROM sqlite_master WHERE name='shared_memory_sessions'").get())return 0;proof=db.prepare('SELECT proof_json FROM shared_memory_sessions WHERE session_namespace=? AND session_id=?').all(memoryNamespace(identity),sessionId).map(r=>JSON.parse(r.proof_json));}finally{db.close();}
 if(!proof.length)return 0;
 try{assertPoolProof(identity,proof);return 0;}catch{
  const file=path.join(process.env.QQBOT_PRIVACY_DIR||'.privacy','lifecycle.sqlite3');if(!fs.existsSync(file))throw Error('SharedPrivacyAuthorityMissing');
  const ledger=new DatabaseSync(file,{readOnly:true});try{
   const now=proof.map(p=>[p.namespace,ledger.prepare('SELECT version FROM privacy_spaces WHERE namespace=?').get(p.namespace)?.version||0]);
   return parseInt(createHash('sha256').update(JSON.stringify(now)).digest('hex').slice(0,12),16)||1;
  }finally{ledger.close();}
 }
}
