import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const [markup, script] = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8').split('<script>');
const source = script.split('</script>')[0];

test('Handelscentrum behoudt alle zes meetwaarden en splitst ze zonder duplicaten', () => {
  const code = source.slice(source.indexOf('function dashboardTileGroups('), source.indexOf('function closedSeries('));
  const groups = vm.runInNewContext(code + ';dashboardTileGroups');
  const ids = ['equity','total','today','open','winrate','ai'];
  const rows = ids.map((id,i)=>[id, String(i), 'context-'+id, '', '', id]);
  const result = groups(rows,{equity:47,open:-1},{equity:46,open:0});
  assert.equal((result.portfolio.match(/class="tile /g)??[]).length,4);
  assert.match(result.portfolio,/dash-metric-equity flash-up/);
  assert.match(result.open,/dash-metric-open flash-down/);
  assert.match(result.ai,/dash-metric-ai/);
  for (const id of ids) {
    const all = Object.values(result).join('');
    assert.equal(all.split('context-'+id).length,2);
  }
  assert.doesNotMatch(result.portfolio,/context-open|context-ai/);
});

test('dashboard bewaart waarschuwingen, besturing, grafiek en uitklapbare details', () => {
  const page = markup.slice(markup.indexOf('<section data-section="dashboard">'),markup.indexOf('<section data-section="market"'));
  for (const id of ['dash-alerts','tiles','result-count','result-body','decision-body','dash-learn','dash-health','st-dot','st-main','st-sub','st-bar','dash-positions','dash-market','dash-activity','dash-summary','dash-summary-meta','dash-ai-metric','dash-open-metric']) {
    assert.equal(page.split('id="'+id+'"').length,2,id);
  }
  assert.ok(page.indexOf('id="dash-alerts"') < page.indexOf('class="vb-grid dash-center"'));
  assert.match(page,/<details class="panel gap dash-fold" id="dash-summary-wrap">/);
  assert.match(page,/<details class="dash-extra">/);
  assert.match(markup,/id="tick"/);
  assert.match(markup,/id="pause"/);
});

test('onbekende gezondheid blijft zichtbaar en een probleem krijgt voorrang', () => {
  const box = {dataset:{},querySelector:()=>null};
  const code = source.slice(source.indexOf('let healthDetailsOpen ='),source.indexOf('// Koopt de bot nog iets?'));
  const render = vm.runInNewContext(code+';renderHealth',{$:()=>box,esc:String,icon:()=>'',xname:()=> 'Bitvavo'});
  render(null);
  assert.equal(box.dataset.attention,'true');
  assert.match(box.innerHTML,/Gezondheid onbekend/);
  render({level:'healthy',label:'Gezond'});
  assert.equal(box.dataset.attention,'false');
  render({level:'critical',label:'Kritiek',problems:[{title:'Trainertest',detail:'niet beschikbaar',manual:true}]});
  assert.equal(box.dataset.attention,'true');
  assert.match(box.innerHTML,/Trainertest/);
  assert.match(box.innerHTML,/actie nodig/);
});

test('leercontrole toont resultaat, fout en herstelt na een time-out zonder vijf minuten wachten', async () => {
  const elements = {'dash-learn':{},'ln-check-body':{},'ln-check-hint':{}};
  const code = source.slice(source.indexOf('let lcData ='),source.indexOf('// Bitvavo ↔ Bybit (src/venuecompare.js)'));
  let now = 1000000, calls = 0, timeoutMs;
  let mode = 'timeout';
  const date = class extends Date { static now() { return now; } };
  const ctx = {
    Date:date, $:id=>elements[id], esc:String,
    AbortSignal:{timeout(ms){timeoutMs=ms; return {timeout:ms};}},
    api:async (url,body,opts)=>{
      calls++;
      assert.equal(url,'api/learncheck');
      assert.equal(opts.signal.timeout,20000);
      if(mode==='timeout') throw Object.assign(new Error('timeout'),{name:'TimeoutError'});
      if(mode==='bad') return null;
      return {at:now, verdict:{level:'warn',text:'Hij leert'},checks:[{status:'ok',title:'Training',text:'ok'}]};
    },
  };
  const load = vm.runInNewContext(code+';loadLearnCheck',ctx);
  await load();
  assert.equal(timeoutMs,20000);
  assert.match(elements['dash-learn'].innerHTML,/time-out/);
  await load();
  assert.equal(calls,1);
  now+=31000; mode='ok';
  await load();
  assert.equal(calls,2);
  assert.match(elements['dash-learn'].innerHTML,/Hij leert/);
  assert.match(elements['dash-learn'].innerHTML,/1 in orde/);
  now+=31000;
  await load();
  assert.equal(calls,2);
  mode='bad';
  await load(true);
  assert.match(elements['dash-learn'].innerHTML,/Onbekend antwoord/);
});
