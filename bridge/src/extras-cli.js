'use strict';
const fs = require('fs');
const path = require('path');
const C = require('./extras-common');
const SL = require('./stickerlib');
const SG = require('./slang');
function rawConfig(opt) {
    const raw = {};
    if (opt.data)
        process.env.EXTRAS_DATA_DIR = path.resolve(String(opt.data));
    raw.stickerLibraryEnabled = true;
    raw.slangLearningEnabled = true;
    if (opt.config) {
        const cfg = C.readJson(path.resolve(String(opt.config)), {});
        Object.assign(raw, cfg);
        raw.stickerLibraryEnabled = true;
        raw.slangLearningEnabled = true;
    }
    return raw;
}
function out(x) { process.stdout.write((typeof x === 'string' ? x : JSON.stringify(x, null, 1)) + '\n'); }
function stickerLine(it) {
    const n = it.note || {};
    return [
        it.hash.slice(0, 12),
        'x' + it.count,
        it.sticker ? '表情' : '图片',
        it.animated ? '动图' : '',
        n.description ? '「' + n.description + '」' : '（未标注）',
        (n.tags && n.tags.length) ? '#' + n.tags.join(' #') : '',
        '最近 ' + C.isoLocal(it.last_seen),
        Object.keys(it.chats || {}).join(','),
        it.ignored ? '[已忽略]' : '',
    ].filter(Boolean).join('  ');
}
function sticker(cmd, pos, opt, raw) {
    const st = SL.settings(raw);
    if (cmd === 'stats')
        return out(SL.stats(raw));
    if (cmd === 'list' || cmd === 'search') {
        const q = {
            query: cmd === 'search' ? pos.join(' ') : (opt.q || ''),
            tag: opt.tag, chat: opt.chat, sort: opt.sort, limit: opt.limit || 30, includeIgnored: !!opt.all,
        };
        if (opt.unannotated)
            q.annotated = false;
        if (opt.annotated)
            q.annotated = true;
        const rows = SL.search(q, raw);
        if (opt.json)
            return out(rows);
        if (!rows.length)
            return out('（没有匹配的图片）');
        for (const it of rows)
            out(stickerLine(it));
        return;
    }
    if (cmd === 'show') {
        const lib = SL.loadLib(st.dir);
        const it = SL.findItem(lib, pos[0]);
        if (!it)
            throw new Error('库里没有这个哈希');
        return out(Object.assign({}, it, { path: SL.absPath(st.dir, it) }));
    }
    if (cmd === 'note') {
        const note = {};
        if (opt.desc !== undefined)
            note.description = opt.desc;
        if (opt.tags !== undefined)
            note.tags = opt.tags;
        if (opt['add-tags'] !== undefined)
            note.tags = { __add: opt['add-tags'] };
        if (opt.emotion !== undefined)
            note.emotion = opt.emotion;
        if (opt.usage !== undefined)
            note.usage = opt.usage;
        if (opt.avoid !== undefined)
            note.avoid = opt.avoid;
        return out(SL.annotate(pos[0], note, raw).note);
    }
    if (cmd === 'ignore' || cmd === 'unignore')
        return out({ hash: SL.setIgnored(pos[0], cmd === 'ignore', raw).hash, ignored: cmd === 'ignore' });
    if (cmd === 'send-cmd') {
        const script = opt.send || (fs.existsSync(path.join(__dirname, 'send-private.js')) ? path.join(__dirname, 'send-private.js') : 'C:\\Nexus\\bridge\\src\\send-private.js');
        const line = SL.sendCommand(pos[0], opt.target, raw, script);
        if (opt['as-image'])
            return out(line);
        return out(line.replace(/ --image "/, ' --sticker "'));
    }
    if (cmd === 'mark-sent')
        return out({ hash: SL.markSent(pos[0], raw).hash });
    if (cmd === 'add') {
        if (!pos[0])
            throw new Error('add 需要图片路径');
        const meta = {};
        if (opt.desc !== undefined)
            meta.description = opt.desc;
        if (opt.tags !== undefined)
            meta.tags = opt.tags;
        if (opt.usage !== undefined)
            meta.usage = opt.usage;
        if (opt.from !== undefined)
            meta.from = opt.from;
        const r = SL.addFile(pos[0], meta, raw);
        const script = opt.send || (fs.existsSync(path.join(__dirname, 'send-private.js')) ? path.join(__dirname, 'send-private.js') : 'C:\\Nexus\\bridge\\src\\send-private.js');
        const res = {
            ok: true,
            id: r.it.hash,
            hash: r.it.hash.slice(0, 16),
            file: r.path,
            already_existed: r.existed,
            note: r.it.note || null,
            send_cmd: 'node "' + script + '" --to <QQ号> --sticker "' + r.path + '"',
            send_cmd_group: 'node "' + script + '" --group <群号> --sticker "' + r.path + '"',
        };
        if (r.it.source)
            res.from = r.it.source;
        return out(res);
    }
    throw new Error('未知的 sticker 命令');
}
function slang(cmd, pos, opt, raw) {
    if (cmd === 'mine') {
        if (opt.force || opt.chat)
            return out(SG.mine(raw, { chat: opt.chat }));
        return out(SG.mineIfDue(raw));
    }
    if (cmd === 'list') {
        const rows = SG.list(opt.chat, raw, opt.status);
        if (opt.json)
            return out(rows);
        for (const c of rows) {
            out('# ' + c.chat + '  消息 ' + (c.messages || 0) + '  基线 ' + (c.baseline || '') + '  上次挖掘 ' + C.isoLocal(c.mined_at));
            for (const it of c.items) {
                out('  ' + it.term + '  [' + (it.status || 'pending') + ']  消息' + (it.messages || 0) + ' 人数' + (it.speakers || 0) +
                    (it.lift ? ' 提升' + it.lift : '') + (it.meaning ? '  = ' + it.meaning : ''));
                for (const e of (it.examples || []).slice(0, 2))
                    out('      例：' + e);
            }
        }
        return;
    }
    if (cmd === 'approve') {
        if (!opt.meaning)
            throw new Error('approve 需要 --meaning');
        return out(SG.review(opt.chat, pos[0], 'approved', opt.meaning, raw, false));
    }
    if (cmd === 'reject')
        return out(SG.review(opt.chat, pos[0], 'rejected', undefined, raw, false));
    if (cmd === 'add') {
        if (!opt.meaning)
            throw new Error('add 需要 --meaning');
        return out(SG.review(opt.chat, pos[0], 'approved', opt.meaning, raw, true));
    }
    if (cmd === 'glossary')
        return out(SG.glossaryFor(opt.chat, opt.text || '', raw));
    if (cmd === 'import') {
        const lines = fs.readFileSync(path.resolve(pos[0] || ''), 'utf8').split(/\r?\n/).filter(Boolean);
        let n = 0;
        for (const l of lines) {
            let m;
            try {
                m = JSON.parse(l);
            }
            catch (_) {
                continue;
            }
            if (SG.observe({ id: m.id, chat: m.chat, time: m.t, uid: m.uid, text: m.text, self: !!m.self }, raw, { force: true }))
                n++;
        }
        return out({ imported: n });
    }
    throw new Error('未知的 slang 命令');
}
function main() {
    const { pos, opt } = C.parseArgs(process.argv.slice(2));
    const raw = rawConfig(opt);
    const group = pos.shift();
    const cmd = pos.shift();
    try {
        if (group === 'sticker')
            return sticker(cmd, pos, opt, raw);
        if (group === 'slang')
            return slang(cmd, pos, opt, raw);
        out('用法：node extras-cli.js sticker|slang <命令>，详见 ../CODE_NOTES.md');
    }
    catch (err) {
        process.stderr.write('错误：' + (err && err.message ? err.message : err) + '\n');
        process.exitCode = 1;
    }
}
main();
