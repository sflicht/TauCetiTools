import {test} from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from './pr_refresh_fixture.mjs';
import {installationFixture} from './repair_installation_fixture.mjs';
import {build} from 'esbuild';
const catalogBundle=await build({entryPoints:['src/catalog.ts'],bundle:true,platform:'node',format:'esm',write:false});
const {recipes}=await import('data:text/javascript;base64,'+Buffer.from(catalogBundle.outputFiles[0].text).toString('base64'));

const repo='org/repo';
const history={repository:repo,operation:'issue_comments',args:{number:7}};
const comment=(body,updated,id='8095780847')=>({
 id,body,created_at:'2026-12-26T14:49:48Z',updated_at:updated,user:{login:'sqrt-of-2'},
 issue_url:'https://api.github.com/repos/org/repo/issues/7'
});

async function seedHistory(state,store,rows,etag='"history"'){
 await state.put('pr','7',{number:7,state:'OPEN',headRefOid:'a'.repeat(40),updatedAt:'2026-12-27T16:50:54Z'});
 await state.enqueue(history,0);
 const job=(await store.exec('SELECT * FROM jobs WHERE key=?','issue_comments:{"number":7}')).toArray()[0];
 await state.refresh(await state.claim(job),{api:'core',data:rows,etag});
}

async function runDelta(state,store,rows){
 await state.ensureCommentDelta();
 const job=(await store.exec('SELECT * FROM jobs WHERE key=?','issue_comment_delta:{}')).toArray()[0];
 await state.refresh(await state.claim(job),{api:'core',data:rows,etag:'"list"'});
}

async function query(state){
 return (await state.fetch(new Request('https://internal/public-query',{method:'POST',body:JSON.stringify(history)}))).json();
}

test('issue comment delta lists recently updated comments rather than PR headers',()=>{
 const recipe=recipes('org/repo',{repository:'org/repo',operation:'issue_comment_delta'},undefined,1)[0];
 assert.equal(recipe.api,'core');
 assert.match(recipe.path,/\/issues\/comments\?per_page=100&page=1&sort=updated&direction=desc$/);
});

test('a scoreboard edit without a PR updatedAt change refreshes the history and query',async()=>{
 const f=await fixture(),{state,store}=f;
 try{
  const stale=comment('stale board','2026-12-27T04:01:21Z');
  const edited=comment('edited scoreboard','2026-12-28T11:20:19Z');
  await seedHistory(state,store,[stale]);
  assert.equal((await query(state)).data[0].body,'stale board');
  const before=(await store.exec('SELECT data,updated FROM resources WHERE kind=? AND id=?','issue_comments',stale.id)).toArray()[0];
  await runDelta(state,store,[edited]);
  const stored=(await store.exec('SELECT data,updated FROM resources WHERE kind=? AND id=?','issue_comments',stale.id)).toArray()[0];
  assert.equal(stored.data,before.data,'the delta must not write the comment resource');
  assert.equal(stored.updated,before.updated);
  assert.equal((await query(state)).data[0].body,'stale board','query stays on the stored body until the history refresh');
  const job=(await store.exec('SELECT etag,dirty,due FROM jobs WHERE key=?','issue_comments:{"number":7}')).toArray()[0];
  assert.equal(job.etag,null);
  assert.equal(job.dirty,1);
  assert.ok(job.due<=Date.now());
  assert.equal((await store.exec('SELECT etag FROM collections WHERE key=?','issue_comments:{"number":7}')).toArray()[0].etag,null);
  await state.refresh(await state.claim((await store.exec('SELECT * FROM jobs WHERE key=?','issue_comments:{"number":7}')).toArray()[0]),{api:'core',data:[edited],etag:'"edited"'});
  const after=await query(state);
  assert.equal(after.status,'ok');
  assert.equal(after.complete,true);
  assert.equal(after.data[0].body,'edited scoreboard');
  assert.equal(await state.interval({operation:'issue_comment_delta'}),60000);
 }finally{await f.close();}
});

test('a missed create marks the history due and the refresh publishes it',async()=>{
 const f=await fixture(),{state,store}=f;
 try{
  await seedHistory(state,store,[]);
  assert.deepEqual((await query(state)).data,[]);
  const created=comment('new scoreboard','2026-12-28T11:20:19Z','42');
  await runDelta(state,store,[created]);
  assert.equal((await store.exec('SELECT id FROM resources WHERE kind=? AND id=?','issue_comments','42')).toArray().length,0);
  assert.deepEqual((await query(state)).data,[]);
  const job=(await store.exec('SELECT dirty,etag FROM jobs WHERE key=?','issue_comments:{"number":7}')).toArray()[0];
  assert.equal(job.dirty,1);assert.equal(job.etag,null);
  await state.refresh(await state.claim((await store.exec('SELECT * FROM jobs WHERE key=?','issue_comments:{"number":7}')).toArray()[0]),{api:'core',data:[created]});
  assert.deepEqual((await query(state)).data.map(row=>row.body),['new scoreboard']);
 }finally{await f.close();}
});

