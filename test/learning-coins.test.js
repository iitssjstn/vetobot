import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import vm from 'node:vm';

const [markup, script] = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8').split('<script>');
const source = script.split('</script>')[0];
const code = source.slice(source.indexOf('function table('), source.indexOf('// ---------- Views ----------')) +
  source.slice(source.indexOf('function learningCoinTable('), source.indexOf('function renderLearning('));
const rows = Array.from({length: 100}, (_, i) => ({pair: 'COIN'+i+'/EUR', decisions: 5, accepted: 2, trades: 2, avgPnlPct: 0.3, winRate: 50, missed: 1}));

test('coinlijst standaard dicht, alle rijen en telling behouden bij verversen', () => {
  let fold;
  const render = vm.runInNewContext(code+';learningCoinTable', {$: () => fold, esc: String, icon: () => ''});
  const first = render(rows, String);
  assert.match(first, /<details class="coin-fold" id="ln-pair-fold">/);
  assert.match(first, /100 coins/);
  assert.match(first, /COIN99\/EUR/);
  assert.equal((first.match(/<tr /g) ?? []).length, 100);
  fold = {open:true};
  assert.match(render(rows.slice(0, 1), String), /id="ln-pair-fold" open>/);
  assert.match(render(rows.slice(0, 1), String), /\(1 coin\)/);
  fold.open = false;
  assert.match(render([], String), /id="ln-pair-fold">/);
  assert.match(render([], String), /Nog geen beslissingen/);
  assert.match(source, /learningCoinTable\(j\.byPair \?\? \[\], pc\)/);
});

const chrome = '/usr/bin/google-chrome';
test('coinlijst opent en sluit, blijft open na verversen en begrenst lange lijsten', {skip: !existsSync(chrome)}, t => {
  const dir = mkdtempSync(join(tmpdir(), 'vb-coins-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const file = join(dir, 'test.html');
  writeFileSync(file, markup+`<script>
    const $ = id => document.getElementById(id), esc = String, icon = () => '';
    ${code}
    $('view-app').hidden = false;
    document.querySelector('[data-section="learning"]').hidden = false;
    document.querySelector('[data-trpane="results"]').hidden = false;
    const rows = ${JSON.stringify(rows)};
    const box = $('ln-decisions');
    const render = () => box.innerHTML = learningCoinTable(rows, String);
    render();
    let fold = $('ln-pair-fold');
    if(fold.open) throw Error('niet dicht');
    fold.querySelector('summary').click();
    if(!fold.open) throw Error('niet open');
    render();
    fold = $('ln-pair-fold');
    const scroll = fold.querySelector('.scroll');
    if(!fold.open || scroll.clientHeight > 480 || scroll.scrollHeight <= scroll.clientHeight) throw Error('verversen of hoogte');
    fold.querySelector('summary').click();
    render();
    if(!$('ln-pair-fold').open) document.body.dataset.coins = 'ok';
  </script></body></html>`);
  for (const w of [390,1440]) {
    const dom = execFileSync(chrome, ['--headless','--no-sandbox','--disable-background-networking',
      '--user-data-dir='+dir+'/profile','--window-size='+w+',960','--dump-dom','file://'+file],
      {encoding:'utf8',timeout:30000,stdio:['ignore','pipe','pipe']});
    assert.ok(dom.includes('data-coins="ok"'), 'breedte '+w);
  }
});
