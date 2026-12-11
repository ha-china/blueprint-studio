import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright-core';

const source = await readFile('custom_components/blueprint_studio/www/modules/drop-upload-core.js');
const server = createServer((req, res) => {
  if (req.url === '/core.js') { res.writeHead(200, {'Content-Type':'text/javascript'}); res.end(source); }
  else { res.writeHead(200, {'Content-Type':'text/html'}); res.end('<!doctype html><title>Drop test</title>'); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
let browser;
try {
  browser = await chromium.launch({executablePath: '/usr/bin/chromium', args:['--no-sandbox'], headless:true});
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  const result = await page.evaluate(async () => {
    const core = await import('/core.js');
    const transfer = new DataTransfer();
    transfer.items.add(new File(['hello'], 'single.txt', {type:'text/plain'}));
    const native = core.snapshotExternalDrop(transfer);
    const file = (name, value) => ({isFile:true, name, file:ok => ok(new File([value],name))});
    const dir = (name, batches) => ({isDirectory:true, name, createReader() { let n=0; return {readEntries(ok) { ok(batches[n++] || []); }}; }});
    const tree = await core.collectDroppedEntries([dir('root', [[file('a','1')], [dir('empty',[[]]),file('b','2')], []])]);
    return {native: {count:native.files.length, name:native.files[0].name, effect:core.dropEffectForTransfer(transfer)}, entries:tree.map(e => [e.type,e.path])};
  });
  assert.deepEqual(result.native, {count:1,name:'single.txt',effect:'copy'});
  assert.deepEqual(result.entries, [['directory','root'],['file','root/a'],['directory','root/empty'],['file','root/b']]);
  console.log('Chromium native DataTransfer and directory traversal passed');
} finally {
  if (browser) await browser.close();
  await new Promise(resolve => server.close(resolve));
}
