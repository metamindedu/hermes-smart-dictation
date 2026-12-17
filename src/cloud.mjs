import { DictationController, sameTarget, validLocalTarget } from './core.mjs'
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

// A remote route could also mean SSH or an arbitrary URL. The registry is
// credential-free; do not derive auth, target or type from a label/URL.
export async function cloudRoute(host, target, guard) {
  if (!saved(target)) deny()
  const { connectionId, profile } = target.owner
  guard()
  const [sources, routes] = await Promise.all([host.connections(), host.profileRoutes(connectionId)])
  guard()
  const source = sources.filter(s => s?.id === connectionId)
  const found = routes.filter(r => r?.connectionId === connectionId && r.profile === profile)
  if (source.length !== 1 || source[0].kind !== 'cloud' || found.length !== 1 ||
      found[0].mode !== 'remote' || found[0].targetProfile !== profile) deny()
  return Object.freeze({connectionId, profile, targetProfile:profile, mode:'remote'})
}
export function cloudStatus(value, profile) {
  const caps = value?.capabilities, stt = value?.stt
  if (value?.ok !== true || value.profile !== profile || !Array.isArray(caps) ||
      !caps.includes('cloud-contextual-v1') || !caps.includes('async-transcription-v1') ||
      stt?.provider !== 'local' || stt.available !== true || stt.cache_verified !== true ||
      !id(stt.model) || !Number.isSafeInteger(value.max_audio_bytes) || value.max_audio_bytes <= 0 ||
      value.transcription_busy !== false) throw new Error(value?.transcription_busy === true ? 'busy' : 'backend_unavailable')
  return value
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
    const status = async (target,guard) => {
      const result = await backend.request(target,'/cloud-status',{timeoutMs:12000},guard)
      guard(); check(result,target)
      return cloudStatus(result,target.owner.profile)
    }
    super({capture,
      resolveRoute:(target,g) => cloudRoute(host,target,() => this.assert(g)),
      getDraft:key => host.composer.getDraft(key),
      setDraft:(key,text) => host.composer.setDraft(key,text),
      status:target => status(target,this.guard()),
      readSoul:async target => {
        const guard = this.guard()
        const result = await backend.request(target,'/soul',{timeoutMs:12000},guard)
        guard(); check(result,target)
        return result
      },
      transcribe:async (blob,target,g) => {
        const guard = () => this.assert(g)
        await cloudRoute(host,target,guard); guard()
        const result = await backend.transcribe(blob,target,guard,this.backend,true)
        guard(); check(result,target)
        return result
      },
      rpc:async (route,method,params,timeout) => {
        const guard = this.guard(), target = this.target
        guard()
        if (params.session_id !== target.runtimeId || params.profile !== target.owner.profile) deny()
        if (method === 'llm.oneshot') {
          await cloudRoute(host,target,guard); guard()
          await status(target,guard); guard()
          const contract = responseContract(params)
          const checkDeadline = () => {
            guard()
            if (this.state.phase !== 'correcting' || performance.now() >= this.deadline) throw new Error('correction_timeout')
          }
          checkDeadline()
          const reply = await host.requestProfile(route,method,contract.params,timeout)
          checkDeadline(); check(reply,target)
          return contract.parse(reply)
        } else if (!['session.info','session.history'].includes(method)) deny()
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
  prepare(config) {
    if (this.pending || this.disposed || ['preparing','ready','recording','transcribing','correcting'].includes(this.state.phase)) throw new Error('busy')
    const {host,epoch,revision,capture,ctx,surface} = this.env
    const target = capture(), generation = epoch?.(), gateway = host.getGateway?.(), version = revision()
    const expected = JSON.stringify(config)
    // Capture before *any* await, including registry enumeration. Switching
    // away and back invalidates the gesture, not just the current response.
    const lease = () => {
      try {
        return Boolean(config && gateway && Number.isSafeInteger(generation) && epoch() === generation &&
          gateway === host.getGateway() && host.state.gateway?.get() === 'open' && revision() === version &&
          sameTarget(target,capture()) && surface(target) && expected === JSON.stringify(selected(ctx.storage,target.owner)))
      } catch { return false }
    }
    if (!saved(target) || !lease()) deny()
    this.lease = lease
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
    this.lease = null; this.before = null; this.context = {}; this.cfg = null; this.target = null
    super.cancel(reason)
    this.emit({raw:'',corrected:'',warnings:[]})
  }
  dispose() { super.dispose(); this.recorder.dispose() }
}
