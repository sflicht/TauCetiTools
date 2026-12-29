import {test} from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from './pr_refresh_fixture.mjs';
import {installationFixture} from './repair_installation_fixture.mjs';

const repo='org/repo',D='issue_comment_delta',H='issue_comments';
const history={operation:H,repository:repo,args:{number:7}};
const old={id:'8095780847',body:'original',created_at:'2026-12-26T00:00:00Z',updated_at:'2026-12-27T03:00:00Z',user:{login:'reviewer'},issue_url:'https://api.github.com/repos/org/repo/issues/7',in_reply_to_id:null};
const edit={...old,body:'edited',updated_at:'2026-12-28T11:20:19Z'};
const transient={...old,created_at:'2026-12-28T11:20:10Z',updated_at:'2026-12-28T11:20:10Z'};
const core=(data,etag)=>({data,etag,api:'core'});

async function races(fn){
 const clock=Date.now,f=await fixture(),{state:s,store}=f;
 let t=Date.parse('2026-12-28T11:19:00Z');Date.now=()=>t;
 const advance=(ms=1000)=>t+=ms;
 const get=async op=>(await store.exec('SELECT * FROM jobs WHERE key=?',op===D?D+':{}':H+':{"number":7}')).toArray()[0];
 const start=async op=>{
  if(op===H && (await get(op)).due>t)await s.enqueue(history,0,t,true);
  const job=await get(op);assert.ok(job.due<=t);const claimed=await s.claim(job);assert.ok(claimed);return claimed;
 };
 const finish=async(job,result)=>{if(job)await s.refresh(job,result);};
 const poll=async(op,data,etag)=>finish(await start(op),core(data,etag));
 const read=async()=>{
  const value=await (await s.fetch(new Request('https://internal/public-query',{method:'POST',body:JSON.stringify(history)}))).json();
  assert.equal(value.status,'ok');assert.equal(value.complete,true);
  return value.data.map(r=>r.body);
 };
 const verify=async(op,expected,etag)=>{
  const job=await start(op);
  s.env.INSTALLATIONS={idFromName:id=>id,get:()=>({fetch:async(_url,init)=>{
   const input=JSON.parse(init.body),hit=input.etag===etag;
   return Response.json(hit?{api:'core',unchanged:true,etag}:core(expected,etag));
  }})};
  await s.refresh(job);
 };
 try{
  await s.put('pr','7',{number:7,state:'OPEN',headRefOid:'a'.repeat(40)});
  await s.enqueue(history,0);
  s.startStorageMaintenance=()=>{};
  assert.equal((await s.fetch(new Request('https://internal/tick',{method:'POST',body:JSON.stringify({repository:repo})}))).status,200);
  await fn({s,store,start,finish,read,poll,verify,advance});
 }finally{Date.now=clock;await f.close();}
}

for(const scenario of ['delete','edit'])test('A: an older delta that publishes first cannot block a newer '+scenario,async()=>{
 await races(async({start,finish,poll,read,verify,advance})=>{
  await poll(H,[old],'"old"');assert.deepEqual(await read(),['original']);
  advance(76000);
  const d=await start(D);
  advance(4000);const h=await start(H);
  const current=scenario==='delete'?[]:[edit];
  advance();await finish(d,core([old],'"list"'));
  advance();await finish(h,core(current,'"current"'));
  const first=await read();
  advance(3600001);await verify(H,current,'"current"');
  assert.deepEqual([first,await read()],[current.map(r=>r.body),current.map(r=>r.body)]);
 });
});

test('B: a first empty history fences a comment the older delta never stored',async()=>{
 await races(async({start,finish,poll,read,advance,verify})=>{
  await poll(H,[],'"empty"');assert.deepEqual(await read(),[]);
  advance(76000);const d=await start(D);
  advance(4000);const h=await start(H);
  advance();await finish(h,core([],'"empty2"'));assert.deepEqual(await read(),[]);
  advance();await finish(d,core([transient],'"list"'));
  const first=await read();
  advance(3600001);await verify(H,[],'"empty2"');
  assert.deepEqual([first,await read()],[[],[]]);
 });
});

