import test from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
import {mkdir,access,readFile} from 'node:fs/promises'
import path from 'node:path'
import {act,createElement as el,StrictMode} from 'react'
import {createRoot} from 'react-dom/client'
import {JSDOM} from 'jsdom'
import {DictationController} from '../src/core.mjs'

const source=process.env.HERMES_NATIVE_SOURCE
const focusStubs = `export const isElementInHiddenPane=()=>false, queryAllVisible=()=>[], queryVisible=()=>null,
  $hoveredTreeGroup={get:()=>null}, $floatingComposerOwner={get:()=>null}, subscribePreviewAnnotateHandoff=()=>()=>{},
  dataUrlToBlob=()=>null, RICH_INPUT_SLOT='fixture', newSessionDraftAnnouncedFor=()=>false,
  pendingNewSessionDraftKey=()=>null, placeCaretEnd=()=>{};`
let available=Boolean(source);if(available)try{await access(source+'/apps/desktop/src/app/chat/composer/focus.ts')}catch{available=false}
test('native synchronous draft bus never writes a switched primary session', {skip:!available},async()=>{
  const dom=new JSDOM('<div></div>',{url:'http://localhost'});globalThis.window=dom.window;globalThis.document=dom.window.document;globalThis.CustomEvent=dom.window.CustomEvent
  await mkdir('tests/.ui-fixture',{recursive:true})
  await build({entryPoints:[source+'/apps/desktop/src/app/chat/composer/focus.ts'],outfile:'tests/.ui-fixture/native-focus.mjs',bundle:true,format:'esm',platform:'node',plugins:[{name:'isolate-native-dependencies',setup(b){
    b.onResolve({filter:/^@\/|^\.\/floating-state$|^\.\/rich-editor$/},a=>({path:a.path,namespace:'native-fixture'}))
    b.onLoad({filter:/.*/,namespace:'native-fixture'},()=>({contents:focusStubs,loader:'js'}))
  }}]})
  const bus=await import('./.ui-fixture/native-focus.mjs')
  let active='A';const drafts={A:'A original',B:'B private draft'}
  const off=bus.onComposerDraftRequests({getIds:()=>[active],isActive:()=>true},{read:()=>drafts[active],write:t=>{drafts[active]=t;return true}})
  const capture=()=>({owner:{connectionId:'local',profile:'default'},storedId:active,runtimeId:'runtime-'+active,activeConnectionId:'local',activeProfile:'default'})
  let controller
  controller=new DictationController({capture,routes:async()=>[{connectionId:'local',mode:'local',profile:'default',targetProfile:'default'}],status:async()=>({ok:true,profile:'default',stt:{provider:'local',available:true}}),getDraft:async id=>(await bus.requestComposerGetDraft([id]))?.text??null,
    setDraft:(id,text)=>{const answer=bus.requestComposerSetDraft([id],text);assert.equal(drafts.A,'A original A transcript');queueMicrotask(()=>{active='B';controller.observeOwner()});return answer},
    insertText:()=>{throw new Error('deferred surface-only insertion forbidden')},rpc:async()=>({text:'A transcript'}),stopRecording:()=>{}})
  const prepared=await controller.prepare({});await controller.correct('A transcript',prepared.generation)
  assert.equal(drafts.A,'A original A transcript');assert.equal(drafts.B,'B private draft')
  // Direct ID-addressed request also refuses a primary now showing another id.
  assert.equal(await bus.requestComposerSetDraft(['A'],'late text'),false);assert.equal(drafts.B,'B private draft')
  off();controller.dispose();dom.window.close()
})

