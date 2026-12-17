import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'
import * as SDK from '@hermes/plugin-sdk'
import { host, useValue, usePluginI18n, queryClient, Button, Codicon, Textarea } from '@hermes/plugin-sdk'
import { CloudController, cloudRoute, cloudStatus, saved, selected } from './cloud.mjs'
import { ID, targetKey, sameTarget, safeError } from './core.mjs'

// One atomic pair of rules. No match (Classic, old host, changed markup,
// focused/active Core, hidden/unverified replacement) means Core + text only.
const fade = ':root[data-shell="portal"] [data-slot="composer-root"][data-portal-composer] > div > [data-slot="composer-surface"] > [data-slot="composer-fade"]'
const idle = '> .portal-composer-body[data-slot="portal-composer-body"] > .portal-composer-tools[data-slot="composer-tools"] > .portal-composer-actions > [data-slot="portal-composer-voice"] > button.portal-composer-mic[data-dictation="off"][aria-pressed="false"]:enabled:not(:focus)'
const button = '> [data-sd-cloud="verified"] > button[data-sd-start]:enabled'
const rule = `${fade}:has(${button}) ${idle} { display:none !important }
${fade}:has(${idle}) ${button} > [data-sd-icon] { display:inline-flex !important }`
const row = {display:'flex',flexWrap:'wrap',alignItems:'center',gap:6,minWidth:0}
const btn = (label, onClick, attrs = {}) => jsx(Button,{type:'button',size:'sm',variant:'outline',onClick,...attrs,children:label})
const running = phase => ['preparing','ready','recording','transcribing','correcting'].includes(phase)

export function CloudSlot({runtime,capture,preferences}) {
  const slot = SDK.useComposerSession()
  useValue(host.state.focusedSessionOwner); useValue(host.state.focusedSessionId); useValue(host.state.focusedStoredSessionId)
  useValue(host.state.profile); useValue(host.state.connectionId)
  const version = useValue(preferences), status = useValue(host.state.gateway)
  const epoch = SDK.useGatewayActivationEpoch()
  const target = capture()
  if (status !== 'open' || !saved(target) || slot?.sessionId !== target.runtimeId || slot.storedSessionId !== target.storedId ||
      !selected(runtime.ctx.storage,target.owner)) return null
  return jsx(CloudInput,{runtime,target,capture,preferences}, JSON.stringify([targetKey(target),version,epoch]))
}

function CloudInput({runtime,target,capture,preferences}) {
  const t = usePluginI18n(ID), ref = useRef(null), live = useRef(null)
  const [available,setAvailable] = useState(false), [expanded,setExpanded] = useState(false)
  const [controller,setController] = useState(null)
  useLayoutEffect(() => {
    const {ctx,backend} = runtime
    let active = true
    const epoch = SDK.gatewayActivationEpoch(), gateway = host.getGateway(), version = preferences.get()
    const bound = () => active && epoch === SDK.gatewayActivationEpoch() && gateway && gateway === host.getGateway() &&
      version === preferences.get() && sameTarget(target,capture()) && saved(capture()) && host.state.gateway.get() === 'open'
    const surface = () => !document.hidden && bound() && ref.current?.isConnected && !ref.current.closest('[inert],[aria-hidden="true"]') && ref.current.getClientRects().length > 0 &&
      (ref.current.checkVisibility?.({visibilityProperty:true,opacityProperty:true}) ?? true)
    const c = new CloudController({host,ctx,capture,queryClient,epoch:SDK.gatewayActivationEpoch,revision:preferences.get.bind(preferences),surface})
    live.current = c; setController(c)
    // Subscribe synchronously, including A -> B -> A within one React batch.
    const update = () => {
      c.observeOwner()
      if (!bound()) setAvailable(false)
    }
    const off = [host.state.focusedSessionOwner,host.state.focusedSessionId,host.state.focusedStoredSessionId,
      host.state.connectionId,host.state.profile,host.state.gateway,preferences].map(atom => atom.subscribe(update))
    const guard = () => { if (!bound()) throw new Error('owner_unavailable') }
    void (async () => {
      try {
        await cloudRoute(host,target,guard); guard()
        const result = await backend.request(target,'/cloud-status',{timeoutMs:12000},guard)
        guard(); cloudStatus(result,target.owner.profile); setAvailable(true)
      } catch { if (active) setAvailable(false) }
    })()
    return () => { active = false; live.current = null; for (const stop of off) stop(); c.dispose() }
  },[runtime])
  if (!controller || !available) return null
  return jsx(CloudControls,{controller,live,root:ref,expanded,setExpanded,target,t})
}