test('C: a delta membership change clears the history validator before a later 304',async()=>{
 await races(async({poll,read,advance,verify})=>{
  await poll(H,[],'"empty"');assert.deepEqual(await read(),[]);
  advance(76000);await poll(D,[transient],'"list"');
  assert.deepEqual(await read(),['original']);
  advance(62000);await poll(D,[],'"emptyList"');
  advance(3600001);await verify(H,[],'"empty"');
  assert.deepEqual(await read(),[]);
 });
});

test('E: a quota retry observes the edit that landed after the deferred claim',async()=>{
 const real=Date.now,network=globalThis.fetch;
 let t=Date.parse('2026-12-28T11:20:00Z');Date.now=()=>t;
 const f=await fixture(),{state:s,store}=f,i=installationFixture();
 let body='before',etag='"before"';
 try{
  globalThis.fetch=async(url,init)=>{
   assert.match(String(url),/\/issues\/comments\?/);
   const headers={etag,'x-ratelimit-resource':'core','x-ratelimit-remaining':'4900','x-ratelimit-limit':'5000','x-ratelimit-reset':String(Math.floor(t/1000)+3600)};
   if(init.headers['If-None-Match']===etag)return new Response(null,{status:304,headers});
   return Response.json([{...edit,body,updated_at:new Date(t).toISOString().replace('.000Z','Z')}],{headers});
  };
  s.env.INSTALLATIONS={idFromName:x=>x,get:()=>({fetch:(url,init)=>i.scheduler.fetch(new Request(url,init))})};
  s.startStorageMaintenance=()=>{};s.maintenance=async()=>{};
  await s.fetch(new Request('https://internal/tick',{method:'POST',body:JSON.stringify({repository:repo})}));
  await s.enqueue(history,0,t,true);
  await s.refresh(await s.claim((await store.exec('SELECT * FROM jobs WHERE key=?','issue_comments:{"number":7}')).toArray()[0]),{api:'graphql',data:[{...old,body:'before'}]});
  t+=5000;
  i.db.prepare('INSERT INTO budgets VALUES(?,?,?,?,?)').run('core',0,5000,t+65000,0);
  const delta=async()=>(await store.exec('SELECT * FROM jobs WHERE key=?','issue_comment_delta:{}')).toArray()[0];
  await s.dispatch(await s.claim(await delta()));
  assert.equal((await delta()).wait_reason,'primary:core');
  t+=10000;
  await s.enqueue(history,0,t,true);
  await s.refresh(await s.claim((await store.exec('SELECT * FROM jobs WHERE key=?','issue_comments:{"number":7}')).toArray()[0]),{api:'graphql',data:[{...old,body:'before'}]});
  t+=56000;body='after';etag='"after"';
  await s.dispatch(await s.claim(await delta()));
  const read=async()=>(await (await s.fetch(new Request('https://internal/public-query',{method:'POST',body:JSON.stringify(history)}))).json()).data.map(r=>r.body);
  assert.deepEqual(await read(),['after']);
  t+=61000;await s.dispatch(await s.claim(await delta()));
  assert.deepEqual(await read(),['after']);
 }finally{globalThis.fetch=network;Date.now=real;await f.close();await i.close();}
});

test('a prior member stays removed and a missed create becomes visible',async()=>{
 await races(async({start,finish,poll,read,advance})=>{
  await poll(H,[old],'"old"');advance(76000);const d=await start(D);
  advance();await poll(H,[],' "empty"'.trim());advance();await finish(d,core([old],'"list"'));
  assert.deepEqual(await read(),[]);
 });
 await races(async({start,finish,poll,read,advance})=>{
  await poll(H,[],'"empty"');assert.deepEqual(await read(),[]);advance(76000);
  const d=await start(D);advance();await finish(d,core([old],'"list"'));
  assert.deepEqual(await read(),['original']);
 });
});

