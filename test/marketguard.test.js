import test from 'node:test';
import assert from 'node:assert/strict';
import { marketBlock } from '../src/marketguard.js';
const h = 3600000;
const rows = Array.from({length:50}, (_,i) => [i*h,0,0,0,100+i%2]);
const x = {pair:'A', btc:'B', eth:'E', open:[], book:{buyersShare:.4}, now:49*h, fetch:async () => rows};
test('gesloten uren, boekdruk en samenhang', async () => {
  assert.equal(await marketBlock(x), null);
  assert.match(await marketBlock({...x, open:['C']}), /samenhang/);
  assert.match(await marketBlock({...x, book:{buyersShare:.1}}), /koopvolume/);
  assert.match(await marketBlock({...x, now:51*h}), /uurdata/);
  for (const p of ['B','E']) {
    const fetch = async k => k === p ? rows.map(r => r[0] === 48*h ? [...r.slice(0,4),90] : r) : rows;
    assert.match(await marketBlock({...x,fetch}), /daalde/);
  }
});
