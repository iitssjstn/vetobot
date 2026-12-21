import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

test('leeronderzoek verbergt verouderde trainerdata en markeert kleine steekproeven', () => {
  const page = readFileSync(new URL('../public/index.html',import.meta.url),'utf8');
  const js = page.split('<script>')[1].split('</script>')[0];
  const els = {};
  const code = js.slice(js.indexOf('function renderLab('),js.indexOf('function renderAgent('));
  const draw = vm.runInNewContext(code+';renderLab',{
    $:id=>els[id]??={}, esc:String, time:String, cls:()=>'', table:(rows,cols)=>rows.map(r=>cols.map(c=>c[1](r)).join()).join()
  });
  const a = {labSupported:true,config:{labEvery:5}, lab:{results:[{name:'Basis', trades:3, net:2, dd:1, stress:1.6}]}};
  draw(a,String);
  assert.match(els['ag-research-body'].innerHTML,/weinig data/);
  assert.equal(els['ag-options'].hidden,false);
  draw(null,String);
  assert.equal(els['ag-options'].hidden,true);
  assert.equal(els['ag-research'].hidden,true);
});
