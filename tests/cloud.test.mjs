import {test} from 'node:test'
import assert from 'node:assert/strict'
import {CloudController,selected,probeCloud,checkCloudReady} from '../src/cloud.mjs'
import {readinessFixture} from './readiness-fixture.mjs'
import {profilePreferenceKey} from '../src/preferences.mjs'

const owner = {connectionId:'agent-id',profile:'default'}
const route = {...owner,mode:'remote',targetProfile:'default',primary:true}
const source = {id:owner.connectionId,kind:'cloud',cloudAccountId:'account:org',cloudMachineId:'machine-id',label:'Night owl',url:'https://agent.invalid'}
const readiness = 'plugin.smart-dictation.readiness'
const job_id = 'abc0123456789abc0123456789'
const audio = new Blob(['fixture'],{type:'audio/webm;codecs=opus'})
const asyncJob = 'async-transcription-v1'
const status = {ok:true,version:'0.6.0',configured_stt_provider:'smart_dictation',profile:'default',transcription_busy:false,capabilities:[asyncJob,'cloud-contextual-v1'],
  max_audio_bytes:12582912,stt:{provider:'local',model:'small',language:'ko',available:true,cache_verified:true}}
const wait = () => {let resolve; const promise = new Promise(r=>{resolve=r}); return {resolve,promise}}
async function fixture(options={}) {
  const f = {draft:'typed',calls:[],writes:[],epoch:1,rev:1,gateway:{},visible:true,record:{workflow:'contextual',...options},
    target:{owner,runtimeId:'runtime-1',storedId:'stored-1',activeConnectionId:owner.connectionId,activeProfile:owner.profile},
    gatewayProfile:'default',routes:[route],sources:[{...source}],status,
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
  const host = {state:{gateway:{get:()=> 'open'},gatewayProfile:{get:()=>f.gatewayProfile}},getGateway:()=>f.gateway,
    connections:async()=>{await gate('registry');return structuredClone(f.sources)},
    profileRoutes:async key=>{assert.equal(key,owner.connectionId);await gate('routes');return f.routes},
    composer:{getDraft:async key=>{assert.equal(key,'runtime-1');await gate('draft');return f.draft},
      setDraft:async (key,text)=>{f.writes.push([key,text]);f.draft=text;await gate('write');return true}},
    requestProfile:async (r,method,params)=>{
      assert.equal(r,f.routes[0]); assert.equal(params.profile,'default')
      f.calls.push([method,params]);await gate(method)
      if(method===readiness) {
        assert.deepEqual(Object.keys(params).sort(),['owner_profile','profile','request_id','schema_version'])
        assert.equal(params.owner_profile,owner.profile);assert.equal(params.schema_version,'smart-dictation.readiness.v1')
        assert.match(params.request_id,/^[a-f0-9]{32}$/)
        const reply=readinessFixture(params.profile,params.request_id)
        f.changeReadiness?.(reply)
        return reply
      }
      assert.equal(params.session_id,'runtime-1')
      if(method==='session.info') return {profile_name:'default',title:'title',...f.info}
      if(method==='session.history') return {messages:f.history,...f.hist}
      assert.equal(method,'llm.oneshot');if(f.reject)throw new Error('sensitive detail');return {text:JSON.stringify({[params.instructions.match(/corrected_[a-f0-9]{12}/)[0]]:'corrected'}),...f.correction}
    }}
  const queryClient = {fetchQuery:({queryFn})=>queryFn({}),removeQueries:()=>{f.removed=true}}
  f.host=host; f.probe=()=>probeCloud(host,f.target,()=>{})
  f.grant=(await f.probe()).binding
  f.env={host,ctx,queryClient,epoch:()=>f.epoch,revision:()=>f.rev,capture:()=>f.target,surface:()=>f.visible,binding:()=>f.grant}
  const c = new CloudController(f.env)
  f.ctx=ctx; f.c=c; f.prepare=()=>c.prepare(selected(ctx.storage,owner)); f.go=async()=>{const {generation:g}=await f.prepare();c.recording(g);await c.transcribe(audio,g)}
  f.n = key => f.calls.filter(([k])=>k===key).length
  return f
}
for(let mask=0;mask<16;mask++) test(`Cloud default, opt-in mask ${mask}: only selected fields reach one session-bound call`,async()=>{
  const f=await fixture({includeInstructions:!!(mask&1),instructions:'brand',includeSoul:!!(mask&2),includeTitle:!!(mask&4),includeHistory:!!(mask&8),historyTurns:1})
  await f.go()
  assert.deepEqual(f.writes,[['runtime-1','typed corrected']]);assert.equal(f.n('llm.oneshot'),1);assert.equal(f.n('/cloud-transcribe'),1);assert.ok(f.removed)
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
    const f=await fixture({includeTitle:true,includeHistory:true,includeSoul:true});mutate(f)
    await assert.rejects(async()=>f.prepare());assert.equal(f.n('/cloud-transcribe')+f.n('llm.oneshot')+f.writes.length,0);f.c.dispose()
 }
})
test('owner, chat, credential generation, preferences and surface changes invalidate every suspended step',async()=>{
 for(const step of ['registry','routes','draft','/cloud-status',readiness,'/soul','session.info','session.history','/cloud-transcribe',`/transcribe/jobs/${job_id}`,'llm.oneshot']) {
  for(const mutate of [f=>f.epoch++,f=>f.gateway={},f=>f.gatewayProfile='other',f=>f.grant=null,f=>f.grant='changed',f=>f.record.workflow='native',f=>f.rev++,f=>f.record.includeSoul=false,f=>f.visible=false,
      f=>f.target={...f.target,storedId:'other'},f=>f.target={...f.target,runtimeId:'other'},f=>f.target={...f.target,owner:{...owner,connectionId:'other'}}]) {
   const f=await fixture({includeSoul:true,includeTitle:true,includeHistory:true});f.block(step)
   const work=f.go().catch(()=>{});await f.enter.promise;const previous=f.target;mutate(f);f.c.observeOwner();f.target=previous;f.cont.resolve();await work
   assert.equal(f.writes.length,0);assert.equal(f.n('llm.oneshot'),Number(step==='llm.oneshot'));assert.equal(f.c.state.raw,'');assert.equal(f.c.state.corrected,'');f.c.dispose()
  }
 }
})
test('no synchronous fallback, mixed receipts, hidden raw insertion or destructive apply',async()=>{
 for(const failure of [{upload:{profile:undefined}},{upload:{job_id:null,raw_transcript:'legacy'}},{job:{job_id:'not-same'}},{job:{profile:'other'}},{job:{session_id:'other'}}]) {
   const f=Object.assign(await fixture(),failure);await f.go();assert.equal(f.n('llm.oneshot')+f.writes.length,0);f.c.dispose()
 }
 for(const correction of [{text:''},{session_id:'other'},{tool_calls:[{}]}]) {
   const f=await fixture();f.correction=correction;await f.go();assert.equal(f.writes.length,0);assert.equal(f.c.state.phase,'raw');f.c.dispose()
 }
 const f=await fixture({autoInsert:false});await f.go();assert.equal(f.writes.length,0);f.draft='edited';await f.c.applyCorrected();assert.equal(f.writes.length,0)
 f.target={...f.target,runtimeId:'other'};f.c.observeOwner();assert.equal(f.c.state.raw,'');f.c.dispose()
})