// Real SDK address resolution, session context (when supported), and draft bus.
// The stores, composer handlers, transport and UI primitives are isolated fixtures.
async function localPlugin() {
  const native = path.resolve(source,'apps/desktop/src')
  const scope = path.join(native,'app/chat/composer/scope.tsx')
  const supportsSlots = await access(path.join(native,'app/chat/composer/composer-top-slot.tsx')).then(()=>true,()=>false)
  const sdk = `export * from './tests/sdk-fixture.mjs'
    export const COMPOSER_AREAS={actions:'composer.actions',top:'composer.top'}
    export const useGatewayActivationEpoch=undefined, gatewayActivationEpoch=undefined
    ${supportsSlots ? `export {useComposerSession} from ${JSON.stringify(scope)}` : 'export const useComposerSession=undefined'}`
  const contents = `export {default as plugin, app as runtime} from './src/plugin.jsx'
    export {host,atom} from '@hermes/plugin-sdk'
    export {composerHost} from ${JSON.stringify(path.join(native,'sdk/composer.ts'))}
    export {onComposerDraftRequests} from '@/app/chat/composer/focus'
    ${supportsSlots ? `export {ComposerSessionProvider} from ${JSON.stringify(scope)}` : ''}`
  await mkdir('tests/.ui-fixture',{recursive:true})
  await build({stdin:{contents,resolveDir:process.cwd()},outfile:'tests/.ui-fixture/local-plugin.mjs',bundle:true,
    format:'esm',platform:'node',external:['react','react/jsx-runtime'],plugins:[{name:'local-sdk',setup(b){
      b.onLoad({filter:/[\\/]src[\\/]plugin\.jsx$/},async a=>({contents:await readFile(a.path,'utf8')+'\nexport {app}',loader:'jsx',resolveDir:path.dirname(a.path)}))
      b.onResolve({filter:/^@hermes\/plugin-sdk$/},()=>({path:'sdk',namespace:'fixture'}))
      b.onLoad({filter:/.*/,namespace:'fixture'},()=>({contents:sdk,resolveDir:process.cwd()}))
      b.onResolve({filter:/^@\/app\/chat\/composer\/focus$/},()=>({path:path.join(native,'app/chat/composer/focus.ts')}))
      b.onResolve({filter:/^@\/|^\.\/floating-state$|^\.\/rich-editor$/},()=>({path:'deps',namespace:'stub'}))
      b.onLoad({filter:/.*/,namespace:'stub'},()=>({contents:focusStubs+`
        export const $activeSessionId={get:()=>null}, $selectedStoredSessionId={get:()=>null},
          $sessionStates={get:()=>({'runtime-1':{storedSessionId:'saved-1'},'saved-1':{storedSessionId:'saved-2'}})},
          freshDraftScope=()=>'__new__:fixture', takeSessionDraft=()=>{throw Error('unexpected stash read')},
          mainComposerScope={}, $messages={}, $activeSessionAwaitingInput={};`}))
    }}]})
  return import('./.ui-fixture/local-plugin.mjs')
}

