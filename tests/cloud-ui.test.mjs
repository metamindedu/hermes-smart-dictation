import {test} from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
import {readFile} from 'node:fs/promises'
import {createRequire} from 'node:module'
import path from 'node:path'
import {pathToFileURL} from 'node:url'

// Isolated headless context; no OS device, server, account or model.
const tools = process.env.SD_HEADLESS_MODULES
test('Portal split panes: one-click Cloud admission, manual mode and rollback',{skip:!tools}, async()=>{
  const require=createRequire(path.resolve(tools,'package.json'))
  const load = name => import(pathToFileURL(require.resolve(name)).href)
  const executablePath = process.env.SMART_DICTATION_CHROMIUM
  const chromium = executablePath ? {executablePath:async()=>executablePath,
    args:['--disable-background-networking','--disable-gpu','--no-first-run','--disable-extensions','--use-fake-device-for-media-stream']}
    : (await load('@sparticuz/chromium')).default
  const puppeteer=(await load('puppeteer-core')).default
  const native = createRequire(path.resolve(process.env.HERMES_NATIVE_SOURCE || tools,'apps/desktop/package.json'))
  const popover = native.resolve('@radix-ui/react-popover')
  const sdk = (await readFile('tests/sdk-fixture.mjs','utf8')).replace(/export const (COMPOSER_AREAS|ComposerSession|useComposerSession|usePortalShell|Popover|PopoverTrigger|PopoverContent)\s*=.*$/gm,'') + `
    import * as Radix from ${JSON.stringify(popover)}
    export const Popover=Radix.Root, PopoverTrigger=Radix.Trigger
    export const PopoverContent=props=>ReactSDK.createElement(Radix.Portal,null,ReactSDK.createElement(Radix.Content,props))
    export const COMPOSER_AREAS={actions:'actions',top:'top'}
    import * as ReactSDK from 'react'
    export const ComposerSession=ReactSDK.createContext(null),useComposerSession=()=>ReactSDK.useContext(ComposerSession)
    export const gatewayActivationEpoch=()=>1,useGatewayActivationEpoch=gatewayActivationEpoch
    export const usePortalShell=()=>true
  `
  const contents=`
    import plugin from './desktop/plugin.js'
    import {host,atom,queryClient,ComposerSession} from '@hermes/plugin-sdk'
    import {createRoot} from 'react-dom/client'
    import {createElement as h} from 'react'
    const owner={connectionId:'cloud-id',profile:'default'}, gateway={}
    const calls=window.calls={media:0,posts:0,models:0,writes:[],released:0}
    host.state.focusedSessionOwner.set(owner);host.state.connectionId.set(owner.connectionId);host.state.gateway=atom('open')
    host.getGateway=()=>gateway;host.connections=async()=>[{id:owner.connectionId,kind:'cloud'}]
    host.profileRoutes=async()=>[{...owner,targetProfile:'default',mode:'remote'}]
    let draft='draft';host.composer={getDraft:async()=>draft,setDraft:async (key,text)=>{calls.writes.push([key,text]);draft=text;return true}}
    host.requestProfile=async(r,m,p)=>{if(m!=='llm.oneshot')throw Error('unexpected');calls.models++;return {text:JSON.stringify({[p.instructions.match(/corrected_[a-f0-9]{12}/)[0]]:'fixed'})}}
    queryClient.fetchQuery=({queryFn})=>queryFn({})
    Object.defineProperty(navigator,'mediaDevices',{value:{getUserMedia:async()=>{calls.media++;if(window.denyMedia)throw new DOMException("denied","NotAllowedError");return {getTracks:()=>[{stop(){calls.released++}}]}}}})
    window.MediaRecorder=class {static isTypeSupported(){return true} start(){this.state='recording'} stop(){this.state='inactive';this.ondataavailable({data:new Blob(['test'])});queueMicrotask(()=>this.onstop())}}
    const slots={}, reg={i18n:{register(){},t:k=>k},register:v=>slots[v.id]=v.render,onDispose(){},storage:{get:(key,d)=>key.startsWith('settings:')?{workflow:'contextual',startOnClick:true}:d},
      rest:async(url,opts)=>{
        const common={profile:'default',ok:true}, job_id='0123456789abcdef'
        if(url.startsWith('/cloud-status?')) return {...common,transcription_busy:!!window.unavailable,capabilities:['cloud-contextual-v1','async-transcription-v1'],max_audio_bytes:10000,stt:{provider:'local',model:'small',language:'ko',available:true,cache_verified:true}}
        if(url.startsWith('/cloud-transcribe?')){calls.posts++;return {...common,job_id,state:'queued'}}
        if(url.startsWith('/transcribe/jobs/'))return {...common,job_id,state:'done',raw_transcript:'original'}
        throw Error('unexpected REST')
      }}
    plugin.register(reg)
    window.selectMode=mode=>{reg.storage.get=(key,d)=>key.startsWith('settings:')?{workflow:mode==='manual'?'contextual':mode,startOnClick:mode!=='manual'}:d}
    const pane=i=><div id={'pane'+i} data-slot="composer-root" data-portal-composer="" style={{width:320}}><div><div data-slot="composer-surface"><div data-slot="composer-fade">
      <ComposerSession.Provider value={{sessionId:'runtime-'+i,storedSessionId:'saved-'+i}}>{h(slots['cloud-contextual'])}</ComposerSession.Provider>
      <div data-slot="portal-composer-body" className="portal-composer-body"><div data-slot="composer-tools" className="portal-composer-tools"><span>Model</span><div className="portal-composer-actions">
        <div className="portal-composer-voice" data-slot="portal-composer-voice"><button type="button" className="portal-composer-mic" data-dictation="off" aria-pressed="false" aria-label="Core">M</button><button className="portal-composer-voice-toggle">⌄</button></div>
        <div className="portal-composer-more-slot"><button>…</button></div>
        <div data-slot="composer-trailing-actions" className="portal-composer-trail">{h(slots['cloud-action'])}{h(slots.launcher)}<button data-send="">↑</button></div></div></div></div></div></div></div></div>
    createRoot(document.getElementById('root')).render(<div>{pane(1)}{pane(2)}</div>)
    window.switchPane=(i=2)=>{host.state.focusedSessionId.set('runtime-'+i);host.state.focusedStoredSessionId.set('saved-'+i)}
  `
  const {outputFiles}=await build({stdin:{contents,resolveDir:process.cwd(),loader:'jsx'},jsxFactory:'h',alias:{react:path.resolve('node_modules/react'),'react-dom':path.resolve('node_modules/react-dom')},bundle:true,write:false,platform:'browser',define:{'process.env.NODE_ENV':'"production"'},plugins:[{name:'fake-sdk',setup(b){
    b.onResolve({filter:/^@hermes\/plugin-sdk$/},()=>({path:'sdk',namespace:'fake'}));b.onLoad({filter:/.*/,namespace:'fake'},()=>({contents:sdk,resolveDir:path.resolve('tests')}))
  }}]})
  const browser=await puppeteer.launch({args:chromium.args,headless:'shell',executablePath:await chromium.executablePath()})
  try {
    const page=await browser.newPage(), errors=[]
    page.on('pageerror',e=>errors.push(e.message));page.setDefaultTimeout(4000)
    await page.setOfflineMode(true)
    await page.setContent('<html data-shell="portal"><body><div id="root"></div></body></html>')
    if (process.env.SD_DESKTOP_SOURCE) await page.addStyleTag({content:await readFile(path.join(process.env.SD_DESKTOP_SOURCE,'src/app/redesign/portal-composer.css'),'utf8')})
    await page.addStyleTag({content:`
      [data-portal-composer]{container:portal-composer / inline-size;--composer-control-size:36px}
      [data-slot=composer-fade]{display:flex;flex-direction:column;gap:10px}
      .portal-composer-tools{display:flex;align-items:center;justify-content:space-between}
      .portal-composer-actions,.portal-composer-trail,[data-slot=portal-composer-voice]{display:flex;align-items:center}
      button{min-height:28px;min-width:20px} [data-icon=mic]:before{content:'M'}
      [data-sd-panel]{background:white;color:black} #pane1{margin-top:300px}`})
    await page.addScriptTag({content:outputFiles[0].text})
    const check=async expected=>assert.deepEqual(await page.evaluate(()=>[1,2].map(i=>[...document.querySelectorAll('#pane'+i+' .portal-composer-mic, #pane'+i+' [data-sd-icon]')].filter(n=>n.getClientRects().length).map(n=>n.matches('button')?'core':'cloud'))),expected)
    try {
      const ready=async i=>page.waitForSelector('#pane'+i+' [data-sd-quick]',{visible:true})
      const closed=async()=>page.waitForSelector('[data-sd-panel]',{hidden:true})
      await ready(1);await check([['cloud'],['core']])
      assert.equal(await page.evaluate(()=>getComputedStyle(document.querySelector('[data-sd-start]')).visibility),'hidden')
      await page.evaluate(()=>document.querySelector('[data-sd-quick]').click())
      await page.evaluate(()=>{document.querySelector('#pane1 .portal-composer-mic').disabled=true})
      await check([['core'],['core']]);await page.focus('#pane2 .portal-composer-mic')
      await page.evaluate(()=>{const m=document.querySelector('#pane1 .portal-composer-mic');m.disabled=false;m.focus()})
      await check([['core'],['core']]);await page.focus('[data-send]');await ready(1)
      assert.equal(await page.evaluate(()=>calls.media),0)
      for (const width of [320,768,1120]) {
        await page.setViewport({width:width+32,height:670})
        const bounds=await page.evaluate(width=>{
          const pane=document.querySelector('#pane1'), box=sel=>pane.querySelector(sel).getBoundingClientRect()
          pane.style.width=width+'px'
          const trigger=box('[data-sd-quick]'), native=box('.portal-composer-voice-toggle'), send=box('[data-send]')
          return [pane.clientWidth,box('[data-sd-witness]').height,box('[data-slot=composer-fade]').height===box('.portal-composer-body').height,
            trigger.width>0 && (native.width===0 || trigger.right<=native.left && native.right<=send.left) && trigger.right<=send.left && send.right<=pane.getBoundingClientRect().right,
            Math.abs(trigger.top+trigger.height/2-send.top-send.height/2)<2]
        },width)
        assert.deepEqual(bounds,[width,0,true,true,true])
      }
      assert.equal(await page.$('[data-sd-panel]'),null)
      await page.click('[data-sd-quick]',{button:'right'});await page.waitForSelector('[data-sd-panel]')
      await page.keyboard.press('Escape');await closed()
      await page.waitForFunction(()=>document.activeElement.matches('[data-sd-quick]'))
      await page.keyboard.down('Shift');await page.keyboard.press('F10');await page.keyboard.up('Shift')
      await page.waitForSelector('[data-sd-panel]');await page.keyboard.press('Escape');await closed()
      assert.deepEqual(await page.evaluate(()=>calls),{media:0,models:0,posts:0,writes:[],released:0})
      await page.click('[data-sd-quick]');await page.waitForSelector('[data-sd-stop]',{visible:true})
      assert.equal(await page.$('[data-sd-panel]'),null)
      await page.click('[data-sd-stop]');await page.waitForFunction(()=>calls.writes.length===1)
      await check([['cloud'],['core']])
      assert.deepEqual(await page.evaluate(()=>calls),{media:1,models:1,posts:1,writes:[['saved-1','draft fixed']],released:1})
      await page.waitForSelector('[data-sd-panel]',{hidden:true})
      await page.click('[data-sd-quick]',{button:'right'});await page.waitForSelector('[data-sd-panel]')
      await page.keyboard.press('Escape');await page.waitForSelector('[data-sd-panel]',{hidden:true})
      assert.equal(await page.evaluate(()=>calls.media),1)
      await page.click('[data-sd-quick]');await page.waitForSelector('[data-sd-stop]')
      assert.equal(await page.$('[data-sd-panel]'),null)
      await page.click('[data-sd-stop]');await page.waitForFunction(()=>calls.writes.length===2)
      await check([['cloud'],['core']])
      await page.evaluate(()=>document.querySelector('#pane1 .portal-composer-mic').setAttribute('data-dictation','on'));await check([['core'],['core']])
      await page.evaluate(()=>window.switchPane());await ready(2);await check([['core'],['cloud']])
      assert.equal(await page.evaluate(()=>document.body.innerText.includes('fixed')),false)
      await page.click('#pane2 [data-sd-quick]');await page.waitForSelector('#pane2 [data-sd-stop]')
      await page.evaluate(()=>{document.querySelector('#pane2').style.visibility='hidden'})
      await page.waitForFunction(()=>calls.released===3)
      assert.equal(await page.evaluate(()=>calls.posts),2);assert.equal(await page.evaluate(()=>calls.models),2)
      await page.evaluate(()=>{document.querySelector('#pane2').style.visibility='visible'})
      await page.click('#pane2 [data-sd-start]');await page.waitForSelector('[data-sd-record]');await page.click('[data-sd-record]');await page.waitForSelector('[data-sd-stop]')
      await page.evaluate(()=>{const w=document.querySelector('#pane2 [data-sd-witness]'); w.after(w.cloneNode())})
      await page.waitForFunction(()=>calls.released===4 && !document.querySelector('[data-sd-start]'))
      await check([['core'],['core']]);assert.equal(await page.evaluate(()=>calls.posts),2)
      await page.evaluate(()=>{document.querySelector('#pane2 [data-sd-witness]:last-of-type')?.remove();window.selectMode('native');window.switchPane(1)})
      await page.waitForFunction(()=>!document.querySelector('#pane1 [data-sd-witness]') && !document.querySelector('#pane2 [data-sd-start]'))
      assert.equal(await page.$('[data-sd-start]'),null)
      await page.evaluate(()=>{window.selectMode('manual');window.switchPane(2)})
      await page.waitForSelector('#pane2 [data-sd-start]',{visible:true})
      // Holding Enter on the launcher must not also activate Record.
      await page.focus('[data-sd-start]');await page.keyboard.down('Enter')
      await page.waitForSelector('[data-sd-record]');await page.keyboard.down('Enter')
      await page.keyboard.up('Enter');await page.evaluate(()=>new Promise(requestAnimationFrame))
      assert.equal(await page.evaluate(()=>calls.media),4)
      assert.equal(await page.evaluate(()=>document.activeElement.matches('[data-sd-panel]')),true)
      await page.keyboard.press('Tab')
      assert.equal(await page.evaluate(()=>document.activeElement.matches('[data-sd-record]')),true)
      assert.equal(await page.evaluate(()=>document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',repeat:true,bubbles:true,cancelable:true}))),false)
      await page.keyboard.press('Escape');await page.waitForSelector('[data-sd-panel]',{hidden:true})
      await page.click('#pane2 [data-sd-start]')
      await page.waitForSelector('[data-sd-record]');await page.click('[data-sd-record]');await page.waitForSelector('[data-sd-stop]')
      await page.click('[data-sd-stop]');await page.waitForFunction(()=>calls.writes.length===3)
      await check([['core'],['core']]);assert.equal(await page.$('[data-sd-quick]'),null)
      await page.evaluate(()=>{window.selectMode('contextual');window.unavailable=true;document.querySelector('#pane1 .portal-composer-mic').dataset.dictation='off';window.switchPane(1)})
      await page.waitForSelector('#pane1 [data-sd-witness]');await page.evaluate(()=>new Promise(requestAnimationFrame))
      await check([['core'],['core']]);assert.equal(await page.$('[data-sd-quick]'),null)
      await page.evaluate(()=>{window.unavailable=false;window.switchPane(2)})
      await ready(2);await page.evaluate(()=>{window.denyMedia=true})
      await page.click('#pane2 [data-sd-quick]');await page.waitForSelector('#pane2 [data-sd-start]',{visible:true})
      await check([['core'],['core']]);assert.equal(await page.evaluate(()=>calls.media),6)
      await page.evaluate(()=>{window.switchPane(1)});await ready(1)
      await page.evaluate(()=>{window.unavailable=true});await page.click('#pane1 [data-sd-quick]')
      await page.waitForSelector('#pane1 [data-sd-start]',{visible:true});await check([['core'],['core']])
      assert.deepEqual(await page.evaluate(()=>[calls.media,calls.posts,calls.models,calls.writes.length]),[6,3,3,3])
    } catch(e) { throw new Error(JSON.stringify([e.message,errors,await page.evaluate(()=>[document.body.innerText,window.calls])])) }
    assert.deepEqual(errors,[])
  } finally {await browser.close()}
})
