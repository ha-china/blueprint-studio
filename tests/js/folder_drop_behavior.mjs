import assert from 'node:assert/strict';

let core;
try { core = await import('../../custom_components/blueprint_studio/www/modules/drop-upload-core.js'); }
catch (error) { if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error; core = {}; }
assert.equal(typeof core.collectDroppedEntries, 'function', 'recursive drop traversal must be implemented');

const file = (name, data = name) => ({ isFile: true, name, file: ok => ok({ name, data }) });
const dir = (name, batches) => ({ isDirectory: true, name, createReader() { let n = 0; return { readEntries(ok) { ok(batches[n++] || []); } }; } });
const entries = [dir('folder', [[file('a.txt')], [dir('empty', [[]]), dir('sub', [[file('b.txt')], []])], []]), file('top.txt')];
const collected = await core.collectDroppedEntries(entries);
assert.deepEqual(collected.map(x => [x.type, x.path]), [
  ['directory', 'folder'], ['file', 'folder/a.txt'], ['directory', 'folder/empty'],
  ['directory', 'folder/sub'], ['file', 'folder/sub/b.txt'], ['file', 'top.txt'],
]);
await assert.rejects(() => core.collectDroppedEntries([file('../escape')]), /unsafe/i);
await assert.rejects(() => core.collectDroppedEntries([dir('bad', [[file('x/y')], []])]), /unsafe/i);
await assert.rejects(() => core.collectDroppedEntries([{ isDirectory: true, name: 'broken', createReader: () => ({ readEntries: (ok, fail) => fail(new Error('read failed')) }) }]), /read failed/);

const operations = [];
const result = await core.transferDroppedEntries(collected, {
  signal: new AbortController().signal,
  async directory(path) { operations.push(['dir', path]); },
  async file(path, data) { operations.push(['file', path, data.data]); },
});
assert.equal(result.completed, 6);
assert.deepEqual(operations, [
  ['dir','folder'], ['file','folder/a.txt','a.txt'], ['dir','folder/empty'],
  ['dir','folder/sub'], ['file','folder/sub/b.txt','b.txt'], ['file','top.txt','top.txt'],
]);
const controller = new AbortController();
const partial = [];
await assert.rejects(() => core.transferDroppedEntries(collected, {
  signal: controller.signal,
  async directory(path) { partial.push(path); controller.abort(); },
  async file() { throw new Error('must not run'); },
}), e => e.name === 'AbortError');
assert.deepEqual(partial, ['folder']);
const snapshot = core.snapshotExternalDrop({
  items: [{kind:'file',webkitGetAsEntry:()=>entries[0]}, {kind:'file',webkitGetAsEntry:()=>entries[1]}],
  files: [{name:'top.txt'}],
});
assert.equal(snapshot.hasDirectory, true);
assert.deepEqual(snapshot.entries, entries);
assert.throws(() => core.snapshotExternalDrop({ items: [
  {kind:'file',webkitGetAsEntry:()=>entries[0]}, {kind:'file',webkitGetAsEntry:()=>null},
], files: [] }), /could not be read/);
assert.equal(core.snapshotExternalDrop({items:[{kind:'file'}],files:[{name:'a.txt'}]}).hasDirectory, false);
assert.equal(typeof core.dropEffectForTransfer, 'function', 'external drags need copy feedback');
assert.equal(core.dropEffectForTransfer({types:['Files']}), 'copy');
assert.equal(core.dropEffectForTransfer({types:['text/plain']}), 'move');
console.log('Folder-drop behavior tests passed');
