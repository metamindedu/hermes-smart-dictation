import {test} from 'node:test'
import assert from 'node:assert/strict'
import {CloudController,selected} from '../src/cloud.mjs'
import {profilePreferenceKey} from '../src/preferences.mjs'

const owner = {connectionId:'agent-id',profile:'default'}
const route = {...owner,mode:'remote',targetProfile:'default'}
const job_id = 'abc0123456789abc0123456789'
const audio = new Blob(['fixture'],{type:'audio/webm;codecs=opus'})
const asyncJob = 'async-transcription-v1'
const status = {ok:true,profile:'default',transcription_busy:false,capabilities:[asyncJob,'cloud-contextual-v1'],
  max_audio_bytes:12582912,stt:{provider:'local',model:'small',language:'ko',available:true,cache_verified:true}}
const wait = () => {let resolve; const promise = new Promise(r=>{resolve=r}); return {resolve,promise}}
function fixture(options={}) {
  const f = {draft:'typed',calls:[],writes:[],epoch:1,rev:1,gateway:{},visible:true,record:{workflow:'contextual',...options},
    target:{owner,runtimeId:'runtime-1',storedId:'stored-1',activeConnectionId:owner.connectionId,activeProfile:owner.profile},
    routes:[route],sources:[{id:owner.connectionId,kind:'cloud'}],status,
    history:[{role:'user',text:'past'},{role:'assistant',text:'answer',reasoning:'NEVER'},{role:'user',text:'question'},
      {role:'tool',text:'NEVER'},{role:'assistant',channel:'analysis',text:'NEVER'},{role:'assistant',text:'done',content:'NEVER'},
      {role:'user',text:'pending'},{role:'assistant',content:'NEVER'}]}
  const gate = async key => { if (f.pause===key) {f.enter.resolve();await f.cont.promise} }
  f.block = key => {f.pause=key; f.enter=wait(); f.cont=wait()}
  const ctx = {storage:{get:key=>key===profilePreferenceKey(owner)?f.record:undefined},rest:async (url,opts)=>{
    const [path,q] = url.split('?'); assert.equal(q,'owner_profile=default')
    f.calls.push([path,opts.method||'GET']);await gate(path)
    if (path==='/cloud-status') return f.status
    if (path==='/soul') return {profile:'default',ok:true,soul:'soul',...f.soul}
    if (path==='/cloud-transcribe') {
      assert.equal(opts.method,'POST'); assert.equal(opts.upload.contentType,'audio/webm'); assert.equal(opts.body,undefined)
      assert.equal(new TextDecoder().decode(opts.upload.bytes),'fixture')
      return {profile:'default',ok:true,job_id,state:'queued',...f.upload}
    }
    assert.equal(path,`/transcribe/jobs/${job_id}`)
    return {profile:'default',ok:true,job_id,state:'done',raw_transcript:'raw',...f.job}
  }}
  const host = {state:{gateway:{get:()=> 'open'}},getGateway:()=>f.gateway,connections:async()=>f.sources,
    profileRoutes:async key=>{assert.equal(key,owner.connectionId);await gate('routes');return f.routes},
    composer:{getDraft:async key=>{assert.equal(key,'stored-1');await gate('draft');return f.draft},
      setDraft:async (key,text)=>{f.writes.push([key,text]);f.draft=text;return true}},
    requestProfile:async (r,method,params)=>{
      assert.deepEqual(r,route); assert.equal(params.profile,'default');assert.equal(params.session_id,'runtime-1')
      f.calls.push([method,params]);await gate(method)
      if(method==='session.info') return {profile_name:'default',title:'title',...f.info}
      if(method==='session.history') return {messages:f.history,...f.hist}
      assert.equal(method,'llm.oneshot');return {text:JSON.stringify({[params.instructions.match(/corrected_[a-f0-9]{12}/)[0]]:'corrected'}),...f.correction}
    }}
  const queryClient = {fetchQuery:({queryFn})=>queryFn({}),removeQueries:()=>{f.removed=true}}
  const c = new CloudController({host,ctx,queryClient,epoch:()=>f.epoch,revision:()=>f.rev,capture:()=>f.target,surface:()=>f.visible})
  f.ctx=ctx; f.c=c; f.prepare=()=>c.prepare(selected(ctx.storage,owner)); f.go=async()=>{const {generation:g}=await f.prepare();c.recording(g);await c.transcribe(audio,g)}
  f.n = key => f.calls.filter(([k])=>k===key).length
  return f
}
for(let mask=0;mask<16;mask++) test(`Cloud default, opt-in mask ${mask}: only selected fields reach one session-bound call`,async()=>{
  const f=fixture({includeInstructions:!!(mask&1),instructions:'brand',includeSoul:!!(mask&2),includeTitle:!!(mask&4),includeHistory:!!(mask&8),historyTurns:1})
  await f.go()
  assert.deepEqual(f.writes,[['stored-1','typed corrected']]);assert.equal(f.n('llm.oneshot'),1);assert.equal(f.n('/cloud-transcribe'),1);assert.ok(f.removed)
  const p=f.calls.find(([k])=>k==='llm.oneshot')[1]
  assert.equal(p.instructions.includes('brand'),!!(mask&1));assert.equal(p.task,'smart_dictation_correction')
  assert.deepEqual(JSON.parse(p.input),{transcript:'raw',reference:{...(mask&2?{profile_soul:'soul'}:{}),...(mask&4?{session_title:'title'}:{}),
    ...(mask&8?{previous_completed_turns:[{role:'user',content:'question'},{role:'assistant',content:'done'}]}:{})}})
  for(const [k,b] of [['/soul',2],['session.info',4],['session.history',8]])assert.equal(f.n(k),Number(!!(mask&b)))
  f.c.dispose()
})
test('no inherited opt-in, partial identity, stale API, SSH, remap, duplicates, or wrong owner',async()=>{
 for(const mutate of [f=>f.record={},f=>f.record.workflow='inherit',f=>f.target.storedId='new',f=>f.target.runtimeId=null,
   f=>f.target.activeProfile='other',f=>f.sources[0].kind='ssh',f=>f.sources.push(f.sources[0]),f=>f.routes=[{...route,targetProfile:'other'}],
   f=>f.routes=[{...route,mode:'local'}],f=>f.routes.push(route),f=>f.status={...status,capabilities:[asyncJob]},
   f=>f.status={...status,profile:'other'},f=>f.info={profile_name:'other'},f=>f.soul={profile:undefined},
   f=>f.hist={session_id:'other'},f=>f.history.push({role:'user',session_id:'other',text:'private'})]) {
    const f=fixture({includeTitle:true,includeHistory:true,includeSoul:true});mutate(f)
    await assert.rejects(async()=>f.prepare());assert.equal(f.n('/cloud-transcribe')+f.n('llm.oneshot')+f.writes.length,0);f.c.dispose()
 }
})
test('owner, chat, credential generation, preferences and surface changes invalidate every suspended step',async()=>{
 for(const step of ['routes','draft','/soul','session.info','session.history','/cloud-transcribe',`/transcribe/jobs/${job_id}`,'llm.oneshot']) {
  for(const mutate of [f=>f.epoch++,f=>f.gateway={},f=>f.rev++,f=>f.record.includeSoul=false,f=>f.visible=false,
      f=>f.target={...f.target,storedId:'other'},f=>f.target={...f.target,runtimeId:'other'},f=>f.target={...f.target,owner:{...owner,connectionId:'other'}}]) {
   const f=fixture({includeSoul:true,includeTitle:true,includeHistory:true});f.block(step)
   const work=f.go().catch(()=>{});await f.enter.promise;const previous=f.target;mutate(f);f.c.observeOwner();f.target=previous;f.cont.resolve();await work
   assert.equal(f.writes.length,0);assert.equal(f.n('llm.oneshot'),Number(step==='llm.oneshot'));assert.equal(f.c.state.raw,'');assert.equal(f.c.state.corrected,'');f.c.dispose()
  }
 }
})
test('no synchronous fallback, mixed receipts, hidden raw insertion or destructive apply',async()=>{
 for(const failure of [{upload:{profile:undefined}},{upload:{job_id:null,raw_transcript:'legacy'}},{job:{job_id:'not-same'}},{job:{profile:'other'}},{job:{session_id:'other'}}]) {
   const f=Object.assign(fixture(),failure);await f.go();assert.equal(f.n('llm.oneshot')+f.writes.length,0);f.c.dispose()
 }
 for(const correction of [{text:''},{session_id:'other'},{tool_calls:[{}]}]) {
   const f=fixture();f.correction=correction;await f.go();assert.equal(f.writes.length,0);assert.equal(f.c.state.phase,'raw');f.c.dispose()
 }
 const f=fixture({autoInsert:false});await f.go();assert.equal(f.writes.length,0);f.draft='edited';await f.c.applyCorrected();assert.equal(f.writes.length,0)
 f.target={...f.target,runtimeId:'other'};f.c.observeOwner();assert.equal(f.c.state.raw,'');f.c.dispose()
})

