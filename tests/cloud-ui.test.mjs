import { test } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { cloudCopy } from '../src/cloud-copy.mjs'
import { locales } from '../src/locales.mjs'

const tools = process.env.SD_HEADLESS_MODULES
const copy = locales.en

test('Cloud uses only the SDK top contribution, without host markup or action pairing', async () => {
  const ui = await readFile('src/cloud-ui.jsx','utf8')
  const plugin = await readFile('src/plugin.jsx','utf8')
  assert.match(ui, /SDK\.useComposerSession\(\)/)
  assert.doesNotMatch(ui, /MutationObserver|ResizeObserver|querySelector|\.closest\(|document\.|data-slot|portal-composer|<style|jsx\('style'/)
  assert.doesNotMatch(plugin, /CloudAction|cloud-action/)
  assert.deepEqual(Object.keys(cloudCopy.en).sort(), Object.keys(cloudCopy.ko).sort())
  for (const lang of ['en','ko']) for (const [key, text] of Object.entries(cloudCopy[lang])) {
    assert.ok(text.trim()); assert.equal(locales[lang][key], text, lang + '.' + key)
  }
})

// Real React + Radix portals; only the registered top slot gets a session.
// All backend replies, drafts, media and connection descriptors are synthetic.
async function fixture(require) {
  const popover = require.resolve('@radix-ui/react-popover')
  const sdk = (await readFile('tests/sdk-fixture.mjs','utf8')).replace(/^export const (COMPOSER_AREAS|Popover|PopoverTrigger|PopoverContent|usePluginI18n)\s*=.*$/gm,'') + `
    import * as Radix from ${JSON.stringify(popover)}
    import {createContext, useContext} from 'react'
    export const Popover=Radix.Root, PopoverTrigger=Radix.Trigger
    export const PopoverContent=props=>createElement(Radix.Portal,null,createElement(Radix.Content,props))
    export const COMPOSER_AREAS={actions:'composer.actions',top:'composer.top'}
    export const ComposerSession=createContext(null), useComposerSession=()=>useContext(ComposerSession)
    export const epoch=atom(1), gatewayActivationEpoch=epoch.get, useGatewayActivationEpoch=()=>useValue(epoch)
    export const usePluginI18n=()=>key=>window.messages[window.language][key] || key
  `
  const contents = `
    import plugin from './desktop/plugin.js'
    import {readinessFixture} from './tests/readiness-fixture.mjs'
    import {host,atom,queryClient,ComposerSession,epoch} from '@hermes/plugin-sdk'
    import {createRoot} from 'react-dom/client'
    import {createElement as h,StrictMode} from 'react'
    const owner={connectionId:'cloud-fixture-key',profile:'default'}, gateway={}
    const calls=window.calls={media:0,posts:0,models:0,context:[],reads:[],writes:[],released:0,status:0,checks:0,saves:0,unexpected:0}
    const reject=()=>{calls.unexpected++;throw Error('unexpected request')}
    const state=window.atoms=host.state
    state.focusedSessionOwner.set(owner); state.connectionId.set(owner.connectionId)
    state.gateway=atom('open'); state.gatewayProfile=atom(owner.profile)
    window.epoch=epoch; window.language='en'
    const source=window.source={id:owner.connectionId,kind:'cloud',label:'Fixture Cloud',cloudAccountId:'private-account-key',cloudMachineId:'private-machine-key'}
    host.getGateway=()=>gateway;host.connections=async()=>[source]
    host.profileRoutes=async id=>id===source.id?[{...owner,targetProfile:owner.profile,mode:'remote'}]:reject()
    const drafts=window.drafts={'saved-1':'draft','saved-2':'other private draft'}
    const address=key=>({'runtime-1':'saved-1','runtime-2':'saved-2','saved-1':'saved-2'})[key] || key
    host.composer={getDraft:async key=>{calls.reads.push(key);return drafts[address(key)]??null},
      setDraft:async(key,text)=>{calls.writes.push([address(key),text]);drafts[address(key)]=text;return true},insertText:reject,submit:reject}
    const pause=async name=>{if(window.block===name){window.block=null;await new Promise(resolve=>window.resume=()=>{window.resume=null;resolve()})}}
    host.requestProfile=async(route,method,p)=>{
      if(route.connectionId!==source.id||route.profile!==owner.profile||p.profile!==owner.profile)return reject()
      if(method==='plugin.smart-dictation.readiness') {
        if('session_id' in p || p.owner_profile!==owner.profile) return reject()
        calls.checks++; await pause('check')
        const reply=readinessFixture(p.profile,p.request_id)
        if(window.problem==='registration')reply.task.handle_state='inactive'
        return reply
      }
      if(p.session_id!==state.focusedSessionId.get())return reject()
      if(method==='session.info'){calls.context.push('title');return {profile_name:owner.profile,title:'sample'}}
      if(method==='session.history'){calls.context.push('history');return {messages:[{role:'user',text:'fixture'},{role:'assistant',text:'response'}]}}
      if(method!=='llm.oneshot')return reject()
      calls.models++; await pause('model')
      if(window.problem==='model')throw Error('private-provider-error')
      return {text:JSON.stringify({[p.instructions.match(/corrected_[a-f0-9]{12}/)[0]]:'fixed'})}
    }
    queryClient.fetchQuery=({queryFn})=>queryFn({})
    Object.defineProperty(navigator,'mediaDevices',{value:{getUserMedia:async()=>{
      calls.media++;await pause('media')
      if(window.problem==='permission')throw new DOMException('denied','NotAllowedError')
      return {getTracks:()=>[{stop(){calls.released++}}]}
    }}})
    window.MediaRecorder=class {
      static isTypeSupported(){return true}
      start(){this.state='recording'}
      stop(){this.state='inactive';this.ondataavailable({data:new Blob(['fixture'])});queueMicrotask(()=>this.onstop())}
    }
    let prefs={workflow:'contextual',startOnClick:true,timeoutSeconds:5,includeTitle:true,includeHistory:true,historyTurns:1}
    const key='settings:'+JSON.stringify([owner.connectionId,owner.profile])
    const slots={}, cleanup=[]
    const reg={i18n:{register:messages=>window.messages=messages,t:k=>k},register:v=>{slots[v.id]=v},onDispose:fn=>cleanup.push(fn),
      addEventListener:(target,name,fn)=>{target.addEventListener(name,fn);cleanup.push(()=>target.removeEventListener(name,fn))},
      storage:{get:(k,d)=>k===key?prefs:d,set:()=>{calls.saves++}},
      rest:async(url,opts)=>{
        if(!url.endsWith('?owner_profile=default'))return reject()
        const common={profile:'default',ok:true}, job_id='0123456789abcdef'
        if(url.startsWith('/cloud-status?')) {
          calls.status++
          return {...common,version:window.problem==='version'?'0.5.3':'0.6.0',configured_stt_provider:'smart_dictation',
            transcription_busy:window.problem==='busy',capabilities:['cloud-contextual-v1','async-transcription-v1'],max_audio_bytes:12582912,
            stt:{provider:'local',model:'small',language:'ko',available:true,cache_verified:true}}
        }
        if(url.startsWith('/soul?')){calls.context.push('soul');return {...common,soul:'fixture'}}
        if(url.startsWith('/cloud-transcribe?')){if(opts.method!=='POST'||!opts.upload?.bytes)return reject();calls.posts++;return {...common,job_id,state:'queued'}}
        if(url.startsWith('/transcribe/jobs/'))return {...common,job_id,state:'done',raw_transcript:'original'}
        return reject()
      }}
    plugin.register(reg)
    if(slots['cloud-contextual']?.area!=='composer.top'||slots['cloud-action'])throw Error('incorrect contribution')
    window.dispose=()=>cleanup.reverse().forEach(fn=>fn())
    window.preferences=value=>{prefs=value;window.dispatchEvent(new StorageEvent('storage',{key:'hermes.plugin.smart-dictation.'+key}))}
    window.focusPane=i=>{state.focusedSessionId.set(i?'runtime-'+i:null);state.focusedStoredSessionId.set(i?'saved-'+i:null)}
    const root=createRoot(document.getElementById('root'))
    const pane=(i,session,hidden=false)=><section id={'pane'+i} key={i} hidden={hidden}>
      <div className="top"><ComposerSession.Provider value={session}>{h(slots['cloud-contextual'].render)}</ComposerSession.Provider></div>
      <div><button aria-label="Native microphone">Native</button>{h(slots.launcher.render)}<button>Send</button></div>
    </section>
    window.renderPanes=(extra=null,first=true)=>root.render(<StrictMode>
      {first&&pane(1,{sessionId:'runtime-1',storedSessionId:'saved-1'})}
      {pane(2,{sessionId:'runtime-2',storedSessionId:'saved-2'})}
      {extra&&pane(3,extra,true)}
    </StrictMode>)
    window.renderPanes()
  `
  const {outputFiles} = await build({stdin:{contents, resolveDir:process.cwd(), loader:'jsx'}, jsxFactory:'h',
    alias:{react:path.resolve('node_modules/react'),'react-dom':path.resolve('node_modules/react-dom')},
    bundle:true, write:false, platform:'browser', define:{'process.env.NODE_ENV':'"development"'}, plugins:[{name:'offline-sdk', setup(b){
      b.onResolve({filter:/^@hermes\/plugin-sdk$/},()=>({path:'sdk',namespace:'fake'}))
      b.onLoad({filter:/.*/,namespace:'fake'},()=>({contents:sdk,resolveDir:path.resolve('tests')}))
    }}]})
  return outputFiles[0].text
}

test('saved Cloud composer · split views, consent, readiness, cancellation and original recovery', {skip:!tools}, async t => {
  const require = createRequire(path.resolve(tools,'package.json'))
  const load = name => import(pathToFileURL(require.resolve(name)).href)
  const executablePath = process.env.SMART_DICTATION_CHROMIUM
  const chromium = executablePath ? {executablePath:async()=>executablePath,
    args:['--disable-background-networking','--disable-gpu','--no-first-run','--disable-extensions','--use-fake-device-for-media-stream']}
    : (await load('@sparticuz/chromium')).default
  const puppeteer = (await load('puppeteer-core')).default, script = await fixture(require)
  const browser = await puppeteer.launch({args:chromium.args,headless:'shell',executablePath:await chromium.executablePath()})
  t.after(()=>browser.close())
  const panel = '[role="dialog"]', main = '#pane1 .top button:first-child', options = '#pane1 .top button[aria-expanded]'
  const stop = '#pane1 .top button[aria-label="' + copy.stop + '"]'
  const quick = '#pane1 .top button[aria-label$="' + copy.start + '"]'
  const openOnly = '#pane1 .top button[aria-label$="' + copy.openPanel + '"]'
  const run = async (name, fn) => t.test(name, async () => {
    const page = await browser.newPage(), errors=[]
    page.on('pageerror', e=>errors.push(e.message))
    page.on('console', m=>{if(m.type()==='error'||m.type()==='warn')errors.push(m.text())})
    page.setDefaultTimeout(4500)
    try {
      await page.setOfflineMode(true)
      await page.setContent('<style>body{font:14px sans-serif;margin:12px}#root{margin-top:350px;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}button{min-height:28px}textarea{width:100%;box-sizing:border-box}[role=dialog]{background:Canvas;color:CanvasText}</style><div id="root"></div>')
      await page.addScriptTag({content:script})
      const wait = sel=>page.waitForSelector(sel,{visible:true})
      const gone = sel=>page.waitForSelector(sel,{hidden:true})
      const click = async sel=>{await wait(sel);await page.click(sel)}
      const shown = text=>page.waitForFunction(text=>document.querySelector('[role=dialog]')?.innerText.includes(text),{},text)
      const press = async text=>{
        const handle=await page.waitForFunction(text=>[...document.querySelectorAll('[role=dialog] button')].find(b=>b.textContent===text&&!b.disabled),{},text)
        await handle.asElement().click();await handle.dispose()
      }
      const allow = async ()=>{await click(openOnly); await press(copy.cloudAllow); await wait(quick); await gone(panel)}
      const record = async ()=>{await click(quick); await wait(stop); await click(stop)}
      const frame = ()=>page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))))
      await wait(openOnly)
      await fn({page,wait,gone,click,press,shown,allow,record,frame})
      assert.deepEqual(await page.evaluate(()=>[calls.unexpected,calls.saves,[...document.querySelectorAll('button[aria-label="Native microphone"]')].filter(b=>b.getClientRects().length&&!b.disabled).length]),[0,0,2])
      assert.deepEqual(errors,[])
    } catch (e) {
      throw new Error(JSON.stringify([e.message,errors,await page.evaluate(()=>[document.body.innerText,window.calls])]),{cause:e})
    } finally { await page.close() }
  })

  await run('first click only opens disclosure; no context or media on grant; quick start and revoke',async ({page,wait,gone,click,press,shown,frame})=>{
    assert.equal(await page.$('#pane2 .top button'),null)
    assert.deepEqual(await page.evaluate(()=>[calls.status,calls.checks]),[0,0])
    await click(main); await shown(copy.cloudAllow)
    const text=await page.$eval(panel,el=>el.innerText)
    for (const item of ['Fixture Cloud','default',copy.contextTitleLabel,copy.contextHistory,copy.cloudRisk,copy.cloudTransfer,copy.cloudScope]) assert.ok(text.includes(item),item)
    assert.doesNotMatch(text,/private-|cloud-fixture-key|SOUL|saved-1|runtime-1/)
    await page.evaluate(()=>[...document.querySelectorAll('[role=dialog] button')].find(b=>b.textContent===messages.en.cloudAllow).click())
    assert.equal(await page.$(quick),null)
    await press(copy.cloudAllow); await gone(panel); await wait(quick)
    await page.$eval(quick,button=>button.click()); await frame()
    await click(options); await shown(copy.cloudRevoke); await page.keyboard.press('Escape'); await gone(panel)
    assert.deepEqual(await page.evaluate(()=>[calls.media,calls.posts,calls.models,calls.reads,calls.context,calls.writes]),[0,0,0,[],[],[]])
    await click(quick); await wait(stop); assert.equal(await page.$(panel),null)
    assert.equal(await page.$eval(stop,b=>b.textContent),copy.cloudStop)
    await click(stop); await page.waitForFunction(()=>calls.writes.length===1); await wait(quick)
    assert.deepEqual(await page.evaluate(()=>[calls.media,calls.released,calls.posts,calls.models,calls.context.sort(),calls.writes,drafts['saved-2']]),
      [1,1,1,1,['history','title'],[['saved-1','draft fixed']],'other private draft'])
    await click(options); await press(copy.restore); await shown(copy.error_restored)
    assert.equal(await page.evaluate(()=>drafts['saved-1']),'draft')
    await press(copy.cloudRevoke);await gone(panel);await click(openOnly);await shown(copy.cloudAllow)
    assert.equal(await page.evaluate(()=>calls.media),1)
  })

  await run('manual mode requires Start; Korean and English panels fit split widths',async ({page,wait,gone,click,press,shown,frame})=>{
    for (const lang of ['en','ko']) {
      const l=locales[lang]
      await page.evaluate(lang=>{window.language=lang;source.label='Fixture-'+ 'a'.repeat(66);preferences({workflow:'contextual',startOnClick:false})},lang)
      await frame(); await click(main); await shown(l.cloudAllow)
      await shown(l.cloudNoReferences);await shown(l.cloudManual)
      for (const width of [390,820,1280]) {
        await page.setViewport({width,height:800}); await frame()
        const bounds=await page.evaluate(()=>{
          const pane=document.querySelector('#pane1'),buttons=[...pane.querySelectorAll('button')],dialog=document.querySelector('[role=dialog]'),box=dialog.getBoundingClientRect()
          return [innerWidth,buttons.every(b=>b.getBoundingClientRect().right<=pane.getBoundingClientRect().right+1),
            box.left>=0 && box.right<=innerWidth+1 && box.top>=0 && box.bottom<=innerHeight+1,dialog.scrollWidth<=dialog.clientWidth+1]
        })
        assert.deepEqual(bounds,[width,true,true,true])
      }
      await press(l.cloudAllow); await shown(l.start)
      assert.equal(await page.evaluate(()=>calls.media),0)
      await page.keyboard.press('Escape');await gone(panel)
    }
    await page.focus(main);await page.keyboard.down('Enter');await wait(panel);await page.keyboard.down('Enter');await page.keyboard.up('Enter')
    assert.equal(await page.evaluate(()=>calls.media),0)
    await press(locales.ko.start);await gone(panel);await click('#pane1 button[aria-label="'+locales.ko.stop+'"]')
    await page.waitForFunction(()=>calls.writes.length===1)
    assert.deepEqual(await page.evaluate(()=>[calls.media,calls.context,calls.models]),[1,[],1])
  })

  await run('busy, old backend, missing registration and denied microphone are recoverable',async ({page,click,press,shown,wait,gone})=>{
    await page.evaluate(()=>window.problem='busy'); await click(options); await shown(copy.cloudBusy)
    for(const [problem,reason] of [['version',copy.cloudBackend],['registration',copy.cloudRegistration],['',copy.cloudAllow]]) {
      await page.evaluate(value=>window.problem=value,problem); await press(copy.cloudCheck); await shown(reason)
    }
    assert.deepEqual(await page.evaluate(()=>[calls.media,calls.context,calls.posts,calls.models]),[0,[],0,0])
    await press(copy.cloudAllow);await gone(panel);await page.evaluate(()=>window.problem='busy');await click(quick);await shown(copy.cloudBusy)
    assert.equal(await page.evaluate(()=>calls.media),0)
    await page.evaluate(()=>window.problem='permission');await press(copy.cloudCheck);await shown(copy.start);await press(copy.start)
    await shown(copy.error_microphone_unavailable);await page.evaluate(()=>window.problem='');await press(copy.cloudCheck);await wait(quick)
    assert.deepEqual(await page.evaluate(()=>[calls.media,calls.posts,calls.writes]),[1,0,[]])
  })

  await run('hiding a recording pane releases the microphone without uploading',async ({page,click,allow,wait})=>{
    await allow(); await click(quick); await wait(stop)
    await page.$eval('#pane1', node => {node.hidden=true})
    await page.waitForFunction(()=>calls.released===1)
    await page.$eval('#pane1', node => {node.hidden=false})
    await wait(openOnly)
    assert.deepEqual(await page.evaluate(()=>[calls.posts,calls.models,calls.writes]),[0,0,[]])
  })

  await run('hidden duplicate stored, runtime or alias mounts reject all; unrelated panes stay independent',async ({page,click,allow,wait,gone,frame})=>{
    await allow(); await click(quick); await wait(stop)
    for (const entry of [{sessionId:'other',storedSessionId:'saved-1',profile:'other'}, {sessionId:'runtime-1',storedSessionId:'other'},
      {sessionId:'saved-1',storedSessionId:'other'}, {sessionId:null,storedSessionId:'saved-1'}, 'saved-1']) {
      await page.evaluate(entry=>renderPanes(entry),entry); await gone(main);await frame()
      assert.equal(await page.$('.top button'),null)
      await page.evaluate(()=>renderPanes());await wait(openOnly)
    }
    assert.deepEqual(await page.evaluate(()=>[calls.released,calls.posts,calls.models,calls.writes]),[1,0,0,[]])
    await page.evaluate(()=>focusPane(2)); await wait('#pane2 .top button'); await gone(main)
    await page.evaluate(()=>focusPane(0)); await gone('.top button')
    for(const prefs of [undefined, {workflow:'native'}, {workflow:'inherit',workflowSchema:1},{startOnClick:true}]) {
      await page.evaluate(value=>{preferences(value);focusPane(1)},prefs);await frame();assert.equal(await page.$('.top button'),null)
    }
    await page.evaluate(()=>{atoms.gatewayProfile.set('other');preferences({workflow:'contextual'})});await frame();assert.equal(await page.$(main),null)
    await page.evaluate(()=>atoms.gatewayProfile.set('default'));await wait(openOnly)
    await page.evaluate(()=>{source.kind='ssh';epoch.set(2)});await frame();assert.equal(await page.$(main),null)
  })

  await run('A→B→A, gateway profile, config, epoch and unmount synchronously revoke',async ({page,allow,wait,click,frame})=>{
    for (const change of ['focus','gatewayProfile','profile','preferences','epoch','unmount']) {
      await allow();await click(quick);await wait(stop)
      const released=await page.evaluate(change=>{
        const before=calls.released
        if(change==='focus'){focusPane(2);focusPane(1)}
        if(change==='gatewayProfile'){atoms.gatewayProfile.set('other');atoms.gatewayProfile.set('default')}
        if(change==='profile'){atoms.profile.set('other');atoms.profile.set('default')}
        if(change==='preferences'){preferences({workflow:'native'});preferences({workflow:'contextual'})}
        if(change==='epoch')epoch.set(epoch.get()+1)
        if(change==='unmount')renderPanes(null,false)
        return calls.released-before
      },change)
      if(!['epoch','unmount'].includes(change))assert.equal(released,1,change)
      await frame()
      if(change==='unmount')await page.evaluate(()=>renderPanes())
      await wait(openOnly)
    }
    assert.deepEqual(await page.evaluate(()=>[calls.media,calls.released,calls.posts,calls.models]),[6,6,0,0])
    await allow();await click(quick);await wait(stop);await page.evaluate(()=>dispose());await frame()
    assert.deepEqual(await page.evaluate(()=>[calls.released,calls.posts]),[7,0])
  })

  await run('revoke while recording releases the stream; manual review waits for Apply',async ({page,allow,wait,gone,click,press,shown,record,frame})=>{
    await allow();await click(quick);await wait(stop);await click(options);await press(copy.cloudRevoke)
    await gone(panel);await wait(openOnly)
    assert.deepEqual(await page.evaluate(()=>[calls.released,calls.posts,calls.models,calls.writes]),[1,0,0,[]])
    await page.evaluate(()=>preferences({workflow:'contextual',autoInsert:false,startOnClick:true}));await frame()
    await allow();await record();await shown(copy.applyCorrected)
    assert.deepEqual(await page.evaluate(()=>calls.writes),[])
    await press(copy.applyCorrected);await shown(copy.phase_applied)
    await page.evaluate(()=>drafts['saved-1']='later edit');await press(copy.restore);await shown(copy.error_draft_changed)
    assert.deepEqual(await page.evaluate(()=>[drafts['saved-1'],calls.writes]),['later edit',[['saved-1','draft fixed']]])
  })

  await run('late readiness, late permission and changed machine cannot reuse consent',async ({page,wait,gone,allow,click,shown,press,frame})=>{
    await page.evaluate(()=>window.block='check');await click(main);await page.waitForFunction(()=>!!window.resume)
    await page.evaluate(()=>{focusPane(2);focusPane(1);resume()});await gone(panel);await wait(openOnly)
    await allow();await page.evaluate(()=>window.block='media');await click(quick);await page.waitForFunction(()=>!!window.resume)
    await page.evaluate(()=>{atoms.gateway.set('connecting');atoms.gateway.set('open');resume()})
    await page.waitForFunction(()=>calls.released===1);await wait(openOnly)
    await allow();await page.evaluate(()=>{source.cloudMachineId='replacement-key';source.label='New device'})
    await click(quick);await shown(copy.cloudOwner);await press(copy.cloudCheck);await gone(panel);await frame()
    await click(openOnly);await shown('New device');await shown(copy.cloudAllow)
    assert.deepEqual(await page.evaluate(()=>[calls.media,calls.posts,calls.models,calls.writes]),[1,0,0,[]])
  })

  await run('failure and timeout open recovery immediately, even while a model request is pending',async ({page,allow,record,shown,press,wait,gone,frame})=>{
    await allow();await page.evaluate(()=>window.problem='model');await record();await shown(copy.cloudRecover)
    assert.equal(await page.$eval('[aria-label="Original transcript"]',n=>n.value),'original')
    assert.equal(await page.evaluate(()=>calls.writes.length),0)
    await press(copy.cancel);await wait(quick);await page.keyboard.press('Escape');await gone(panel)
    await page.evaluate(()=>{window.block='model';window.problem=''});await record();await page.waitForFunction(()=>!!window.resume)
    await page.waitForFunction(text=>document.querySelector('[role=dialog]')?.innerText.includes(text),{timeout:8000},copy.error_correction_timeout)
    await shown(copy.pending);await press(copy.applyRaw);await shown(copy.error_raw_applied)
    await page.evaluate(()=>resume());await frame();await press(copy.restore);await shown(copy.error_restored)
    assert.deepEqual(await page.evaluate(()=>calls.writes),[['saved-1','draft original'],['saved-1','draft']])
  })

  await run('edited drafts and a late correction after focus loss are never overwritten',async ({page,allow,record,shown,press,gone,frame})=>{
    await allow(); await page.evaluate(()=>window.block='model'); await record(); await page.waitForFunction(()=>!!window.resume)
    await page.evaluate(()=>{drafts['saved-1']='my new text';resume()});await shown(copy.error_draft_changed)
    await press(copy.applyRaw);await frame();await press(copy.cancel);await page.keyboard.press('Escape');await gone(panel)
    await page.evaluate(()=>window.block='model');await record();await page.waitForFunction(()=>!!window.resume)
    await page.evaluate(()=>{focusPane(2);focusPane(1);resume()});await frame()
    assert.deepEqual(await page.evaluate(()=>[drafts,calls.writes,document.querySelectorAll('textarea').length]),
      [{'saved-1':'my new text','saved-2':'other private draft'},[],0])
  })
})
