'use strict';
const fs = require('fs');
const path = require('path');
const C = require('./extras-common');
const DEFAULTS = Object.freeze({
    stickerLibraryEnabled: false,
    stickerMaxItems: 2000,
    stickerMaxTotalBytes: 268435456,
    stickerMaxFileBytes: 6291456,
});
function settings(raw) {
    const r = raw || {};
    const num = (k) => (Number(r[k]) > 0 ? Number(r[k]) : DEFAULTS[k]);
    return {
        enabled: r.stickerLibraryEnabled === true,
        dir: r.stickerLibraryDir ? path.resolve(String(r.stickerLibraryDir)) : path.join(C.defaultDataDir(), 'stickers'),
        maxItems: num('stickerMaxItems'),
        maxTotalBytes: num('stickerMaxTotalBytes'),
        maxFileBytes: num('stickerMaxFileBytes'),
    };
}
function libFile(dir) { return path.join(dir, 'library.json'); }
function filesDir(dir) { return path.join(dir, 'files'); }
function emptyLib() { return { version: 1, items: {} }; }
function loadLib(dir) {
    const lib = C.readJson(libFile(dir), null);
    if (!lib || typeof lib !== 'object' || !lib.items)
        return emptyLib();
    return lib;
}
function extOf(buf, fallbackPath) {
    if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50)
        return '.png';
    if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8)
        return '.jpg';
    if (buf.length >= 6 && buf.slice(0, 3).toString('latin1') === 'GIF')
        return '.gif';
    if (buf.length >= 12 && buf.slice(0, 4).toString('latin1') === 'RIFF' && buf.slice(8, 12).toString('latin1') === 'WEBP')
        return '.webp';
    if (buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d)
        return '.bmp';
    const e = path.extname(String(fallbackPath || '')).toLowerCase();
    return /^\.[a-z0-9]{2,5}$/.test(e) ? e : '.bin';
}
function isAnimated(buf, ext) {
    if (ext === '.gif')
        return true;
    if (ext === '.webp')
        return buf.includes(Buffer.from('ANIM', 'latin1'));
    if (ext === '.png')
        return buf.includes(Buffer.from('acTL', 'latin1'));
    return false;
}
function findItem(lib, hashOrPrefix) {
    const h = String(hashOrPrefix || '').toLowerCase();
    if (!/^[a-f0-9]{6,64}$/.test(h))
        return null;
    if (lib.items[h])
        return lib.items[h];
    const hits = Object.keys(lib.items).filter((k) => k.startsWith(h));
    if (hits.length === 1)
        return lib.items[hits[0]];
    if (hits.length > 1)
        throw new Error('哈希前缀不唯一，匹配到 ' + hits.length + ' 个');
    return null;
}
function absPath(dir, it) { return path.join(dir, it.file); }
function tidy(v, n) { return String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, n); }
function tagList(v) {
    const arr = Array.isArray(v) ? v : String(v || '').split(/[,，、\s]+/);
    return Array.from(new Set(arr.map((t) => tidy(t, 24)).filter(Boolean))).slice(0, 12);
}
function annotate(hashOrPrefix, note, raw) {
    const st = settings(raw);
    return C.withLock(libFile(st.dir), () => {
        const lib = loadLib(st.dir);
        const it = findItem(lib, hashOrPrefix);
        if (!it)
            throw new Error('库里没有这个哈希');
        const n = it.note || { description: '', tags: [], emotion: '', usage: '', avoid: '' };
        if (note.description !== undefined)
            n.description = tidy(note.description, 200);
        if (note.tags !== undefined)
            n.tags = note.tags && note.tags.__add ? tagList(n.tags.concat(note.tags.__add)) : tagList(note.tags);
        if (note.emotion !== undefined)
            n.emotion = tidy(note.emotion, 80);
        if (note.usage !== undefined)
            n.usage = tidy(note.usage, 160);
        if (note.avoid !== undefined)
            n.avoid = tidy(note.avoid, 160);
        n.updated = Date.now();
        it.note = n;
        C.writeJsonAtomic(libFile(st.dir), lib);
        return it;
    });
}
function setIgnored(hashOrPrefix, ignored, raw) {
    const st = settings(raw);
    return C.withLock(libFile(st.dir), () => {
        const lib = loadLib(st.dir);
        const it = findItem(lib, hashOrPrefix);
        if (!it)
            throw new Error('库里没有这个哈希');
        it.ignored = !!ignored;
        C.writeJsonAtomic(libFile(st.dir), lib);
        return it;
    });
}
function search(q, raw) {
    const st = settings(raw);
    const lib = loadLib(st.dir);
    const o = q || {};
    const query = String(o.query || '').toLowerCase();
    const tag = String(o.tag || '').toLowerCase();
    let rows = Object.values(lib.items).filter((it) => o.includeIgnored || !it.ignored);
    if (o.annotated === true)
        rows = rows.filter((it) => it.note);
    if (o.annotated === false)
        rows = rows.filter((it) => !it.note);
    if (o.chat)
        rows = rows.filter((it) => it.chats && it.chats[o.chat]);
    if (tag)
        rows = rows.filter((it) => it.note && (it.note.tags || []).some((t) => t.toLowerCase() === tag));
    if (query)
        rows = rows.filter((it) => {
            const n = it.note || {};
            const blob = [n.description, n.emotion, n.usage, n.avoid, (n.tags || []).join(' '), (it.contexts || []).map((c) => c.text).join(' '), it.hash].join(' ').toLowerCase();
            return blob.includes(query);
        });
    const sort = o.sort || 'count';
    rows.sort(sort === 'recent' ? (a, b) => b.last_seen - a.last_seen : (a, b) => (b.count - a.count) || (b.last_seen - a.last_seen));
    if (Number(o.limit) > 0)
        rows = rows.slice(0, Number(o.limit));
    return rows.map((it) => Object.assign({}, it, { path: absPath(st.dir, it), available: fs.existsSync(absPath(st.dir, it)) }));
}
function sendCommand(hashOrPrefix, target, raw, sendScript) {
    const st = settings(raw);
    const lib = loadLib(st.dir);
    const it = findItem(lib, hashOrPrefix);
    if (!it)
        throw new Error('库里没有这个哈希');
    const p = absPath(st.dir, it);
    if (!fs.existsSync(p))
        throw new Error('库里的图片文件不见了');
    const t = String(target || '');
    let tgt;
    if (t.startsWith('group:'))
        tgt = '--group ' + t.slice(6);
    else if (t.startsWith('private:'))
        tgt = '--to ' + t.slice(8);
    else if (/^\d+$/.test(t))
        tgt = '--to ' + t;
    else
        throw new Error('目标格式：group:<群号> 或 private:<QQ号>');
    return 'node "' + (sendScript || 'send-private.js') + '" ' + tgt + ' --image "' + p + '"';
}
function markSent(hashOrPrefix, raw) {
    const st = settings(raw);
    return C.withLock(libFile(st.dir), () => {
        const lib = loadLib(st.dir);
        const it = findItem(lib, hashOrPrefix);
        if (!it)
            throw new Error('库里没有这个哈希');
        it.sent_count = (it.sent_count || 0) + 1;
        it.last_sent = Date.now();
        C.writeJsonAtomic(libFile(st.dir), lib);
        return it;
    });
}
function hintsForMessage(msg, raw) {
    const st = settings(raw);
    if (!st.enabled)
        return [];
    if (!fs.existsSync(libFile(st.dir)))
        return [];
    const lib = loadLib(st.dir);
    const out = [];
    for (const m of (msg && msg.media) || []) {
        if (!m || !(m.status === 'saved' || m.status === 'saved_preview') || !m.local_path)
            continue;
        let hash;
        try {
            hash = C.sha256File(m.local_path);
        }
        catch (_) {
            continue;
        }
        const it = lib.items[hash];
        if (!it || it.ignored)
            continue;
        const h = { message_id: String(msg.id || ''), hash: hash.slice(0, 16), known: true, count: it.count };
        if (it.note) {
            if (it.note.description)
                h.description = it.note.description;
            if (it.note.tags && it.note.tags.length)
                h.tags = it.note.tags;
            if (it.note.emotion)
                h.emotion = it.note.emotion;
            if (it.note.usage)
                h.usage = it.note.usage;
        }
        out.push(h);
    }
    return out;
}
function addFile(file, meta, raw) {
    const st = settings(raw);
    const src = path.resolve(String(file || ''));
    let stat;
    try {
        stat = fs.statSync(src);
    }
    catch (_) {
        throw new Error('图片文件不存在：' + src);
    }
    if (!stat.isFile())
        throw new Error('不是文件：' + src);
    if (stat.size > st.maxFileBytes)
        throw new Error('图片超过单张上限 ' + st.maxFileBytes + ' 字节');
    const buf = fs.readFileSync(src);
    const ext = extOf(buf, src);
    const animated = isAnimated(buf, ext);
    const hash = require('crypto').createHash('sha256').update(buf).digest('hex');
    const o = meta || {};
    return C.withLock(libFile(st.dir), () => {
        const lib = loadLib(st.dir);
        const now = Date.now();
        const fname = hash + ext;
        const dest = path.join(filesDir(st.dir), fname);
        let it = lib.items[hash];
        const existed = !!it;
        if (!it) {
            if (Object.keys(lib.items).length >= st.maxItems)
                throw new Error('表情库已满（' + st.maxItems + ' 张）');
            const total = Object.values(lib.items).reduce((a, x) => a + (Number(x.bytes) || 0), 0);
            if (total + buf.length > st.maxTotalBytes)
                throw new Error('表情库容量已满');
        }
        fs.mkdirSync(filesDir(st.dir), { recursive: true });
        if (!fs.existsSync(dest))
            fs.writeFileSync(dest, buf);
        if (!it) {
            it = lib.items[hash] = {
                hash, file: 'files/' + fname, bytes: buf.length, ext, animated: !!animated, sticker: true,
                preview_only: false,
                first_seen: now, last_seen: now, count: 1, chats: {}, contexts: [], seen_ids: [],
                note: null, ignored: false, sent_count: 0, last_sent: 0, added_manually: true, added_at: now,
            };
        }
        if (o.from !== undefined && String(o.from).trim())
            it.source = tidy(o.from, 120);
        const hasNote = o.description !== undefined || o.tags !== undefined || o.usage !== undefined;
        if (hasNote) {
            const n = it.note || { description: '', tags: [], emotion: '', usage: '', avoid: '' };
            if (o.description !== undefined)
                n.description = tidy(o.description, 200);
            if (o.tags !== undefined)
                n.tags = tagList(o.tags);
            if (o.usage !== undefined)
                n.usage = tidy(o.usage, 160);
            n.updated = now;
            it.note = n;
        }
        C.writeJsonAtomic(libFile(st.dir), lib);
        return { it, existed, path: absPath(st.dir, it) };
    });
}
function stats(raw) {
    const st = settings(raw);
    const lib = loadLib(st.dir);
    const all = Object.values(lib.items);
    return {
        dir: st.dir, items: all.length, annotated: all.filter((x) => x.note).length, ignored: all.filter((x) => x.ignored).length,
        bytes: all.reduce((a, x) => a + (x.bytes || 0), 0),
    };
}
function msgFromRec(rec) {
    return { id: rec && rec.id, media: (rec && rec.attachments && rec.attachments.media) || [] };
}
module.exports = {
    DEFAULTS, settings, annotate, setIgnored, search, sendCommand, markSent, hintsForMessage, stats,
    loadLib, findItem, addFile, msgFromRec, absPath,
};
