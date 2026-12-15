const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {spawn}=require('node:child_process');
const wait=ms=>new Promise(r=>setTimeout(r,ms));
test('tunnel publishes only after registration and replaces links after exit', {timeout:30000}, async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'together-tunnel-'));const bin=path.join(dir,'bin');fs.mkdirSync(bin);
 fs.copyFileSync(path.join(__dirname,'../start.sh'),path.join(dir,'start.sh'));
 const script=(name,s)=>{const p=path.join(bin,name);fs.writeFileSync(p,'#!/bin/bash\n'+s+'\n',{mode:0o755})};
 script('pkill','exit 0');
 script('node','if [ "$1" = "-e" ] || [[ "$1" == */lib/tunnel-check.js ]]; then exit 0; fi\nexec sleep 60');
 script('cloudflared',`n=0; [ -f count ] && n=$(cat count); n=$((n+1)); echo "$n" > count
echo "https://tunnel-$n.trycloudflare.com"
sleep 2
echo "Registered tunnel connection"
if [ "$n" = 1 ]; then sleep 3; exit 1; fi
exec sleep 60`);
 const p=spawn('bash',[path.join(dir,'start.sh')],{cwd:dir,env:{...process.env,PATH:bin+':'+process.env.PATH},stdio:'ignore'});
 const read=()=>{try{return fs.readFileSync(path.join(dir,'link.txt'),'utf8').trim()}catch{return ''}};
 try {
  await wait(2000);assert.equal(read(),'','unregistered hostname must not be published');
  let seenFirst=false,seenClear=false,seenSecond=false;
  for(let i=0;i<100;i++){const l=read();if(l.includes('tunnel-1.'))seenFirst=true;if(seenFirst&&!l)seenClear=true;if(l.includes('tunnel-2.')){seenSecond=true;break}await wait(200)}
  assert.ok(seenFirst,'first registered address published');assert.ok(seenClear,'stale address removed');assert.ok(seenSecond,'new address published after retry');
 } finally {p.kill('SIGTERM');await wait(2500);fs.rmSync(dir,{recursive:true,force:true})}
});
