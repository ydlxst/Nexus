'use strict';
const fs = require('fs');
const path = require('path');
const C = require('./extras-common');
const DEFAULTS = Object.freeze({
    slangLearningEnabled: false,
    slangCorpusPerChat: 600,
    slangCorpusMaxChats: 100,
    slangCorpusDays: 30,
    slangMessageChars: 300,
    slangMaxNgram: 6,
    slangMinMessages: 3,
    slangMinSpeakers: 2,
    slangMinLift: 3,
    slangMaxCandidatesPerChat: 60,
    slangExamples: 3,
    slangMineIntervalMs: 21600000,
    slangGlossaryMax: 6,
});
function settings(raw) {
    const r = raw || {};
    const num = (k, allowZero) => {
        const v = Number(r[k]);
        return (Number.isFinite(v) && (allowZero ? v >= 0 : v > 0)) ? v : DEFAULTS[k];
    };
    return {
        enabled: r.slangLearningEnabled === true,
        dir: r.slangDir ? path.resolve(String(r.slangDir)) : path.join(C.defaultDataDir(), 'slang'),
        perChat: num('slangCorpusPerChat'), maxChats: num('slangCorpusMaxChats'), days: num('slangCorpusDays'),
        messageChars: num('slangMessageChars'), maxNgram: Math.min(10, num('slangMaxNgram')),
        minMessages: num('slangMinMessages'), minSpeakers: num('slangMinSpeakers', true), minLift: num('slangMinLift'),
        maxCandidates: num('slangMaxCandidatesPerChat'), examples: num('slangExamples'),
        mineIntervalMs: num('slangMineIntervalMs'), glossaryMax: num('slangGlossaryMax'),
    };
}
const F = (dir, n) => path.join(dir, n);
const PLACEHOLDER_RE = /\[CQ:[^\]]*\]|\[(图片|表情|动画表情|语音|视频|文件|回复|卡片消息|合并转发)\]|https?:\/\/\S+|www\.\S+/gi;
function cleanText(t) {
    return String(t || '').normalize('NFKC').replace(PLACEHOLDER_RE, ' ').replace(/@\S+/g, ' ');
}
const CJK = /[\u3400-\u9fff\uf900-\ufaff]/;
const WORD = /[a-z0-9]/;
function runs(text) {
    const out = [];
    let cur = '';
    let kind = '';
    for (const ch of text.toLowerCase()) {
        const k = CJK.test(ch) ? 'cjk' : (WORD.test(ch) ? 'word' : '');
        if (!k || k !== kind) {
            if (cur)
                out.push({ kind, s: cur });
            cur = '';
            kind = k;
        }
        if (k)
            cur += ch;
    }
    if (cur)
        out.push({ kind, s: cur });
    return out;
}
const FUNC = new Set(('的了是我你他她它们在有和就都也还又很太不没要会能把被给让对说这那个之与及或而但因为所以如果那么什么怎么这样那样自己可以一个一下吧呢吗啊呀哦哈嘛啦么着过得地上下里中大小多少').split(''));
const STOP_WORDS = new Set(['我们', '你们', '他们', '她们', '自己', '什么', '怎么', '这个', '那个', '这样', '那样', '可以', '没有', '不是', '就是', '还是', '但是', '因为', '所以', '如果', '然后', '现在', '已经', '知道', '觉得', '时候', '应该', '可能', '一个', '一下', '一样', '今天', '明天', '昨天', '大家', '真的', '哈哈', '哈哈哈', '哈哈哈哈', '好的', '好吧', '没事', '谢谢', '不用', '不要', '不会', '不能', '这么', '那么', '为什么', '怎么样', '是不是', '有没有']);
const LATIN_STOP = new Set(['the', 'and', 'you', 'for', 'are', 'but', 'not', 'this', 'that', 'with', 'have', 'was', 'yes', 'lol', 'ok', 'okay', 'http', 'https', 'www', 'com', 'cq', 'image', 'face', 'at']);
function isStop(term, kind) {
    if (kind === 'word')
        return LATIN_STOP.has(term) || /^\d+$/.test(term);
    const chars = Array.from(term);
    if (chars.every((c) => FUNC.has(c)))
        return true;
    if (STOP_WORDS.has(term))
        return true;
    if (FUNC.has(chars[0]) || FUNC.has(chars[chars.length - 1]))
        return true;
    return false;
}
function termsOf(text, maxN) {
    const set = new Set();
    for (const r of runs(cleanText(text))) {
        if (r.kind === 'word') {
            if (r.s.length >= 2 && r.s.length <= 20 && !isStop(r.s, 'word'))
                set.add(r.s);
            continue;
        }
        const cs = Array.from(r.s);
        for (let n = 2; n <= maxN; n++) {
            for (let i = 0; i + n <= cs.length; i++) {
                const t = cs.slice(i, i + n).join('');
                if (!isStop(t, 'cjk'))
                    set.add(t);
            }
        }
    }
    return set;
}
function containsTerm(text, term) {
    const hay = cleanText(text).toLowerCase();
    const t = term.toLowerCase();
    if (CJK.test(t))
        return hay.includes(t);
    const re = new RegExp('(?<![a-z0-9])' + t.replace(/[.*+?^\${}()|[\]\\]/g, '\\$&') + '(?![a-z0-9])');
    return re.test(hay);
}
function loadCorpus(st) { const c = C.readJson(F(st.dir, 'corpus.json'), null); return c && c.chats ? c : { version: 1, chats: {} }; }
function loadCands(st) { const c = C.readJson(F(st.dir, 'candidates.json'), null); return c && c.chats ? c : { version: 1, chats: {} }; }
function observe(msg, raw, opts) {
    const st = settings(raw);
    if (!st.enabled && !(opts && opts.force))
        return false;
    if (!msg || msg.self || !msg.chat)
        return false;
    const text = C.oneLine(cleanText(msg.text), st.messageChars);
    if (!text || text.length < 2)
        return false;
    return C.withLock(F(st.dir, 'corpus.json'), () => {
        const c = loadCorpus(st);
        let list = c.chats[msg.chat];
        if (!list)
            list = [];
        const id = String(msg.id || '');
        if (id && list.some((x) => x.id === id))
            return false;
        list.push({ id, t: Number(msg.time) || Date.now(), uid: String(msg.uid || ''), text });
        prune(c, st);
        delete c.chats[msg.chat];
        c.chats[msg.chat] = list;
        C.writeJsonAtomic(F(st.dir, 'corpus.json'), c);
        return true;
    });
}
function prune(c, st) {
    const cutoff = Date.now() - st.days * 86400000;
    for (const k of Object.keys(c.chats)) {
        let l = c.chats[k].filter((x) => x.t >= cutoff);
        if (l.length > st.perChat)
            l = l.slice(l.length - st.perChat);
        if (l.length)
            c.chats[k] = l;
        else
            delete c.chats[k];
    }
    const keys = Object.keys(c.chats);
    if (keys.length > st.maxChats)
        for (const k of keys.slice(0, keys.length - st.maxChats))
            delete c.chats[k];
}
function mineChat(chat, corpus, st) {
    const local = corpus.chats[chat] || [];
    const others = [];
    for (const k of Object.keys(corpus.chats))
        if (k !== chat)
            for (const m of corpus.chats[k])
                others.push(m);
    const N = local.length;
    const M = others.length;
    const dfL = new Map();
    const spk = new Map();
    const ex = new Map();
    for (const m of local) {
        for (const t of termsOf(m.text, st.maxNgram)) {
            dfL.set(t, (dfL.get(t) || 0) + 1);
            if (!spk.has(t))
                spk.set(t, new Set());
            spk.get(t).add(m.uid);
            if (!ex.has(t))
                ex.set(t, []);
            const e = ex.get(t);
            if (e.length < st.examples && !e.includes(m.text))
                e.push(m.text);
        }
    }
    const dfO = new Map();
    const wanted = Array.from(dfL.keys()).filter((t) => dfL.get(t) >= st.minMessages);
    if (M && wanted.length) {
        const want = new Set(wanted);
        for (const m of others)
            for (const t of termsOf(m.text, st.maxNgram))
                if (want.has(t))
                    dfO.set(t, (dfO.get(t) || 0) + 1);
    }
    let rows = [];
    for (const t of wanted) {
        const a = dfL.get(t);
        const speakers = spk.get(t).size;
        if (speakers < st.minSpeakers)
            continue;
        const b = dfO.get(t) || 0;
        const localRate = a / N;
        const otherRate = (b + 0.5) / (M + 1);
        const lift = localRate / otherRate;
        if (M >= 20 && lift < st.minLift)
            continue;
        const score = a * Math.log2(1 + lift) * (1 + 0.1 * Math.min(speakers, 5));
        rows.push({ term: t, messages: a, speakers, other_messages: b, lift: Math.round(lift * 100) / 100, score: Math.round(score * 100) / 100, examples: ex.get(t).slice() });
    }
    rows = pruneSubstrings(rows);
    rows.sort((x, y) => y.score - x.score || y.term.length - x.term.length);
    return { chat, messages: N, other_messages: M, baseline: M >= 20 ? 'other-chats' : 'weak', rows: rows.slice(0, st.maxCandidates) };
}
function pruneSubstrings(rows) {
    const byLen = rows.slice().sort((a, b) => b.term.length - a.term.length);
    const drop = new Set();
    for (const s of rows) {
        for (const l of byLen) {
            if (l === s || drop.has(l.term) || l.term.length <= s.term.length)
                continue;
            if (!l.term.includes(s.term))
                continue;
            if (l.messages >= 0.6 * s.messages) {
                drop.add(s.term);
                break;
            }
        }
    }
    return rows.filter((r) => !drop.has(r.term));
}
function mine(raw, opts) {
    const st = settings(raw);
    const o = opts || {};
    return C.withLock(F(st.dir, 'candidates.json'), () => {
        const corpus = loadCorpus(st);
        prune(corpus, st);
        const cands = loadCands(st);
        const chats = o.chat ? [o.chat] : Object.keys(corpus.chats);
        const report = [];
        for (const chat of chats) {
            const res = mineChat(chat, corpus, st);
            const prev = cands.chats[chat] || { items: {} };
            const items = {};
            for (const [t, it] of Object.entries(prev.items || {}))
                if (it.status === 'approved' || it.status === 'rejected' || it.manual)
                    items[t] = it;
            for (const r of res.rows) {
                const old = items[r.term] || (prev.items || {})[r.term];
                items[r.term] = Object.assign({}, old || {}, r, { status: (old && old.status) || 'pending', meaning: (old && old.meaning) || '', updated: Date.now() });
            }
            for (const [t, it] of Object.entries(items)) {
                if (res.rows.some((r) => r.term === t))
                    continue;
                const hits = (corpus.chats[chat] || []).filter((m) => containsTerm(m.text, t));
                it.messages = hits.length;
                if (!it.examples || !it.examples.length)
                    it.examples = hits.slice(0, st.examples).map((m) => m.text);
            }
            cands.chats[chat] = { mined_at: Date.now(), messages: res.messages, baseline: res.baseline, items };
            report.push({ chat, messages: res.messages, baseline: res.baseline, candidates: res.rows.length, approved: Object.values(items).filter((x) => x.status === 'approved').length });
        }
        C.writeJsonAtomic(F(st.dir, 'candidates.json'), cands);
        C.writeJsonAtomic(F(st.dir, 'mine-state.json'), { last_mine: Date.now() });
        return report;
    });
}
function mineIfDue(raw, now) {
    const st = settings(raw);
    const s = C.readJson(F(st.dir, 'mine-state.json'), {}) || {};
    const t = now || Date.now();
    if (s.last_mine && t - s.last_mine < st.mineIntervalMs)
        return { ran: false, next_in_ms: st.mineIntervalMs - (t - s.last_mine) };
    return { ran: true, report: mine(raw) };
}
function review(chat, term, status, meaning, raw, manual) {
    const st = settings(raw);
    if (!chat || !term)
        throw new Error('需要 --chat 和词');
    return C.withLock(F(st.dir, 'candidates.json'), () => {
        const cands = loadCands(st);
        const c = cands.chats[chat] || (cands.chats[chat] = { mined_at: 0, items: {} });
        const key = String(term).toLowerCase();
        let it = c.items[key];
        if (!it) {
            if (!manual)
                throw new Error('候选里没有这个词（可用 add 手动加入）');
            it = c.items[key] = { term: key, messages: 0, speakers: 0, examples: [], manual: true };
        }
        if (status)
            it.status = status;
        if (meaning !== undefined)
            it.meaning = C.oneLine(meaning, 120);
        it.reviewed_at = Date.now();
        C.writeJsonAtomic(F(st.dir, 'candidates.json'), cands);
        return it;
    });
}
function list(chat, raw, status) {
    const st = settings(raw);
    const cands = loadCands(st);
    const chats = chat ? [chat] : Object.keys(cands.chats);
    const out = [];
    for (const ch of chats) {
        const c = cands.chats[ch];
        if (!c)
            continue;
        let items = Object.values(c.items || {});
        if (status)
            items = items.filter((x) => x.status === status);
        items.sort((a, b) => (b.score || 0) - (a.score || 0));
        out.push({ chat: ch, mined_at: c.mined_at, baseline: c.baseline, messages: c.messages, items });
    }
    return out;
}
function glossaryFor(chat, texts, raw) {
    const st = settings(raw);
    const c = loadCands(st).chats[chat];
    if (!c)
        return [];
    const blob = (Array.isArray(texts) ? texts : [texts]).map((t) => String(t || '')).join('\n');
    const out = [];
    for (const it of Object.values(c.items || {})) {
        if (it.status !== 'approved' || !it.meaning)
            continue;
        if (containsTerm(blob, it.term))
            out.push({ term: it.term, meaning: it.meaning });
        if (out.length >= st.glossaryMax)
            break;
    }
    return out;
}
function msgFromEvent(event, id, chat, self) {
    const sender = (event && event.sender) || {};
    let text = '';
    if (event && Array.isArray(event.message)) {
        text = event.message.map((s) => (s && s.type === 'text' ? String((s.data || {}).text || '') : '')).join('');
    }
    if (!text && event)
        text = String(event.raw_message || '');
    return { id: String(id || ''), chat, time: event && event.time ? Number(event.time) * 1000 : Date.now(), uid: String((event && event.user_id) || sender.user_id || ''), text, self: !!self };
}
module.exports = {
    DEFAULTS, settings, observe, mine, mineIfDue, review, list, glossaryFor, termsOf, containsTerm, cleanText,
    loadCorpus, loadCands, msgFromEvent, pruneSubstrings,
};
