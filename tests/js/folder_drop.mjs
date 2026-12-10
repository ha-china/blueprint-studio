import assert from 'node:assert/strict';

globalThis.window = { innerWidth: 1000, location: { origin: 'http://localhost' }, addEventListener() {} };
globalThis.document = { addEventListener() {}, querySelector() { return null; } };
const uploads = await import('../../custom_components/blueprint_studio/www/modules/downloads-uploads.js');

// SFTP already calls this entry point for real folders; it must exist.
assert.equal(typeof uploads.processFolderDrop, 'function', 'SFTP folder drop must invoke an implemented upload handler');
const { handleDrop, handleDragOver } = await import('../../custom_components/blueprint_studio/www/modules/file-tree.js');
const { elements } = await import('../../custom_components/blueprint_studio/www/modules/state.js');
const { eventBus } = await import('../../custom_components/blueprint_studio/www/modules/event-bus.js');
const selected = {name:'file.txt'};
const received = [];
eventBus.on('ui:process-uploads', data => received.push(data));
elements.fileTree = {classList:{remove(){}}};
const item = {dataset:{path:'destination',isFolder:'true'},classList:{add(){},remove(){}}};
const currentTarget = {closest:()=>item};
const dataTransfer = {types:['Files'],files:[selected],items:[],getData:()=>''};
handleDragOver({preventDefault(){},dataTransfer,currentTarget});
assert.equal(dataTransfer.dropEffect,'copy');
await handleDrop({preventDefault(){},stopPropagation(){},dataTransfer,currentTarget});
assert.equal(received.length,1);
assert.equal(received[0].target,'destination');
assert.equal(received[0].files[0],selected);
const internal = {types:['text/plain'],files:[],items:[],getData:type=>type==='text/plain'?'destination/file.txt':''};
handleDragOver({preventDefault(){},dataTransfer:internal,currentTarget});
assert.equal(internal.dropEffect,'move');
await handleDrop({preventDefault(){},stopPropagation(){},dataTransfer:internal,currentTarget});
assert.equal(received.length,1, 'internal moves must not become uploads');
console.log('Folder-drop regression passed');
