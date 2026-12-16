import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createServer} from 'node:net';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';

async function freePort(){
 const server=createServer();await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
 const port=server.address().port;await new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()));return port;
}

test('Node local archive search returns grounded snapshot matches with internal links only',async()=>{
 const port=await freePort(),directory=await mkdtemp(join(tmpdir(),'nounarchive-content-api-'));
 const child=spawn(process.execPath,['server.js'],{cwd:process.cwd(),env:{...process.env,PORT:String(port),DATABASE_PATH:join(directory,'archive.sqlite'),DISABLE_SYNC:'1'},stdio:'ignore'});
 const base=`http://127.0.0.1:${port}`;
 try{
  let ready=false;
  for(let attempt=0;attempt<60;attempt++){
   if(child.exitCode!==null)throw new Error(`Node server exited with ${child.exitCode}`);
   try{const response=await fetch(base+'/api/health');if(response.ok){ready=true;break;}}catch{}
   await new Promise(resolve=>setTimeout(resolve,100));
  }
  assert.equal(ready,true,'Node server should start for API smoke test');
  const archive=await (await fetch(base+'/api/archive')).json();assert.equal(archive.items.length,14);assert.ok(archive.items.every(item=>item.url.startsWith('/')));assert.ok(archive.sources.every(item=>!('url' in item)));assert.doesNotMatch(JSON.stringify(archive),/https?:\/\//);
  const resources=await (await fetch(base+'/api/resources')).json();assert.equal(resources.items.length,70);assert.ok(resources.items.every(item=>!('url' in item)&&!('source' in item)));assert.doesNotMatch(JSON.stringify(resources),/https?:\/\//);
  const matched=await (await fetch(base+'/api/content?q=cosmetology')).json();assert.equal(matched.snapshotOnly,true);assert.equal(matched.answer.state,'matched');assert.match(matched.answer.summary,/Cosmetology/);assert.ok(matched.answer.evidence[0].detailUrl.startsWith('/mirror.html?id='));assert.doesNotMatch(JSON.stringify(matched),/https?:\/\//);
  const detail=await (await fetch(base+'/api/content/'+matched.items[0].id)).json();assert.equal(detail.title,matched.items[0].title);assert.equal(detail.assets.length,0);assert.ok(!JSON.stringify(detail).includes('url'));
  const unmatched=await (await fetch(base+'/api/content?q=unlisted+course+topic')).json();assert.equal(unmatched.answer.state,'no-match');assert.ok(unmatched.answer.suggestions.every(item=>item.href.startsWith('/')));assert.doesNotMatch(JSON.stringify(unmatched),/https?:\/\//);
  const files=await (await fetch(base+'/api/content?q=course&files=1')).json();assert.equal(files.filesAvailable,false);assert.equal(files.items.length,0);
  const publicResources=await (await fetch(base+'/resources.json')).json();assert.doesNotMatch(JSON.stringify(publicResources),/https?:\/\//);
 }finally{
  child.kill('SIGTERM');if(child.exitCode===null)await Promise.race([once(child,'exit'),new Promise(resolve=>setTimeout(resolve,2000))]);
  await rm(directory,{recursive:true,force:true});
 }
});
