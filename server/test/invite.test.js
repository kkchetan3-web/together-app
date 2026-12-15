const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const html = fs.readFileSync(require('node:path').join(__dirname, '../public/index.html'), 'utf8');
const code = html.slice(html.indexOf('// Always display a selectable link'), html.indexOf('// ---- Audio language selection'));
function setup({origin='http://localhost:3000', link='https://example.trycloudflare.com', clipboard, failFetch=false, manual=null}={}) {
  const elements = [];
  function element(tag) { const e={tag,style:{},children:[],attrs:{},append(...xs){this.children.push(...xs)},appendChild(x){this.children.push(x)},setAttribute(k,v){this.attrs[k]=v},addEventListener(){},remove(){this.removed=true},focus(){},select(){this.selected=true}}; elements.push(e); return e; }
  const button=element('button'), body=element('body'), lines=[], notices=[];
  const doc={body,createElement:element,getElementById:id=>elements.find(e=>e.id===id&&!e.removed)};
  const url=new URL(origin);
  const context={document:doc,navigator:clipboard?{clipboard}:{},location:{origin,hostname:url.hostname},URL,room:'AB12CD', $:()=>button,fetch:async()=>{if(failFetch)throw Error('offline');return {ok:true,text:async()=>link}},prompt:()=>manual,toast:m=>notices.push(m),sys:m=>lines.push(m)};
  vm.runInNewContext(code,context);
  return {button,elements,lines,notices};
}
test('localhost invite remains visible and selectable without clipboard',async()=>{
 const t=setup(); await t.button.onclick();
 const input=t.elements.find(e=>e.tag==='input'); assert.equal(input.value,'https://example.trycloudflare.com/?room=AB12CD');
 const copy=t.elements.find(e=>e.textContent==='Copy link'); await copy.onclick(); assert.equal(input.selected,true);
 assert.match(t.lines[0],/AB12CD/);
});
test('clipboard rejection still leaves a selectable link',async()=>{
 const t=setup({origin:'https://example.com',clipboard:{writeText:async()=>{throw Error('denied')}}}); await t.button.onclick();
 const copy=t.elements.find(e=>e.textContent==='Copy link'); await copy.onclick(); assert.equal(t.elements.find(e=>e.tag==='input').selected,true);
});
test('successful clipboard copy and room query',async()=>{
 let copied;const t=setup({origin:'https://example.com',clipboard:{writeText:async s=>{copied=s}}});await t.button.onclick();await t.elements.find(e=>e.textContent==='Copy link').onclick();assert.equal(copied,'https://example.com/?room=AB12CD');
});
test('missing tunnel reports the issue rather than creating a localhost invite',async()=>{
 const t=setup({failFetch:true});await t.button.onclick();assert.equal(t.elements.some(e=>e.tag==='input'),false);assert.match(t.notices[0],/Public link unavailable/);
});
test('LAN origin uses public tunnel rather than an unreachable private address',async()=>{
 const t=setup({origin:'http://192.168.1.12:3000'});await t.button.onclick();assert.equal(t.elements.find(e=>e.tag==='input').value,'https://example.trycloudflare.com/?room=AB12CD');
});
test('private address supplied as a public link is rejected',async()=>{
 const t=setup({origin:'http://10.0.0.4:3000',link:'http://192.168.1.12:3000'});await t.button.onclick();assert.equal(t.elements.some(e=>e.tag==='input'),false);assert.match(t.notices[0],/Invalid public link/);
});
