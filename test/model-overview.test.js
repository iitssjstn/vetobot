import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const source = html.slice(html.indexOf('function modelOverviewRows('), html.indexOf('function renderLearning()'));
const overview = runInNewContext(source + '\nmodelOverviewRows');
const row = (version, decision, recipeKey, extra = {}) => ({ version, decision, recipeKey, ...extra });

test('active model first, rollback records separately, latest successful tests per recipe', () => {
  const versions = [
    row(10, 'rollback', 'A', { restoredVersion: 1 }),
    row(9, 'kept', 'B', { metrics: { ok: true, test: {} } }),
    row(8, 'rejected', 'B', { metrics: { ok: true, test: {} } }),
    row(7, 'kept', 'C', { metrics: { ok: false, test: {} } }),
    row(6, 'promoted', 'D'),
    row(1, 'promoted', 'A'),
    row(5, 'rejected', 'E', { metrics: { ok: true, test: {} } }),
  ];
  const result = overview(versions, 1);
  const ids = xs => Array.from(xs, v => v.version);
  assert.deepEqual(ids(result.published), [1,6]);
  assert.deepEqual(ids(result.rollbacks), [10]);
  assert.deepEqual(ids(result.recent), [9,5]);
  assert.deepEqual(ids(versions), [10,9,8,7,6,1,5]);
});

test('missing history and older active model remain readable', () => {
  assert.equal(overview([], null).published.length, 0);
  assert.equal(overview([row(3, 'kept','A',{active:true})], null).published[0].version, 3);
});

test('model panel shows the real active version, frozen challengers and reason, with history collapsed', () => {
  const script = html.slice(html.indexOf('function renderLearning()'), html.indexOf('  if (regOk) practiceRender'));
  const table = html.slice(html.indexOf('function table('), html.indexOf('// ---------- Views ----------'));
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, {});
    return elements.get(id);
  };
  const registry = {
    active: 1,
    versions: [
      row(10, 'rollback', 'A', { restoredVersion: 1, reason:'test rollback' }),
      row(9, 'kept', 'B', { metrics:{ok:true,test:{avgPct:.5}}, reason:'vooruittoets loopt' }),
      row(1, 'promoted', 'A', { hasSnapshot:true, recipeText:'Actief recept', probation:{status:'proef',trades:4,need:30}, metrics:{test:{avgPct:.07}} }),
    ],
    forward:{active:1,status:'waiting',key:'C',keys:['C'],trainedAt:'2026-12-22T00:00:00',end:Date.UTC(2027,0,19)},
  };
  const context = { lnData:{registry,isAdmin:true}, $:element, esc:String, icon:()=>'', drawTrial:()=>{},
    trialTime:()=> '19 januari', trialStandings:()=>'', Date };
  runInNewContext(table + source + script + '}\nrenderLearning();', context);
  const panel = element('ln-models').innerHTML;
  assert.match(panel, /<strong>v1<\/strong>/);
  assert.match(panel, /4\/30 trades/);
  assert.match(panel, /Vaste vooruittoets loopt tot 19 januari/);
  assert.match(panel, /Nieuwste geteste trainingen per recept[\s\S]*v9/);
  assert.match(panel, /id="ln-published-fold">/);
  assert.match(panel, /id="ln-rollback-fold">/);
  assert.match(panel, /Terugzetgeschiedenis \(1\)/);
  assert.match(panel, /v10[\s\S]*v1[\s\S]*test rollback/);
  element('ln-rollback-fold').open = true;
  runInNewContext(table + source + script + '}\nrenderLearning();', context);
  assert.match(element('ln-models').innerHTML, /id="ln-rollback-fold" open>/);
});
