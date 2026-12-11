/** Browser FileSystemEntry traversal and transport-independent upload sequencing. */
function checkAbort(signal) {
  if (signal?.aborted) throw new DOMException('Upload cancelled', 'AbortError');
}

function safeName(name) {
  if (typeof name !== 'string' || !name || name === '.' || name === '..' || /[\\/:\x00-\x1f\x7f]/.test(name)) {
    throw new Error(`Unsafe dropped entry name: ${String(name)}`);
  }
  return name;
}

export async function collectDroppedEntries(entries, signal) {
  const result = [];
  const seen = new Set();
  async function visit(entry, parent) {
    checkAbort(signal);
    if (!entry || (!entry.isDirectory && !entry.isFile)) throw new Error('Cannot read dropped entry');
    const path = parent ? `${parent}/${safeName(entry.name)}` : safeName(entry.name);
    if (seen.has(path)) throw new Error(`Duplicate dropped path: ${path}`);
    seen.add(path);
    if (entry.isFile) {
      const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
      checkAbort(signal);
      result.push({ type: 'file', path, file });
      return;
    }
    result.push({ type: 'directory', path });
    const reader = entry.createReader();
    while (true) {
      checkAbort(signal);
      const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
      if (!batch.length) break;
      for (const child of batch) await visit(child, path);
    }
  }
  for (const entry of entries) await visit(entry, '');
  return result;
}

export async function transferDroppedEntries(entries, { directory, file, signal }) {
  let completed = 0;
  for (const entry of entries) {
    checkAbort(signal);
    if (entry.type === 'directory') await directory(entry.path);
    else await file(entry.path, entry.file);
    completed++;
  }
  checkAbort(signal);
  return { completed };
}

/** Snapshot synchronously during drop; browser clears DataTransfer after the event. */
export function snapshotExternalDrop(dataTransfer) {
  const items = Array.from(dataTransfer.items || []).filter(item => item.kind === 'file');
  const entries = items.map(item => typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null);
  const hasDirectory = entries.some(entry => entry?.isDirectory);
  const files = Array.from(dataTransfer.files || []);
  if (hasDirectory && entries.some(entry => !entry)) throw new Error('A dropped item could not be read; upload stopped.');
  return { hasDirectory, entries, files };
}

export function dropEffectForTransfer(dataTransfer) {
  return Array.from(dataTransfer.types || []).includes('Files') ? 'copy' : 'move';
}
