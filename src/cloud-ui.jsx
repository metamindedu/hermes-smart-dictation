import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'
import * as SDK from '@hermes/plugin-sdk'
import { host, useValue, usePluginI18n, queryClient, Button, Codicon, Textarea, Popover, PopoverTrigger, PopoverContent } from '@hermes/plugin-sdk'
import { CloudController, probeCloud, checkCloudReady, saved, selected } from './cloud.mjs'
import { ID, targetKey, sameTarget, safeError } from './core.mjs'

// Register *before* filtering by focus or preferences. The SDK draft bus accepts
// either ID; a hidden or foreign-profile mount can answer for the same address.
const registered = new WeakSet()
function unique(entries, entry) {
  const ids = [entry.runtimeId, entry.storedId]
  return entries.includes(entry) && entries.every(other => other === entry ||
    (!ids.includes(other.runtimeId) && !ids.includes(other.storedId)))
}

export function CloudSlot({runtime, capture, preferences}) {
  const slot = SDK.useComposerSession(), slots = runtime.cloudSlots
  const runtimeId = slot?.sessionId, storedId = typeof slot === 'string' ? slot : slot?.storedSessionId
  const entry = useMemo(() => ({runtimeId, storedId}), [runtimeId, storedId])
  useLayoutEffect(() => {
    if (!registered.has(slots)) {
      registered.add(slots)
      runtime.ctx.onDispose(() => slots.set([]))
    }
    slots.set([...slots.get(), entry])
    return () => slots.set(slots.get().filter(item => item !== entry))
  }, [runtime, slots, entry])
  const entries = useValue(slots), status = useValue(host.state.gateway)
  const profile = useValue(host.state.gatewayProfile), version = useValue(preferences)
  useValue(host.state.focusedSessionOwner); useValue(host.state.focusedSessionId); useValue(host.state.focusedStoredSessionId)
  useValue(host.state.connectionId); const focusedProfile = useValue(host.state.profile)
  const epoch = SDK.useGatewayActivationEpoch(), target = capture()
  const [generation, reset] = useState(0)
  if (status !== 'open' || !saved(target) || profile !== target.owner.profile || focusedProfile !== profile ||
      runtimeId !== target.runtimeId || storedId !== target.storedId || !unique(entries, entry)) return null
  const config = selected(runtime.ctx.storage, target.owner)
  if (!config) return null
  return jsx(CloudInput, {runtime, capture, preferences, target, config, entry, epoch, version, reset},
    JSON.stringify([targetKey(target), epoch, version, generation]))
}