test('only completed visible pairs: projections override raw, interruptions invalidate provisional replies',async()=>{
  const f=fixture({includeHistory:true,historyTurns:5})
  const u=(text,extra={})=>({role:'user',text,...extra}), a=(text,extra={})=>({role:'assistant',text,...extra})
  f.history=[u('secret',{display_content:'shown'}),a('secret',{display_content:'published'}),
    u('secret'),a('secret',{display_content:''}),u('secret'),a('secret',{display_content:null}),
    u('secret',{display_metadata:{model_only:true}}),a('secret'),u('secret'),a('secret',{display_metadata:'{"model_only":true}'}),
    u('secret'),a('secret',{display_metadata:'broken'}),u('secret'),a('secret'),{role:'tool',text:'secret'},
    u('secret'),a('secret',{finish_reason:'length'}),u('secret'),a('secret',{display_kind:'failed_turn'}),
    u('visible'),a('private intermediate'),{role:'tool',text:'secret'},a('final'),u('working'),a('unfinished')]
  f.target.busy=true;await f.go()
  const p=f.calls.find(([k])=>k==='llm.oneshot')[1]
  assert.deepEqual(JSON.parse(p.input).reference.previous_completed_turns.map(r=>r.content),['shown','published','visible','final'])
  f.c.dispose()
})
test('a timeout before dispatch never starts a late correction',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const f=fixture({timeoutSeconds:5});const {generation:g}=await f.prepare();f.c.recording(g)
  f.block('/cloud-status');const work=f.c.transcribe(audio,g);await f.enter.promise
  t.mock.timers.tick(5001);await work
  assert.equal(f.c.state.message,'correction_timeout');assert.equal(f.n('llm.oneshot'),0)
  f.cont.resolve();await new Promise(r=>setImmediate(r))
  assert.equal(f.n('llm.oneshot'),0);assert.equal(f.writes.length,0);assert.equal(f.c.pending,0);f.c.dispose()
})
test('non-final prose, foreign envelopes and extra keys never count as correction',async()=>{
  for(const text of ['I need to transcribe the sentence','{"corrected_ffffffffffff":"wrong"}','{"text":"bad","extra":1}','```json\n{}\n```']) {
    const f=fixture();f.correction={text};await f.go();assert.equal(f.writes.length,0)
    assert.equal(f.c.state.phase,'raw');assert.equal(f.c.state.raw,'raw');assert.equal(f.c.state.corrected,'');f.c.dispose()
  }
})
test('a same-size hidden surface discards tracks on chunks or deadline even without an observer',async()=>{
  for(const event of ['deadline','data']) {
    const f=fixture();const media=f.c.recorder
    let stop=0,deadline,device
    media.getMedia=async()=>({getTracks:()=>[{stop(){stop++}}]})
    media.recorderClass=()=>class {static isTypeSupported(){return true} start(){device=this;this.state='recording'} stop(){this.state='inactive'}}
    media.setTimer=fn=>{deadline=fn;return 1};media.clearTimer=()=>{}
    await media.start(selected(f.ctx.storage,owner));assert.equal(f.c.state.phase,'recording');f.visible=false
    if(event==='data')device.ondataavailable({data:audio});else deadline()
    assert.equal(stop,1);assert.equal(device.state,'inactive');assert.equal(media.operation,null);assert.equal(f.c.state.phase,'cancelled')
    f.visible=true;device.onstop();deadline();assert.equal(f.n('/cloud-transcribe'),0);assert.equal(stop,1);f.c.dispose()
  }
})

