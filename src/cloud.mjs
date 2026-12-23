import { DictationController, sameTarget, validLocalTarget, VERSION } from './core.mjs'
import { READINESS_METHOD, parseReadiness, readinessRequest } from './readiness.mjs'
import { preferenceState } from './preferences.mjs'
import { OwnerBackend } from './backend.mjs'
import { RecorderCoordinator } from './media.mjs'

const deny = () => { throw new Error('owner_unavailable') }
const id = s => typeof s === 'string' && s.trim() === s && s !== '' && !/[\x00-\x1f\x7f]/.test(s)
export const nonLocal = owner => Boolean(owner && owner.connectionId !== 'local')
export function selected(storage, owner) {
  const p = preferenceState(storage, owner)
  return p.source === 'profile' && p.selection === 'contextual' ? p.cfg : null
}
export function saved(target) {
  return validLocalTarget(target) && nonLocal(target.owner) &&
    [target.owner.connectionId,target.owner.profile,target.storedId,target.runtimeId].every(id) &&
    ![target.storedId,target.runtimeId].includes('new')
}

const nonce = () => Array.from(crypto.getRandomValues(new Uint8Array(16)),b=>b.toString(16).padStart(2,'0')).join('')
// Only the opaque nonce leaves this module. Never put registry identities,
// grant keys or credentials in UI state, persistent storage or query keys.
const identities = new WeakMap()
function registryIdentity(host, rows, {connectionId,profile}) {
  if (!Array.isArray(rows)) deny()
  const matches = rows.filter(row => row?.id === connectionId)
  if (matches.length !== 1) deny()
  const {kind,cloudAccountId,cloudMachineId,url,label} = matches[0]
  if (!['cloud','remote'].includes(kind) || !id(cloudAccountId) || !id(cloudMachineId)) deny()
  // The SDK exposes the base URL, not an authenticated request URL. Reject
  // credential-bearing or malformed values rather than retaining them.
  if (url !== undefined) {
    let endpoint
    try { endpoint = new URL(url) } catch { deny() }
    if (!id(url) || endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || /[?#]/.test(url)) deny()
  }
  if (!identities.has(host)) identities.set(host,new Map())
  const bindings = identities.get(host), key = JSON.stringify([connectionId,profile])
  const identity = JSON.stringify([cloudAccountId,cloudMachineId,url])
  if (bindings.get(key)?.identity !== identity) bindings.set(key,{identity,binding:nonce()})
  const safe = id(label) && /^[\p{L}\p{M}\p{N} _().-]{1,80}$/u.test(label) && ![connectionId,cloudAccountId,cloudMachineId].includes(label)
  return {binding:bindings.get(key).binding,label:safe ? label : 'Hermes Cloud'}
}
function checkGateway(host,target,guard) {
  if (guard() === false || !saved(target) || host.state?.gatewayProfile?.get?.() !== target.owner.profile) deny()
}
async function registry(host,target,guard,binding) {
  checkGateway(host,target,guard)
  let rows
  try { rows = await host.connections() } catch { deny() }
  checkGateway(host,target,guard)
  const current = registryIdentity(host,rows,target.owner)
  if (binding !== undefined && current.binding !== binding) deny()
  return current
}
function checkRoute(route,{connectionId,profile}) {
  if (route?.connectionId !== connectionId || route.profile !== profile || route.mode !== 'remote' || route.targetProfile !== profile) deny()
}
async function discover(host,target,guard,expected) {
  const {binding} = await registry(host,target,guard,expected)
  checkGateway(host,target,guard)
  const {connectionId,profile} = target.owner
  let routes
  try { routes = await host.profileRoutes(connectionId) } catch { deny() }
  checkGateway(host,target,guard)
  if (!Array.isArray(routes)) deny()
  const found = routes.filter(r => r?.connectionId === connectionId && r.profile === profile)
  if (found.length !== 1) deny()
  // Route discovery can await a remote roster. Check the registry on both
  // sides and keep the actual SDK descriptor (including optional fields).
  const current = await registry(host,target,guard,binding)
  checkGateway(host,target,guard); checkRoute(found[0],target.owner)
  return {...current,route:found[0]}
}
export async function probeCloud(host,target,guard) {
  return discover(host,target,guard)
}
export async function cloudRoute(host,target,guard) {
  return (await probeCloud(host,target,guard)).route
}
export function cloudStatus(value, profile) {
  const caps = value?.capabilities, stt = value?.stt
  if (value?.ok !== true || value.error || value.profile !== profile || value.version !== VERSION ||
      value.configured_stt_provider !== 'smart_dictation' || !Array.isArray(caps) ||
      !caps.includes('cloud-contextual-v1') || !caps.includes('async-transcription-v1') ||
      stt?.provider !== 'local' || stt.available !== true || stt.cache_verified !== true ||
      !id(stt.model) || !Number.isSafeInteger(value.max_audio_bytes) || value.max_audio_bytes <= 0 ||
      typeof value.transcription_busy !== 'boolean') throw new Error('backend_unavailable')
  if (value.transcription_busy) throw new Error('busy')
  return value
}

// Sessionless observation of the actual plugin registration and opt-in.
// An active handle is not proof of final provider selection or inference.
async function registration(host,target,route,guard) {
  const {profile} = target.owner
  checkGateway(host,target,guard); checkRoute(route,target.owner)
  let observation
  try {
    const request = readinessRequest(profile,nonce())
    const reply = await host.requestProfile(route,READINESS_METHOD,request,5000)
    observation = parseReadiness(reply,request)
  } catch {
    checkGateway(host,target,guard)
    throw new Error('registration_unavailable')
  }
  checkGateway(host,target,guard)
  const {backend_version,config,local_stt,task,correction} = observation
  const declarations = [correction.configured_task_provider,correction.configured_task_model,
    correction.configured_task_effort,correction.recovery_declarations]
  if (backend_version !== VERSION || config.read_state !== 'observed' ||
      local_stt.configuration !== 'configured' || local_stt.selected_provider !== 'smart_dictation' || local_stt.library_presence !== 'present' ||
      declarations.some(value => value === 'invalid' || value === 'unverified') ||
      !task.registration_observed || task.handle_state !== 'active' ||
      correction.native_requested !== 'on' || correction.native_policy !== 'valid' || correction.native_consent !== 'valid' ||
      !['empty','reasoning_only'].includes(correction.task_body) || !['empty','reasoning_only'].includes(correction.destination_bodies)) {
    throw new Error('registration_unavailable')
  }
}
async function admission({host,ctx,capture,queryClient},target,binding,guard) {
  const valid = () => {
    if (guard() === false) deny()
    const live = capture()
    if (!id(binding) || !saved(live) || !sameTarget(target,live) || host.state?.gatewayProfile?.get?.() !== target.owner.profile) deny()
  }
  await discover(host,target,valid,binding)
  valid()
  let result
  try {
    result = await new OwnerBackend(ctx,capture,queryClient).request(target,'/cloud-status',{timeoutMs:12000},valid)
  } catch (error) {
    valid()
    if (error?.message === 'owner_unavailable') deny()
    throw new Error('backend_unavailable')
  }
  valid()
  const status = cloudStatus(result,target.owner.profile)
  check(result,target)
  const {route} = await discover(host,target,valid,binding)
  await registration(host,target,route,valid)
  const current = await discover(host,target,valid,binding)
  valid()
  return {status,route:current.route}
}
export async function checkCloudReady({host,ctx,capture,queryClient},target,binding,guard) {
  return (await admission({host,ctx,capture,queryClient},target,binding,guard)).status
}

// RPCs are correlated by the gateway. Some methods don't echo IDs. Reject
// contradictory echoes even on a single display row, never try another chat.
function check(value, target) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.error || value.ok === false) deny()
  for (const [key, expected] of Object.entries({profile:target.owner.profile,profile_name:target.owner.profile,
    owner_profile:target.owner.profile,connectionId:target.owner.connectionId,connection_id:target.owner.connectionId,
    session_id:target.runtimeId,sessionId:target.runtimeId,stored_session_id:target.storedId,storedSessionId:target.storedId})) {
    if (Object.hasOwn(value,key) && value[key] !== expected) deny()
  }
}
function visibleText(row) {
  let meta = row.display_metadata
  if (typeof meta === 'string') {
    try { meta = JSON.parse(meta) } catch { return '' }
  }
  if (meta != null && (typeof meta !== 'object' || Array.isArray(meta) || meta.model_only || meta.hidden ||
      meta.error || meta.error_surface || meta.interrupted || meta.cancelled)) return ''
  if (row.hidden || row.is_hidden || row.compacted || row.steer || row.reasoning === true || row.interrupted ||
      row.cancelled || row.tool_calls?.length || row.function_call || (row.finish_reason && !['stop','end_turn'].includes(row.finish_reason)) ||
      (row.channel && row.channel !== 'final') || (row.display_kind && !['text','message','final'].includes(row.display_kind))) return ''
  // display_content is authoritative, even if deliberately empty or malformed.
  const text = Object.hasOwn(row,'display_content') ? row.display_content : row.text
  if (typeof text !== 'string') return ''
  // Native history can include an invisible attachment expansion after the
  // typed prompt (even a diff with no file reference). Strip *before* budget
  // truncation; do not reintroduce directive paths from the hidden tail.
  const prose = text.split(/^[ \t]*---[ \t]+(?:Attached Context|Context Warnings)[ \t]+---/im,1)[0].trim()
  if (/^\[(?:Background process\s+\S+\s+heartbeat\s+#\d+|System(?: note)?:|IMPORTANT:|INTERNAL NOTIFICATION|ASYNC DELEGATION|Triggering message id:|Runtime note:)/im.test(prose)) return ''
  if (/<\/?(?:think|thinking|analysis|reasoning|memory-context)\b|@(?:image|file|folder|terminal|tool|url):/i.test(prose)) return ''
  // Do not try to recover text from media, skill scaffolds, or sidecars.
  if (/data:\s*(?:image|audio|video|application)\/|;base64,|!\[[^\n]*\]\(|\bMEDIA:|\[(?:(?:Image|Audio|Video) attached|Video frames from|audio omitted:|screenshot\b|The user (?:sent|attached) (?:an audio|a video))/i.test(prose)) return ''
  return prose
}
function displayRows(rows, target) {
  if (!Array.isArray(rows)) throw new Error('context_unavailable')
  const display = []
  let question = '', answer = ''
  const flush = () => {
    if (question && answer) display.push({role:'user',text:question},{role:'assistant',text:answer})
    question = ''; answer = ''
  }
  for (const row of rows) {
    check(row,target)
    if (row.role === 'user') {
      flush(); question = visibleText(row)
    } else if (row.role === 'assistant') {
      // A later tool/interruption/hidden row invalidates any provisional text.
      answer = visibleText(row)
    } else {
      answer = ''
      if (row.role !== 'tool' && row.role !== 'function') question = ''
    }
  }
  if (!target.busy) flush()
  else display.push({role:'user',text:''}) // base selector trims this in-flight boundary
  return display
}

// The host may substitute reasoning when final content is empty. Accept only
// a complete, single-field JSON reply tied to this request, never free text.
function responseContract(params) {
  const key = 'corrected_' + Array.from(crypto.getRandomValues(new Uint8Array(6)),b=>b.toString(16).padStart(2,'0')).join('')
  const instructions = params.instructions.replace('Return only the corrected transcript,', 'Correct the transcript,') +
    `\nRequired final output: one JSON object with exactly one string field named "${key}" containing the corrected transcript. No Markdown, reasoning or additional keys.`
  const parse = result => {
    const fail = () => { throw new Error('invalid_correction') }
    if (typeof result.text !== 'string' || result.text.length > 100000 || result.tool_calls?.length || result.function_call ||
        (result.finish_reason && !['stop','end_turn'].includes(result.finish_reason))) fail()
    const text = result.text.trim()
    if (!/^\{\s*"corrected_[0-9a-f]{12}"\s*:\s*"(?:[^"\\]|\\.)*"\s*\}$/.test(text)) fail()
    let value
    try { value = JSON.parse(text)[key] } catch { fail() }
    if (typeof value !== 'string' || /<\/?(?:think|reasoning|analysis)\b/i.test(value)) fail()
    return {text:value}
  }
  return {params:{...params,instructions},parse}
}

// A hidden surface can lose its lease without a resize. The recorder's data
// and deadline callbacks must discard its own stream even in that case.
class CloudRecorder extends RecorderCoordinator {
  valid(op) {
    if (super.valid(op)) return true
    if (this.operation === op && !op.discard && !this.disposed) {
      if (op.generation === this.controller.generation) this.controller.cancel('owner_unavailable')
      else this.close(op)
    }
    return false
  }
}

// One controller per mounted composer.top. Keep the normal prompt, completed
// turn budget, recording, timeout, review and synchronous draft-only path.
export class CloudController extends DictationController {
  constructor(env) {
    const {host,ctx,capture,queryClient} = env
    const backend = new OwnerBackend(ctx,capture,queryClient)
    super({capture,
      resolveRoute:(target,g) => this.verify(g,true),
      verifyOwner:g => this.verify(g,true),
      verifyFailure:g => {
        this.assert(g)
        this.deadline = 0 // close the dispatch window before awaiting the owner check
        return this.verify(g)
      },
      getDraft:async key => {
        const g = this.generation
        await this.verify(g); this.assert(g)
        const before = await host.composer.getDraft(key)
        await this.verify(g,this.state.phase !== 'preparing'); this.assert(g)
        // Registry IPC can outlive an edit. Never write against a draft read
        // before that suspension, even when the bound machine is unchanged.
        const now = await host.composer.getDraft(key)
        this.assert(g)
        return now === before ? now : null
      },
      setDraft:(key,text) => host.composer.setDraft(key,text),
      status:target => checkCloudReady(env,target,this.binding,this.guard()),
      readSoul:async target => {
        const g = this.generation, guard = this.guard()
        await this.verify(g)
        const result = await backend.request(target,'/soul',{timeoutMs:12000},guard)
        guard(); check(result,target)
        return result
      },
      transcribe:async (blob,target,g) => {
        const guard = () => this.assert(g)
        const authorize = async step => {
          const route = await this.verify(g,true)
          if (step === 'upload') {
            await registration(host,target,route,guard)
            await this.verify(g,true)
          }
        }
        const result = await backend.transcribe(blob,target,guard,this.backend,authorize)
        await this.verify(g); guard(); check(result,target)
        return result
      },
      rpc:async (_route,method,params,timeout) => {
        const g = this.generation, guard = this.guard(), target = this.target
        guard()
        if (params.session_id !== target.runtimeId || params.profile !== target.owner.profile) deny()
        if (method === 'llm.oneshot') {
          const contract = responseContract(params)
          const checkDeadline = () => {
            guard()
            if (this.state.phase !== 'correcting' || performance.now() >= this.deadline) throw new Error('correction_timeout')
          }
          const {route} = await admission(env,target,this.binding,checkDeadline)
          checkDeadline(); checkRoute(route,target.owner)
          const reply = await host.requestProfile(route,method,contract.params,timeout)
          checkDeadline()
          if (!reply || reply.error || reply.ok === false) throw new Error('invalid_correction')
          check(reply,target)
          await this.verify(g,true,checkDeadline); checkDeadline()
          return contract.parse(reply)
        }
        if (!['session.info','session.history'].includes(method)) deny()
        const route = await this.verify(g,true)
        guard(); checkRoute(route,target.owner)
        const result = await host.requestProfile(route,method,params,timeout)
        guard(); check(result,target)
        if (method === 'session.info' && result.profile_name !== target.owner.profile) deny()
        return method === 'session.history' ? {messages:displayRows(result.messages,target)} : result
      },
      stopRecording:() => this.recorder.cancel()
    })
    this.env = env
    this.recorder = new CloudRecorder(this,env.media)
  }
  correct(raw,g) {
    this.assert(g)
    this.deadline = performance.now() + this.cfg.timeoutSeconds * 1000
    return super.correct(raw,g)
  }
  guard() { const g = this.generation; return () => this.assert(g) }
  async verify(g,routed = false,guard = () => this.assert(g)) {
    guard()
    const {host} = this.env, target = this.target, binding = this.binding
    try {
      if (routed) return (await discover(host,target,guard,binding)).route
      await registry(host,target,guard,binding)
    } catch (error) {
      if (error?.message === 'owner_unavailable' && g === this.generation) this.cancel('owner_unavailable')
      throw error
    }
  }
  prepare(config) {
    if (this.pending || this.disposed || ['preparing','ready','recording','transcribing','correcting'].includes(this.state.phase)) throw new Error('busy')
    const {host,epoch,revision,capture,ctx,surface} = this.env
    const target = capture(), generation = epoch?.(), gateway = host.getGateway?.(), version = revision()
    const binding = this.env.binding?.(), expected = JSON.stringify(config)
    // Capture before *any* await, including registry enumeration. Switching
    // away and back invalidates the gesture, not just the current response.
    const lease = () => {
      try {
        return Boolean(config && gateway && id(binding) && binding === this.env.binding() &&
          host.state.gatewayProfile?.get() === target.owner.profile && Number.isSafeInteger(generation) && epoch() === generation &&
          gateway === host.getGateway() && host.state.gateway?.get() === 'open' && revision() === version &&
          sameTarget(target,capture()) && surface(target) && expected === JSON.stringify(selected(ctx.storage,target.owner)))
      } catch { return false }
    }
    if (!saved(target) || !lease()) deny()
    this.binding = binding; this.lease = lease
    return super.prepare(config)
  }
  current(g) { return super.current(g) && Boolean(this.lease?.()) }
  assert(g) {
    if (this.current(g)) return
    if (g === this.generation && !this.disposed && this.target) this.cancel('owner_unavailable')
    deny()
  }
  observeOwner() { if (this.target && !this.current(this.generation)) this.cancel('owner_unavailable') }
  cancel(reason) {
    this.binding = null; this.lease = null; this.before = null; this.context = {}; this.cfg = null; this.target = null
    // Subscribers must never see another owner's text, even in the first
    // synchronous cancellation notification.
    this.state = {...this.state,raw:'',corrected:'',warnings:[],applied:null}
    super.cancel(reason)
  }
  dispose() { super.dispose(); this.recorder.dispose() }
}
