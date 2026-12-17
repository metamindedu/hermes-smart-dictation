import { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'
import * as SDK from '@hermes/plugin-sdk'
import { host, useValue, usePluginI18n, queryClient, Button, Codicon, Textarea, Popover, PopoverTrigger, PopoverContent } from '@hermes/plugin-sdk'
import { CloudController, cloudRoute, cloudStatus, saved, selected } from './cloud.mjs'
import { ID, targetKey, sameTarget, safeError } from './core.mjs'

// Only the standalone idle Portal mic can be replaced. Turn the two
// controls over together; a focused/active mic or unknown layout wins.
const actions = ':root[data-shell="portal"] [data-slot="composer-root"][data-portal-composer] > div > [data-slot="composer-surface"] > [data-slot="composer-fade"] > .portal-composer-body[data-slot="portal-composer-body"] > .portal-composer-tools[data-slot="composer-tools"] > .portal-composer-actions'
const idle = '> [data-slot="portal-composer-voice"] > button.portal-composer-mic[data-dictation="off"][aria-pressed="false"]:enabled:not(:focus)'
const trail = '> .portal-composer-trail[data-slot="composer-trailing-actions"]'
const dock = `${trail} > [data-sd-dock] > [data-sd-cloud]`
const placed = `${actions}:has(${dock} > button[data-sd-start]:enabled)`
const quick = `${dock}[data-sd-cloud="ready"] > button[data-sd-quick]:enabled`
const swap = `${actions}:has(${idle}):has(${quick})`
// Keep the hidden panel trigger as a positioning anchor, never a second
// toolbar action. Unknown layouts retain Core and the manual panel.
const rule = `${placed} ${trail} { display:contents !important }
${placed} ${dock} { order:-1 }
${swap} ${idle} { display:none !important }
${swap} > [data-slot="portal-composer-voice"] > .portal-composer-voice-toggle { margin-inline-start:0 !important }
${swap} ${dock} > button[data-sd-start] { position:absolute !important; inset:0; visibility:hidden !important; pointer-events:none }
[data-sd-cloud] > button[data-sd-quick][data-sd-stop], ${swap} ${quick} { display:inline-flex !important; width:var(--composer-control-size,36px) !important; height:var(--composer-control-size,36px) !important }`
const iconStyle = {padding:0,width:28,minWidth:28,height:28,flexShrink:0}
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
  return jsx(CloudWitness,{runtime,target,capture,preferences}, JSON.stringify([targetKey(target),version,epoch]))
}

// Desktop supplies session IDs only in composer.top. Keep its witness
// out of layout and pair it with exactly one action in the *same* pane.
// No session or profile identifiers are written to the DOM.
const rootSelector = '[data-slot="composer-root"]'
const paneOf = node => node?.isConnected && node.closest(rootSelector)
const unique = (pane,selector,node) => {
  const items = [...pane.querySelectorAll(selector)].filter(item=>paneOf(item)===pane)
  return items.length===1 && items[0]===node
}
let sequence = 0
function CloudWitness({runtime,target,capture,preferences}) {
  const marker = useRef(null)
  useLayoutEffect(()=>{
    const slots = runtime.cloudSlots, node = marker.current, pane = paneOf(node)
    if (!pane) return
    const entry = {node,pane,target,capture,preferences,id:++sequence}
    slots.set([...slots.get(),entry])
    return ()=>slots.set(slots.get().filter(item=>item!==entry))
  },[runtime])
  return jsx('span',{ref:marker,hidden:true,style:{display:'none'},'data-sd-witness':''})
}
function paired(slots,entry,action) {
  const {pane,node} = entry
  return slots.get().includes(entry) && paneOf(node)===pane && paneOf(action)===pane &&
    unique(pane,'[data-sd-witness]',node) && unique(pane,'[data-sd-dock]',action)
}
export function CloudAction({runtime}) {
  const slots = runtime.cloudSlots, entries = useValue(slots)
  const action = useRef(null), [entry,setEntry] = useState(null)
  useLayoutEffect(()=>{
    const node = action.current, pane = paneOf(node)
    if (!pane || !entries.length) { setEntry(null); return }
    const sync = () => setEntry(entries.find(e=>e.pane===pane && paired(slots,e,node)) || null)
    const observer = new MutationObserver(sync)
    observer.observe(pane,{subtree:true,childList:true})
    sync()
    return ()=>observer.disconnect()
  },[entries,slots])
  if (!entries.length) return null
  return jsx('span',{ref:action,'data-sd-dock':'',style:{display:'contents'},children:
    entry && entries.includes(entry) && jsx(CloudInput,{runtime,entry,action},entry.id)})
}