test('registered local controller requires one exact top slot before using the native draft bus',{skip:!available},async()=>{
  const dom = new JSDOM('<div id="root"></div>',{url:'http://localhost'})
  Object.assign(globalThis,{window:dom.window,document:dom.window.document,CustomEvent:dom.window.CustomEvent,IS_REACT_ACT_ENVIRONMENT:true})
  const fixture = await localPlugin()
  const {host,composerHost,onComposerDraftRequests,ComposerSessionProvider} = fixture
  const root = createRoot(document.getElementById('root')), cleanup = [], slots = {}, calls = []
  const saved = {sessionId:'runtime-1',storedSessionId:'saved-1'}, fresh = {sessionId:null,storedSessionId:null}
  const other = {sessionId:'runtime-2',storedSessionId:'saved-2'}
  let hidden = saved, focused = saved, draft = 'original', answer = {text:'corrected'}
  function listen(name, current) {
    cleanup.push(onComposerDraftRequests({isActive:()=>name==='focused',getIds:()=>{
      const slot = current()
      return !slot ? [] : slot.sessionId === null ? ['__new__:fixture'] : [slot.sessionId,slot.storedSessionId]
    }},{read:()=>{calls.push('read:'+name);return name==='focused'?draft:'private'},
      write:text=>{calls.push('write:'+name);if(name==='focused')draft=text;return true}}))
  }
  listen('hidden',()=>hidden);listen('focused',()=>focused)
  host.composer = composerHost
  host.state.gatewayProfile = fixture.atom('default')
  host.requestProfile = async (route,method,params)=>{calls.push([method,JSON.parse(params.input).transcript]);return answer}
  fixture.plugin.register({i18n:{register(){},t:k=>k},storage:{get:(_,fallback)=>fallback},register:r=>slots[r.id]=r,
    onDispose:fn=>cleanup.push(fn),rest:async()=>{calls.push('status');return {ok:true,profile:'default',stt:{provider:'local',available:true}}}})
  const c = fixture.runtime.controller
  const refuse = async () => {
    const count = calls.length
    await assert.rejects(c.correctDraft({}),/owner_unavailable/)
    assert.equal(c.state.message,'owner_unavailable');assert.equal(calls.length,count)
  }
  const mount = async (extra=null, first=focused) => {
    hidden = extra
    const pane = (slot,key)=>slot && el(ComposerSessionProvider,{key,value:slot},el(slots['cloud-contextual'].render))
    await act(async()=>root.render(el(StrictMode,null,pane(extra,'hidden'),pane(first,'main'))))
  }
  const cleared = () => {
    assert.equal(c.state.message,'owner_unavailable'); assert.equal(c.state.raw,'');assert.equal(c.state.corrected,'')
    assert.equal(c.state.applied,null);assert.equal(c.target,null)
  }
  try {
    // The first registered, inactive listener really wins an unguarded request.
    assert.equal(await composerHost.getDraft('saved-1'),'private')
    assert.equal(await composerHost.setDraft('saved-1','probe'),true)
    assert.deepEqual(calls.splice(0),['read:hidden','write:hidden'])
    await refuse() // no mounted slot, including the legacy SDK without the hook
    if (!ComposerSessionProvider) return
    assert.equal(slots['cloud-contextual'].area,'composer.top')
    for (const slot of [saved,{...saved,sessionId:'foreign',profile:'other'}, {...saved,storedSessionId:'other'},
      {...other,sessionId:'saved-1'}, {...other,storedSessionId:'runtime-1'}, 'saved-1']) {
      await mount(slot);await refuse()
    }
    for (const mismatch of [other,{...saved,profile:'other'},{...saved,connectionId:'remote'}]) {
      await mount(null,mismatch);await refuse()
    }
    await mount();const s=host.state
    s.profile.set('foreign');await refuse();s.profile.set('default')
    s.gatewayProfile.set('foreign');await refuse();s.gatewayProfile.set('default')
    s.connectionId.set('remote');await refuse();s.connectionId.set('local')
    assert.deepEqual(calls,[])
    // An unmounted runtime named 'saved-1' is mapped to the other pane's
    // stored id. Addressing the verified runtime avoids that second lookup.
    await mount(other);assert.equal(await composerHost.getDraft('saved-1'),'private');calls.length=0
    await c.correctDraft({});assert.equal(draft,'corrected')
    assert.deepEqual(calls.splice(0),['read:focused','status',['llm.oneshot','original'],'read:focused','write:focused','read:focused'])
    assert.equal(await c.restore(),true);assert.equal(draft,'original')
    await c.correctDraft({});calls.length=0
    await mount(saved);cleared();await mount();assert.equal(await c.restore(),false);assert.deepEqual(calls,[])
    await c.correctDraft({autoInsert:false});calls.length=0
    s.focusedSessionOwner.set({connectionId:'local',profile:'default'});assert.equal(c.state.phase,'review')
    s.focusedSessionId.set('runtime-2');s.focusedSessionId.set('runtime-1');cleared()
    await assert.rejects(c.applyCorrected(),/owner_unavailable/);assert.deepEqual(calls,[])
    const status = fixture.runtime.ctx.rest, checking = Promise.withResolvers(), resume = Promise.withResolvers()
    fixture.runtime.ctx.rest = async () => {checking.resolve();await resume.promise;return status()}
    const preparing = c.correctDraft({});await checking.promise
    await mount(saved);cleared();await mount();resume.resolve()
    await assert.rejects(preparing,/owner_unavailable/);assert.deepEqual(calls.splice(0),['read:focused','status'])
    fixture.runtime.ctx.rest = status
    const dispatched = Promise.withResolvers(), late = Promise.withResolvers()
    answer = late.promise
    const rpc = host.requestProfile
    host.requestProfile = (...args)=>{dispatched.resolve();return rpc(...args)}
    const pending = c.correctDraft({});await dispatched.promise
    await mount(null,null);cleared();await mount();late.resolve({text:'late'});await pending;cleared()
    assert.deepEqual(calls.splice(0),['read:focused','status',['llm.oneshot','corrected']])
    focused=fresh;s.focusedSessionId.set(null);s.focusedStoredSessionId.set(null)
    await mount(fresh);await refuse();await mount(other);answer={text:'new draft'}
    await c.correctDraft({});assert.equal(draft,'new draft');assert.equal(await c.restore(),true)
    s.focusedStoredSessionId.set('new');s.focusedStoredSessionId.set(null);cleared()
    assert.ok(!calls.some(item=>String(item).includes('hidden')))
  } finally {
    await act(async()=>root.unmount());for(const fn of cleanup.reverse())fn();dom.window.close()
  }
})
