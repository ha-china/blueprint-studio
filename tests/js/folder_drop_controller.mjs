import assert from 'node:assert/strict';
import * as esbuild from 'esbuild';


// Bundle the real controller and traversal, replacing only browser/transport boundaries.
const fakeModules = {
  './polling.js': `export const baselineTreeSnapshotAfterUpload = async () => {};`,
  './state.js': `export const state = {lazyLoadingEnabled:true,currentNavigationPath:'',currentFolderPath:''};`,
  './event-bus.js': `export const eventBus = {emit: (...x) => globalThis.harness.events.push(x)};`,
  './api.js': `export const fetchWithAuth = (...x) => globalThis.harness.fetch(...x);`,
  './constants.js': `export const API_BASE = '/api';`,
  './translations.js': `export const t = (key, vars={}) => key + ':' + JSON.stringify(vars);`,
  './ui.js': `export const showToast = (...x) => globalThis.harness.toasts.push(x); export const showConfirmDialog = (...x) => globalThis.harness.confirm(...x);`,
  './zip-progress.js': `export const startUploadProgress = options => globalThis.harness.progress(options);`,
  './sftp.js': `export const isSftpPath = path => typeof path === 'string' && path.startsWith('sftp://'); export const parseSftpPath = path => ({connId:'conn', remotePath: path.slice('sftp://conn'.length)}); export const getSftpConnectionDetails = () => ({host:'test',username:'test',auth:{}}); export const refreshSftp = async () => {globalThis.harness.refreshed++};`,
  './downloads-uploads.js': `export const uploadFileMultipart = (...x) => globalThis.harness.upload(false, ...x); export const uploadFileMultipartSftp = (conn,...x) => globalThis.harness.upload(true,...x);`,
};
const result = await esbuild.build({
  entryPoints: ['custom_components/blueprint_studio/www/modules/drop-upload.js'], bundle: true, write: false, format: 'esm', platform: 'node',
  plugins: [{ name: 'boundary-fakes', setup(build) {
    build.onResolve({ filter: /^\.\// }, args => fakeModules[args.path] ? { path: args.path, namespace: 'fake' } : undefined);
    build.onLoad({ filter: /.*/, namespace: 'fake' }, args => ({ contents: fakeModules[args.path], loader: 'js' }));
  }}],
});
const mod = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`);
const makeDir = (name, children = []) => ({name,isDirectory:true,createReader(){let done=false; return {readEntries(ok){ok(done ? [] : (done=true, children));}}}});
const makeFile = name => ({name,isFile:true,file(ok){ok({name,size:3})}});
function setup({ remote=false, conflict=false, deny=false, fail=false, symlink=false, cancel=false, remoteListing=null } = {}) {
  const dirs = new Set([remote ? '/dest' : 'dest']);
  const written = [];
  const progress = [];
  const prompts = [];
  const h = globalThis.harness = {
    events: [], toasts: [], refreshed: 0,
    progress(options) { h.options=options; return { update(){}, finish: x=>progress.push(['finish',x]), fail:(...x)=>progress.push(['fail',...x]), cancel:x=>progress.push(['cancel',x]) }; },
    async confirm(options) { prompts.push(options); return !(deny && prompts.length > 1); },
    async fetch(url, options={}) {
      let body = options.body ? JSON.parse(options.body) : null;
      if (body && (body.action === 'sftp_mkdir' || body.action === 'create_folder')) { dirs.add(body.path); return {success:true}; }
      if (body?.action === 'sftp_list' && remoteListing) return remoteListing;
      const path = body?.path ?? new URL(url, 'http://example').searchParams.get('path');
      const prefix = path === '/' ? '/' : path ? path + '/' : '';
      const folders = [...dirs].filter(d => d.startsWith(prefix) && d !== path && !d.slice(prefix.length).includes('/')).map(d => ({name:d.slice(prefix.length), ...(remote ? {isSymlink:false} : {})}));
      return {success:true, folders, files:symlink ? [{name:'top.txt', isSymlink:true}] : [], ...(remote ? {symlink_metadata:true} : {})};
    },
    async upload(isRemote, path, file, overwrite) {
      written.push({isRemote,path,name:file.name,overwrite});
      if (cancel) h.options.onCancel();
      if (fail) throw new Error('network failed');
      if (conflict && !overwrite) return {status:409};
      return {success:true};
    },
  };
  return {h, dirs, written, progress, prompts};
}
const tree = [makeDir('folder',[makeFile('a.txt'),makeDir('empty'),makeDir('nested',[makeFile('b.bin')])]),makeFile('top.txt')];
for (const remote of [false,true]) {
  const {h,dirs,written,progress} = setup({remote});
  await mod.processFolderDrop(tree, remote ? 'sftp://conn/dest' : 'dest');
  assert.deepEqual(written.map(x=>x.path), [remote?'/dest/folder/a.txt':'dest/folder/a.txt',remote?'/dest/folder/nested/b.bin':'dest/folder/nested/b.bin',remote?'/dest/top.txt':'dest/top.txt']);
  assert.ok(dirs.has(remote?'/dest/folder/empty':'dest/folder/empty'));
  assert.equal(progress.at(-1)[0], 'finish');
  assert.equal(remote ? h.refreshed : h.events.length, 1);
}
{
  const {written,progress} = setup({conflict:true});
  await mod.processFolderDrop([makeFile('top.txt')], 'dest');
  assert.deepEqual(written.map(x=>x.overwrite),[false,true]);
  assert.equal(progress.at(-1)[0], 'finish');
}
{
  const {h,written,progress} = setup({conflict:true,deny:true});
  await mod.processFolderDrop([makeFile('top.txt')], 'dest');
  assert.deepEqual(written.map(x=>x.overwrite),[false]);
  assert.equal(progress.at(-1)[0], 'cancel');
  assert.equal(h.events.length,0,'cancelled conflict without changes must not reload');
}
{
  const {progress,h} = setup({fail:true});
  await mod.processFolderDrop([makeFile('top.txt')], 'dest');
  assert.equal(progress.at(-1)[0], 'fail');
  assert.match(h.toasts.at(-1)[0], /network failed/);
}
{
  const {written,progress} = setup({symlink:true});
  await mod.processFolderDrop([makeFile('top.txt')], 'dest');
  assert.equal(written.length, 0, 'a symbolic-link destination must not be overwritten');
  assert.equal(progress.at(-1)[0], 'fail');
}
{
  const {written,progress} = setup({cancel:true});
  await mod.processFolderDrop([makeFile('top.txt'),makeFile('second.txt')], 'dest');
  assert.equal(written.length, 1);
  assert.equal(progress.at(-1)[0], 'cancel');
}
{
  const {written,progress} = setup({remote:true,remoteListing:{success:true,symlink_metadata:true,folders:[],files:[{name:'top.txt'}]}});
  await mod.processFolderDrop([makeFile('top.txt')], 'sftp://conn/dest');
  assert.equal(written.length,0,'SFTP entries without symlink metadata must fail closed');
  assert.equal(progress.at(-1)[0], 'fail');
}
{
  const {written,progress} = setup({remote:true,remoteListing:{success:true,folders:[],files:[]}});
  await mod.processFolderDrop([makeFile('top.txt')], 'sftp://conn/dest');
  assert.equal(written.length,0,'legacy SFTP APIs must be rejected even when the listing is empty');
  assert.equal(progress.at(-1)[0], 'fail');
}
{
  const {h} = setup();
  const single={name:'single.txt'};
  assert.equal(mod.handleExternalUploadDrop({items:[],files:[single]},'dest'),true);
  assert.equal(h.events[0][0],'ui:process-uploads');
  assert.equal(h.events[0][1].files[0],single);
  assert.equal(mod.handleExternalUploadDrop({items:[],files:[]},'dest'),false);
}
if (process.env.SFTP_ACTUAL_LISTING) {
  const actual = JSON.parse(process.env.SFTP_ACTUAL_LISTING);
  for (const entry of [makeFile('link.txt'), makeDir('linkdir')]) {
    const {written,dirs,progress} = setup({remote:true,remoteListing:actual});
    await mod.processFolderDrop([entry], 'sftp://conn/dest');
    assert.equal(written.length,0, 'backend-listed SFTP symlink must not be uploaded');
    assert.equal(dirs.size,1, 'backend-listed SFTP symlink must not be traversed or created');
    assert.equal(progress.at(-1)[0], 'fail');
  }
  console.log('Actual SFTP API listing rejected by controller');
}
console.log('Folder-drop controller tests passed');