function CloudInput({runtime,entry,action}) {
  const {target,capture,preferences} = entry
  const t = usePluginI18n(ID), ref = useRef(null), live = useRef(null)
  const [available,setAvailable] = useState(false), [expanded,setExpanded] = useState(false)
  const [controller,setController] = useState(null)
  useLayoutEffect(() => {
    const {ctx,backend} = runtime
    let active = true
    const epoch = SDK.gatewayActivationEpoch(), gateway = host.getGateway(), version = preferences.get()
    const anchor = action.current
    const bound = () => active && action.current === anchor && paired(runtime.cloudSlots,entry,anchor) && epoch === SDK.gatewayActivationEpoch() && gateway && gateway === host.getGateway() &&
      version === preferences.get() && sameTarget(target,capture()) && saved(capture()) && host.state.gateway.get() === 'open'
    const nativeBusy = () => [...entry.pane.querySelectorAll('[data-slot="portal-composer-voice"] > button.portal-composer-mic')]
      .some(n=>paneOf(n)===entry.pane && (n.disabled || n.dataset.dictation!=='off' || n.getAttribute('aria-pressed')!=='false'))
    const surface = () => !document.hidden && !nativeBusy() && bound() && ref.current?.parentElement === anchor && ref.current.isConnected &&
      !ref.current.closest('[inert],[aria-hidden="true"]') && ref.current.getClientRects().length > 0 &&
      (ref.current.checkVisibility?.({visibilityProperty:true,opacityProperty:true}) ?? true)
    const c = new CloudController({host,ctx,capture,queryClient,epoch:SDK.gatewayActivationEpoch,revision:preferences.get.bind(preferences),surface})
    live.current = c; setController(c)
    // Subscribe synchronously, including A -> B -> A within one React batch.
    const update = () => {
      c.observeOwner()
      if (!bound()) setAvailable(false)
    }
    const off = [host.state.focusedSessionOwner,host.state.focusedSessionId,host.state.focusedStoredSessionId,
      host.state.connectionId,host.state.profile,host.state.gateway,preferences,runtime.cloudSlots].map(atom => atom.subscribe(update))
    const guard = () => { if (!bound()) throw new Error('owner_unavailable') }
    void (async () => {
      try {
        await cloudRoute(host,target,guard); guard()
        const result = await backend.request(target,'/cloud-status',{timeoutMs:12000},guard)
        guard(); cloudStatus(result,target.owner.profile); setAvailable(true)
      } catch { if (active) setAvailable(false) }
    })()
    const binding = new MutationObserver(update)
    binding.observe(entry.pane,{subtree:true,childList:true})
    return () => { binding.disconnect(); active = false; live.current = null; for (const stop of off) stop(); c.dispose() }
  },[runtime])
  if (!controller || !available) return null
  return jsx(CloudControls,{controller,live,root:ref,expanded,setExpanded,target,t})
}