test('D: a newer thread snapshot restores the edited flat review body',async()=>{
 const f=await fixture(),{state:s,store}=f,real=Date.now;
 let t=Date.parse('2026-12-28T11:19:00Z');Date.now=()=>t;
 const flat='review_comments',threads='review_threads';
 const q=operation=>({operation,repository:repo,args:{number:7}});
 const key=op=>op+':{"number":7}';
 const row=(n,edited=false)=>({id:String(n),node_id:'node-'+n,body:edited?'edited':'original',created_at:'2026-12-26T11:00:00Z',updated_at:edited?'2026-12-28T11:20:00Z':'2026-12-26T11:00:00Z',user:{login:'reviewer'},in_reply_to_id:null});
 const asThread=c=>({id:'thread-'+c.id,comments:{nodes:[{id:c.node_id,fullDatabaseId:c.id,body:c.body,createdAt:c.created_at,updatedAt:c.updated_at,author:{login:'reviewer'},replyTo:null}],pageInfo:{hasNextPage:false}}});
 const claim=async op=>{
  const j=(await store.exec('SELECT * FROM jobs WHERE key=?',key(op))).one();
  assert.ok(j.due<=t);return s.claim(j);
 };
 const result=async op=>(await s.fetch(new Request('https://internal/public-query',{method:'POST',body:JSON.stringify(q(op))}))).json();
 try{
  await s.put('pr','7',{number:7,state:'OPEN',headRefOid:'a'.repeat(40)});
  await s.enqueue(q(flat),0);
  const original=Array.from({length:102},(_,n)=>row(n+1));
  const link='https://api.github.com/repos/org/repo/pulls/7/comments?per_page=100&page=2';
  await s.refresh(await claim(flat),{api:'core',data:original.slice(0,100),cursor:link});
  await s.refresh(await claim(flat),{api:'core',data:original.slice(100)});
  t+=58000;
  await s.enqueue(q(flat),0,t,true);
  await s.refresh(await claim(flat),{api:'core',data:original.slice(0,100),cursor:link});
  t+=3000;
  f.objects.set('deleted',JSON.stringify({action:'deleted',pull_request:{number:7},comment:row(1)}));
  await s.ingest({repository:repo,key:'deleted',event:'pull_request_review_comment',delivery:'deleted',received:t});
  const current=original.slice(1).map(c=>c.id==='101'?row(101,true):c);
  await s.enqueue(q(threads),0);
  const historyRows=current.map(asThread);
  for(let offset=0;offset<90;offset+=offset===0?10:20)
   await s.refresh(await claim(threads),{api:'graphql',data:historyRows.slice(offset,offset+(offset===0?10:20)),cursor:'after-'+offset});
  t+=1000;
  await s.refresh(await claim(flat),{api:'core',data:current.slice(100)});
  t+=1000;
  await s.refresh(await claim(threads),{api:'graphql',data:historyRows.slice(90)});
  const a=await result(flat),b=await result(threads);
  assert.equal(a.complete,true);assert.equal(b.complete,true);assert.equal(a.data.length,101);
  assert.equal(a.data.find(c=>c.id==='101')?.body,'edited');
  assert.equal(b.data.find(c=>c.id==='thread-101')?.comments.nodes[0].body,'edited');
 }finally{Date.now=real;await f.close();}
});

