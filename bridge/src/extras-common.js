'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
function defaultDataDir() {
    if (process.env.EXTRAS_DATA_DIR)
        return path.resolve(process.env.EXTRAS_DATA_DIR);
    const parent = path.resolve(__dirname, '..');
    if (fs.existsSync(path.join(parent, 'config.json')) && fs.existsSync(path.join(__dirname, 'bridge.js'))) {
        return path.join(parent, 'extras-data');
    }
    return path.join(parent, 'extras-data');
}
function readJson(file, fallback) {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    }
    catch (_) {
        return fallback;
    }
}
function writeJsonAtomic(file, obj) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = file + '.' + process.pid + '.' + Date.now().toString(36) + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 1), 'utf8');
    try {
        fs.renameSync(tmp, file);
    }
    catch (err) {
        try {
            fs.copyFileSync(tmp, file);
            fs.unlinkSync(tmp);
        }
        catch (_) {
            throw err;
        }
    }
}
function sleepSync(ms) {
    try {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    }
    catch (_) { }
}
function withLock(file, fn) {
    const lock = file + '.lock';
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    const t0 = Date.now();
    for (;;) {
        let fd = null;
        try {
            fd = fs.openSync(lock, 'wx');
        }
        catch (err) {
            if (!err || err.code !== 'EEXIST')
                throw err;
            try {
                const st = fs.statSync(lock);
                if (Date.now() - st.mtimeMs > 15000) {
                    fs.unlinkSync(lock);
                    continue;
                }
            }
            catch (_) {
                continue;
            }
            if (Date.now() - t0 > 10000)
                throw new Error('lock timeout: ' + path.basename(lock));
            sleepSync(25);
            continue;
        }
        try {
            return fn();
        }
        finally {
            try {
                fs.closeSync(fd);
            }
            catch (_) { }
            try {
                fs.unlinkSync(lock);
            }
            catch (_) { }
        }
    }
}
function sha256File(file) {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}
function oneLine(s, max) {
    const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
    const n = max || 80;
    return t.length > n ? t.slice(0, n) + '…' : t;
}
function isoLocal(ms) {
    if (!ms)
        return '';
    const d = new Date(ms);
    const p = (x) => String(x).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}
function parseArgs(argv) {
    const pos = [];
    const opt = {};
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a.startsWith('--')) {
            const eq = a.indexOf('=');
            if (eq > 2) {
                opt[a.slice(2, eq)] = a.slice(eq + 1);
                continue;
            }
            const k = a.slice(2);
            const next = argv[i + 1];
            if (next !== undefined && !next.startsWith('--')) {
                opt[k] = next;
                i++;
            }
            else
                opt[k] = true;
        }
        else
            pos.push(a);
    }
    return { pos, opt };
}
module.exports = { defaultDataDir, readJson, writeJsonAtomic, withLock, sha256File, oneLine, isoLocal, parseArgs };