test('outbound history contains prose only, never hidden attachment tails, warnings, media or legacy wakes',async()=>{
  const f=fixture({includeHistory:true,historyTurns:5})
  const pair=(question,answer)=>[{role:'user',text:question},{role:'assistant',text:answer}]
  f.history=[...pair('compare @'+'diff\r\n--- Attached Context ---\r\nPRIVATE patch\n@file:private','result'),
    ...pair('compare @'+'staged\n--- Context Warnings ---\nPRIVATE environment','ok'),
    ...pair('--- Attached Context ---\nPRIVATE','PRIVATE'),
    ...pair('[Background process p123 heartbeat #2 running] PRIVATE','PRIVATE'),
    ...pair('data:image/png;base64,QUJD','PRIVATE'),...pair('PRIVATE','![image](data:image/webp;base64,QUJD)'),
    ...pair('MEDIA:/tmp/PRIVATE','PRIVATE'),...pair('[Image attached at: PRIVATE]\n[screenshot]','PRIVATE'),
    ...pair('[Audio attached at: PRIVATE]','PRIVATE'),...pair('[IMPORTANT: The user has invoked the "x" skill.] PRIVATE','PRIVATE'),
    ...pair('[System: PRIVATE]','PRIVATE'),...pair('plain','answer')]
  await f.go()
  const payload=f.calls.find(([k])=>k==='llm.oneshot')[1]
  assert.deepEqual(JSON.parse(payload.input).reference.previous_completed_turns.map(r=>r.content),['compare @'+'diff','result','compare @'+'staged','ok','plain','answer'])
  assert.doesNotMatch(payload.input,/PRIVATE|base64|Context Warnings|Attached Context/);f.c.dispose()
})