test('F: a catch-up deletion cannot shift an edit past the watermark',async()=>{
 const real=Date.now,network=globalThis.fetch;
 let t=Math.floor(real()/1000)*1000;Date.now=()=>t;
 const f=await fixture(),{state:s}=f,i=installationFixture();
 const date=value=>new Date(value).toISOString().replace('.000Z','Z');
 const comment=(id,number,body,time)=>({id,issue_url:'https://api.github.com/repos/org/repo/issues/'+number,body,user:{login:'bot'},created_at:date(time-86400000),updated_at:date(time)});
 let send;
 try{
  const base='https://api.github.com/repos/org/repo/issues/comments?per_page=100&page=';
  globalThis.fetch=async(url,init)=>{
   const page=+new URL(url).searchParams.get('page');
   const {data,etag,next}=send(page);
   const headers={etag,'x-ratelimit-resource':'core','x-ratelimit-remaining':'4900','x-ratelimit-limit':'5000','x-ratelimit-reset':String(Math.floor(t/1000)+3600)};
   if(next)headers.link='<'+base+next+'&sort=updated&direction=desc>; rel="next"';
   if(etag && init.headers['If-None-Match']===etag)return new Response(null,{status:304,headers});
   return Response.json(data,{headers});
  };
  s.env.INSTALLATIONS={idFromName:x=>x,get:()=>({fetch:(url,init)=>i.scheduler.fetch(new Request(url,init))})};
  s.startStorageMaintenance=()=>{};s.maintenance=async()=>{};
  await s.fetch(new Request('https://internal/tick',{method:'POST',body:JSON.stringify({repository:repo})}));
  const seed=async data=>{
   await s.enqueue(history,0,t,true);
   const job=(await f.store.exec('SELECT * FROM jobs WHERE key=?','issue_comments:{"number":7}')).toArray()[0];
   await s.refresh(await s.claim(job),{api:'graphql',data});
  };
  const drive=async()=>{
   const job=(await f.store.exec('SELECT * FROM jobs WHERE key=?','issue_comment_delta:{}')).toArray()[0];
   assert.ok(job.due<=t);await s.dispatch(await s.claim(job));
  };
  await seed([comment(42,7,'old',t-3600000)]);t+=1000;
  send=()=>({data:[],etag:'"initial"'});await drive();
  t+=720000;
  const newer=Array.from({length:100},(_,n)=>comment(100+n,8,'bulk',t+240000));
  const edited=comment(42,7,'edited',t+180000),tail=comment(999,8,'tail',t-3600000);
  const list=[...newer,edited,tail];
  let version=1;
  send=p=>({data:list.slice((p-1)*100,p*100),etag:'"v'+version+'p'+p+'"',next:list.length>p*100?p+1:0});
  await drive();list.shift();version++;
  await drive();t+=61000;list.unshift(comment(500,8,'new',Date.now()-1000));version++;
  await drive();t+=61000;await drive();
  const value=(await s.fetch(new Request('https://internal/public-query',{method:'POST',body:JSON.stringify(history)}))).json();
  assert.equal((await value).data[0].body,'edited');
 }finally{globalThis.fetch=network;Date.now=real;await f.close();await i.close();}
});

test('G: a recovered create is visible on a string-number history key',async()=>{
 const f=await fixture(),{state:s,store}=f;
 try{
  await s.enqueue({repository:repo,operation:H,args:{number:'7'}},0);
  const job=(await store.exec('SELECT * FROM jobs WHERE key=?','issue_comments:{"number":"7"}')).toArray()[0];
  await s.refresh(await s.claim(job),{api:'graphql',data:[]});
  await s.ensureCommentDelta();
  const delta=(await store.exec('SELECT * FROM jobs WHERE key=?','issue_comment_delta:{}')).toArray()[0];
  await s.refresh(await s.claim(delta),{api:'core',data:[{...old,created_at:old.updated_at}]});
  const value=await (await s.fetch(new Request('https://internal/public-query',{method:'POST',body:JSON.stringify({repository:repo,operation:H,args:{number:'7'}})}))).json();
  assert.equal(value.complete,true);
  assert.deepEqual(value.data.map(r=>r.body),['original']);
 }finally{await f.close();}
});

