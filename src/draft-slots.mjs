// The SDK's ID-addressed bus is not profile- or visibility-scoped. Either
// alias can win a request, including on a hidden, inactive composer.
export function uniqueDraftSlot(entries, entry) {
  const ids = [entry.runtimeId, entry.storedId]
  return entries.includes(entry) && entries.every(other => other === entry ||
    (!ids.includes(other.runtimeId) && !ids.includes(other.storedId)))
}

// 'new' is an SDK command, not an ID. Only an explicit null/null pair is
// a fresh draft; a partial, malformed or missing identity cannot prove it.
const id = value => typeof value === 'string' && value !== '' && value === value.trim() &&
  value !== 'new' && !value.startsWith('__new__')
const known = ({runtimeId, storedId}) => (runtimeId === null && storedId === null) || (id(runtimeId) && id(storedId))

export function ownsLocalDraft(entries, target) {
  if (target?.owner?.connectionId !== 'local' || !known(target) || !entries.every(known)) return false
  const entry = entries.find(item => item.runtimeId === target.runtimeId && item.storedId === target.storedId)
  return !!entry && (entry.profile === undefined || entry.profile === target.owner.profile) &&
    (entry.connectionId === undefined || entry.connectionId === target.owner.connectionId) && uniqueDraftSlot(entries, entry)
}
