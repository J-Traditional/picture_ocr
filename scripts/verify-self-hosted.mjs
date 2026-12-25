// 生产页面、独立 Chrome 配置和真实回环服务；仅通过公开存储接口准备与核对合成数据。
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { preview } from 'vite';
import { build } from 'esbuild';
import { connectBrowser } from './browser-test-client.mjs';

const root = path.resolve('.trellis/.runtime');
mkdirSync(root, { recursive: true });
const work = mkdtempSync(path.join(root, 'mirror-'));
console.log(work);
const password = randomUUID();
const reader = randomUUID();
const processes = [], clients = [];
let server, requests = 0;
const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==';
const dbCode = (await build({ entryPoints: ['src/utils/db.ts'], bundle: true, write: false, format: 'iife', globalName: 'fixtureDb', define: { 'import.meta.env.DEV': 'false' } })).outputFiles[0].text;
async function wait(test, message) {
  for (let n = 0; n < 100; n++) { if (await test()) return; await delay(100); }
  throw new Error(message);
}
const panel = 'document.querySelector("[data-nas-sync-section]")';
const has = text => `${panel}?.innerText.includes(${JSON.stringify(text)})`;
async function browser(name, width) {
  const profile = path.join(work, name);
  const chrome = spawn(process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe', ['--headless=new','--no-first-run','--no-proxy-server','--remote-debugging-port=0',`--user-data-dir=${profile}`,`--window-size=${width},920`, origin], { stdio: 'ignore' });
  processes.push(chrome);
  const portFile = path.join(profile, 'DevToolsActivePort');
  await wait(() => { try { return readFileSync(portFile, 'utf8'); } catch { return false; } }, 'Chrome 未启动');
  const c = await connectBrowser(Number(readFileSync(portFile,'utf8').split('\n')[0]));
  clients.push(c);
  await c.send('Emulation.setDeviceMetricsOverride',{width,height:900,deviceScaleFactor:1,mobile:false});
  await wait(() => c.evaluate('!!document.querySelector("[aria-label=存储设置]")'), '工作台未启动');
  await c.evaluate('document.querySelector("[aria-label=存储设置]").click()');
  await wait(() => c.evaluate(`!!${panel}`), '未显示镜像设置');
  await c.evaluate(dbCode + '\nvoid 0');
  c.click = text => c.evaluate(`[...${panel}.querySelectorAll('button')].find(b=>b.innerText===${JSON.stringify(text)}&&!b.disabled).click()`);
  c.until = text => wait(() => c.evaluate(has(text)), `未显示 ${text}`);
  c.login = async secret => {
    await c.evaluate('document.querySelector("#nas-password").focus()');
    await c.send('Input.insertText', { text:secret });
    await c.click('启用镜像');
  };
  c.shot = async file => {
    await c.evaluate(`${panel}.scrollIntoView({block:'center',behavior:'instant'})`);
    await delay(300);
    assert.ok(await c.evaluate(`${panel}.scrollWidth<=${panel}.clientWidth+1`));
    writeFileSync(path.join(work, file+'.png'), Buffer.from((await c.send('Page.captureScreenshot')).data,'base64'));
  };
  return c;
}
let origin;
try {
  const env = {...process.env,NAS_HOST:'127.0.0.1',NAS_PORT:'0',NAS_MOBILE:'1',NAS_WRITE_PASSWORD:password,NAS_READ_PASSWORD:reader,NAS_DATA_DIR:path.join(work,'data'),NAS_ADMIN_HTML:path.resolve('ops/nas_admin.html')};
  const api = spawn('python', ['-B','-u','ops/nas_server.py'], { env,stdio:['ignore','pipe','inherit'] });
  processes.push(api);
  let port;
  api.stdout.on('data', data => { port ||= String(data).match(/127\.0\.0\.1:(\d+)/)?.[1]; });
  await wait(() => port, '镜像服务未启动');
  const target = `http://127.0.0.1:${port}`;
  let droppedReceipt = false;
  const proxy = { target, configure(p) {
    p.on('proxyReq', () => requests++);
    p.on('proxyRes', (r, req, res) => {
      if (!droppedReceipt && req.method === 'POST' && req.url.includes('/mobile/projects/') && r.statusCode === 200) {
        droppedReceipt = true;
        res.destroy();
      }
      if (r.statusCode >= 400) console.log('HTTP', r.statusCode, r.req.path.split('?')[0]);
    });
  } };
  server = await preview({configFile:false,preview:{host:'127.0.0.1',port:0,open:false,proxy:{'/api/nas':proxy,'/admin':proxy}}});
  origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  const library = async () => (await fetch(target+'/api/nas/library',{headers:{Authorization:'Basic '+Buffer.from('reader:'+reader).toString('base64')}})).json();
  const a = await browser('a',1280);
  const key = await a.evaluate(`(async()=>{const d=fixtureDb,g=d.createProjectGroup({projectName:'本地验证'});await d.saveProjectGroup(g);const p=d.createProjectDocument({systemName:'版本一',projectName:g.projectName},g.id);p.assets=[{id:'asset',name:'资产',categoryId:p.categories[0].id,items:[{id:'item',label:'检查项',required:true,fromTemplateId:null,images:[{id:'img',fileName:'截图.png',caption:'证据',uploadedAt:'2026-01-01',data:'${png}'}]}]}];await d.saveProjectWithImages(p);return p.id})()`);
  await delay(1700); assert.equal(requests,0);
  await a.shot('disabled');
  await a.login('bad'); await a.until('未能启用');
  await a.login(password); await a.until('已启用');
  await a.click('全量同步'); await a.until('1 个系统、1 张截图');
  await a.shot('enabled');
  const b = await browser('b',390);
  await b.login(password); await b.until('已启用'); await b.click('恢复缺失系统'); await b.until('已恢复 1 个系统');
  const snapshot = `fixtureDb.readProjectBackupSnapshot('${key}').then(r=>r.snapshot)`;
  assert.deepEqual(await b.evaluate(snapshot),await a.evaluate(snapshot));
  await b.shot('restored');
  const rename = name => `(async()=>{const d=fixtureDb,p=await d.loadProject('${key}');p.meta.systemName='${name}';await d.saveProject(p)})()`;
  await b.evaluate(rename('版本二')); await b.click('全量同步');
  await wait(async()=> (await library()).projects[0].document.meta.systemName==='版本二','版本二未发布');
  await a.evaluate(rename('旧端编辑')); await a.click('全量同步'); await a.until('版本冲突');
  assert.equal((await library()).projects[0].document.meta.systemName,'版本二');
  await a.click('关闭镜像'); await a.until('未启用');
  const count = requests;
  await a.evaluate(`fixtureDb.deleteProject('${key}')`); await delay(1500); assert.equal(requests,count);
  assert.equal((await library()).projects.length,1);
  await b.send('Network.enable');
  const network = offline => b.send('Network.emulateNetworkConditions',{offline,latency:0,downloadThroughput:-1,uploadThroughput:-1});
  await network(true); await b.evaluate(rename('离线编辑')); await b.click('全量同步'); await delay(500);
  assert.equal((await b.evaluate(snapshot)).document.meta.systemName,'离线编辑');
  assert.equal((await library()).projects[0].document.meta.systemName,'版本二');
  await network(false); await b.click('全量同步');
  await wait(async()=> (await library()).projects[0].document.meta.systemName==='离线编辑','补同步失败');
  const dir = path.join(work,'data','projects',key,'images','img');
  const file = path.join(dir,readdirSync(dir)[0]);
  const bytes = readFileSync(file); writeFileSync(file,Buffer.from('damaged'));
  await a.login(password); await a.until('已启用'); await a.click('恢复缺失系统'); await a.until('409');
  assert.deepEqual(await a.evaluate('fixtureDb.listBackupProjectIds()'),[]);
  writeFileSync(file,bytes);
  await a.evaluate(`(async()=>{const [group]=(await fixtureDb.readLibraryBackupSnapshot()).groups;globalThis.savedGroup=group;await fixtureDb.saveProjectGroup({...group,projectName:'不同项目组'})})()`);
  await a.click('恢复缺失系统'); await a.until('项目组与副本内容冲突');
  assert.deepEqual(await a.evaluate('fixtureDb.listBackupProjectIds()'),[]);
  await a.evaluate('fixtureDb.saveProjectGroup(savedGroup)');
  await a.click('恢复缺失系统'); await a.until('已恢复 1 个系统');
  assert.deepEqual(await a.evaluate(snapshot),await b.evaluate(snapshot));
  const phone = await browser('phone',390);
  await phone.send('Page.navigate',{url:origin+'/mobile-app.html'});
  await wait(()=>phone.evaluate('!!document.querySelector("#code")'),'手机登录页未加载');
  const code = execFileSync('python',['-B','ops/nas_server.py','generate-code'],{env,encoding:'utf8'}).trim();
  await phone.evaluate(`document.querySelector('#code').value='${code}';document.querySelector('#loginBtn').click()`);
  await wait(()=>phone.evaluate('!!document.querySelector(".system-row")'),'手机登录失败');
  await phone.evaluate(`document.querySelector('.system-row').click()`);
  await phone.send('Page.enable');
  await phone.send('Page.setInterceptFileChooserDialog',{enabled:true});
  await phone.evaluate(`document.querySelector('.gallery').click()`);
  const {root:page} = await phone.send('DOM.getDocument');
  const {nodeId} = await phone.send('DOM.querySelector',{nodeId:page.nodeId,selector:'#galleryInput'});
  const photo = path.join(work,'photo.png');
  writeFileSync(photo,bytes);
  const large = path.join(work,'camera.jpg');
  const jpeg = await phone.evaluate(`(() => {
    const c=document.createElement('canvas'); c.width=4096; c.height=3072;
    const ctx=c.getContext('2d'); ctx.fillStyle='#2374ab'; ctx.fillRect(0,0,c.width,c.height);
    return c.toDataURL('image/jpeg',0.95).split(',')[1];
  })()`);
  writeFileSync(large,Buffer.from(jpeg,'base64'));
  await phone.send('DOM.setFileInputFiles',{nodeId,files:[large]});
  await wait(()=>phone.evaluate(`performance.getEntriesByName('photo-worker').length===1`),'预览未完成后台压缩');
  assert.ok(!(await library()).projects[0].mobile);
  await phone.evaluate(`document.querySelector('#previewCancel').click();document.querySelector('.gallery').click()`);
  await phone.send('DOM.setFileInputFiles',{nodeId,files:[large,photo]});
  await wait(()=>phone.evaluate('!!document.querySelector("#previewUpload")'),'未显示上传预览');
  async function inspectPhoto() {
    await phone.evaluate(`document.querySelector('.preview-thumb').click()`);
    await wait(()=>phone.evaluate(`!!document.querySelector('#photoViewer[open] img')?.naturalWidth`),'无法打开大图');
    await phone.evaluate(`document.querySelector('#photoZoom').click()`);
    assert.ok(await phone.evaluate(`document.querySelector('#photoStage').scrollWidth > innerWidth`));
    await phone.evaluate(`document.querySelector('#photoZoom').click()`);
    await phone.send('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:2});
    const touch = (type, xs) => phone.send('Input.dispatchTouchEvent',{type,touchPoints:xs.map((x,id)=>({x,y:420,id}))});
    await touch('touchStart',[160,230]);
    await touch('touchMove',[90,300]);
    await touch('touchEnd',[]);
    await wait(()=>phone.evaluate(`document.querySelector('#photoStage').scrollWidth >= innerWidth*2`),'双指放大失败');
    writeFileSync(path.join(work,'zoom.png'),Buffer.from((await phone.send('Page.captureScreenshot')).data,'base64'));
    await phone.evaluate(`document.querySelector('#photoClose').click()`);
  }
  await inspectPhoto();
  await phone.evaluate(`document.querySelector('#previewUpload').click()`);
  await wait(async()=> (await library()).projects[0].mobile?.uploads.length===2,'手机未保存');
  await wait(()=>phone.evaluate(`document.querySelectorAll('.item-thumbs img').length===3 && [...document.querySelectorAll('.item-thumbs img')].every(i=>i.naturalWidth)`),'缩略图未加载');
  assert.ok(droppedReceipt);
  assert.match(await phone.evaluate(`document.querySelector('#toast').textContent`),/已上传 2 张/);
  await delay(450);
  writeFileSync(path.join(work,'mobile.png'),Buffer.from((await phone.send('Page.captureScreenshot')).data,'base64'));
  await phone.evaluate(`document.querySelector('.item-thumbs img').click()`);
  await inspectPhoto();
  await phone.evaluate(`document.querySelector('#previewClose').click()`);
  assert.equal((await a.evaluate(snapshot)).images.length,1);
  await a.click('全量同步');
  await wait(async()=> !(await library()).projects[0].mobile,'未确认手机照片');
  const received = await a.evaluate(snapshot);
  assert.equal(received.images.length,3);
  assert.ok(received.images.some(i=>i.imageId!=='img' && i.data===png));
  const resized=received.images.find(i=>i.data.startsWith('data:image/jpeg;'));
  assert.deepEqual(await a.evaluate(`(async()=>{const i=new Image();i.src=${JSON.stringify(resized.data)};await i.decode();return [i.naturalWidth,i.naturalHeight]})()`),[1920,1440]);
  await a.until('3 张截图');
  const button = text => a.evaluate(`[...document.querySelectorAll('button')].find(b=>b.innerText.trim()===${JSON.stringify(text)}).click()`);
  await button('关闭'); await button('新建项目');
  await wait(()=>a.evaluate('!!document.querySelector("#group-dialog-system")'),'未打开新建系统');
  await a.evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>{document.querySelector("#group-dialog-system").focus();resolve()})))');
  await a.send('Input.insertText',{text:'自动同步检查'});
  await wait(()=>a.evaluate(`document.querySelector('#group-dialog-system').value==='自动同步检查' && [...document.querySelectorAll('button')].some(b=>b.innerText.trim()==='保存'&&!b.disabled)`),'新建系统表单未就绪');
  await button('保存');
  await wait(async()=> (await library()).projects.some(p=>p.document.meta.systemName==='自动同步检查'),'新建系统没有自动同步');
  await b.send('Network.setExtraHTTPHeaders',{headers:{Authorization:'Basic '+Buffer.from('reader:'+reader).toString('base64')}});
  await b.send('Page.navigate',{url:origin+'/admin/'});
  await wait(()=>b.evaluate('!!document.querySelector(".thumb img")?.naturalWidth'),'管理页未能查看原图');
  assert.equal(await b.evaluate('document.querySelector("a[download]").download'),'截图.png');
  writeFileSync(path.join(work,'admin.png'),Buffer.from((await b.send('Page.captureScreenshot')).data,'base64'));
  console.log('通过：默认关闭、鉴权、全量、完整恢复、双端冲突、停用、删除保留、离线补传、坏图拦截、组冲突、修复后恢复、自动同步、管理页');
} catch (error) {
  for (const c of clients) console.log(await c.evaluate(`${panel}?.innerText || document.body.innerText.slice(0,300)`).catch(()=>''));
  throw error;
} finally {
  clients.forEach(c=>c.close()); processes.forEach(p=>p.kill()); await server?.close();
}