function CloudControls({controller:c,live,root,expanded,setExpanded,target,t}) {
  const state = useSyncExternalStore(fn=>c.subscribe(fn),()=>c.state,()=>c.state)
  const [visible,setVisible] = useState(false), panel = useRef(null)
  const config = selected(c.env.ctx.storage,target.owner)
  const busy = running(state.phase) || state.pending, recording = state.phase === 'recording'
  // CloudInput mounts only after route and STT admission for this binding.
  // This is presentation only: prepare() revalidates before getUserMedia.
  const issue = ['raw','error'].includes(state.phase) ||
    Boolean(state.message && !['cancelled','restored','raw_applied'].includes(state.message))
  const quickReady = Boolean(visible && config?.startOnClick && !issue)
  const quickRef = useRef(null)
  useLayoutEffect(()=>{
    if (state.phase==='review' && !state.message && !config?.autoInsert && state.corrected) setExpanded(true)
  },[state.phase,state.message,state.corrected,config?.autoInsert])
  useLayoutEffect(() => {
    const update = () => { c.observeOwner(); setVisible(Boolean(c.env.surface())) }
    const native = new MutationObserver(update)
    native.observe(root.current.closest(rootSelector),{subtree:true,attributes:true,attributeFilter:['data-dictation','aria-pressed','disabled']})
    update()
    const observer = new ResizeObserver(update)
    observer.observe(root.current)
    document.addEventListener('visibilitychange',update)
    const attributes = new MutationObserver(update)
    for (let node = root.current; node; node = node.parentElement) {
      attributes.observe(node,{attributes:true,attributeFilter:['class','style','hidden','inert','aria-hidden']})
    }
    return () => { native.disconnect(); observer.disconnect(); attributes.disconnect(); document.removeEventListener('visibilitychange',update) }
  },[c])
  const run = fn => {
    if (live.current !== c || c.state !== state || !config || !c.env.surface() || !sameTarget(target,c.env.capture())) return
    try { Promise.resolve(fn()).catch(error=>{ if (live.current===c) c.emit({message:safeError(error)}) }) }
    catch (error) { c.emit({message:safeError(error)}) }
  }
  const start = () => run(() => {
    if (running(c.state.phase) || c.pending || c.recorder.operation) return
    setExpanded(false)
    return c.recorder.start(config)
  })
  const stop = () => run(()=>{ if (c.state.phase==='recording') c.recorder.stop(false) })
  const label = t('workflow_contextual'), panelLabel = label + ' · ' + t('openPanel')
  const status = state.message ? t('error_'+state.message) : t('phase_'+state.phase)
  const open = expanded && visible
  const showPanel = event => {
    event.preventDefault(); event.stopPropagation()
    if (live.current===c && c.env.surface()) setExpanded(true)
  }
  const quickLabel = recording ? t('stop') : busy ? status : label + ' · ' + t('start')
  // A held key must never activate another control as focus moves.
  const guardRepeat = event => {
    if (event.repeat && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault(); event.stopPropagation()
    }
  }
  return jsxs('span', {ref:root,onKeyDownCapture:guardRepeat,'data-sd-cloud':quickReady?'ready':'manual',
    style:{display:'inline-flex',position:'relative',alignItems:'center',flexShrink:0},children:[
    jsx('style',{children:rule}),
    !quickReady && busy && btn(recording?t('stopShort'):'…',recording?stop:()=>setExpanded(true),{
      'data-sd-stop':recording?'':undefined,'aria-label':recording?t('stop'):status,title:status,
      style:{...iconStyle,width:'auto',paddingInline:5,color:recording?'var(--ui-danger, currentColor)':'inherit'}}),
    jsxs(Popover,{open,onOpenChange:setExpanded,children:[
      jsx(PopoverTrigger,{asChild:true,children:jsx(Button,{type:'button',variant:'ghost',size:'sm',
        'data-sd-start':'',disabled:!visible,title:issue?label+' · '+status:panelLabel,'aria-label':panelLabel,
        style:{...iconStyle,color:issue?'var(--ui-accent)':'var(--ui-text-secondary)'},
        children:jsx(Codicon,{name:issue?'warning':'edit',size:'1rem'})})}),
      jsx(PopoverContent,{side:'top',align:'end',collisionPadding:12,'aria-label':label,
        onCloseAutoFocus:event=>{
          if (quickRef.current?.getClientRects().length && (document.activeElement===document.body || panel.current?.contains(document.activeElement))) {
            event.preventDefault(); quickRef.current.focus({preventScroll:true})
          }
        },
        onOpenAutoFocus:event=>{ event.preventDefault(); panel.current?.focus({preventScroll:true}) },
        style:{width:'min(340px, calc(100vw - 24px))',maxHeight:'min(60vh, var(--radix-popover-content-available-height, 60vh))',overflowY:'auto',padding:12},
        children:jsxs('div',{'data-sd-panel':'',ref:panel,tabIndex:-1,style:{display:'grid',gap:8,fontSize:12,overflowWrap:'anywhere'},children:[
          jsx('strong',{children:label}),
          jsx('span',{children:t('cloudPrivacy')}),
          jsx('span',{role:'status',children:status}),
          jsxs('div',{style:row,children:[
            !busy && btn(t('start'),start,{'data-sd-record':''}),
            recording && btn(t('stop'),stop),
            busy && btn(t('cancel'),()=>run(()=>c.cancel())),
            !busy && state.applied && btn(t('restore'),()=>run(()=>c.restore())),
            !busy && !state.applied && state.corrected && btn(t('applyCorrected'),()=>run(()=>c.applyCorrected())),
            !busy && !state.applied && state.raw && btn(t('applyRaw'),()=>run(()=>c.applyRaw())),
            !busy && btn(t('cloudClose'),()=>setExpanded(false))
          ]}),
          state.corrected && jsx(Textarea,{'aria-label':t('correctedLabel'),readOnly:true,value:state.corrected,rows:2}),
          state.raw && jsxs('details',{open:!state.corrected,children:[jsx('summary',{children:t('rawLabel')}),jsx(Textarea,{'aria-label':t('rawLabel'),readOnly:true,value:state.raw,rows:2})]})
        ]})})
    ]}),
    quickReady && jsx(Button,{ref:quickRef,'data-sd-quick':'','data-sd-stop':recording?'':undefined,
      type:'button',size:'sm',variant:'ghost','aria-label':quickLabel,
      title:quickLabel+' · '+t('cloudMenu'),style:{...iconStyle,display:'none'},
      onContextMenu:showPanel,
      onKeyDown:event=>{ if (event.key==='ContextMenu' || (event.shiftKey && event.key==='F10')) showPanel(event) },
      onClick:event=>{
        if (!event.nativeEvent.isTrusted || !event.currentTarget.getClientRects().length || c.state!==state) return
        if (recording) return stop()
        if (busy) return showPanel(event)
        if (event.detail<=1 && !event.isDefaultPrevented() && !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey &&
            selected(c.env.ctx.storage,target.owner)?.startOnClick) start()
      },children:recording ? jsx(Codicon,{name:'debug-stop',size:'1rem',style:{color:'var(--ui-danger, currentColor)'}})
        : busy ? '…' : jsx('span',{'data-sd-icon':'',children:jsx(Codicon,{name:'mic',size:'1rem'})})})
  ]})
}