function CloudInput({runtime, capture, preferences, target, config, entry, epoch, version, reset}) {
  const [session, setSession] = useState(null), controls = useRef(null)
  useLayoutEffect(() => {
    const {ctx, cloudSlots} = runtime, gateway = host.getGateway(), expected = JSON.stringify(config)
    if (!gateway) return
    let active = true, permission = null
    const bound = () => {
      try {
        const current = capture()
        return Boolean(active && gateway && gateway === host.getGateway() && host.state.gateway.get() === 'open' &&
          host.state.gatewayProfile.get() === target.owner.profile && host.state.profile.get() === target.owner.profile &&
          SDK.gatewayActivationEpoch() === epoch &&
          preferences.get() === version && unique(cloudSlots.get(), entry) && saved(current) && sameTarget(target, current) &&
          JSON.stringify(selected(ctx.storage, target.owner)) === expected)
      } catch { return false }
    }
    // Only inspect our own node. A minimized window or a hidden pane must
    // not keep capturing just because its session is still the focused one.
    const surface = () => {
      const node = controls.current
      return bound() && !!node?.isConnected && !node.ownerDocument.hidden && node.getClientRects().length > 0 &&
        (node.checkVisibility?.({visibilityProperty:true,opacityProperty:true}) ?? true)
    }
    const env = {host, ctx, capture, queryClient, surface, epoch:SDK.gatewayActivationEpoch,
      revision:() => preferences.get(), binding:() => permission}
    const controller = new CloudController(env)
    const dispose = () => {
      if (!active) return
      active = false; permission = null
      controller.dispose()
    }
    // Invalidate synchronously: React can coalesce A → B → A into one render.
    const observe = () => {
      if (!active) return
      if (!bound() || (permission && !surface())) { dispose(); reset(n => n + 1); return }
      controller.observeOwner()
    }
    const guard = () => { if (!bound()) throw new Error('owner_unavailable') }
    const off = [host.state.focusedSessionOwner, host.state.focusedSessionId, host.state.focusedStoredSessionId,
      host.state.connectionId, host.state.profile, host.state.gatewayProfile, host.state.gateway, preferences, cloudSlots]
      .map(atom => atom.subscribe(observe))
    // Only identify the Cloud route on mount. No status RPC, draft, reference,
    // microphone or model access until the corresponding user gesture.
    if (bound()) void probeCloud(host, target, guard).then(device => {
      guard()
      setSession({controller, device:{label:device.label, binding:device.binding}, config, target, observe, guard, reset,
        permit:value => { permission = value }})
    }).catch(() => { /* An unconfirmed Cloud route gets no launcher. */ })
    return () => { for (const stop of off) stop(); dispose() }
  }, [runtime, entry])
  useLayoutEffect(() => {
    const node = controls.current
    if (!session || !node) return
    const page = node.ownerDocument
    page.addEventListener('visibilitychange', session.observe)
    const observer = new IntersectionObserver(session.observe)
    observer.observe(node)
    return () => { observer.disconnect(); page.removeEventListener('visibilitychange', session.observe) }
  }, [session])
  return session && jsx('div', {ref:controls, style:{minWidth:0}, children:jsx(CloudControls, {session})})
}

const running = phase => ['preparing', 'ready', 'recording', 'transcribing', 'correcting'].includes(phase)
const row = {display:'flex', flexWrap:'wrap', alignItems:'center', gap:5, minWidth:0}
const buttonStyle = {minHeight:28, maxWidth:'100%', whiteSpace:'normal', overflowWrap:'anywhere'}
const btn = (label, onClick, props = {}) => jsx(Button, {type:'button', variant:'outline', size:'sm',
  style:buttonStyle, onClick, ...props, children:label})
const reasons = {busy:'cloudBusy', owner_unavailable:'cloudOwner', backend_unavailable:'cloudBackend',
  registration_unavailable:'cloudRegistration'}
const trusted = e => e.nativeEvent.isTrusted && e.detail <= 1 && !e.defaultPrevented &&
  !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey

