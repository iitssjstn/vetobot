import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const [markup,script] = readFileSync(new URL('../public/index.html',import.meta.url),'utf8').split('<script>');
test('één zijbalkingang en vier unieke onderdelen',()=>{
  assert.equal(markup.match(/data-view="(?:learning|trainer)"/g).length,1);
  for (const tab of ['overview','results','agent','server']) {
    for (const attr of ['trpane','trtab']) assert.equal(markup.split('data-'+attr+'="'+tab+'"').length,2);
  }
  assert.doesNotMatch(script,/isOn\('trainer'\)/);
  assert.equal(new Set([...markup.matchAll(/ id="([^"]+)"/g)].map(m=>m[1])).size,markup.split(' id="').length-1);
});

const chrome = '/usr/bin/google-chrome';
test('oude links, beheerrechten en mobiele navigatie zonder netwerk', {skip:!existsSync(chrome)}, t=>{
  const dir=mkdtempSync(join(tmpdir(),'vb-nav-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'test.html');
  const go=script.slice(script.indexOf('function go(section'),script.indexOf("document.querySelectorAll('.nav').forEach(n => n.onclick"));
  const tabs=script.slice(script.indexOf('function showTab('),script.indexOf('// Helpers: andere apparaten'));
  writeFileSync(file,markup+`<script>
    const $=id=>document.getElementById(id);
    let me={role:'user'},trTimer,requests=0;
    const titles={learning:'AI & leren'}, clearMessages=()=>{}, loadLearning=()=>{}, loadTrainer=()=>requests++;
    const render=()=>document.querySelectorAll('[data-ai-admin]').forEach(e=>e.hidden=me.role!=='admin');
    ${go}
    ${tabs}
    $('view-app').hidden=false;
    const visible=id=>$(id).closest('[data-trpane]').hidden===false;
    go('trainer','ag-live');
    if(requests || !visible('ln-check') || visible('ag-live')) throw Error('rechten');
    me.role='admin';
    go('trainer');
    if(!visible('tr-now') || !visible('ag-research') || requests!==1) throw Error('trainer');
    go('trainer','ag-live');
    if(!visible('ag-form') || !visible('ag-live')) throw Error('live');
    document.querySelector('[data-trtab="results"]').click();
    if(!visible('rw-body') || !visible('ln-decisions')) throw Error('resultaten');
    go('learning','ln-check');
    const bar=document.querySelector('.hub-tabs');
    if(visible('ln-check') && bar.scrollWidth<=bar.clientWidth+1 && bar.getBoundingClientRect().right<=innerWidth+1)
      document.body.dataset.nav='ok';
  </script></body></html>`);
  for(const w of [390,1440]){
    const dom=execFileSync(chrome,['--headless','--no-sandbox','--disable-background-networking',
      '--user-data-dir='+dir+'/profile','--window-size='+w+',960','--dump-dom','file://'+file],
      {encoding:'utf8',timeout:30000,stdio:['ignore','pipe','pipe']});
    assert.ok(dom.includes('data-nav="ok"'),'navigatie op '+w);
  }
});
