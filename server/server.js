const express = require('express');
const { spawn } = require('child_process');
const http = require('http');
const { Server } = require('socket.io');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { convert, probePartial, startStreamConvert } = require('./lib/convert');
const { subtitlesAvailable, extractEmbedded, extractEmbeddedPartial, generateSubs, findWhisper, vttSparse } = require('./lib/subtitles');

const ROOT = __dirname;
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const VERSION = '2.20.0-smooth-live';

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const uploadsDir = path.join(ROOT, 'uploads');
const mediaDir = path.join(ROOT, 'media');
const chatImgDir = path.join(mediaDir, 'chat');
fs.mkdirSync(uploadsDir, { recursive: true });
fs.mkdirSync(mediaDir, { recursive: true });
fs.mkdirSync(chatImgDir, { recursive: true });

// A previous run may have died mid-upload (crash, battery, restart). No
// upload session survives a restart, so every leftover temp file here is
// garbage -- and on a phone those multi-GB .part files silently eat the
// storage until every new upload fails with "disk full".
try {
    for (const f of fs.readdirSync(uploadsDir)) fs.rm(path.join(uploadsDir, f), { recursive: true, force: true }, () => {});
} catch {}

// Free bytes on the volume that holds our uploads/media (statfs is missing
// on very old Node builds -- then we simply skip the disk guard).
function freeDiskBytes(dir) {
    try {
        if (typeof fs.statfsSync !== 'function') return null;
        const st = fs.statfsSync(dir);
        return Number(st.bavail) * Number(st.bsize);
    } catch { return null; }
}

// Boot-time dependency doctor: if Termux tinkering removed ffmpeg or broke
// node_modules, /health says EXACTLY what is wrong instead of the site
// failing with a broken-video icon.
const deps = {
    ffmpeg: 'checking…',
    ffprobe: 'checking…',
    playerLib: fs.existsSync(path.join(ROOT, 'node_modules', 'hls.js', 'dist', 'hls.min.js'))
        ? 'ok'
        : 'MISSING — videos will show a broken icon. Fix: cd ~/together && npm install'
};
function checkBin(bin, key, required) {
    try {
        const c = spawn(bin, ['-version']);
        if (c.stdout) c.stdout.resume();
        if (c.stderr) c.stderr.resume();
        c.on('error', () => { deps[key] = required
            ? 'MISSING — uploads cannot convert. Fix: pkg install ffmpeg'
            : 'missing (optional; ffmpeg fallback is used)'; });
        c.on('close', (code) => { if (deps[key].startsWith('checking')) deps[key] = code === 0 ? 'ok' : 'broken (exit ' + code + ')'; });
    } catch { deps[key] = 'MISSING'; }
}
checkBin('ffmpeg', 'ffmpeg', true);
checkBin('ffprobe', 'ffprobe', false);
setTimeout(() => {
    for (const [k, v] of Object.entries(deps)) {
        if (v !== 'ok' && !v.startsWith('missing (optional')) console.warn('[deps] ' + k + ': ' + v);
    }
}, 3000).unref();

app.get('/health', (req, res) => {
    res.json({
        ok: true,
        service: 'together',
        version: VERSION,
        rooms: rooms.size,
        uptime: Math.round(process.uptime()),
        turnConfigured: fs.existsSync(path.join(ROOT, 'turn.txt')),
        freeDiskGB: (() => { const b = freeDiskBytes(uploadsDir); return b === null ? 'unknown' : Math.round(b / 1024 ** 3 * 10) / 10; })(),
        maxUploadGB: Math.round(MAX_UPLOAD_BYTES / 1024 ** 3),
        dependencies: deps,
        subtitles: (() => {
            const w = findWhisper();
            if (!w) return 'generator not installed';
            const name = path.basename(w.model);
            return w.englishOnly
                ? `ready (${name} -- WARNING: English-only model, cannot translate Hindi/Korean/Japanese; install a multilingual ggml model)`
                : `ready (${name})`;
        })()
    });
});

app.get('/vendor/hls.min.js', (req, res) => {
    const f = path.join(ROOT, 'node_modules', 'hls.js', 'dist', 'hls.min.js');
    if (!fs.existsSync(f)) {
        return res.status(503).type('text')
            .send('hls.js is missing on the server (node_modules broken or deleted). Fix: cd ~/together && npm install, then restart.');
    }
    res.sendFile(f);
});

app.use(express.static(path.join(ROOT, 'public')));
app.use('/media', express.static(mediaDir));

app.get('/link', (req, res) => {
    res.set('Cache-Control', 'no-store');
    try { res.type('text').send(fs.readFileSync(path.join(ROOT, 'link.txt'), 'utf8').trim()); }
    catch { res.type('text').send(''); }
});

// Quota-free public relay: Metered Open Relay "static auth" (REST secret).
// The secret is published by Metered for the Open Relay Project; credentials
// minted from it do NOT consume a personal Metered plan quota. Time-limited.
function openrelayRest() {
    const secret = 'openrelayprojectsecret';
    const username = Math.floor(Date.now() / 1000) + 86400 + ':together';
    const credential = crypto.createHmac('sha1', secret).update(username).digest('base64');
    return {
        urls: [
            'turn:staticauth.openrelay.metered.ca:80',
            'turn:staticauth.openrelay.metered.ca:443',
            'turn:staticauth.openrelay.metered.ca:443?transport=tcp',
            'turns:staticauth.openrelay.metered.ca:443?transport=tcp'
        ],
        username, credential
    };
}

app.get('/ice', (req, res) => {
    const clean = [];
    try {
        const data = fs.readFileSync(path.join(ROOT, 'turn.txt'), 'utf8').trim();
        if (data) {
            const parsed = JSON.parse(data);
            if (Array.isArray(parsed)) {
                for (const e of parsed) {
                    if (!e || !e.urls) continue;
                    const entry = {
                        urls: Array.isArray(e.urls) ? e.urls.map((u) => String(u).trim()) : String(e.urls).trim()
                    };
                    // Trim stray whitespace (a trailing space in the credential
                    // silently breaks TURN authentication).
                    if (e.username != null) entry.username = String(e.username).trim();
                    if (e.credential != null) entry.credential = String(e.credential).trim();
                    const ph = /xxxx|your_|placeholder/i.test(entry.username || '') || /xxx|your_|placeholder/i.test(entry.credential || '');
                    if (ph) continue; // skip redacted / example placeholders
                    clean.push(entry);
                }
            }
        }
    } catch {}
    // User TURN first (if quota remains), then the quota-free public relay, then STUN.
    res.json(clean.concat([openrelayRest(), { urls: 'stun:stun.l.google.com:19302' }]));
});

// Maximum room video upload. Override with MAX_UPLOAD_GB env if ever needed.
const MAX_UPLOAD_BYTES = Math.max(1, Math.round((Number(process.env.MAX_UPLOAD_GB) || 15) * 1024 ** 3));
const upload = multer({ dest: uploadsDir, limits: { fileSize: MAX_UPLOAD_BYTES } });
const chatImgUpload = multer({ dest: uploadsDir, limits: { fileSize: 5 * 1024 ** 2 } });
const rooms = new Map();
const roomEmptySince = new Map(); // room -> when its last person left
const roomState = new Map();
const roomBookmarks = new Map();
let queue = Promise.resolve();
rooms.set('TOGETHER', new Map());

function normalizeRoom(value) {
    const room = String(value || '').trim().toUpperCase();
    return /^[A-Z0-9]{4,12}$/.test(room) ? room : null;
}
function normalizeCid(value) {
    const cid = String(value || '').trim();
    return /^[A-Za-z0-9_-]{8,64}$/.test(cid) ? cid : null;
}