test('a delete stays deleted because the comment delta does not rewrite history',async()=>{
 const f=await fixture(),{state,store}=f;
 try{
  const row=comment('live board','2026-12-28T11:20:19Z');
  await seedHistory(state,store,[row]);
  f.objects.set('deleted',JSON.stringify({action:'deleted',issue:{number:7},comment:row}));
  await state.ingest({repository:repo,key:'deleted',event:'issue_comment',delivery:'deleted',received:Date.now()});
  assert.deepEqual((await query(state)).data,[]);
  await runDelta(state,store,[]);
  assert.deepEqual((await query(state)).data,[]);
  assert.equal((await store.exec('SELECT tombstone FROM resources WHERE kind=? AND id=?','issue_comments',row.id)).toArray()[0].tombstone,1);
 }finally{await f.close();}
});

test('comment delta pagination stops at the stored updated_at watermark',async()=>{
 const f=await fixture(),{state,store}=f;
 try{
  await state.setMeta('issue_comment_delta_watermark',Date.parse('2026-12-28T11:20:19Z'));
  await state.enqueue({repository:repo,operation:'issue_comment_delta'},0);
  const job=await state.claim((await store.exec('SELECT * FROM jobs WHERE key=?','issue_comment_delta:{}')).toArray()[0]);
  await state.refresh(job,{api:'core',cursor:'https://api.github.com/repositories/1/issues/comments?page=2',data:[
   comment('recent','2026-12-28T11:21:00Z','1'),
   comment('old','2026-12-28T11:00:00Z','2')
  ]});
  assert.equal((await store.exec('SELECT cursor FROM jobs WHERE key=?','issue_comment_delta:{}')).toArray()[0].cursor,null);
  assert.ok(await state.meta('issue_comment_delta_watermark'));
 }finally{await f.close();}
});

test('a quota deferral leaves comment history untouched and retries the delta',async()=>{
 const real=Date.now,network=globalThis.fetch;
 let t=Date.parse('2026-12-28T11:20:00Z');Date.now=()=>t;
 const f=await fixture(),{state,store}=f,i=installationFixture();
 try{
  await seedHistory(state,store,[comment('before','2026-12-28T11:19:00Z')]);
  await state.ensureCommentDelta();
  globalThis.fetch=async()=>{throw Error('quota deferral must not reach GitHub');};
  state.env.INSTALLATIONS={idFromName:x=>x,get:()=>({fetch:(url,init)=>i.scheduler.fetch(new Request(url,init))})};
  i.db.prepare('INSERT INTO budgets VALUES(?,?,?,?,?)').run('core',0,5000,t+65000,0);
  const job=(await store.exec('SELECT * FROM jobs WHERE key=?','issue_comment_delta:{}')).toArray()[0];
  await state.dispatch(await state.claim(job));
  const waiting=(await store.exec('SELECT due,wait_reason,attempt FROM jobs WHERE key=?','issue_comment_delta:{}')).toArray()[0];
  assert.equal(waiting.wait_reason,'primary:core');
  assert.equal(waiting.due,t+65000);
  assert.equal((await query(state)).data[0].body,'before');
  assert.equal((await store.exec("SELECT COUNT(*) n FROM resources WHERE kind='issue_comments'")).toArray()[0].n,1);
 }finally{globalThis.fetch=network;Date.now=real;await f.close();await i.close();}
});

test('cron recreates a missing comment delta job on an already configured repository',async()=>{
 const f=await fixture(),{state,store}=f;
 try{
  assert.equal((await store.exec("SELECT COUNT(*) n FROM jobs WHERE key='issue_comment_delta:{}'")).toArray()[0].n,0);
  await state.ensureCommentDelta();
  const job=(await store.exec("SELECT query,priority,lane FROM jobs WHERE key='issue_comment_delta:{}'")).toArray()[0];
  assert.equal(JSON.parse(job.query).operation,'issue_comment_delta');
  assert.equal(job.priority,0);
  assert.equal(job.lane,'active');
  await state.ensureCommentDelta();
  assert.equal((await store.exec("SELECT COUNT(*) n FROM jobs WHERE key='issue_comment_delta:{}'")).toArray()[0].n,1);
 }finally{await f.close();}
});