test('H: comment removals and delta publication stay batched on the PostgreSQL writer',async()=>{
 const clock=Date.now;let t=clock();Date.now=()=>t;
 try{
  for(const op of ['remove','create']){
   const f=await fixture(),{state:s,store}=f;
   try{
    const parent={repository:repo,operation:H,args:{number:7}};
    const arr=Array.from({length:100},(_,i)=>({id:String(i+101),body:'x',created_at:'2026-12-01T00:00:00Z',updated_at:'2026-12-28T11:20:00Z',issue_url:'https://api.github.com/repos/org/repo/issues/7',in_reply_to_id:null}));
    await s.put('pr','7',{number:7,state:'OPEN',headRefOid:'a'.repeat(40)});
    await s.enqueue(parent,0);
    await s.refresh(await s.claim(await s.nextJob()),{api:'core',data:op==='create'?[]:arr});
    t+=1000;await s.ensureCommentDelta();
    const key=op==='remove'?H+':{"number":7}':D+':{}';
    const claimed=await s.claim((await store.exec('SELECT * FROM jobs WHERE key=?',key)).toArray()[0]);
    const calls=[];
    const adapt=sql=>{
     if(sql.includes('AS bounded_page'))sql='SELECT *,COUNT(*) OVER() AS __candidate_count FROM ('+sql.split('AS __candidate_count FROM (')[1].split(') AS stored_page) AS bounded_page')[0]+')';
     return sql;
    };
    const tx=store.transaction.bind(store);
    store.transaction=(fn,...args)=>tx(raw=>fn({
     backend:'postgres',transactional:true,
     async exec(sql,...bindings){calls.push(sql);return raw.exec(adapt(sql),...bindings);},
     async batch(stmts){
      calls.push(stmts.map(o=>o.sql).join(' + '));
      const out=[];
      for(const statement of stmts){
       const sql=adapt(statement.sql);
       if(sql.includes('FROM (VALUES')){
        // Count the coalesced submission, then apply each point update on SQLite.
        const point=sql.startsWith('UPDATE resources AS r SET observed=')?'UPDATE resources SET observed=? WHERE kind=? AND id=?':null;
        if(!point)throw Error('unexpected coalesced SQL '+sql);
        const bindings=statement.bindings || [];
        for(let i=0;i<bindings.length;i+=3)await raw.exec(point,bindings[i],bindings[i+1],bindings[i+2]);
        out.push({toArray:()=>[],one:()=>{throw Error('one');}});
       }else out.push(await raw.exec(sql,...(statement.bindings || [])));
      }
      return out;
     }
    }),...args);
    await s.refresh(claimed,{api:'core',data:op==='remove'?[]:arr});
    assert.equal((await s.rows(parent)).length,op==='remove'?0:100);
    assert.ok(calls.length<120,op+' submissions '+calls.length);
    if(op==='remove')assert.equal(calls.filter(sql=>sql.startsWith('UPDATE resources SET observed=? WHERE kind=? AND id=? AND tombstone')).length,0);
   }finally{await f.close();}
  }
 }finally{Date.now=clock;}
});

test('I: the deletion race stays removed when setup shares a frozen clock',async()=>{
 const now=Date.now;Date.now=()=>now();
 const f=await fixture(),{state:s,store}=f;
 try{
  const key='issue_comments:{"number":7}';
  await store.exec('INSERT INTO collections VALUES(?,?,?,?,?,?,?)',key,'issue_comments','{"number":7}',1,Date.now(),1,null);
  await s.put('pr','7',{number:7,state:'OPEN',headRefOid:'a'.repeat(40)});
  await s.put('issue_comments',old.id,old,Date.now()-1000,false,'7');
  await s.membership(key,old.id,true);
  await store.exec("UPDATE resources SET observed=? WHERE kind='issue_comments' AND id=?",Date.now()-1000,old.id);
  await s.enqueue({repository:repo,operation:D},0);
  await s.enqueue(history,0);
  const deltaJob=await s.claim((await store.exec('SELECT * FROM jobs WHERE key=?','issue_comment_delta:{}')).toArray()[0]);
  let enter,release;const ready=new Promise(r=>enter=r),gate=new Promise(r=>release=r);
  s.env={...s.env,INSTALLATIONS:{idFromName:id=>id,get:()=>({fetch:async()=>{enter();await gate;return Response.json({api:'core',data:[old]});}})}};
  const delta=s.refresh(deltaJob);await ready;
  const claimed=await s.claim((await store.exec('SELECT * FROM jobs WHERE key=?',key)).toArray()[0]);
  await s.refresh(claimed,{api:'core',data:[]});
  assert.deepEqual(await s.rows(history),[]);
  release();await delta;
  assert.deepEqual(await s.rows(history),[]);
 }finally{Date.now=now;await f.close();}
});