// Every media folder a room creates, so "clear from room" can delete them all.
// Last-resort safety net. Killing a transcoder when a video is cleared closes
// its pipes; a late write can still surface EPIPE / write-after-end. Those are
// expected and must never take the whole room server down. Anything else is a
// real bug and still crashes loudly so it can be diagnosed.
const BENIGN_STREAM_ERRORS = new Set(['EPIPE', 'ERR_STREAM_DESTROYED',
    'ERR_STREAM_WRITE_AFTER_END', 'ERR_STREAM_ALREADY_FINISHED', 'ECANCELED']);
process.on('uncaughtException', (err) => {
    if (err && BENIGN_STREAM_ERRORS.has(err.code)) {
        console.warn('Ignored transient stream error:', err.code);
        return;
    }
    console.error('Fatal error:', err && err.stack || err);
    process.exit(1);
});
process.on('unhandledRejection', (err) => {
    if (err && BENIGN_STREAM_ERRORS.has(err.code)) {
        console.warn('Ignored transient stream rejection:', err.code);
        return;
    }
    console.error('Unhandled rejection:', err && err.stack || err);
});

const roomMedia = new Map(); // room -> Set(mediaId)
// Conversions that outlive their upload session (post-finalize fallback
// convert, or a live tail still encoding after the last slice). Without this
// registry, /delete could not reach that ffmpeg: the "deleted" file finished
// converting minutes later, re-announced itself to the room, kept its 500 MB
// temp file busy, and blocked the next upload behind it in the queue -- the
// exact "have to restart the server to clear it" failure.
const roomJobs = new Map(); // room -> Set({ cancel() })
function trackJob(room, job) {
    if (!roomJobs.has(room)) roomJobs.set(room, new Set());
    roomJobs.get(room).add(job);
}
function untrackJob(room, job) {
    const set = roomJobs.get(room);
    if (set) { set.delete(job); if (!set.size) roomJobs.delete(room); }
}

