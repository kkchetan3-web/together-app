const {test} = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const {checkTunnel} = require('../lib/tunnel-check');
function fake(status, body) {
  return {get(url, cb) {
    assert.equal(url.pathname, '/health');
    const req = new EventEmitter(); req.destroy = () => {};
    process.nextTick(() => {
      const res = new EventEmitter(); res.statusCode = status;
      res.setEncoding = () => {}; res.resume = () => {};
      cb(res); if (status === 200) { res.emit('data', body); res.emit('end'); }
    });
    return req;
  }};
}
test('requires a Together health response over a quick tunnel', async () => {
  await checkTunnel('https://example.trycloudflare.com', {client: fake(200, '{"ok":true,"service":"together"}')});
  await assert.rejects(checkTunnel('https://example.trycloudflare.com', {client: fake(200, '{"ok":true,"service":"other"}')}));
  await assert.rejects(checkTunnel('https://example.trycloudflare.com', {client: fake(502, '')}));
  await assert.rejects(checkTunnel('https://example.com', {client: fake(200, '{}')}));
});
test('DNS errors and timeouts do not mark a link reachable', async () => {
  const errorClient={get(){const r=new EventEmitter();r.destroy=()=>{};process.nextTick(()=>r.emit('error',new Error('ENOTFOUND')));return r;}};
  await assert.rejects(checkTunnel('https://example.trycloudflare.com',{client:errorClient}),/ENOTFOUND/);
  const hungClient={get(){const r=new EventEmitter();r.destroy=()=>{};return r;}};
  await assert.rejects(checkTunnel('https://example.trycloudflare.com',{client:hungClient,timeout:10}),/timed out/);
});