function CloudControls({controller:c,live,root,expanded,setExpanded,target,t}) {
  const state = useSyncExternalStore(fn=>c.subscribe(fn),()=>c.state,()=>c.state)
  const [visible,setVisible] = useState(false)
  const config = selected(c.env.ctx.storage,target.owner)
  const busy = running(state.phase) || state.pending, recording = state.phase === 'recording'
  const proof = state.phase === 'applied' && !state.message && state.corrected && state.applied?.after ===
    c.before + (c.before && !/\s$/.test(c.before) ? ' ' : '') + state.corrected && c.current(c.generation)
  const verified = Boolean(visible && proof && config?.startOnClick)
  useLayoutEffect(() => {
    const update = () => { c.observeOwner(); setVisible(Boolean(c.env.surface())) }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(root.current)
    document.addEventListener('visibilitychange',update)
    const attributes = new MutationObserver(update)
    for (let node = root.current; node; node = node.parentElement) {
      attributes.observe(node,{attributes:true,attributeFilter:['class','style','hidden','inert','aria-hidden']})
    }
    return () => { observer.disconnect(); attributes.disconnect(); document.removeEventListener('visibilitychange',update) }
  },[c])
  const run = fn => {
    if (live.current !== c || !config || !c.env.surface() || !sameTarget(target,c.env.capture())) return
    try { Promise.resolve(fn()).catch(error=>{ if (live.current===c) c.emit({message:safeError(error)}) }) }
    catch (error) { c.emit({message:safeError(error)}) }
  }
  const start = () => run(() => { setExpanded(true); return c.recorder.start(config) })
  const show = expanded || busy || ['raw','review','error'].includes(state.phase)
  return jsxs('div', {ref:root,'data-sd-cloud':verified?'verified':'trial',style:{...row,fontSize:12,paddingBlock:4},children:[
    verified && jsx('style',{children:rule}),
    btn([jsx('span',{'data-sd-icon':'',style:{display:'none'},children:jsx(Codicon,{name:'mic',size:'1rem'})},'icon'),t('workflow_contextual')],verified ? start : ()=>setExpanded(!show),
      {'data-sd-start':'',disabled:busy,'aria-expanded':show}),
    verified && btn(t('openPanel'),()=>setExpanded(!expanded)),
    show && jsxs('div',{style:{display:'grid',gap:6,width:'100%',maxHeight:'min(260px,40vh)',overflow:'auto',overflowWrap:'anywhere'},children:[
      jsx('span',{children:t('cloudNotice')}),
      jsx('span',{role:'status',children:state.message ? t('error_'+state.message) : t('phase_'+state.phase)}),
      jsxs('div',{style:row,children:[
        !busy && btn(t('start'),start,{'data-sd-record':''}),
        recording && btn(t('stop'),()=>run(()=>c.recorder.stop(false)),{'data-sd-stop':''}),
        busy && btn(t('cancel'),()=>run(()=>c.cancel())),
        !busy && state.applied && btn(t('restore'),()=>run(()=>c.restore())),
        !busy && !state.applied && state.corrected && btn(t('applyCorrected'),()=>run(()=>c.applyCorrected())),
        !busy && !state.applied && state.raw && btn(t('applyRaw'),()=>run(()=>c.applyRaw())),
        !busy && btn(t('cloudClose'),()=>{ c.cancel(); setExpanded(false) })
      ]}),
      state.corrected && jsx(Textarea,{'aria-label':t('correctedLabel'),readOnly:true,value:state.corrected,rows:2}),
      state.raw && jsxs('details',{open:!state.corrected,children:[jsx('summary',{children:t('rawLabel')}),jsx(Textarea,{'aria-label':t('rawLabel'),readOnly:true,value:state.raw,rows:2})]})
    ]})
  ]})
}
