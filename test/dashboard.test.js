import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import vm from 'node:vm';

const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const [markup, script] = html.split('<script>');
const source = script.split('</script>')[0];
const helpers = source.slice(source.indexOf('const eur ='),source.indexOf('const esc =')) +
  source.split('\n').find(l=>l.startsWith('const esc =')) + '\n' +
  source.slice(source.indexOf('function closedSeries'),source.indexOf('// Einde dashboard'));
const fixture = { mode:'paper', decisions:[], pairStatus:[], trades:Array.from({length:35},(_,i)=>({
  closedAt:new Date(1700000000000-i*60000).toISOString(),mode:'paper',pnlEur:i===0 ? -2 : 1,pair:'BTC/EUR'
})) };

test('dashboard telt alleen gesloten resultaten in de gekozen modus',()=>{
  new vm.Script(source);
  const elements = {'result-count':{value:'10'}, 'result-body':{}, 'decision-body':{}, 'ln-trial':{}};
  const api = vm.runInNewContext(helpers+';({closedSeries,drawResult,drawDecision,drawTrial})',{$:id=>elements[id]});
  const rows = [...fixture.trades, ...[{mode:'live'},{virtual:true},{closedAt:null}].map(x=>({...fixture.trades[0],...x,pnlEur:500}))];
  const s = {...fixture,trades:rows};
  assert.equal(api.closedSeries(s,10).values.at(-1),7);
  api.drawResult(s);
  assert.match(elements['result-body'].innerHTML,/9 van 10/);
  api.drawResult({...s,trades:[]});
  assert.match(elements['result-body'].innerHTML,/eerste verkoop/);
  api.drawDecision({...s,decisions:[{reason:'<img>',pair:'A/EUR'}]});
  assert.match(elements['decision-body'].innerHTML,/&lt;img&gt;/);
  api.drawTrial({active:2,forward:{active:1,start:1,end:2}});
  assert.equal(elements['ln-trial'].hidden,true);
});

const chrome = '/usr/bin/google-chrome';
test('dashboardkaarten passen op mobiel en desktop met gesimuleerde trades', {skip:!existsSync(chrome)}, t=>{
  const dir = mkdtempSync(join(tmpdir(),'vb-layout-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  // Alleen de weergavefuncties. Geen appstart, API of beursverbinding.
  const path = join(dir,'layout.html');
  writeFileSync(path,markup+`<script>
    const $=id=>document.getElementById(id);
    ${helpers}
    $('view-app').hidden=false;
    const s=${JSON.stringify(fixture)};
    drawResult(s);
    drawDecision({...s,decisions:[{pair:'ETH/EUR',outcome:'blocked',reason:'Te hoge spread'}]});
    drawTrial({active:1,forward:{active:1,keys:['A','B'],start:1,end:2,status:'waiting'}});
    document.querySelector('.vb-grid').after($('ln-trial'));
    const cards=[...document.querySelectorAll('.vb-card')];
    if(cards.length===3 && cards.every(c=>c.clientWidth>0 && c.scrollWidth<=c.clientWidth+1)
       && document.querySelectorAll('.vb-curve circle').length===30
       && document.querySelector('.vb-grid').getBoundingClientRect().right<=innerWidth+1)
      document.body.dataset.layout='ok';
  </script></body></html>`);
  for(const width of [390,1440]){
    const dom=execFileSync(chrome,['--headless','--no-sandbox','--disable-background-networking',
      '--user-data-dir='+dir+'/profile','--window-size='+width+',960','--dump-dom','file://'+path],
      {encoding:'utf8',timeout:30000,stdio:['ignore','pipe','pipe']});
    assert.ok(dom.includes('data-layout="ok"'), 'breedte '+width);
  }
});

test('Amsterdamse tijd, resterende duur, neutrale tussenstand en afgewezen model',()=>{
  const box={insertAdjacentHTML(_,v){this.innerHTML+=v;}};
  const api=vm.runInNewContext(helpers+';({drawTrial,trialTime,trialRemaining})',{$:()=>box});
  const day=86400000, start=Date.UTC(2026,11,22);
  assert.match(api.trialTime(start),/01:00/);
  assert.match(api.trialTime(Date.UTC(2026,6,1)),/02:00/);
  assert.equal(api.trialRemaining(start+day,start),'Nog 1 dag');
  const f={id:'a',active:7,status:'waiting',start,end:start+28*day,keys:['A','B'],
    preview:{end:start+day,rows:[{net:0},{key:'A',net:.4},{key:'B',net:-.3}]}};
  api.drawTrial({active:7,forward:f},start+day);
  assert.match(box.innerHTML,/Nog 27 dagen/);
  assert.match(box.innerHTML,/Uitdager 2/);
  assert.doesNotMatch(box.innerHTML,/geslaagd/i);
  const last={...f,status:'failed',result:{champion:{net:1}},comparisons:[{key:'X',reasons:['<fout>']}]};
  api.drawTrial({active:8,lastForward:last});
  assert.match(box.innerHTML,/&lt;fout&gt;/);
  assert.doesNotMatch(box.innerHTML,/Tussenstand/);
});