test('only completed visible pairs: projections override raw, interruptions invalidate provisional replies',async()=>{
  const f=await fixture({includeHistory:true,historyTurns:5})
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
  const f=await fixture({timeoutSeconds:5});const {generation:g}=await f.prepare();f.c.recording(g)
  f.block('/cloud-status');const work=f.c.transcribe(audio,g);await f.enter.promise
  t.mock.timers.tick(5001);await work
  assert.equal(f.c.state.message,'correction_timeout');assert.equal(f.n('llm.oneshot'),0)
  f.cont.resolve();await new Promise(r=>setImmediate(r))
  assert.equal(f.n('llm.oneshot'),0);assert.equal(f.writes.length,0);assert.equal(f.c.pending,0);f.c.dispose()
})
test('non-final prose, foreign envelopes and extra keys never count as correction',async()=>{
  for(const text of ['I need to transcribe the sentence','{"corrected_ffffffffffff":"wrong"}','{"text":"bad","extra":1}','```json\n{}\n```']) {
    const f=await fixture();f.correction={text};await f.go();assert.equal(f.writes.length,0)
    assert.equal(f.c.state.phase,'raw');assert.equal(f.c.state.raw,'raw');assert.equal(f.c.state.corrected,'');f.c.dispose()
  }
})
test('a same-size hidden surface discards tracks on chunks or deadline even without an observer',async()=>{
  for(const event of ['deadline','data']) {
    const f=await fixture();const media=f.c.recorder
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
  const f=await fixture({includeHistory:true,historyTurns:5})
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

test('only identity-bearing Cloud records yield a safe label, opaque grant and exact SDK descriptor',async()=>{
  const f=await fixture()
  const observed=await f.probe()
  assert.equal(observed.route,route);assert.equal(observed.label,'Night owl')
  assert.equal(typeof observed.binding,'string');assert.ok(observed.binding.length)
  assert.doesNotMatch(observed.binding,/agent-id|account|machine|invalid|default/)
  f.sources=[{...source,kind:'remote',label:'Desk 2',tokenPreview:'not identity',tokenSet:true}]
  const relabeled=await f.probe()
  assert.equal(relabeled.binding,f.grant);assert.equal(relabeled.label,'Desk 2')
  f.sources[0].label='https://user@example.invalid/?token=private'
  assert.equal((await f.probe()).label,'Hermes Cloud')
  await f.go();assert.equal(f.writes.length,1)
  for(const patch of [{kind:'ssh'},{kind:'local'},{kind:'remote',cloudMachineId:undefined},
    {cloudAccountId:undefined},{cloudMachineId:' '},{cloudAccountId:1},{url:'ssh://example.invalid'},{url:'http://example.invalid'},
    {url:'https://u:***@example.invalid'},{url:'https://agent.invalid/?auth=secret'}]) {
    f.sources=[{...source,...patch}];await assert.rejects(f.probe(),/^Error: owner_unavailable$/)
  }
  for(const patch of [{cloudAccountId:'second'},{cloudMachineId:'second'},{url:'https://agent.invalid/other'},{url:undefined}]) {
    f.sources=[{...source,...patch}];assert.notEqual((await f.probe()).binding,f.grant)
  }
  f.c.dispose()
})

test('missing, stale or switched grants, gateway profiles and roster changes fail before context or media',async()=>{
  for(const change of [f=>f.grant=null,f=>f.grant='not granted',f=>delete f.env.binding,f=>f.gatewayProfile='other',
    f=>delete f.host.state.gatewayProfile,f=>f.sources[0].cloudMachineId='other',f=>f.sources[0].cloudAccountId='other',
    f=>f.sources[0].url='https://different.invalid',f=>f.record.workflow='native']) {
    const f=await fixture({includeSoul:true,includeTitle:true,includeHistory:true})
    let media=0;f.c.recorder.getMedia=async()=>{media++}
    f.c.recorder.recorderClass=()=>class {}
    change(f);await f.c.recorder.start(selected(f.ctx.storage,owner))
    assert.equal(media,0);assert.deepEqual(f.calls,[]);assert.equal(f.writes.length,0);f.c.dispose()
  }
  const f=await fixture();f.block('routes');const probe=f.probe();await f.enter.promise
  f.sources[0].cloudMachineId='other';f.cont.resolve();await assert.rejects(probe,/owner_unavailable/);f.c.dispose()
})

test('readiness requires matching v1 observations, version, active registration, consent and a usable dashboard',async()=>{
  const f=await fixture(), ready=()=>checkCloudReady(f.env,f.target,f.grant,()=>{})
  assert.deepEqual(await ready(),status);assert.equal(f.n(readiness),1)
  for(const [patch,reason] of [[{ok:false},'backend_unavailable'],[{version:'0.5.3'},'backend_unavailable'],[{version:undefined},'backend_unavailable'],
    [{capabilities:['cloud-contextual-v1']},'backend_unavailable'],[{capabilities:[asyncJob]},'backend_unavailable'],
    [{configured_stt_provider:'local'},'backend_unavailable'],[{stt:{...status.stt,cache_verified:false}},'backend_unavailable'],
    [{transcription_busy:true},'busy'],[{profile:'other'},'owner_unavailable']]) {
    f.status={...status,...patch};await assert.rejects(ready(),{message:reason})
  }
  f.status=status
  for(const change of [r=>r.backend_version='0.5.3',r=>r.profile='other',r=>r.request_id='wrong',r=>r.extra=true,
    r=>r.capabilities=[],r=>r.config.read_state='failed',r=>r.local_stt.selected_provider='local',r=>r.local_stt.library_presence='missing',
    r=>r.correction.configured_task_provider='invalid',r=>r.correction.recovery_declarations='unverified',
    r=>r.task.registration_observed=false,r=>r.task.handle_state='unavailable',r=>r.task.handle_state='inactive',
    r=>r.task.key='other',r=>r.correction.native_requested='off',r=>r.correction.native_consent='missing',
    r=>r.correction.native_policy='invalid',r=>r.correction.task_body='unsupported_present',
    r=>r.correction.destination_bodies='unverified',()=>{throw new Error('private transport detail')}]) {
    f.changeReadiness=change;await assert.rejects(ready(),{message:'registration_unavailable'})
  }
  const nonces=f.calls.filter(([k])=>k===readiness).map(([,p])=>p.request_id)
  assert.equal(new Set(nonces).size,nonces.length)
  assert.equal(f.n('llm.oneshot')+f.n('/cloud-transcribe')+f.writes.length,0);f.c.dispose()
})

test('registry switches during status or registration cannot authorize subsequent reads',async()=>{
  for(const step of ['/cloud-status',readiness]) {
    const f=await fixture({includeSoul:true,includeHistory:true,includeTitle:true});f.block(step)
    const preparing=f.prepare();await f.enter.promise
    f.sources[0].cloudAccountId='other';f.cont.resolve()
    await assert.rejects(preparing,/owner_unavailable/)
    assert.equal(f.n(readiness),Number(step===readiness))
    assert.equal(f.n('/soul')+f.n('session.info')+f.n('session.history'),0);f.c.dispose()
  }
})

test('changes during byte conversion or final consent observation fence the actual audio POST',async()=>{
  for(const change of [f=>f.sources[0].cloudMachineId='other',f=>f.sources[0].cloudAccountId='other',
    f=>f.sources[0].url='https://agent.invalid/new',f=>f.grant=null,f=>f.gatewayProfile='other',f=>f.record.workflow='native',
    f=>f.routes=[{...route,targetProfile:'other'}],f=>f.changeReadiness=r=>r.correction.native_consent='missing']) {
    const f=await fixture(),{generation:g}=await f.prepare();f.c.recording(g)
    const bytes=wait(),started=wait()
    const work=f.c.transcribe({size:audio.size,type:audio.type,arrayBuffer:()=>{started.resolve();return bytes.promise}},g)
    await started.promise;change(f);bytes.resolve(await audio.arrayBuffer());await work
    assert.equal(f.n('/cloud-transcribe')+f.n('llm.oneshot')+f.writes.length,0);f.c.dispose()
  }
})

test('poll, deletion, correction and completion each reject a replaced machine under the same connection ID',async()=>{
  const jobPath=`/transcribe/jobs/${job_id}`
  for(const step of ['/cloud-transcribe',jobPath,'/cloud-status',readiness,'llm.oneshot']) {
    const f=await fixture(),{generation:g}=await f.prepare();f.c.recording(g);f.block(step)
    const work=f.c.transcribe(audio,g);await f.enter.promise
    f.sources[0].cloudMachineId='new-machine';f.cont.resolve();await work
    if(step==='/cloud-transcribe')assert.equal(f.n(jobPath),0)
    if(step===jobPath)assert.deepEqual(f.calls.filter(([p])=>p===jobPath),[[jobPath,'GET']])
    assert.equal(f.n('llm.oneshot'),Number(step==='llm.oneshot'))
    assert.equal(f.writes.length,0);assert.equal(f.c.state.raw,'');assert.equal(f.c.state.corrected,'');f.c.dispose()
  }
})

test('registration or correction failure after ASR retains only the original transcript for explicit review',async()=>{
  for(const change of [f=>f.changeReadiness=r=>r.task.handle_state='inactive',f=>f.changeReadiness=r=>r.correction.native_requested='off',
    f=>f.status={...status,version:'old'},f=>f.reject=true]) {
    const f=await fixture();f.block(`/transcribe/jobs/${job_id}`)
    const work=f.go();await f.enter.promise;change(f);f.cont.resolve();await work
    assert.equal(f.n('llm.oneshot'),Number(!!f.reject));assert.equal(f.writes.length,0)
    assert.equal(f.c.state.phase,'raw');assert.equal(f.c.state.raw,'raw');assert.equal(f.c.state.corrected,'')
    assert.doesNotMatch(f.c.state.message,/sensitive/)
    assert.equal(await f.c.applyRaw(),true);assert.equal(f.draft,'typed raw');assert.equal(await f.c.restore(),true);assert.equal(f.draft,'typed');f.c.dispose()
  }
})

test('timeout after dispatch cannot commit a late success or start an overlapping correction',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const f=await fixture({timeoutSeconds:5});f.block('llm.oneshot')
  const work=f.go();await f.enter.promise;t.mock.timers.tick(5001);await work
  assert.equal(f.c.state.raw,'raw');assert.equal(f.c.state.message,'correction_timeout');assert.equal(f.c.pending,1)
  assert.throws(()=>f.prepare(),/busy/);f.cont.resolve();await new Promise(r=>setImmediate(r))
  assert.equal(f.c.state.phase,'raw');assert.equal(f.c.state.corrected,'');assert.equal(f.writes.length,0)
  assert.equal(f.c.pending,0);assert.equal(f.n('llm.oneshot'),1);f.c.dispose()
})

test('apply and restore revalidate grants and registry after draft reads; stale review text is erased',async()=>{
  for(const action of ['applyRaw','applyCorrected','restore']) for(const change of [f=>f.grant=null,f=>f.sources[0].cloudAccountId='other',f=>f.gatewayProfile='other']) {
    const f=await fixture({autoInsert:action==='restore'});await f.go();const before=f.writes.length
    f.block('draft');const work=f.c[action]();await f.enter.promise;change(f);f.cont.resolve()
    await assert.rejects(work,/owner_unavailable/);assert.equal(f.writes.length,before)
    assert.equal(f.c.state.raw,'');assert.equal(f.c.state.corrected,'');assert.equal(f.c.state.applied,null);f.c.dispose()
  }
})

test('an intervening edit after the synchronous write never becomes a restore snapshot or a reported restoration',async()=>{
  for(const action of ['applyCorrected','restore']) {
    const f=await fixture({autoInsert:action==='restore'});await f.go();f.block('write')
    const work=f.c[action]();await f.enter.promise;f.draft='user edit';f.cont.resolve()
    assert.equal(await work,false);assert.equal(f.c.state.message,'draft_changed');assert.equal(f.c.state.phase,'review')
    assert.equal(f.c.state.applied,null);assert.equal(await f.c.restore(),false);assert.equal(f.draft,'user edit')
    assert.equal(f.c.state.raw,'raw');assert.equal(f.c.state.corrected,'corrected');f.c.dispose()
  }
})


test('concurrent apply and restore gestures each claim one draft write before any await',async()=>{
  const f=await fixture({autoInsert:false});await f.go()
  assert.deepEqual(await Promise.all([f.c.applyCorrected(),f.c.applyRaw()]),[true,false])
  assert.deepEqual(await Promise.all([f.c.restore(),f.c.restore()]),[true,false])
  assert.deepEqual(f.writes,[['runtime-1','typed corrected'],['runtime-1','typed']]);f.c.dispose()
})

test('a profile remap cannot inherit a pending metadata, job, correction or draft operation',async()=>{
  const jobPath=`/transcribe/jobs/${job_id}`
  for(const step of ['/cloud-status',readiness,'/cloud-transcribe',jobPath,'llm.oneshot','draft']) {
    const f=await fixture({autoInsert:false})
    if(step==='draft') await f.go()
    f.block(step)
    const work=step==='draft' ? assert.rejects(f.c.applyRaw(),/owner_unavailable/) :
      ['/cloud-status',readiness].includes(step) ? assert.rejects(f.prepare(),/owner_unavailable/) : f.go()
    await f.enter.promise;f.routes=[{...route,targetProfile:'other'}];f.cont.resolve();await work
    if(step==='/cloud-status')assert.equal(f.n(readiness),0)
    if(step==='/cloud-transcribe')assert.equal(f.n(jobPath),0)
    if(step===jobPath)assert.deepEqual(f.calls.filter(([p])=>p===jobPath),[[jobPath,'GET']])
    assert.equal(f.writes.length,0);assert.equal(f.c.state.corrected,'');f.c.dispose()
  }
})


test('a lost grant erases private state in the first cancellation notification',async()=>{
  const f=await fixture();await f.go();const seen=[]
  f.c.subscribe(state=>seen.push([state.raw,state.corrected,state.applied]));f.grant=null;f.c.observeOwner()
  assert.deepEqual(seen,[['','',null]]);f.c.dispose()
})

test('title metadata never contributes cached prompts to correction when SOUL is off',async()=>{
  const f=await fixture({includeTitle:true,includeSoul:false})
  f.info={system_prompt:'private cached profile text',tools:['private tool']}
  await f.go()
  assert.equal(f.n('session.info'),1);assert.equal(f.n('/soul'),0)
  const p=f.calls.find(([k])=>k==='llm.oneshot')[1]
  assert.deepEqual(JSON.parse(p.input).reference,{session_title:'title'})
  assert.doesNotMatch(JSON.stringify(p),/private/)
  f.c.dispose()
})