function CloudControls({session}) {
  const {controller:c, device, config, target, observe, guard, permit, reset} = session
  const state = useSyncExternalStore(fn => c.subscribe(fn), () => c.state, () => c.state)
  const t = usePluginI18n(ID), panel = useRef(null), launcher = useRef(null)
  const [open, setOpen] = useState(false), [check, setCheck] = useState('')
  const [allowed, setAllowed] = useState(false), checking = useRef(null), applying = useRef(false)
  const recording = state.phase === 'recording', recovery = state.phase === 'raw'
  const review = state.phase === 'review' && !state.applied
  // The controller emits review before its asynchronous automatic draft check.
  // Do not offer a competing manual apply until that transaction has settled.
  const active = running(state.phase) || (review && config.autoInsert && !state.message)
  const issue = recovery || state.phase === 'error' || Boolean(state.message && !['cancelled','restored','raw_applied'].includes(state.message))
  const ready = check === 'cloudReady' && allowed
  const canStart = ready && !active && !state.pending && !recovery && !review && !issue
  const quick = canStart && config.startOnClick
  const message = state.message ? (reasons[state.message] || 'error_' + state.message) : 'phase_' + state.phase
  const label = t('workflow_contextual'), action = recording ? t('stop') : quick ? label + ' · ' + t('start') : label + ' · ' + t('openPanel')
  const references = [config.includeInstructions && t('contextInstructions'), config.includeSoul && t('contextSoul'),
    config.includeTitle && t('contextTitleLabel'), config.includeHistory && `${t('contextHistory')} (${config.historyTurns})`].filter(Boolean)

  useLayoutEffect(() => {
    if (issue || (review && !config.autoInsert && !state.message)) setOpen(true)
    if (state.message === 'owner_unavailable') {
      permit(null); setAllowed(false); setCheck('cloudOwner')
      if (c.target) c.cancel('owner_unavailable')
    }
  }, [issue, review, state.message, state.phase])

  const current = () => {
    observe()
    return !c.disposed && c.state === state && allowed === (c.env.binding() === device.binding)
  }
  const checkReady = async (grant = false) => {
    if (!current() || checking.current || active || state.pending || applying.current) return
    const attempt = {}
    const valid = () => {
      guard()
      if (checking.current !== attempt) throw new Error('cancelled')
    }
    checking.current = attempt; setCheck('cloudChecking')
    if (state.phase === 'error' || state.phase === 'cancelled') c.cancel()
    try {
      const next = await probeCloud(host, target, valid)
      valid()
      if (next.binding !== device.binding || next.label !== device.label) {
        permit(null); c.cancel(); reset(n => n + 1); return
      }
      if (grant) {
        if (!c.env.surface()) throw new Error('owner_unavailable')
        permit(device.binding); setAllowed(true)
        if (config.startOnClick) { setOpen(false); launcher.current?.focus({preventScroll:true}) }
      } else {
        await checkCloudReady(c.env, target, device.binding, valid)
        valid()
      }
      setCheck('cloudReady')
    } catch (error) {
      if (checking.current !== attempt) return
      if (!c.env.surface()) { observe(); return }
      const key = Object.hasOwn(reasons, error?.message) ? reasons[error.message] : 'cloudBackend'
      if (key === 'cloudOwner') { permit(null); setAllowed(false) }
      setCheck(key)
    } finally { if (checking.current === attempt) checking.current = null }
  }
  const showPanel = () => {
    if (!current()) return
    setOpen(true)
    if (!check) void checkReady()
  }
  const close = () => { setOpen(false); launcher.current?.focus({preventScroll:true}) }
  const revoke = () => {
    if (c.disposed) return
    checking.current = null; permit(null); setAllowed(false); c.cancel(); setCheck('')
    close()
  }
  const start = event => {
    if (!trusted(event) || !current() || !canStart || checking.current || applying.current || c.recorder.operation) return
    close()
    void c.recorder.start(config).catch(error => { if (!c.disposed) c.emit({phase:'error', message:safeError(error)}) })
  }
  const apply = async fn => {
    if (!current() || !allowed || applying.current || checking.current) return
    applying.current = true
    const generation = c.generation
    try { await fn() } catch (error) {
      if (!c.disposed && generation === c.generation) c.emit({message:safeError(error)})
    } finally { applying.current = false }
  }
  const activate = event => {
    if (!trusted(event) || !current()) return
    if (recording) c.recorder.stop(false)
    else if (quick) start(event)
    else showPanel()
  }
  const keys = event => {
    if (event.repeat && ['Enter', ' '].includes(event.key)) { event.preventDefault(); event.stopPropagation() }
  }
  const result = !active && (state.raw || state.corrected)
  return jsxs('div', {onKeyDownCapture:keys, style:{minWidth:0, maxWidth:'100%', fontSize:12, overflowWrap:'anywhere'}, children:[
    jsxs('div', {style:{...row, flexWrap:'nowrap'}, children:[
      jsxs(Button, {type:'button', ref:launcher, variant:'secondary', size:'sm', title:action, 'aria-label':action,
        style:{...buttonStyle, gap:5, flexShrink:1, minWidth:0}, onClick:activate, children:[
          jsx(Codicon, {name:recording ? 'debug-stop' : issue ? 'warning' : 'mic', size:'1rem'}),
          recording ? t('cloudStop') : active ? t(['ready','preparing'].includes(state.phase) ? 'cloudPreparing' : message) : label
        ]}),
      jsxs(Popover, {open, onOpenChange:next => next ? showPanel() : setOpen(false), children:[
        jsx(PopoverTrigger, {asChild:true, children:jsx(Button, {type:'button', variant:'ghost', size:'sm',
          title:t('cloudOptions'), 'aria-label':t('cloudOptions'), style:buttonStyle,
          children:jsx(Codicon, {name:open ? 'chevron-down' : 'chevron-up', size:'1rem'})})}),
        jsx(PopoverContent, {side:'top', align:'start', collisionPadding:12, 'aria-label':t('cloudOptions'),
          onOpenAutoFocus:event => { event.preventDefault(); panel.current?.focus({preventScroll:true}) },
          onCloseAutoFocus:event => { if (c.disposed) event.preventDefault() },
          style:{boxSizing:'border-box', width:'min(380px, calc(100vw - 24px))', padding:12,
            maxHeight:'min(65vh, var(--radix-popover-content-available-height, 65vh))', overflowY:'auto'},
          children:jsxs('div', {ref:panel, tabIndex:-1, style:{display:'grid', gridTemplateColumns:'minmax(0,1fr)',
            gap:7, fontSize:12, overflowWrap:'anywhere', lineHeight:1.45}, children:[
            jsxs('strong', {children:[t('cloudTarget'), ': ', jsx('bdi', {children:device.label}), ' / ', jsx('bdi', {children:target.owner.profile})]}),
            jsx('span', {role:'status', children:t(active || issue || result ? message : check || 'phase_idle')}),
            recovery && jsx('strong', {children:t('cloudRecover')}),
            !active && state.pending && jsx('span', {children:t('pending')}),
            result && state.corrected && jsx(Textarea, {'aria-label':t('correctedLabel'), readOnly:true, value:state.corrected, rows:2}),
            result && state.raw && jsxs('label', {children:[t('rawLabel'), jsx(Textarea, {'aria-label':t('rawLabel'), readOnly:true, value:state.raw, rows:2})]}),
            jsxs('div', {style:row, children:[
              result && state.applied && btn(t('restore'), () => apply(() => c.restore())),
              result && !state.applied && state.corrected && btn(t('applyCorrected'), () => apply(() => c.applyCorrected())),
              result && !state.applied && state.raw && btn(t('applyRaw'), () => apply(() => c.applyRaw())),
              (active || recovery || review || issue) && btn(t('cancel'), () => { if (current()) c.cancel() }),
              canStart && btn(t('start'), start)
            ]}),
            jsxs('span', {children:[t('cloudReferences'), ': ', references.join(', ') || t('cloudNoReferences')]}),
            jsx('span', {children:t('cloudTransfer')}), jsx('span', {children:t('cloudRisk')}),
            !allowed && jsx('span', {children:t('cloudScope')}),
            jsx('span', {children:t(config.startOnClick ? 'cloudQuick' : 'cloudManual')}),
            jsxs('div', {style:row, children:[
              !allowed && check === 'cloudReady' && btn(t('cloudAllow'), e => { if (trusted(e)) void checkReady(true) }, {variant:'default'}),
              !active && !result && check !== 'cloudChecking' && btn(t('cloudCheck'), () => void checkReady()),
              allowed && btn(t('cloudRevoke'), revoke),
              btn(t('cloudClose'), close)
            ]})
          ]})})
      ]})
    ]}),
    !open && (issue || recording || (check && check !== 'cloudReady')) &&
      jsx('span', {role:'status', children:t(issue || recording ? message : check)})
  ]})
}
