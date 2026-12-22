'use strict';
const SL = require('./stickerlib');
const SG = require('./slang');
let slangTimer = null;
function safe(fn, log) {
    try {
        return fn();
    }
    catch (err) {
        if (typeof log === 'function') {
            try {
                log('WARN', 'extras: ' + (err && err.message ? err.message : 'error'));
            }
            catch (_) { }
        }
        return undefined;
    }
}
function onIncoming(event, id, chatKey, isSelf, raw, log) {
    if (!raw || raw.slangLearningEnabled !== true)
        return;
    safe(() => SG.observe(SG.msgFromEvent(event, id, chatKey, isSelf), raw), log);
}
function decoratePayload(payload, recs, raw, log) {
    if (!raw || !payload)
        return payload;
    if (raw.stickerLibraryEnabled === true) {
        safe(() => {
            const hints = [];
            for (const rec of recs || [])
                for (const h of SL.hintsForMessage(SL.msgFromRec(rec), raw))
                    hints.push(h);
            if (hints.length)
                payload.sticker_hints = hints;
        }, log);
    }
    if (raw.slangLearningEnabled === true && payload.chat_key) {
        safe(() => {
            const texts = (payload.messages || []).map((m) => m && m.text).concat([payload.text]);
            const g = SG.glossaryFor(payload.chat_key, texts, raw);
            if (g.length)
                payload.glossary = g;
        }, log);
    }
    return payload;
}
function startSlangMiner(readRaw, log) {
    if (slangTimer)
        return;
    let raw0 = null;
    try {
        raw0 = typeof readRaw === 'function' ? readRaw() : null;
    }
    catch (_) {
        raw0 = null;
    }
    if (!raw0 || raw0.slangLearningEnabled !== true)
        return;
    const tick = () => safe(() => {
        const raw = readRaw() || {};
        if (raw.slangLearningEnabled === true && raw.slangAutoMine !== false)
            SG.mineIfDue(raw);
    }, log);
    slangTimer = setInterval(tick, 30 * 60 * 1000);
    if (typeof slangTimer.unref === 'function')
        slangTimer.unref();
    setTimeout(tick, 60 * 1000).unref?.();
}
function stopSlangMiner() { if (slangTimer) {
    clearInterval(slangTimer);
    slangTimer = null;
} }
module.exports = { onIncoming, decoratePayload, startSlangMiner, stopSlangMiner };
