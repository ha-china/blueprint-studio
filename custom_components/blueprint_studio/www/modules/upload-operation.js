/** IDs are private to this page; retain completed IDs briefly for delayed WS delivery. */
const RETENTION_MS = 120000;
const MAX_IDS = 512;
const operations = new Map();

function prune(now) {
  for (const [id, operation] of operations) {
    if (operation.expiry !== null && operation.expiry <= now) operations.delete(id);
  }
  while (operations.size >= MAX_IDS) {
    const completed = [...operations].find(([, operation]) => operation.expiry !== null);
    if (!completed) throw new Error('Too many concurrent folder uploads');
    operations.delete(completed[0]);
  }
}

export function beginUploadOperation() {
  prune(Date.now());
  const crypto = globalThis.crypto;
  let id;
  if (typeof crypto?.randomUUID === 'function') {
    id = crypto.randomUUID();
  } else {
    if (typeof crypto?.getRandomValues !== 'function') throw new Error('Secure randomness is unavailable');
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;
    const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
    id = `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`;
  }
  operations.set(id, { expiry: null, uncertain: false });
  return id;
}

export function finishUploadOperation(id, uncertain = false) {
  if (operations.has(id)) operations.set(id, { expiry: Date.now() + RETENTION_MS, uncertain });
}

export function classifyUploadEvent(event) {
  if (!event?.operation_id || !['upload', 'create_folder'].includes(event.action)) return null;
  const operation = operations.get(event.operation_id);
  if (operation === undefined) return null;
  if (operation.expiry !== null && operation.expiry <= Date.now()) {
    operations.delete(event.operation_id);
    return null;
  }
  if (operation.expiry === null) return 'active';
  return operation.uncertain ? 'uncertain' : 'completed';
}

export function isOwnUploadEvent(event) {
  return classifyUploadEvent(event) !== null;
}

// Filesystem watcher and snapshot events have no origin. Reconcile them after
// the local transfers settle, without suppressing explicitly identified updates.
let activeTransfers = 0;
let settleTimer = null;
let settleDeadline = 0;
let settleWaiters = [];
let needsRefresh = false;
const QUIET_MS = 300;
const MAX_SETTLE_MS = 2000;

export function beginTreeUpload() {
  activeTransfers++;
  if (settleTimer !== null) clearTimeout(settleTimer);
  settleTimer = null;
}

function scheduleTreeRefresh() {
  if (activeTransfers || !settleWaiters.length) return;
  if (settleTimer !== null) clearTimeout(settleTimer);
  const delay = Math.max(0, Math.min(QUIET_MS, settleDeadline - Date.now()));
  settleTimer = setTimeout(() => {
    settleTimer = null;
    const waiters = settleWaiters;
    settleWaiters = [];
    const refresh = needsRefresh;
    needsRefresh = false;
    waiters.forEach((resolve, index) => resolve(refresh && index === 0));
  }, delay);
}

export function deferUnattributedTreeUpdate() {
  if (!activeTransfers && !settleWaiters.length) return false;
  needsRefresh = true;
  scheduleTreeRefresh();
  return true;
}

export function finishTreeUpload(touched) {
  needsRefresh ||= touched;
  activeTransfers--;
  return new Promise(resolve => {
    settleWaiters.push(resolve);
    if (activeTransfers === 0) settleDeadline = Date.now() + MAX_SETTLE_MS;
    scheduleTreeRefresh();
  });
}