// ---- Automatic subtitles --------------------------------------------------
// Movies that come with a subtitle track keep it (extracted during
// conversion / right after a live upload). Anything without one gets
// subtitles generated locally by whisper.cpp on its own queue, so playback
// starts immediately and the track switches on for both viewers when ready.
// Jobs are registered in roomJobs, so deleting the video cancels them too.
let subsQueue = Promise.resolve();
function hlsDuration(playlistFile) {
    try {
        return fs.readFileSync(playlistFile, 'utf8').split('\n')
            .reduce((t, l) => { const m = l.match(/^#EXTINF:([\d.]+)/); return m ? t + Number(m[1]) : t; }, 0);
    } catch { return 0; }
}
function startSubtitleJob(room, id, name, playlistName) {
    const outDir = path.join(mediaDir, id);
    const outVtt = path.join(outDir, 'subs.vtt');
    const pl = playlistName || 'index.m3u8';
    const playlistFile = path.join(outDir, pl);
    // whisper must read a MEDIA playlist, never the master: for multi-audio
    // movies feed the first audio rendition directly (deterministic on every
    // ffmpeg build, and it also carries the #EXTINF durations).
    const genFile = pl === 'master.m3u8' ? path.join(outDir, 'index_1.m3u8') : playlistFile;
    const job = { cancelled: false, kill: null };
    job.cancel = () => { job.cancelled = true; try { if (job.kill) job.kill(); } catch {} };
    trackJob(room, job);
    subsQueue = subsQueue.then(async () => {
        if (job.cancelled || !fs.existsSync(playlistFile)) return; // deleted meanwhile
        if (!subtitlesAvailable()) {
            io.to(room).emit('chat', { name: 'System', text: `"${name}" has no subtitles, and the subtitle generator (whisper.cpp) isn't installed on this server yet.` });
            return;
        }
        io.to(room).emit('chat', { name: 'System', text: `"${name}" has no subtitles — live English subtitles are being generated. They'll start appearing on screen in a moment and fill in as the movie is transcribed.` + whisperModelNote() });
        io.to(room).emit('subs', { state: 'start', name });
        // Real-time mode: whisper hands us each finished line as it works.
        // We grow subs.vtt on disk and re-announce it every few seconds (with
        // a cache-busting ?r=) so both phones pick up the new lines while the
        // movie is playing -- no waiting for the whole transcription.
        const url = `/media/${id}/${pl}`;
        const subs = `/media/${id}/subs.vtt`;
        const cues = [];
        let announcedPartial = false, lastPush = 0, rev = 0;
        const pushPartial = (force) => {
            if (job.cancelled || !cues.length) return;
            const now = Date.now();
            if (!force && announcedPartial && now - lastPush < 8000) return;
            lastPush = now;
            const vtt = 'WEBVTT\n\n' + cues.map((c) => `${c.start} --> ${c.end}\n${c.text}`).join('\n\n') + '\n';
            try { fs.writeFileSync(outVtt, vtt); } catch { return; }
            const st = roomState.get(room);
            if (st && st.url === url) st.subs = subs; // late joiners get them too
            if (!announcedPartial) {
                announcedPartial = true;
                io.to(room).emit('chat', { name: 'System', text: `Live English subtitles for "${name}" are on ✅ (filling in as it transcribes)` });
            }
            io.to(room).emit('player', { type: 'subs', url: subs + '?r=' + (++rev), target: url });
        };
        try {
            await generateSubs(genFile, outVtt, {
                duration: hlsDuration(genFile),
                onProgress: (p) => io.to(room).emit('subs', { state: 'progress', percent: p, name }),
                onSegment: (cue) => { cues.push(cue); pushPartial(false); },
                job,
            });
            if (job.cancelled) { fs.unlink(outVtt, () => {}); return; }
            const st = roomState.get(room);
            if (st && st.url === url) st.subs = subs;
            io.to(room).emit('player', { type: 'subs', url: subs + '?r=' + (++rev), target: url });
            io.to(room).emit('subs', { state: 'ready', name });
            io.to(room).emit('chat', { name: 'System', text: `English subtitles for "${name}" are complete ✅` });
        } catch (e) {
            if (!job.cancelled && !e.cancelled) {
                io.to(room).emit('subs', { state: 'error', name });
                io.to(room).emit('chat', { name: 'System', text: `Could not generate subtitles for "${name}": ${e.message}` });
            }
        }
    }).catch(() => {}).finally(() => untrackJob(room, job));
}

// Chunk-by-chunk subtitles for watch-while-uploading movies: as soon as the
// live playlist is announced, transcribe it in windows — the first English
// lines appear a couple of minutes into the upload instead of hours after
// it. Windows are serialized on the whisper queue; timestamps are shifted
// by each window's start so the cues line up with the movie.
const SUB_WINDOW_SEC = 120;

// Subtitle quality is only as good as the whisper model on this phone. Name
// it in chat, and spell out the fix when it's one that translates poorly.
function whisperModelNote() {
    const w = findWhisper();
    if (!w) return '';
    const m = path.basename(w.model);
    const weak = w.englishOnly || /tiny|base/.test(m);
    return ` (model: ${m}${weak ? ' — this model translates foreign-language audio POORLY. For Korean/Hindi/etc. install the better one: cd ~/whisper.cpp && bash ./models/download-ggml-model.sh small' : ''})`;
}
// If the still-uploading file carries an embedded ENGLISH text track, show it
// IMMEDIATELY and keep re-extracting as more of the file arrives — no whisper
// needed, subtitles appear seconds after playback starts. Returns true when
// an English track was found (the whisper chunk job is then skipped).
async function startLiveEmbeddedSubs(s) {
    if (s.subEmb || s.cancelled || !s.outDir || !s.tmp) return false;
    const room = s.room, id = s.mediaId, name = s.name, outDir = s.outDir, tmp = s.tmp;
    const outVtt = path.join(outDir, 'subs.vtt');
    const partVtt = path.join(outDir, '.subemb.vtt');
    const url = `/media/${id}/index.m3u8`;
    const first = await extractEmbeddedPartial(tmp, partVtt).catch(() => false);
    if (!first || s.cancelled) { fs.unlink(partVtt, () => {}); return false; }
    const job = { cancelled: false };
    job.cancel = () => { job.cancelled = true; };
    trackJob(room, job);
    s.subEmb = job;
    let last = '', rev = 0;
    const push = (txt) => {
        if (job.cancelled || !txt || txt === last) return;
        last = txt;
        try { fs.writeFileSync(outVtt, txt); } catch { return; }
        const st = roomState.get(room);
        if (st && st.url === url) st.subs = `/media/${id}/subs.vtt`;
        io.to(room).emit('player', { type: 'subs', url: `/media/${id}/subs.vtt?r=e${++rev}`, target: url });
    };
    io.to(room).emit('chat', { name: 'System', text: `"${name}" has English subtitles built in — showing them right away, updating as the upload continues ✅` });
    push(first);
    (async () => {
        while (!job.cancelled) {
            await new Promise((r) => setTimeout(r, 30000));
            if (job.cancelled || !fs.existsSync(tmp)) break;
            const txt = await extractEmbeddedPartial(tmp, partVtt).catch(() => false);
            if (txt) push(txt);
            else {
                // Enough of the movie arrived to reveal this is a 'forced'
                // (signs-only) track, not dialogue — switch to whisper now.
                let sparse = false;
                try { sparse = vttSparse(fs.readFileSync(partVtt, 'utf8')); } catch {}
                if (sparse && !job.cancelled && !s.cancelled) {
                    job.cancelled = true;
                    s.subEmb = null;
                    io.to(room).emit('chat', { name: 'System', text: `The built-in English track of "${name}" only covers signs and foreign lines — switching to full English transcription.` });
                    startLiveSubtitleChunks(s);
                    break;
                }
            }
            if (s.finalized && s.ffExited) break; // the full-file pass in finishLiveSubtitles takes over
        }
        fs.unlink(partVtt, () => {});
    })().catch(() => {}).finally(() => untrackJob(room, job));
    return true;
}

function startLiveSubtitleChunks(s) {
    if (s.subChunks || s.cancelled || !s.outDir || !subtitlesAvailable()) return;
    const room = s.room, id = s.mediaId, name = s.name, outDir = s.outDir;
    const playlistFile = path.join(outDir, 'index.m3u8');
    const outVtt = path.join(outDir, 'subs.vtt');
    const winVtt = path.join(outDir, '.subwin.vtt');
    const url = `/media/${id}/index.m3u8`;
    const subs = `/media/${id}/subs.vtt`;
    const job = { cancelled: false, kill: null };
    job.cancel = () => { job.cancelled = true; try { if (job.kill) job.kill(); } catch {} };
    trackJob(room, job);
    s.subChunks = job;
    const cues = [];
    let rev = 0, announced = false;
    const push = () => {
        if (job.cancelled || !cues.length) return;
        const vtt = 'WEBVTT\n\n' + cues.map((c) => `${c.start} --> ${c.end}\n${c.text}`).join('\n\n') + '\n';
        try { fs.writeFileSync(outVtt, vtt); } catch { return; }
        const st = roomState.get(room);
        if (st && st.url === url) st.subs = subs;
        if (!announced) {
            announced = true;
            io.to(room).emit('chat', { name: 'System', text: `Live English subtitles for "${name}" are on ✅ — transcribing while it uploads.` });
        }
        io.to(room).emit('player', { type: 'subs', url: subs + '?r=' + (++rev), target: url });
    };
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    let processed = 0, winFails = 0, movieLang = null;
    const langNames = { ja: 'Japanese', ko: 'Korean', hi: 'Hindi', zh: 'Chinese', es: 'Spanish', fr: 'French', de: 'German', ta: 'Tamil', te: 'Telugu', ml: 'Malayalam', en: 'English' };
    const onLanguage = (l) => {
        if (movieLang || !l) return;
        movieLang = l; // every later window transcribes with the language pinned
        if (l !== 'en') io.to(room).emit('chat', { name: 'System', text: `Detected ${langNames[l] || l.toUpperCase()} audio in "${name}" — translating to English.` });
    };
    (async () => {
        io.to(room).emit('subs', { state: 'start', name });
        io.to(room).emit('chat', { name: 'System', text: `Generating English subtitles for "${name}" chunk-by-chunk while it uploads…` + whisperModelNote() });
        while (!job.cancelled) {
            let txt = '';
            try { txt = fs.readFileSync(playlistFile, 'utf8'); } catch { break; } // deleted / replaced
            const done = txt.includes('#EXT-X-ENDLIST');
            const dur = hlsDuration(playlistFile);
            const remain = dur - processed;
            // Mid-upload: keep a 5 s safety margin so ffmpeg never reads past
            // the last finished segment. At the end: drain the tail.
            // First window is short (30 s) so the first subtitles appear fast;
            // later windows are long (up to 300 s) for better efficiency.
            const minWin = processed ? SUB_WINDOW_SEC : 30;
            if ((!done && remain >= minWin + 5) || (done && remain > 1)) {
                const len = done ? remain : Math.min(remain - 5, processed ? 300 : 60);
                const start = processed;
                const mark = cues.length;
                let ok = false;
                await new Promise((res) => {
                    subsQueue = subsQueue.then(async () => {
                        if (job.cancelled) return;
                        ok = await generateSubs(playlistFile, winVtt, {
                            window: { start, length: len },
                            onSegment: (cue) => cues.push(cue),
                            language: movieLang, onLanguage,
                            job,
                        }).then(() => true).catch(() => false);
                    }).catch(() => {}).finally(res);
                });
                if (!ok && !job.cancelled) {
                    // A failed window must NEVER be skipped — that leaves a
                    // permanent hole in the subtitles. Drop its partial cues
                    // and retry the same window (give up only after 3 tries).
                    cues.length = mark;
                    winFails++;
                    if (winFails <= 3) { await sleep(3000); continue; }
                }
                winFails = 0;
                processed = start + len;
                push();
                if (dur > 0) io.to(room).emit('subs', { state: 'progress', percent: Math.min(99, Math.round((processed / Math.max(dur, 1)) * 100)), name });
            } else if (done) {
                break;
            } else {
                await sleep(4000);
            }
        }
        fs.unlink(winVtt, () => {});
        fs.unlink(winVtt + '.audio.wav', () => {});
        if (!job.cancelled && cues.length) {
            push();
            io.to(room).emit('subs', { state: 'ready', name });
            io.to(room).emit('chat', { name: 'System', text: `English subtitles for "${name}" are complete ✅` });
        }
    })().catch(() => {}).finally(() => {
        untrackJob(room, job);
        job.done = true;
        if (job.onDone) { try { job.onDone(); } catch {} }
    });
}

// A multi-dub movie starts playing immediately with its default audio track
// (plain live pipe). Once the upload lands, convert the full multi-language
// version in the background and swap it in seamlessly — playback position,
// play state and subtitles all carry across.
function upgradeToMultiAudio(s) {
    const room = s.room, name = s.name, tmp = s.tmp, oldDir = s.outDir, oldId = s.mediaId;
    if (!tmp) return;
    const id = crypto.randomBytes(12).toString('hex');
    const outDir = path.join(mediaDir, id);
    try { fs.mkdirSync(outDir, { recursive: true }); } catch { return; }
    trackMedia(room, id);
    const job = { cancelled: false, kill: null };
    job.cancel = () => { job.cancelled = true; try { if (job.kill) job.kill(); } catch {} };
    trackJob(room, job);
    const why = s.multiAudio
        ? `"${name}" has several audio languages — preparing all of them in the background. Keep watching; it switches over by itself.`
        : `"${name}" is playing as a fast preview — the full-quality version is being prepared in the background and will switch over by itself.`;
    io.to(room).emit('chat', { name: 'System', text: why });
    queue = queue
        .then(() => {
            if (job.cancelled) { const e = new Error('cancelled'); e.cancelled = true; throw e; }
            const tag = s.multiAudio ? 'all languages' : 'full quality';
            return convert(tmp, outDir, (percent) => { if (!job.cancelled) io.to(room).emit('processing', { name: `${name} — ${tag}`, percent }); }, job);
        })
        .then(({ hasSubs, playlist, audioTracks }) => {
            if (job.cancelled) { const e = new Error('cancelled'); e.cancelled = true; throw e; }
            const pl = playlist || 'index.m3u8';
            const url = `/media/${id}/${pl}`;
            const oldUrl = `/media/${oldId}/index.m3u8`;
            const dstVtt = path.join(outDir, 'subs.vtt');
            let subs = hasSubs ? `/media/${id}/subs.vtt` : null;
            if (!subs) {
                // Carry whatever the live transcription produced so far.
                try { if (fs.existsSync(path.join(oldDir, 'subs.vtt'))) { fs.copyFileSync(path.join(oldDir, 'subs.vtt'), dstVtt); subs = `/media/${id}/subs.vtt`; } } catch {}
            }
            roomState.set(room, { url, subs });
            io.to(room).emit('player', { type: 'load', url, subs, resume: true, replace: oldUrl });
            io.to(room).emit('chat', { name: 'System', text: audioTracks > 1
                ? `All ${audioTracks} audio languages of "${name}" are ready 🗣 — each of you can pick your own under ⋮ → 🗣 Audio.`
                : `Full quality of "${name}" is ready ✅ — switched over seamlessly.` });
            const chunkJob = s.subChunks;
            const finishUp = () => {
                // Live transcription (writing into the old folder) is finished:
                // bring the final subtitles across, then drop the old copy to
                // free the phone's disk.
                try {
                    const src = path.join(oldDir, 'subs.vtt');
                    if (!hasSubs && fs.existsSync(src)) {
                        fs.copyFileSync(src, dstVtt);
                        const st = roomState.get(room);
                        if (st && st.url === url) st.subs = `/media/${id}/subs.vtt`;
                        io.to(room).emit('player', { type: 'subs', url: `/media/${id}/subs.vtt?r=u${Date.now() % 1e6}`, target: url });
                    }
                } catch {}
                const set = roomMedia.get(room);
                if (set) set.delete(oldId);
                fs.rm(oldDir, { recursive: true, force: true }, () => {});
            };
            if (chunkJob && !chunkJob.done) chunkJob.onDone = finishUp;
            else finishUp();
            if (!hasSubs && !chunkJob) startSubtitleJob(room, id, name, pl);
        })
        .catch((err) => {
            if (job.cancelled || err.cancelled) {
                fs.rm(outDir, { recursive: true, force: true }, () => {});
                io.to(room).emit('processing', { name: `${name} — ${s.multiAudio ? 'all languages' : 'full quality'}`, percent: -1 });
                return;
            }
            io.to(room).emit('chat', { name: 'System', text: `Could not prepare the ${s.multiAudio ? 'other audio languages' : 'full-quality version'} (${err.message}). Playback continues as is.` });
            io.to(room).emit('processing', { name: `${name} — ${s.multiAudio ? 'all languages' : 'full quality'}`, percent: -1 });
            fs.rm(outDir, { recursive: true, force: true }, () => {});
        })
        .finally(() => { untrackJob(room, job); fs.unlink(tmp, () => {}); });
}

// After a live (watch-while-uploading) movie finishes: if the source has an
// ENGLISH subtitle track, prefer it (and stop the chunked transcription);
// otherwise the chunked job keeps going / a full generation is queued.
async function finishLiveSubtitles(s) {
    const outVtt = path.join(s.outDir, 'subs.vtt');
    const url = `/media/${s.mediaId}/index.m3u8`;
    try {
        const tmpVtt = outVtt + '.emb';
        const found = s.tmp && fs.existsSync(s.tmp) && await extractEmbedded(s.tmp, tmpVtt);
        if (found && !s.cancelled) {
            if (s.subEmb) { try { s.subEmb.cancel(); } catch {} }
            if (s.subChunks) { try { s.subChunks.cancel(); } catch {} }
            try { fs.renameSync(tmpVtt, outVtt); } catch {}
            const subs = `/media/${s.mediaId}/subs.vtt`;
            const st = roomState.get(s.room);
            if (st && st.url === url) st.subs = subs;
            io.to(s.room).emit('player', { type: 'subs', url: subs + '?e=1', target: url });
            io.to(s.room).emit('chat', { name: 'System', text: `"${s.name}" came with English subtitles — switched on ✅` });
        } else {
            fs.unlink(tmpVtt, () => {});
            if (!s.cancelled && !s.subChunks) startSubtitleJob(s.room, s.mediaId, s.name);
        }
    } catch {}
    if (s.tmp && !s.keepTmp) fs.unlink(s.tmp, () => {});
}
function trackMedia(room, id) {
    if (!roomMedia.has(room)) roomMedia.set(room, new Set());
    roomMedia.get(room).add(id);
}

// Shared pipeline: takes a fully-uploaded temp file and converts it to HLS.
function startProcessing(room, tmp, name) {
    const id = crypto.randomBytes(12).toString('hex');
    const outDir = path.join(mediaDir, id);
    fs.mkdirSync(outDir, { recursive: true });
    trackMedia(room, id);
    const job = { cancelled: false, kill: null };
    job.cancel = () => { job.cancelled = true; try { if (job.kill) job.kill(); } catch {} };
    trackJob(room, job);
    io.to(room).emit('processing', { name, percent: 0 });
    queue = queue
        .then(() => {
            if (job.cancelled) { const e = new Error('cancelled'); e.cancelled = true; throw e; }
            return convert(tmp, outDir, (percent) => { if (!job.cancelled) io.to(room).emit('processing', { name, percent }); }, job);
        })
        .then(({ hasSubs, playlist, audioTracks }) => {
            if (job.cancelled) { const e = new Error('cancelled'); e.cancelled = true; throw e; }
            const pl = playlist || 'index.m3u8';
            const url = `/media/${id}/${pl}`;
            const subs = hasSubs ? `/media/${id}/subs.vtt` : null;
            roomState.set(room, { url, subs });
            io.to(room).emit('player', { type: 'load', url, subs });
            io.to(room).emit('chat', { name: 'System', text: `"${name}" is ready. Enjoy!`
                + (audioTracks > 1 ? ` This movie has ${audioTracks} audio languages — each of you can pick your own under ⋮ → 🗣 Audio.` : '') });
            if (!hasSubs) startSubtitleJob(room, id, name, pl); // movie came without subtitles -> make them
        })
        .catch((err) => {
            if (job.cancelled || err.cancelled) {
                // Deleted while converting: remove the half-written output
                // quietly (the ffmpeg has exited by the time we get here, so
                // nothing recreates the folder) and clear the progress bar.
                fs.rm(outDir, { recursive: true, force: true }, () => {});
                io.to(room).emit('processing', { name, percent: -1 });
                return;
            }
            io.to(room).emit('chat', { name: 'System', text: 'Problem: ' + err.message });
            io.to(room).emit('processing', { name, percent: -1 });
        })
        .finally(() => { untrackJob(room, job); fs.unlink(tmp, () => {}); });
    return id;
}

// Legacy single-request upload (fine on localhost; tunnels cap request bodies).
app.post('/upload/:room', (req, res, next) => {
    upload.single('video')(req, res, (err) => {
        if (err) {
            const tooBig = err.code === 'LIMIT_FILE_SIZE';
            return res.status(tooBig ? 413 : 400).json({
                error: tooBig ? 'File too large (max ' + Math.round(MAX_UPLOAD_BYTES / 1024 ** 3) + ' GB).' : 'Upload failed: ' + err.message
            });
        }
        next();
    });
}, (req, res) => {
    const room = normalizeRoom(req.params.room);
    if (!room || !rooms.has(room)) {
        if (req.file) fs.unlink(req.file.path, () => {});
        return res.status(403).json({ error: 'Room not found' });
    }
    if (!req.file) return res.status(400).json({ error: 'No file' });
    const free = freeDiskBytes(uploadsDir);
    if (free !== null && req.file.size * 1.2 > free) {
        fs.unlink(req.file.path, () => {});
        return res.status(507).json({ error: 'Not enough storage on the server phone to convert this video. Free up space and try again.' });
    }
    res.json({ id: startProcessing(room, req.file.path, req.file.originalname) });
});

// ---- Progressive playback: watch while the file is still uploading ----
// Slices are appended to the temp file AND piped into ffmpeg, which writes a
// growing HLS playlist. As soon as the first segments exist both peers are
// told to load it from position 0 at the same wall-clock moment, so MKV/large
// files start together instead of waiting for the whole upload.
function feedStdin(ff, buf) {
    return new Promise((resolve) => {
        if (!ff || ff.killed || !ff.stdin || ff.stdin.destroyed || ff.stdin.writableEnded) return resolve(false);
        let done = false, timer = null;
        const finish = (ok) => {
            if (done) return;
            done = true;
            if (timer) clearTimeout(timer);
            try { ff.stdin.removeListener('error', onErr); ff.removeListener('close', onClose); } catch {}
            resolve(ok);
        };
        const onErr = () => finish(false);
        const onClose = () => finish(false);
        // Backpressure: resolving on the write callback slows slice POSTs to
        // ffmpeg's pace instead of buffering the movie in RAM. But it must
        // NEVER hang the upload -- if ffmpeg wedges or dies we resolve false
        // and the caller falls back to converting after the upload finishes.
        timer = setTimeout(() => finish(false), 20000);
        if (timer.unref) timer.unref();
        ff.stdin.once('error', onErr);
        ff.once('close', onClose);
        try { ff.stdin.write(buf, () => finish(true)); } catch { finish(false); }
    });
}

// A live conversion can exit 0 yet produce NOTHING usable (an MP4 whose
// index/moov sits at the END of the file cannot stream through a pipe:
// ffmpeg writes a zero-length segment and a zero-duration playlist). Never
// announce or finalize such output -- validate it first.
function livePlaylistUsable(outDir) {
    try {
        const txt = fs.readFileSync(path.join(outDir, 'index.m3u8'), 'utf8');
        const dur = txt.split('\n').reduce((t, l) => { const m = l.match(/^#EXTINF:([\d.]+)/); return m ? t + Number(m[1]) : t; }, 0);
        if (dur <= 0) return false;
        const seg = (txt.match(/^[^#\s].*\.ts$/m) || [])[0];
        if (!seg) return false;
        return fs.statSync(path.join(outDir, seg.trim())).size > 0;
    } catch { return false; }
}

function announceLive(s) {
    if (s.cancelled || s.announced || !s.outDir) return;
    const playlist = path.join(s.outDir, 'index.m3u8');
    try {
        if (!livePlaylistUsable(s.outDir)) return; // poller keeps retrying
        s.announced = true;
        if (s.poller) { clearInterval(s.poller); s.poller = null; }
        const url = `/media/${s.mediaId}/index.m3u8`;
        roomState.set(s.room, { url, subs: null, live: true });
        trackMedia(s.room, s.mediaId);
        // Same start instant for both peers -> simultaneous start.
        io.to(s.room).emit('player', { type: 'load', url, subs: null, live: true, startAt: Date.now() + 3000 });
        io.to(s.room).emit('chat', { name: 'System', text: `"${s.name}" is playing while it uploads. Both of you start together.` });
        // English subtitles DURING the upload: embedded track when the file
        // has one (instant, exact), whisper transcription otherwise.
        startLiveEmbeddedSubs(s).then((found) => { if (!found) startLiveSubtitleChunks(s); }).catch(() => startLiveSubtitleChunks(s));
    } catch {}
}

async function tryStartLive(s, endOffset) {
    let info;
    try { info = await probePartial(s.tmp); } catch { return; } // not enough data yet; retry on a later slice
    const v = (info.streams || []).find((x) => x.codec_type === 'video');
    const auds = (info.streams || []).filter((x) => x.codec_type === 'audio');
    const a = auds[0];
    if (!v) { s.live = false; return; }
    // Multi-dub movie: play NOW with the default audio track (what yesterday's
    // single-audio movies did), and build the full all-languages version in the
    // background after the upload — it swaps in seamlessly when ready.
    if (auds.length > 1) { s.multiAudio = true; s.keepTmp = true; }
    // Copy only 8-bit h264 — 10-bit/4:2:2 h264 copies fine but Android MSE
    // cannot decode it (broken-video icon). Anything else gets re-encoded.
    const copyV = v.codec_name === 'h264' && v.pix_fmt === 'yuv420p';
    // Re-encoded live output is a fast 540p preview -- queue a background
    // full-quality conversion that swaps in seamlessly after the upload.
    if (!copyV) { s.upgradeQuality = true; s.keepTmp = true; }
    const copyA = !!a && a.codec_name === 'aac' && a.channels <= 2;
    s.mediaId = crypto.randomBytes(12).toString('hex');
    s.outDir = path.join(mediaDir, s.mediaId);
    try { fs.mkdirSync(s.outDir, { recursive: true }); } catch { s.live = false; return; }
    const ff = startStreamConvert(s.outDir, { copyV, copyA });
    s.ff = ff;
    s.live = true;
    ff.on('error', () => { s.live = false; s.ff = null; });
    ff.on('close', (code) => {
        s.ffExited = true;
        if (!s.cancelled && s.finalized && s.outDir && livePlaylistUsable(s.outDir) && (code === 0 || s.announced)) {
            // Turn the growing EVENT playlist into a finished VOD.
            const pl = path.join(s.outDir, 'index.m3u8');
            try {
                const txt = fs.readFileSync(pl, 'utf8');
                if (!txt.includes('#EXT-X-ENDLIST')) fs.appendFileSync(pl, '#EXT-X-ENDLIST\n');
            } catch {}
            announceLive(s);
            io.to(s.room).emit('player', { type: 'vod', url: `/media/${s.mediaId}/index.m3u8` });
            finishLiveSubtitles(s); // embedded subs or generate
            if ((s.multiAudio || s.upgradeQuality) && s.tmp) upgradeToMultiAudio(s); // all languages / full quality when ready
        } else if (!s.cancelled && s.finalized && s.tmp) {
            // Finalized but the live output is empty or broken (e.g. an MP4
            // whose index sits at the end of the file cannot stream through
            // a pipe -- ffmpeg even exits 0 with a zero-length segment).
            // Quietly fall back to a normal full conversion of the kept
            // source instead of announcing a dead video. This used to strand
            // the room with an empty playlist and no subtitles.
            if (s.poller) { clearInterval(s.poller); s.poller = null; }
            if (s.subChunks) { try { s.subChunks.cancel(); } catch {} }
            if (s.subEmb) { try { s.subEmb.cancel(); } catch {} }
            if (s.outDir) fs.rm(s.outDir, { recursive: true, force: true }, () => {});
            if (s.announced) io.to(s.room).emit('chat', { name: 'System', text: `Live playback of "${s.name}" hit a snag — converting it properly now, hang on.` });
            startProcessing(s.room, s.tmp, s.name); // owns (and removes) the file
            s.tmp = null;
        } else if (!s.finalized) {
            s.live = false; s.ff = null; // fall back to converting the whole file at the end
        } else if (s.tmp) {
            fs.unlink(s.tmp, () => {}); // cancelled: drop the kept source
        }
    });
    s.poller = setInterval(() => announceLive(s), 700);
    s.poller.unref();
    // Feed everything received so far, in order, before later slices.
    // Read only the bytes received so far, not the whole temp file: it can
    // already be larger, and slurping hundreds of MB would OOM a phone.
    let at = 0;
    while (at < endOffset) {
        if (s.cancelled) { stopLive(s); return; }
        const len = Math.min(endOffset - at, 16 * 1024 ** 2);
        let piece;
        try {
            const rfd = fs.openSync(s.tmp, 'r');
            try { piece = Buffer.allocUnsafe(len); fs.readSync(rfd, piece, 0, len, at); }
            finally { fs.closeSync(rfd); }
        } catch { s.live = false; stopLive(s); return; }
        const ok = await feedStdin(ff, piece);
        if (!ok) { s.live = false; stopLive(s); return; }
        at += len;
    }
}

function stopLive(s) {
    s.cancelled = true;
    if (s.poller) { clearInterval(s.poller); s.poller = null; }
    const ff = s.ff;
    s.ff = null;
    if (!ff) return;
    // Killing ffmpeg closes the pipe; any pending write then emits EPIPE.
    // Keep a listener attached or Node kills the whole server process.
    try { ff.stdin.on('error', () => {}); } catch {}
    try { ff.stdin.end(); } catch {}
    try { ff.kill('SIGKILL'); } catch {}
}

// Chunked upload: small slices pass through Cloudflare's ~100 MB body cap.
// Chunks arrive in order and are appended to a temp file; the last chunk
// finalizes the stream. /upload-status lets a client resume after a dropped
// request without duplicating data.
const UPLOAD_CHUNK_MAX = 96 * 1024 ** 2;
const chunkUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: UPLOAD_CHUNK_MAX } });
const uploadSessions = new Map(); // uid -> { fd, tmp, room, name, totalSize, totalChunks, next, bytes, last }

app.get('/upload-status/:room/:uid', (req, res) => {
    const room = normalizeRoom(req.params.room);
    const uid = String(req.params.uid || '');
    if (!room || !/^[a-f0-9]{24}$/.test(uid)) return res.status(400).json({ error: 'Bad request' });
    const s = uploadSessions.get(uid);
    if (!s || s.room !== room) return res.json({ next: 0, bytes: 0 });
    res.json({ next: s.next, total: s.totalChunks, bytes: s.contig || 0 });
});

app.post('/upload-chunk/:room', (req, res) => {
    chunkUpload.single('chunk')(req, res, async (err) => {
        if (err) return res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ error: 'Chunk rejected: ' + err.message });
        const room = normalizeRoom(req.params.room);
        if (!room || !rooms.has(room)) return res.status(403).json({ error: 'Room not found' });
        const b = req.body || {};
        const uid = String(b.uid || '');
        const index = Number(b.index), totalChunks = Number(b.totalChunks), totalSize = Number(b.totalSize);
        const name = String(b.name || 'video').slice(0, 200);
        if (!/^[a-f0-9]{24}$/.test(uid)) return res.status(400).json({ error: 'Bad upload id' });
        if (!req.file || !req.file.buffer || !req.file.buffer.length) return res.status(400).json({ error: 'No chunk data' });
        if (!Number.isInteger(index) || !Number.isInteger(totalChunks) || index < 0 || totalChunks < 1 || totalChunks > 100000 || index >= totalChunks)
            return res.status(400).json({ error: 'Bad chunk index' });
        if (!Number.isFinite(totalSize) || totalSize < 1) return res.status(400).json({ error: 'Bad file size' });
        if (totalSize > MAX_UPLOAD_BYTES)
            return res.status(413).json({ error: 'File too large (max ' + Math.round(MAX_UPLOAD_BYTES / 1024 ** 3) + ' GB).' });
        let s = uploadSessions.get(uid);
        if (!s) {
            if (index !== 0) return res.status(409).json({ error: 'Upload must start at chunk 0', next: 0 });
            // The movie lands on disk twice (temp file + converted HLS copy).
            // Refuse what cannot fit instead of dying at 90% with a full disk.
            const free = freeDiskBytes(uploadsDir);
            if (free !== null && totalSize * 2.2 > free) {
                return res.status(507).json({ error: 'Not enough storage on the server phone: this video needs about '
                    + Math.ceil(totalSize * 2.2 / 1024 ** 3) + ' GB free (upload + converted copy) but only '
                    + Math.round(free / 1024 ** 3 * 10) / 10 + ' GB is available. Delete the current video or free up space.' });
            }
            const tmp = path.join(uploadsDir, uid + '.part');
            let fd;
            try { fd = fs.openSync(tmp, 'w'); } catch (e) { return res.status(500).json({ error: 'Cannot open temp file: ' + e.message }); }
            s = { fd, tmp, room, name, totalSize, totalChunks, next: 0, bytes: 0, last: Date.now(),
                  ranges: [], contig: 0, fed: 0,
                  live: null, ff: null, mediaId: null, outDir: null, announced: false, chain: null, poller: null, finalized: false };
            uploadSessions.set(uid, s);
        }
        s.last = Date.now();
        if (s.room !== room || s.totalSize !== totalSize || s.totalChunks !== totalChunks) {
            try { fs.closeSync(s.fd); } catch {}
            fs.unlink(s.tmp, () => {});
            uploadSessions.delete(uid);
            return res.status(409).json({ error: 'Upload metadata changed; start over', next: 0 });
        }
        // PARALLEL MODE: the v63 client sends an explicit byte offset with
        // each chunk and keeps several requests in flight at once -- that is
        // what makes uploads actually use a fast uplink (the old one-at-a-time
        // protocol wasted most of the time waiting on tunnel round trips).
        // Chunks may land in any order; each is written at its exact offset
        // and a merged range list tracks what has arrived. ffmpeg (live
        // playback) is only ever fed the CONTIGUOUS prefix, read back from
        // the temp file, so out-of-order arrival never corrupts the stream.
        const buf = req.file.buffer;
        const parallel = b.offset !== undefined;
        const offset = parallel ? Number(b.offset) : s.bytes;
        if (parallel && (!Number.isInteger(offset) || offset < 0 || offset + buf.length > s.totalSize))
            return res.status(400).json({ error: 'Bad chunk offset' });
        if (!parallel) {
            if (index !== s.next) return res.status(409).json({ error: 'Unexpected chunk', next: s.next });
            if (s.bytes + buf.length > s.totalSize) {
                try { fs.closeSync(s.fd); } catch {}
                fs.unlink(s.tmp, () => {});
                uploadSessions.delete(uid);
                return res.status(413).json({ error: 'More data than declared file size' });
            }
        }
        try { fs.writeSync(s.fd, buf, 0, buf.length, offset); } catch (e) {
            try { fs.closeSync(s.fd); } catch {}
            fs.unlink(s.tmp, () => {});
            uploadSessions.delete(uid);
            return res.status(500).json({ error: 'Disk write failed (storage full?): ' + e.message });
        }
        // merge [offset, offset+len) into the received ranges (idempotent:
        // a duplicate retry of a chunk merges to a no-op)
        s.ranges.push([offset, offset + buf.length]);
        s.ranges.sort((a2, b2) => a2[0] - b2[0]);
        const merged = [];
        for (const r of s.ranges) {
            const lastR = merged[merged.length - 1];
            if (lastR && r[0] <= lastR[1]) lastR[1] = Math.max(lastR[1], r[1]);
            else merged.push([r[0], r[1]]);
        }
        s.ranges = merged;
        s.bytes = merged.reduce((t, r) => t + (r[1] - r[0]), 0);
        s.contig = merged.length && merged[0][0] === 0 ? merged[0][1] : 0;
        if (!parallel) s.next++;
        // Exactly ONE request may finalize: the one whose merge completed the
        // file (mark it synchronously -- parallel requests interleave).
        const complete = s.contig === s.totalSize && s.bytes === s.totalSize;
        const isFinal = parallel ? (complete && !s.finalizing) : (s.next === s.totalChunks);
        if (isFinal) s.finalizing = true;
        // Serialize progressive-feed work so slices reach ffmpeg in order and
        // the probe's prefix never overlaps a later slice.
        s.chain = (s.chain || Promise.resolve()).then(async () => {
            if (s.cancelled) return;
            if (s.live === null) {
                if (s.contig === 0) return; // nothing contiguous yet (first chunk still in flight)
                // Keep trying as more of the file arrives (a partial container may
                // not be readable yet). Give up after 8 attempts -> convert at end.
                s.probeAttempts = (s.probeAttempts || 0) + 1;
                if (s.probeAttempts > 8) s.live = false;
                else { const end = s.contig; await tryStartLive(s, end); s.fed = end; }
            } else if (s.live && s.ff) {
                // Feed the newly-contiguous part of the file (never raw bufs:
                // in parallel mode they arrive out of order).
                while (s.fed < s.contig && s.live && s.ff) {
                    const len = Math.min(s.contig - s.fed, 16 * 1024 ** 2);
                    let piece;
                    try {
                        const rfd = fs.openSync(s.tmp, 'r');
                        try { piece = Buffer.allocUnsafe(len); fs.readSync(rfd, piece, 0, len, s.fed); }
                        finally { fs.closeSync(rfd); }
                    } catch { s.live = false; stopLive(s); break; }
                    const ok = await feedStdin(s.ff, piece);
                    if (!ok) { s.live = false; stopLive(s); break; } // upload continues; convert at the end
                    s.fed += len;
                }
            }
        }).catch(() => { s.live = false; });
        // UPLOAD-SPEED CRITICAL: the ack must NOT wait for the feeder chain.
        // When live playback re-encodes (ffmpeg stdin backpressure), waiting
        // here capped the whole upload at the phone's ENCODE speed (~1 MB/s)
        // -- the uploader saw <1 MB/s on a 30 MB/s line. The chunk is already
        // safely on disk, so ack now; ffmpeg reads from the file at its own
        // pace and playback simply trails the upload instead of braking it.
        if (s.cancelled) return res.status(409).json({ error: 'Upload was cancelled', next: 0 });
        if (!isFinal) return res.json({ ok: true, next: s.next, live: !!s.announced });
        // FINAL chunk: every byte is on disk. Wrap-up is queued BEHIND the
        // feeder (stdin.end only after the backlog drains) while the response
        // returns immediately -- with a short grace so small/fast files still
        // answer with their media id like before.
        uploadSessions.delete(uid);
        if (s.bytes !== s.totalSize || s.contig !== s.totalSize) {
            stopLive(s);
            try { fs.closeSync(s.fd); } catch {}
            fs.unlink(s.tmp, () => {});
            return res.status(400).json({ error: 'Size mismatch after final chunk' });
        }
        s.finalized = true;
        s.chain = s.chain.then(async () => {
            try { fs.closeSync(s.fd); } catch {}
            if (s.cancelled) return;
            if (s.live && s.ff) {
                // Finish the stream we have already been playing. The session
                // left uploadSessions, but ffmpeg may keep encoding the tail
                // for a while -- register a job so /delete can still reach it
                // (otherwise the file came back after deletion).
                announceLive(s); // poller keeps trying until segments exist
                const tail = s.ff;
                const job = { cancel: () => {
                    stopLive(s);
                    const mop = () => { if (s.outDir) fs.rm(s.outDir, { recursive: true, force: true }, () => {}); };
                    if (tail && !s.ffExited) tail.once('close', mop); else mop();
                } };
                trackJob(room, job);
                if (s.ffExited) untrackJob(room, job);
                else tail.once('close', () => untrackJob(room, job));
                try { tail.stdin.end(); } catch {}
                // NOTE: s.tmp is kept until ffmpeg closes -- finishLiveSubtitles
                // checks it for an embedded subtitle track, then removes it.
                trackMedia(room, s.mediaId);
            } else {
                stopLive(s);
                if (s.outDir) fs.rm(s.outDir, { recursive: true, force: true }, () => {});
                if (s.tmp) startProcessing(room, s.tmp, s.name); // owns (and removes) the file
            }
        }).catch(() => {});
        await Promise.race([s.chain, new Promise((r) => setTimeout(r, 3000))]);
        return res.json({ ok: true, done: true, id: s.mediaId || undefined, live: !!(s.mediaId && s.live) });
    });
});

// Abandon stale chunked uploads after 30 minutes so temp files don't pile up.
setInterval(() => {
    const now = Date.now();
    for (const [uid, s] of uploadSessions) {
        if (now - s.last > 30 * 60 * 1000) {
            stopLive(s);
            try { fs.closeSync(s.fd); } catch {}
            fs.unlink(s.tmp, () => {});
            if (s.outDir && !s.announced) fs.rm(s.outDir, { recursive: true, force: true }, () => {});
            uploadSessions.delete(uid);
        }
    }
}, 60 * 1000).unref();

// Size-capped chat image / GIF upload (feature 11). Returns a served URL.
app.post('/chatimg/:room', (req, res) => {
    chatImgUpload.single('image')(req, res, (err) => {
        if (err) {
            const code = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
            return res.status(code).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'Image too large (max 5 MB).' : 'Upload failed.' });
        }
        handleChatImg(req, res);
    });
});
function handleChatImg(req, res) {
    const room = normalizeRoom(req.params.room);
    if (!room || !rooms.has(room)) {
        if (req.file) fs.unlink(req.file.path, () => {});
        return res.status(403).json({ error: 'Room not found' });
    }
    if (!req.file) return res.status(400).json({ error: 'No image' });
    const mime = String(req.file.mimetype || '');
    if (!/^image\/(png|jpe?g|gif|webp)$/.test(mime)) {
        fs.unlink(req.file.path, () => {});
        return res.status(415).json({ error: 'Only PNG / JPG / GIF / WebP images are allowed.' });
    }
    const ext = mime.includes('png') ? 'png' : mime.includes('gif') ? 'gif' : mime.includes('webp') ? 'webp' : 'jpg';
    const id = crypto.randomBytes(10).toString('hex');
    const dest = path.join(chatImgDir, `${id}.${ext}`);
    fs.rename(req.file.path, dest, (err) => {
        if (err) return res.status(500).json({ error: 'Could not save image' });
        res.json({ url: `/media/chat/${id}.${ext}` });
    });
}

app.delete('/delete/:room', (req, res) => {
    const room = normalizeRoom(req.params.room);
    if (!room || !rooms.has(room)) return res.status(404).json({ error: 'Room not found.' });
    const ids = new Set(roomMedia.get(room) || []);
    const state = roomState.get(room);
    const currentId = String((state && state.url) || '').split('/')[2];
    if (/^[a-f0-9]{24}$/.test(currentId)) ids.add(currentId);

    // Cancel any upload still running for this room and drop its temp slices.
    let cancelled = 0;
    for (const [uid, s] of uploadSessions) {
        if (s.room !== room) continue;
        stopLive(s);
        try { fs.closeSync(s.fd); } catch {}
        fs.unlink(s.tmp, () => {});
        if (s.mediaId) ids.add(s.mediaId);
        if (s.outDir) ids.add(path.basename(s.outDir));
        uploadSessions.delete(uid);
        cancelled++;
    }

    // Cancel conversions that outlived their upload session (post-finalize
    // fallback convert or a live tail still encoding). This is what used to
    // require a server restart.
    for (const job of roomJobs.get(room) || []) { try { job.cancel(); } catch {} cancelled++; }
    roomJobs.delete(room);

    if (!ids.size && !state && !cancelled) return res.status(404).json({ error: 'No active video to delete.' });

    // Delete every media folder this room created (current + playlist history).
    let removed = 0;
    for (const id of ids) {
        if (!/^[a-f0-9]{24}$/.test(id)) continue;
        fs.rm(path.join(mediaDir, id), { recursive: true, force: true }, () => {});
        removed++;
    }
    // Sweep orphaned partial uploads (no live session owns them any more).
    try {
        for (const f of fs.readdirSync(uploadsDir)) {
            if (!f.endsWith('.part')) continue;
            if (uploadSessions.has(f.slice(0, -5))) continue;
            fs.unlink(path.join(uploadsDir, f), () => {});
        }
    } catch {}
    roomMedia.delete(room);
    roomState.delete(room);
    io.to(room).emit('player', { type: 'delete' });
    io.to(room).emit('chat', { name: 'System', text: `Cleared from the room and deleted from the server (${removed} item${removed === 1 ? '' : 's'}).` });
    res.json({ ok: true, removed, cancelled });
});

io.on('connection', (s) => {
    s.on('join', (payload, cb) => {
        if (typeof cb !== 'function') return;
        const room = normalizeRoom(payload && payload.room);
        const cid = normalizeCid(payload && payload.cid);
        const create = Boolean(payload && payload.create);
        if (!room || !cid) return cb({ error: 'Missing or invalid room code' });

        let created = false;
        if (!rooms.has(room)) {
            if (!create) return cb({ error: 'Room not found. Ask your partner to create it first.' });
            rooms.set(room, new Map());
            created = true;
        }
        const m = rooms.get(room);
        if (!m.has(cid) && m.size >= 2) return cb({ error: 'Room is full (max 2 people).' });

        const oldId = m.get(cid);
        if (oldId && oldId !== s.id) {
            const old = io.sockets.sockets.get(oldId);
            if (old) { old.leave(room); old.data.room = null; }
        }
        m.set(cid, s.id);
        roomEmptySince.delete(room);
        s.join(room);
        s.data.room = room;
        s.data.cid = cid;
        if (!s.data.name) s.data.name = 'Guest';
        console.log('[room] join room=' + room + ' peers=' + m.size + (created ? ' (created)' : ''));

        let peerName = null;
        for (const [otherCid, otherSockId] of m) {
            if (otherCid !== cid) {
                const otherSock = io.sockets.sockets.get(otherSockId);
                if (otherSock && otherSock.data.name) peerName = otherSock.data.name;
            }
        }

        const state = roomState.get(room) || {};
        cb({ ok: true, room, created, url: state.url || null, subs: state.subs || null, peerName });
        s.emit('bookmarks', { list: roomBookmarks.get(room) || [] });

        if (m.size === 2) {
            console.log('[room] ready (2 peers) room=' + room + ' — starting WebRTC negotiation');
            s.emit('ready', { polite: true });
            s.to(room).emit('ready', { polite: false });
        }
    });

    s.on('set-name', ({ name }) => {
        if (!s.data.room) return;
        s.data.name = String(name || 'Guest').slice(0, 20);
        s.to(s.data.room).emit('peer-name', { name: s.data.name });
    });

    ['signal', 'chat', 'screen-start', 'screen-stop', 'player', 'react', 'queue', 'typing', 'reaction'].forEach((ev) =>
        s.on(ev, (d) => {
            if (!s.data.room) return;
            if (ev === 'signal') {
                const k = d && d.description ? 'sdp:' + d.description.type : (d && d.candidate ? 'ice-candidate' : '?');
                console.log('[signal] room=' + s.data.room + ' ' + k);
            }
            s.to(s.data.room).emit(ev, d);
        })
    );

    // One-tap call restart: tell BOTH peers to rebuild the peer connection.
    s.on('call-restart', () => {
        if (s.data.room) io.to(s.data.room).emit('call-restart');
    });

    // Synced 3-2-1 countdown (feature 6): broadcast to BOTH peers incl. sender.
    s.on('countdown', (d) => {
        if (!s.data.room) return;
        const seconds = Math.min(10, Math.max(1, Number(d && d.seconds) || 3));
        io.to(s.data.room).emit('countdown', { seconds, by: s.data.name || 'Partner' });
    });

    // Shared timestamp bookmarks (feature 8), stored per room on the server.
    s.on('bookmark-add', (d) => {
        const r = s.data.room;
        if (!r) return;
        const time = Number(d && d.time);
        if (!Number.isFinite(time) || time < 0) return;
        const label = String((d && d.label) || 'Moment').slice(0, 60);
        const list = roomBookmarks.get(r) || [];
        if (list.length >= 100) list.shift();
        list.push({ id: crypto.randomBytes(6).toString('hex'), time, label, by: s.data.name || 'Guest' });
        list.sort((a, b) => a.time - b.time);
        roomBookmarks.set(r, list);
        io.to(r).emit('bookmarks', { list });
    });
    s.on('bookmark-remove', (d) => {
        const r = s.data.room;
        if (!r) return;
        const list = (roomBookmarks.get(r) || []).filter((b) => b.id !== (d && d.id));
        roomBookmarks.set(r, list);
        io.to(r).emit('bookmarks', { list });
    });

    s.on('disconnect', () => {
        const r = s.data.room;
        if (!r || !rooms.has(r)) return;
        const m = rooms.get(r);
        if (m.get(s.data.cid) === s.id) {
            m.delete(s.data.cid);
            if (!m.size) roomEmptySince.set(r, Date.now());
            console.log('[room] leave room=' + r + ' peers=' + m.size);
            s.to(r).emit('peer-left');
        }
    });
});

const cleanupTimer = setInterval(() => {
    const week = 7 * 24 * 3600 * 1000;
    let entries = [];
    try { entries = fs.readdirSync(mediaDir); } catch { return; }
    for (const d of entries) {
        if (d === 'chat') continue;
        const p = path.join(mediaDir, d);
        try { if (Date.now() - fs.statSync(p).mtimeMs > week) fs.rmSync(p, { recursive: true, force: true }); } catch {}
    }
    try {
        for (const f of fs.readdirSync(chatImgDir)) {
            const p = path.join(chatImgDir, f);
            try { if (Date.now() - fs.statSync(p).mtimeMs > week) fs.rmSync(p, { force: true }); } catch {}
        }
    } catch {}
    // Rooms nobody has entered for a week: drop their bookkeeping so a
    // long-running phone server does not grow forever (their media files
    // age out via the sweep above on the same schedule).
    for (const [room, m] of rooms) {
        if (m.size > 0) { roomEmptySince.delete(room); continue; }
        const since = roomEmptySince.get(room);
        if (since === undefined) { roomEmptySince.set(room, Date.now()); continue; }
        if (Date.now() - since < week) continue;
        for (const job of roomJobs.get(room) || []) { try { job.cancel(); } catch {} }
        roomJobs.delete(room);
        roomMedia.delete(room);
        roomState.delete(room);
        roomBookmarks.delete(room);
        roomEmptySince.delete(room);
        if (room !== 'TOGETHER') rooms.delete(room); // the default room always exists
    }
}, 3600 * 1000);
cleanupTimer.unref();

server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
        console.error(`Port ${PORT} is already in use. Stop the old Together server or set PORT to another port.`);
    } else {
        console.error('Server error:', err.message);
    }
    process.exit(1);
});

server.listen(PORT, HOST, () => {
    console.log(`Together ${VERSION} is running on http://localhost:${PORT}`);
});

function shutdown() {
    clearInterval(cleanupTimer);
    io.close();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
