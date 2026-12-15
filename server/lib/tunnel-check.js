'use strict';
// Verify DNS, TLS, the public tunnel and the local Together origin together.
// A cloudflared registration message alone does not prove a URL resolves.
const https = require('https');
function checkTunnel(base, {client = https, timeout = 8000} = {}) {
  return new Promise((resolve, reject) => {
    let url;
    try {
      url = new URL(base);
      if (url.protocol !== 'https:' || !/^[a-z0-9-]+\.trycloudflare\.com$/i.test(url.hostname) || url.port || url.username || url.password) throw new Error('Invalid quick tunnel URL');
      url.pathname = '/health'; url.search = ''; url.hash = '';
    } catch (err) { reject(err); return; }
    let settled = false, req;
    const finish = (err) => { if (settled) return; settled = true; clearTimeout(timer); if (req) req.destroy(); err ? reject(err) : resolve(); };
    const timer = setTimeout(() => finish(new Error('Public health check timed out')), timeout);
    try {
      req = client.get(url, res => {
        let body = '';
        if (res.statusCode !== 200) { res.resume(); finish(new Error('Public health check returned HTTP ' + res.statusCode)); return; }
        res.setEncoding('utf8');
        res.on('data', chunk => { body += chunk; if (body.length > 65536) finish(new Error('Public health response too large')); });
        res.on('error', finish);
        res.on('end', () => {
          try { const data = JSON.parse(body); if (!data.ok || data.service !== 'together') throw new Error('Unexpected public health response'); finish(); }
          catch (err) { finish(err); }
        });
      });
      req.on('error', finish);
    } catch (err) { finish(err); }
  });
}
module.exports = {checkTunnel};
if (require.main === module) checkTunnel(process.argv[2]).catch(err => { console.error(err.message); process.exitCode = 1; });
