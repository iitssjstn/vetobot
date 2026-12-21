import test from 'node:test';
import assert from 'node:assert/strict';
import { sample, buffer, exitBias } from '../src/adaptive.js';
const iso = i => new Date(i*1000).toISOString();
const rows = Array.from({length:12},(_,i)=>({mode:'paper',pair:'A',closedAt:iso(i*3),agent:{recipe:'a',version:'1',expectedPct:.2},pnlPct:i%2,exitReason:'AI-trader verkoopt'}));
test('alleen bekende paperresultaten per versie en beurs',()=>{
  const t = rows[0];
  const mixed = rows.concat([{mode:'live'},{venue:'other'},{virtual:true},{closedAt:iso(99)},{agent:{recipe:'a',version:'2'}}].map(x=>({...t,...x})));
  assert.deepEqual(sample(mixed,'a','1','bitvavo',40000),rows);
  assert.equal(buffer(rows.slice(1)),0);
  assert.ok(buffer(rows)>0 && buffer(rows)<=.25);
});
test('geen onvolledige, overlappende of geforceerde verkopen',()=>{
  const c = Array.from({length:36},(_,i)=>[i*1000,0,0,0,100+i]);
  const bias = (r, n) => exitBias(r,'A',c,1000,n*1000);
  assert.equal(bias(rows,23),0);
  assert.equal(bias(rows.concat(rows),23),0);
  assert.equal(bias(rows,24),.1);
  assert.equal(bias(rows.map(t=>({...t,exitReason:'stop'})),36),0);
});
