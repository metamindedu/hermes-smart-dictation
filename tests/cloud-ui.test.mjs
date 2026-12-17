import {test} from 'node:test'
import assert from 'node:assert/strict'
import {build} from 'esbuild'
import {readFile} from 'node:fs/promises'
import {createRequire} from 'node:module'
import path from 'node:path'
import {pathToFileURL} from 'node:url'

// Isolated headless context; no OS device, server, account or model.
const tools = process.env.SD_HEADLESS_MODULES
test('Portal split panes: one microphone before/after proof and on rollback',{skip:!tools}, async()=>{
  const require=createRequire(path.resolve(tools,'package.json'))
  const load = name => import(pathToFileURL(require.resolve(name)).href)
  const executablePath = process.env.SMART_DICTATION_CHROMIUM
  const chromium = executablePath ? {executablePath:async()=>executablePath,
    args:['--disable-background-networking','--disable-gpu','--no-first-run','--disable-extensions','--use-fake-device-for-media-stream']}
    : (await load('@sparticuz/chromium')).default
  const puppeteer=(await load('puppeteer-core')).default
  const sdk = (await readFile('tests/sdk-fixture.mjs','utf8')).replace(/export const (COMPOSER_AREAS|ComposerSession|useComposerSession|usePortalShell)=.*$/gm,'') + `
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
    Object.defineProperty(navigator,'mediaDevices',{value:{getUserMedia:async()=>{calls.media++;return {getTracks:()=>[{stop(){calls.released++}}]}}}})
    window.MediaRecorder=class {static isTypeSupported(){return true} start(){this.state='recording'} stop(){this.state='inactive';this.ondataavailable({data:new Blob(['test'])});queueMicrotask(()=>this.onstop())}}
    const slots={}, reg={i18n:{register(){},t:k=>k},register:v=>slots[v.id]=v.render,onDispose(){},storage:{get:(key,d)=>key.startsWith('settings:')?{workflow:'contextual',startOnClick:true}:d},
      rest:async(url,opts)=>{
        const common={profile:'default',ok:true}, job_id='0123456789abcdef'
        if(url.startsWith('/cloud-status?')) return {...common,transcription_busy:false,capabilities:['cloud-contextual-v1','async-transcription-v1'],max_audio_bytes:10000,stt:{provider:'local',model:'small',language:'ko',available:true,cache_verified:true}}
        if(url.startsWith('/cloud-transcribe?')){calls.posts++;return {...common,job_id,state:'queued'}}
        if(url.startsWith('/transcribe/jobs/'))return {...common,job_id,state:'done',raw_transcript:'original'}
        throw Error('unexpected REST')
      }}
    plugin.register(reg)
    const pane=i=><div id={'pane'+i} data-slot="composer-root" data-portal-composer="" style={{width:300}}><div><div data-slot="composer-surface"><div data-slot="composer-fade">
      <ComposerSession.Provider value={{sessionId:'runtime-'+i,storedSessionId:'saved-'+i}}>{h(slots['cloud-contextual'])}</ComposerSession.Provider>
      <div data-slot="portal-composer-body" className="portal-composer-body"><div data-slot="composer-tools" className="portal-composer-tools"><div className="portal-composer-actions">
        <div data-slot="portal-composer-voice"><button type="button" className="portal-composer-mic" data-dictation="off" aria-pressed="false">Core</button></div>
        {h(slots.launcher)}</div></div></div></div></div></div></div>
    createRoot(document.getElementById('root')).render(<div>{pane(1)}{pane(2)}</div>)
    window.switchPane=()=>{host.state.focusedSessionId.set('runtime-2');host.state.focusedStoredSessionId.set('saved-2')}
  `
  const {outputFiles}=await build({stdin:{contents,resolveDir:process.cwd(),loader:'jsx'},jsxFactory:'h',bundle:true,write:false,platform:'browser',define:{'process.env.NODE_ENV':'"production"'},plugins:[{name:'fake-sdk',setup(b){
    b.onResolve({filter:/^@hermes\/plugin-sdk$/},()=>({path:'sdk',namespace:'fake'}));b.onLoad({filter:/.*/,namespace:'fake'},()=>({contents:sdk,resolveDir:path.resolve('tests')}))
  }}]})
  const browser=await puppeteer.launch({args:chromium.args,headless:'shell',executablePath:await chromium.executablePath()})
  try {
    const page=await browser.newPage(), errors=[]
    page.on('pageerror',e=>errors.push(e.message));page.setDefaultTimeout(4000)
    await page.setOfflineMode(true)
    await page.setContent('<html data-shell="portal"><body><div id="root"></div></body></html>')
    await page.addScriptTag({content:outputFiles[0].text})
    const check=async expected=>assert.deepEqual(await page.evaluate(()=>[1,2].map(i=>[...document.querySelectorAll('#pane'+i+' .portal-composer-mic, #pane'+i+' [data-sd-icon]')].filter(n=>n.getClientRects().length).map(n=>n.matches('button')?'core':'cloud'))),expected)
    try {
      await page.waitForSelector('#pane1 [data-sd-start]');await check([['core'],['core']])
      await page.click('[data-sd-start]');await page.waitForSelector('[data-sd-record]');assert.equal(await page.evaluate(()=>calls.media),0)
      await page.click('[data-sd-record]');await page.waitForSelector('[data-sd-stop]');await page.click('[data-sd-stop]')
      await page.waitForSelector('[data-sd-cloud="verified"]');await check([['cloud'],['core']])
      assert.deepEqual(await page.evaluate(()=>calls),{media:1,models:1,posts:1,writes:[['saved-1','draft fixed']],released:1})
      await page.evaluate(()=>document.querySelector('#pane1 .portal-composer-mic').setAttribute('data-dictation','on'));await check([['core'],['core']])
      await page.evaluate(()=>window.switchPane());await page.waitForSelector('#pane2 [data-sd-start]');await check([['core'],['core']])
      assert.equal(await page.evaluate(()=>document.body.innerText.includes('fixed')),false)
      await page.click('#pane2 [data-sd-start]');await page.click('#pane2 [data-sd-record]');await page.waitForSelector('#pane2 [data-sd-stop]')
      await page.evaluate(()=>{document.querySelector('#pane2').style.visibility='hidden'})
      await page.waitForFunction(()=>calls.released===2)
      assert.equal(await page.evaluate(()=>calls.posts),1);assert.equal(await page.evaluate(()=>calls.models),1)
    } catch(e) { throw new Error(JSON.stringify([e.message,errors,await page.evaluate(()=>[document.body.innerText,window.calls])])) }
    assert.deepEqual(errors,[])
  } finally {await browser.close()}
})
