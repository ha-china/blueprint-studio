import assert from 'node:assert/strict';
import * as esbuild from 'esbuild';

// The real upload controller and real WebSocket subscription are bundled together.
// Only UI, network, and tree-rendering boundaries are replaced.
const fake = {
  'state.js': `export const state=globalThis.harness.state={lazyLoadingEnabled:true,currentNavigationPath:'',currentFolderPath:'',openTabs:[],loadedDirectories:new Map(),expandedFolders:new Set(),navigationHistory:[]}; export const elements={}; export const gitState={}; export const giteaState={};`,
  'event-bus.js': `export const eventBus={on:()=>{},emit:(...args)=>globalThis.harness.emit(...args)};`,
  'constants.js': `export const API_BASE='/api'; export const STREAM_BASE='/stream'; export const UPLOAD_BASE='/upload';`,
  'translations.js': `export const t=(key)=>key;`,
  'ui.js': `export const showToast=()=>{}; export const showConfirmDialog=async()=>true;`,
  'settings.js': `export const saveSettings=async()=>{};`,
  'feedback-service.js': `export const getActiveOperationSummary=()=>[]; export const startOperationFeedback=()=>({});`,
  'zip-progress.js': `export const startUploadProgress=options=>{globalThis.harness.options=options;return {update(){},finish(){},fail(){},cancel(){}}};`,
  'sftp.js': `export const isSftpPath=()=>false; export const parseSftpPath=()=>({}); export const getSftpConnectionDetails=()=>null; export const refreshSftp=async()=>{};`,
  'file-tree.js': `export const loadDirectory=async()=>{}; export const renderFileTree=()=>{};`,
  'downloads-uploads.js': `export async function uploadFileMultipart(path,file,overwrite,progress,signal,operationId) { return globalThis.harness.upload(path,operationId); } export const uploadFileMultipartSftp=()=>{};`,
};
const result = await esbuild.build({
  stdin: {contents: `export {initWebSocketSubscription} from './custom_components/blueprint_studio/www/modules/api.js'; export {processFolderDrop} from './custom_components/blueprint_studio/www/modules/drop-upload.js'; export {checkFileTreeSnapshot} from './custom_components/blueprint_studio/www/modules/polling.js';`, resolveDir: process.cwd(), sourcefile: 'entry.js'},
  bundle:true, write:false, format:'esm', platform:'node', external:['/blueprint_studio/*'],
  plugins:[{name:'boundary',setup(build){
    build.onResolve({filter:/^\.\//}, args=> {const name=args.path.slice(2); if (fake[name]) return {path:name,namespace:'fake'}; if (args.kind === 'dynamic-import') return {path:args.path,external:true}; return undefined;});
    build.onLoad({filter:/.*/,namespace:'fake'},args=>({contents:fake[args.path],loader:'js'}));
  }}],
});
let callback;
const backendEvents = process.env.BACKEND_UPLOAD_EVENTS ? JSON.parse(process.env.BACKEND_UPLOAD_EVENTS) : null;
if (backendEvents) Object.defineProperty(globalThis, 'crypto', {value:{randomUUID:()=>backendEvents[0].operation_id}, configurable:true});
const received=[];
let eventSource='final';
const conn={addEventListener(){},async subscribeMessage(handler){callback=handler;return ()=>{};}};
globalThis.window={innerWidth:1000,location:{origin:'http://localhost'},parent:{hassConnection:Promise.resolve({conn})}};
globalThis.document={visibilityState:'visible',hasFocus:()=>true};
let snapshot=0;
let blockNextSnapshot = null;
let uploads=0;
let operationId;
globalThis.harness={
  emit:(name,data)=>{if(name==='ui:reload-files') received.push({name,data,uploads,source:eventSource});return [];},
  async upload(path,id){
    uploads++;
    operationId=id;
    eventSource='own-upload';
    await callback(backendEvents ? backendEvents[1] : {action:'upload',path,operation_id:id});
    if (uploads === 1) {
      eventSource='independent';
      await callback(process.env.BACKEND_WATCHER_EVENT ? JSON.parse(process.env.BACKEND_WATCHER_EVENT) : {action:'external_change',path});
    }
    snapshot++;
    eventSource='snapshot';
    await checkFileTreeSnapshot();
    eventSource='final';
    if (this.mode==='cancel' && uploads === 1) this.options.onCancel();
    if (this.mode==='fail' && uploads === 2) throw new Error('test failure');
    return {success:true};
  },
};
globalThis.fetch=async (url,options={})=>{
  if (String(url).includes('get_tree_snapshot')) {
    const response = Response.json({success:true,signature:String(snapshot)});
    if (blockNextSnapshot) { const block=blockNextSnapshot; blockNextSnapshot=null; block.started(); await block.gate; }
    return response;
  }
  const body=options.body ? JSON.parse(options.body) : null;
  if(body?.action==='create_folder') {
    if (harness.mkdirFailure) {harness.mkdirId=body.operation_id; throw new Error('mkdir connection lost');}
    eventSource='own-mkdir'; await callback(backendEvents ? backendEvents[0] : {action:'create_folder',path:body.path,operation_id:body.operation_id}); eventSource='final'; return Response.json({success:true});
  }
  return Response.json({folders:[],files:[]});
};
const {initWebSocketSubscription,processFolderDrop,checkFileTreeSnapshot}=await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`);
await initWebSocketSubscription();
harness.state.terminalVisible=true;
await checkFileTreeSnapshot();
const file=name=>({name,isFile:true,file:ok=>ok({name,size:1})});
const folder={name:'folder',isDirectory:true,createReader(){let read=false;return {readEntries(ok){ok(read?[]:(read=true,[file('one'),file('two')]));}}}};
await processFolderDrop([folder],'dest');
assert.ok(operationId,'folder upload must generate an operation ID');
assert.deepEqual(received.map(x=>x.source),['final'], 'watcher notifications during upload are reconciled by the final reload');
eventSource='late-own';
await callback({action:'upload',path:'dest/folder/one',operation_id:operationId});
assert.deepEqual(received.map(x=>x.source),['final'], 'delayed own events remain suppressed');
eventSource='other-client';
await callback({action:'upload',path:'dest/folder/one',operation_id:'different-operation'});
assert.equal(received.at(-1).source,'other-client');
for (const mode of ['fail','cancel']) {
  received.length=0; uploads=0; harness.mode=mode; eventSource='final';
  await processFolderDrop([folder],'dest');
  assert.deepEqual(received.map(x=>x.source),['final'], `${mode} must refresh once after partial changes`);
}
{
  for (const mode of ['network','abort']) {
    received.length=0; eventSource='final';
    let interruptedId;
    harness.upload=async (path,id)=>{
      interruptedId=id;
      throw mode === 'abort' ? new DOMException('cancelled','AbortError') : new Error('network error');
    };
    await processFolderDrop([file('late')],'dest');
    assert.deepEqual(received.map(x=>x.source),['final'], 'uncertain request triggers precautionary refresh');
    eventSource='late-own';
    const lateEvent=backendEvents ? backendEvents[1] : {action:'upload',path:'dest/late',operation_id:interruptedId};
    await callback(lateEvent);
    await callback(lateEvent);
    await new Promise(resolve=>setTimeout(resolve,200));
    assert.deepEqual(received.map(x=>x.source),['final','late-own'], 'late writes after uncertain completion trigger a coalesced refresh');
    eventSource='independent-late';
    await callback({action:'external_change',path:'dest/late'});
    assert.equal(received.at(-1).source,'independent-late');
    eventSource='later-write';
    await callback(lateEvent);
    await new Promise(resolve=>setTimeout(resolve,200));
    assert.equal(received.at(-1).source,'later-write', 'a later write must not be hidden by an earlier refresh');
  }
}
{
  received.length=0; eventSource='final'; harness.mkdirFailure=true;
  await processFolderDrop([folder],'dest');
  assert.deepEqual(received.map(x=>x.source),['final']);
  eventSource='late-mkdir';
  await callback(backendEvents ? backendEvents[0] : {action:'create_folder',path:'dest/folder',operation_id:harness.mkdirId});
  await new Promise(resolve=>setTimeout(resolve,200));
  assert.deepEqual(received.map(x=>x.source),['final','late-mkdir']);
  harness.mkdirFailure=false;
}
if (!backendEvents) {
  received.length=0; eventSource='final';
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  harness.upload = async (path, id) => {
    started();
    await gate;
    await callback({action:'upload',path,operation_id:id});
    snapshot++;
    return {success:true};
  };
  const transfer = processFolderDrop([file('delayed')], 'dest');
  await ready;
  eventSource='watcher-during';
  await new Promise(resolve => setTimeout(resolve, 50));
  await callback({action:'external_change',path:'/config/dest/delayed'});
  assert.deepEqual(received, [], 'delayed watcher event must not reload during upload');
  eventSource='foreign';
  await callback({action:'upload',path:'other/file',operation_id:'other-client'});
  assert.equal(received.at(-1).source,'foreign', 'identified foreign updates remain immediate');
  received.length=0;
  eventSource='final';
  release();
  setTimeout(() => { eventSource='watcher-settling'; void callback({action:'external_change',path:'/config/dest/delayed'}); }, 40);
  await transfer;
  assert.deepEqual(received.map(x=>x.source),['watcher-settling'], 'settling watcher must be reconciled in one final refresh');
  received.length=0;
  eventSource='snapshot-after';
  await checkFileTreeSnapshot();
  assert.deepEqual(received, [], 'the final refresh includes the new snapshot baseline');
  snapshot++;
  await checkFileTreeSnapshot();
  assert.equal(received.at(-1).source,'snapshot-after', 'a later independent snapshot change still reloads');
  eventSource='watcher-after';
  await callback({action:'external_change',path:'/config/other/file'});
  assert.equal(received.at(-1).source,'watcher-after', 'later unmarked changes are not suppressed');
  received.length=0; eventSource='final';
  let unblock, signalStarted;
  const pollGate = new Promise(resolve => { unblock=resolve; });
  const pollStarted = new Promise(resolve => { signalStarted=resolve; });
  blockNextSnapshot={gate:pollGate,started:signalStarted};
  const oldPoll=checkFileTreeSnapshot();
  await pollStarted;
  harness.upload=async (path,id)=>{ snapshot++; await callback({action:'upload',path,operation_id:id}); return {success:true}; };
  await processFolderDrop([file('stale-poll')], 'dest');
  assert.deepEqual(received.map(x=>x.source),['final']);
  unblock();
  await oldPoll;
  await checkFileTreeSnapshot();
  assert.deepEqual(received.map(x=>x.source),['final'], 'an old in-flight snapshot cannot overwrite the final baseline');
}
if (!backendEvents) {
  received.length=0; eventSource='final';
  const ids=[];
  let release;
  const gate=new Promise(resolve=>{release=resolve;});
  harness.upload=async (path,id)=>{
    ids.push(id);
    if(ids.length===2) release();
    await gate;
    eventSource='own-overlap';
    await callback({action:'upload',path,operation_id:id});
    eventSource='final';
    return {success:true};
  };
  await Promise.all([processFolderDrop([file('a')],'dest'),processFolderDrop([file('b')],'dest')]);
  assert.notEqual(ids[0],ids[1]);
  assert.deepEqual(received.map(x=>x.source),['final'], 'overlapping uploads share a final refresh');
}
console.log('Folder upload WebSocket event path passed');
