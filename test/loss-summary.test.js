import test from 'node:test';
import assert from 'node:assert/strict';
import { lossSummary } from '../src/learncheck.js';
test('verliestrades los per modus en verkoopreden',()=>{
  const now = Date.now();
  const t = {agent:{},closedAt:new Date(now).toISOString(),mode:'paper',pnlPct:-1,pnlEur:-.1,exitReason:'Stop-loss'};
  const rows = [t,t,{...t,mode:'live',exitReason:'AI-trader verkoopt'}, {...t,virtual:true},
    {...t,pnlEur:1},{...t,closedAt:new Date(now+10000).toISOString()}];
  assert.equal(lossSummary(rows,now),'paper stop (2×) −€0,20, live model (1×) −€0,10');
});
