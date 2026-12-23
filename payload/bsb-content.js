// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (c) 2026 BSB PC client injector contributors
// Derived from BilibiliSponsorBlock (GPL-3.0) — see NOTICE.md
//
// bsb-content.js — official Bilibili PC client (bilipc) runtime inject
// Parse bvid/cid from player.html query string (window.__INITIAL_STATE__ is absent)
// Derived from hanydd/BilibiliSponsorBlock protocol (GPL-3.0)

// ---- BSB API CLIENT (testable, no DOM) ----
// SponsorBlock v0.18 wire protocol (hash-prefix lookup) served by the community
// Re:BilibiliSponsorBlock federation nodes (BiliFlashDrop maintained, archive of
// the retired bsbsb.top data). Kept self-contained (pure functions + fetch, no
// DOM and no closure over page state) so Node can load and unit-test it.
window.__BSB_API = (function () {
    "use strict";

    var DEFAULT_API_BASE = "https://bsb.nkbe.top";
    // extra primaries of the same federation, tried when apiBase/apiBases fail
    var DEFAULT_API_BASES = ["https://bsb.prts.cc", "https://bsb.mugendaimewtype.com"];
    var DEFAULT_TIMEOUT_MS = 4000;
    var CACHE_TTL_MS = 5 * 60 * 1000;
    var CACHE_MAX = 200;

    // "base|hashPrefix" -> { at, found, segments }. The raw bucket segments are
    // cached (not the filtered result), so config/cid changes still apply when
    // the cache answers; only the network request is skipped.
    var cache = new Map();

    // ---- SHA-256 fallback: non-secure contexts (file:// pages) have no crypto.subtle ----
    var SHA256_K = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
        0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
        0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
        0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
        0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
    ];

    function rotr(x, n) { return (x >>> n) | (x << (32 - n)); }

    /** UTF-8 encode without TextEncoder (it may be missing together with crypto.subtle). */
    function utf8Bytes(str) {
        var s = String(str);
        var out = [];
        for (var i = 0; i < s.length; i++) {
            var c = s.charCodeAt(i);
            if (c < 0x80) {
                out.push(c);
            } else if (c < 0x800) {
                out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
            } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
                var cp = 0x10000 + ((c - 0xd800) << 10) + (s.charCodeAt(++i) - 0xdc00);
                out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
            } else {
                out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
            }
        }
        return out;
    }

    function sha256HexFallback(str) {
        var bytes = utf8Bytes(str);
        var bitLen = bytes.length * 8;
        bytes.push(0x80);
        while (bytes.length % 64 !== 56) bytes.push(0);
        bytes.push(0, 0, 0, 0);   // high 32 bits of the 64-bit big-endian length
        bytes.push((bitLen >>> 24) & 0xff, (bitLen >>> 16) & 0xff, (bitLen >>> 8) & 0xff, bitLen & 0xff);
        var h = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
        var w = new Array(64);
        for (var off = 0; off < bytes.length; off += 64) {
            var i;
            for (i = 0; i < 16; i++) {
                w[i] = (bytes[off + i * 4] << 24) | (bytes[off + i * 4 + 1] << 16) | (bytes[off + i * 4 + 2] << 8) | bytes[off + i * 4 + 3];
            }
            for (i = 16; i < 64; i++) {
                var s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
                var s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
                w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
            }
            var a = h[0], b = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], hh = h[7];
            for (i = 0; i < 64; i++) {
                var t1 = (hh + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + SHA256_K[i] + w[i]) | 0;
                var t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
                hh = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
            }
            h[0] = (h[0] + a) | 0; h[1] = (h[1] + b) | 0; h[2] = (h[2] + c) | 0; h[3] = (h[3] + d) | 0;
            h[4] = (h[4] + e) | 0; h[5] = (h[5] + f) | 0; h[6] = (h[6] + g) | 0; h[7] = (h[7] + hh) | 0;
        }
        var hex = "";
        for (var j = 0; j < h.length; j++) hex += ("00000000" + (h[j] >>> 0).toString(16)).slice(-8);
        return hex;
    }

    function bytesToHex(bytes) {
        var hex = "";
        for (var i = 0; i < bytes.length; i++) hex += ("0" + bytes[i].toString(16)).slice(-2);
        return hex;
    }

    /** Full lowercase sha256_hex of the raw bvid (uses crypto.subtle when available). */
    function hashPrefixHex(bvid) {
        var id = String(bvid == null ? "" : bvid);
        if (!id) return Promise.resolve("");
        var subtle = null;
        try {
            if (typeof crypto !== "undefined" && crypto) subtle = crypto.subtle || null;
        } catch (_) { subtle = null; }
        if (subtle && typeof subtle.digest === "function" && typeof TextEncoder !== "undefined") {
            try {
                return Promise.resolve(subtle.digest("SHA-256", new TextEncoder().encode(id))).then(
                    function (buf) { return bytesToHex(new Uint8Array(buf)); },
                    function () { return sha256HexFallback(id); }
                ).catch(function () { return sha256HexFallback(id); });
            } catch (_) {}
        }
        return Promise.resolve(sha256HexFallback(id));
    }

    /** sha256_hex(rawVideoID).slice(0, 4) - the v0.18 lookup prefix. */
    function hashPrefix(bvid) {
        return hashPrefixHex(bvid).then(function (hex) { return hex.slice(0, 4); });
    }

    function stripSlash(base) {
        return String(base == null ? "" : base).trim().replace(/\/+$/, "");
    }

    /**
     * Repair a configured base URL. Real-world configs can be malformed
     * ("https:/bsb.prts.cc", "https:bsb.prts.cc", missing scheme). A malformed
     * base makes the browser resolve a wrong path and some servers answer 404,
     * which the caller would treat as "no segments" and stop the fallback chain.
     */
    function repairBase(base) {
        var s = String(base == null ? "" : base).trim();
        if (!s) return "";
        if (/^\/\//.test(s)) s = "https:" + s;
        var m = s.match(/^([a-z][a-z0-9+.-]*):(\/*)(.*)$/i);
        if (m) {
            var scheme = m[1].toLowerCase();
            if (scheme !== "http" && scheme !== "https") return "";
            s = scheme + "://" + m[3];
        } else {
            s = "https://" + s;
        }
        var rest = s.slice(s.indexOf("://") + 3);
        var cut = rest.search(/[\/?#]/);
        var host = cut < 0 ? rest : rest.slice(0, cut);
        if (!host) return "";
        var tail = cut < 0 ? "" : rest.slice(cut);
        tail = tail.split("#")[0].split("?")[0].replace(/\/+$/, "");
        return s.slice(0, s.indexOf("://") + 3) + host + tail;
    }

    function buildUrl(base, prefix) {
        return stripSlash(repairBase(base)) + "/api/skipSegments/" + String(prefix == null ? "" : prefix);
    }

    /** apiBase (user) -> apiBases (extra) -> built-in federation primaries; first usable wins. */
    function resolveBases(options) {
        var opts = options || {};
        var list = [];
        function add(base) {
            var b = stripSlash(repairBase(base));
            if (b && list.indexOf(b) < 0) list.push(b);
        }
        add(opts.apiBase);
        if (Array.isArray(opts.apiBases)) {
            for (var i = 0; i < opts.apiBases.length; i++) add(opts.apiBases[i]);
        }
        add(DEFAULT_API_BASE);
        for (var j = 0; j < DEFAULT_API_BASES.length; j++) add(DEFAULT_API_BASES[j]);
        return list;
    }

    function canonicalVideoId(id) {
        var s = String(id == null ? "" : id).trim();
        if (/^bili:/i.test(s)) s = s.slice(5);
        return s.toUpperCase();
    }

    function canonicalCategory(cat) {
        var c = String(cat == null ? "" : cat).trim();
        if (!c) return "sponsor";
        if (c === "highlight") return "poi_highlight";
        if (/^aigc/.test(c)) return "aigc";   // aigc_voiceover / aigc_script / aigc_video / aigc_overall
        return c;
    }

    function canonicalAction(action) {
        var a = String(action == null ? "" : action).trim();
        return a || "skip";
    }

    function categoryAllowed(categories, rawCategory) {
        var prefs = categories || {};
        var key = canonicalCategory(rawCategory);
        if (prefs[key] === false) return false;
        if (rawCategory && rawCategory !== key && prefs[rawCategory] === false) return false;
        return true;
    }

    /** Actions that stay in the list (full/poi are display-only markers). */
    function actionAllowed(action, actionPreferences) {
        var a = canonicalAction(action);
        var p = actionPreferences || {};
        if (a === "skip") return p.skip !== false;
        if (a === "mute") return p.mute !== false;
        if (a === "full" || a === "poi") return true;
        return false;
    }

    /** Actions we are allowed to execute automatically (full/poi never auto skip/mute). */
    function isAutoActionable(action, actionPreferences) {
        var a = canonicalAction(action);
        var p = actionPreferences || {};
        if (a === "skip") return p.skip !== false;
        if (a === "mute") return p.mute !== false;
        return false;
    }

    function findBucket(buckets, bvid) {
        if (!Array.isArray(buckets)) return null;
        var want = canonicalVideoId(bvid);
        if (!want) return null;
        for (var i = 0; i < buckets.length; i++) {
            var bucket = buckets[i];
            if (!bucket || typeof bucket !== "object" || !Array.isArray(bucket.segments)) continue;
            var id = bucket.videoID != null ? bucket.videoID
                : (bucket.videoId != null ? bucket.videoId : bucket.video_id);
            if (canonicalVideoId(id) !== want) continue;
            return bucket;
        }
        return null;
    }

    function normalizeSegment(raw) {
        if (!raw || typeof raw !== "object") return null;
        var start, end;
        if (Array.isArray(raw.segment) && raw.segment.length >= 2) {
            start = Number(raw.segment[0]);
            end = Number(raw.segment[1]);
        } else {
            start = Number(raw.start);
            end = Number(raw.end);
        }
        var votes = Number(raw.votes);
        if (!isFinite(votes)) votes = 0;
        var cid = raw.cid == null || raw.cid === "" ? null : String(raw.cid);
        var actionType = canonicalAction(raw.actionType);
        // full / poi 是整段标记与高光，常见零长度区间（[0,0] / [t,t]），不是可跳过区间。
        var isLabel = actionType === "full" || actionType === "poi";
        var videoDuration = Number(raw.videoDuration);
        if (!isFinite(videoDuration)) videoDuration = 0;
        if (isLabel && !(end > start) && videoDuration > 0) end = videoDuration;
        return {
            start: start,
            end: end,
            category: canonicalCategory(raw.category),
            actionType: actionType,
            uuid: raw.UUID || raw.uuid || "",
            votes: votes,
            cid: cid,
            isLabel: isLabel
        };
    }

    /** Renderable on the preview bar: zero-length / full / poi labels are panel-only. */
    function isRenderableSegment(seg) {
        return !!(seg && seg.isLabel !== true && seg.end > seg.start);
    }

    /** Filter + sort one bucket's raw segments; cid mismatch only drops when both are known. */
    function normalizeList(rawSegments, bvid, options) {
        var opts = options || {};
        var pageCid = opts.cid == null || opts.cid === "" ? null : String(opts.cid);
        var minVotes = Number(opts.minVotes);
        if (!isFinite(minVotes)) minVotes = 0;
        var categories = opts.categories || {};
        var actionPreferences = opts.actionPreferences || {};
        var list = [];
        var raws = Array.isArray(rawSegments) ? rawSegments : [];
        for (var i = 0; i < raws.length; i++) {
            var raw = raws[i];
            var s = normalizeSegment(raw);
            if (!s) continue;
            if (!isFinite(s.start) || !isFinite(s.end)) continue;
            if (!s.isLabel && !(s.end > s.start)) continue;   // skip/mute 必须是有效区间
            if (s.votes < minVotes) continue;
            if (!categoryAllowed(categories, raw && raw.category)) continue;
            if (!actionAllowed(s.actionType, actionPreferences)) continue;
            if (s.cid && pageCid && s.cid !== pageCid) continue;   // multi-part guard
            list.push(s);
        }
        list.sort(function (a, b) { return a.start - b.start; });
        return list;
    }

    /** Normalize a full /api/skipSegments response (array of buckets). */
    function normalizeSegments(data, bvid, options) {
        var bucket = findBucket(data, bvid);
        return normalizeList(bucket ? bucket.segments : [], bvid, options);
    }

    function cacheGet(key) {
        var entry = cache.get(key);
        if (!entry) return null;
        if (Date.now() - entry.at > CACHE_TTL_MS) {
            cache.delete(key);
            return null;
        }
        return entry;
    }

    function cacheSet(key, entry) {
        if (cache.has(key)) cache.delete(key);
        cache.set(key, entry);
        while (cache.size > CACHE_MAX) {
            var oldest = cache.keys().next();
            if (oldest.done) break;
            cache.delete(oldest.value);
        }
    }

    function clearCache() { cache.clear(); }

    /** GET {base}/api/skipSegments/{prefix}. No custom headers (plain GET, no preflight). */
    function fetchBuckets(base, prefix, timeoutMs) {
        var url = buildUrl(base, prefix);
        var controller = null;
        try {
            if (typeof AbortController !== "undefined") controller = new AbortController();
        } catch (_) { controller = null; }
        var init = { method: "GET", credentials: "omit" };
        if (controller) init.signal = controller.signal;
        var timeout = Number(timeoutMs);
        if (!isFinite(timeout) || timeout <= 0) timeout = DEFAULT_TIMEOUT_MS;
        return new Promise(function (resolve) {
            var settled = false;
            var timer = null;
            function finish(result) {
                if (settled) return;
                settled = true;
                if (timer !== null) { try { clearTimeout(timer); } catch (_) {} }
                resolve(result);
            }
            if (controller) {
                timer = setTimeout(function () {
                    try { controller.abort(); } catch (_) {}
                    finish({ ok: false, reason: "timeout" });
                }, timeout);
            }
            var pending;
            try {
                pending = fetch(url, init);
            } catch (e) {
                finish({ ok: false, reason: "network" });
                return;
            }
            Promise.resolve(pending).then(function (res) {
                if (settled) return;
                if (!res || typeof res.status !== "number") { finish({ ok: false, reason: "network" }); return; }
                if (res.status === 404) { finish({ ok: true, notFound: true }); return; }
                if (res.status < 200 || res.status >= 300) { finish({ ok: false, reason: "http-" + res.status }); return; }
                if (typeof res.text !== "function") { finish({ ok: false, reason: "bad-body" }); return; }
                return Promise.resolve(res.text()).then(function (text) {
                    if (settled) return;
                    var data;
                    try {
                        data = JSON.parse(String(text));
                    } catch (e) {
                        finish({ ok: false, reason: "bad-json" });
                        return;
                    }
                    if (!Array.isArray(data)) { finish({ ok: false, reason: "bad-shape" }); return; }
                    finish({ ok: true, buckets: data });
                }, function () {
                    finish({ ok: false, reason: "body" });
                });
            }, function () {
                finish({ ok: false, reason: "network" });
            }).catch(function () {
                finish({ ok: false, reason: "network" });
            });
        });
    }

    /**
     * Query segments for one bvid.
     * Returns: array (possibly empty) on success, or null when every candidate
     * base failed (network/timeout/5xx/non-JSON). 404 and [] both mean "none".
     */
    async function fetchSegments(options) {
        var opts = options || {};
        var bvid = String(opts.bvid == null ? "" : opts.bvid).trim();
        if (!bvid) return [];
        var prefix = await hashPrefix(bvid);
        if (!prefix) return [];
        var bases = resolveBases(opts);
        for (var i = 0; i < bases.length; i++) {
            var base = bases[i];
            var key = base + "|" + prefix;
            var entry = opts.noCache === true ? null : cacheGet(key);
            if (!entry) {
                var result = await fetchBuckets(base, prefix, opts.timeoutMs);
                if (result.ok && result.notFound) {
                    entry = { at: Date.now(), notFound: true, buckets: null };
                } else if (result.ok) {
                    // 缓存整份 prefix 的 buckets，而不是「某个 bvid 的 segments」：
                    // 同一个 4 位前缀下会有多个视频，按 bvid 命中必须在读取时再做。
                    entry = { at: Date.now(), notFound: false, buckets: result.buckets };
                } else {
                    continue;   // this base is unusable: try the next candidate
                }
                cacheSet(key, entry);
            }
            var bucket = entry.buckets ? findBucket(entry.buckets, bvid) : null;
            return normalizeList(bucket ? bucket.segments : [], bvid, opts);
        }
        return null;   // all candidate bases failed
    }

    return {
        DEFAULT_API_BASE: DEFAULT_API_BASE,
        DEFAULT_API_BASES: DEFAULT_API_BASES,
        DEFAULT_TIMEOUT_MS: DEFAULT_TIMEOUT_MS,
        CACHE_TTL_MS: CACHE_TTL_MS,
        hashPrefix: hashPrefix,
        hashPrefixHex: hashPrefixHex,
        sha256HexFallback: sha256HexFallback,
        buildUrl: buildUrl,
        repairBase: repairBase,
        resolveBases: resolveBases,
        canonicalVideoId: canonicalVideoId,
        canonicalCategory: canonicalCategory,
        canonicalAction: canonicalAction,
        categoryAllowed: categoryAllowed,
        actionAllowed: actionAllowed,
        isAutoActionable: isAutoActionable,
        findBucket: findBucket,
        normalizeSegments: normalizeSegments,
        isRenderableSegment: isRenderableSegment,
        fetchSegments: fetchSegments,
        clearCache: clearCache,
        cacheSize: function () { return cache.size; }
    };
})();
// ---- end BSB API CLIENT ----

(function () {
    "use strict";

    function vcmp(a, b) {
        const pa = String(a || "0").split(".").map(Number);
        const pb = String(b || "0").split(".").map(Number);
        for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
            const d = (pa[i] || 0) - (pb[i] || 0);
            if (d) return d > 0 ? 1 : -1;
        }
        return 0;
    }
    const selfVersion = (window.__BSB_HOST__ && window.__BSB_HOST__.version) || "0.0.0";

    // A page keeps whatever build reached it first; take over when ours is newer.
    if (window.__BSB_CONTENT_LOADED__ && vcmp(window.__BSB_CONTENT_VERSION__ || "0.0.0", selfVersion) >= 0) {
        try { window.__bsb && window.__bsb.refresh && window.__bsb.refresh(); } catch (_) {}
        return;
    }
    try { window.__bsb && window.__bsb.stop && window.__bsb.stop(); } catch (_) {}
    window.__BSB_CONTENT_LOADED__ = true;
    window.__BSB_CONTENT_VERSION__ = selfVersion;

    const HOST = window.__BSB_HOST__ || {};
    const DEFAULTS = {
        enabled: true,
        apiBase: "https://bsb.nkbe.top",
        apiBases: ["https://bsb.prts.cc", "https://bsb.mugendaimewtype.com"],
        originHeader: "electron-bsb-patcher",
        xExtVersion: "0.5.1",
        sendViewPing: false,
        minVotes: 0,
        showBadge: false,
        showSkipNotice: true,
        categories: {
            sponsor: true,
            selfpromo: true,
            exclusive_access: false,
            interaction: true,
            poi_highlight: false,
            jumpscare: true,
            aigc: true,
            intro: true,
            outro: true,
            preview: true,
            padding: true,
            filler: true,
            music_offtopic: true
        },
        actionPreferences: { skip: true, mute: true, full: false, poi: false },
        skipBufferSec: 0.15,
        debug: false
    };

    function readLocalStorageConfig() {
        try {
            return JSON.parse(localStorage.getItem("bsb_config") || "{}") || {};
        } catch (_) {
            return {};
        }
    }

    // 旧默认节点（bsbsb.top 系）2026-12 已停服；从 localStorage 继承来的死地址要迁移掉，
    // 否则每次轮询都会先白白打一发不可达请求。
    const RETIRED_API_HOSTS = ["www.bsbsb.top", "bsbsb.top", "bsbsb.cc", "103.236.70.57"];
    function apiHostOf(base) {
        return String(base == null ? "" : base)
            .replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
            .split("/")[0]
            .split(":")[0]
            .toLowerCase();
    }
    function migrateApiBase(base) {
        const api = window.__BSB_API;
        const repaired = api && api.repairBase ? api.repairBase(base) : String(base == null ? "" : base).trim();
        if (!repaired) return DEFAULTS.apiBase;
        const host = apiHostOf(repaired);
        if (!host || RETIRED_API_HOSTS.indexOf(host) >= 0) return DEFAULTS.apiBase;
        return repaired;
    }

    function buildConfig() {
        const ls = readLocalStorageConfig();
        const cfg = Object.assign({}, DEFAULTS, HOST.config || {}, ls);
        cfg.categories = Object.assign({}, DEFAULTS.categories, (HOST.config && HOST.config.categories) || {}, ls.categories || {});
        cfg.actionPreferences = Object.assign({}, DEFAULTS.actionPreferences, (HOST.config && HOST.config.actionPreferences) || {}, ls.actionPreferences || {});
        cfg.apiBase = migrateApiBase(cfg.apiBase);
        const api = window.__BSB_API;
        cfg.apiBases = (Array.isArray(cfg.apiBases) ? cfg.apiBases : []).map(function (b) {
            const repaired = api && api.repairBase ? api.repairBase(b) : String(b == null ? "" : b).trim();
            const host = apiHostOf(repaired);
            return host && RETIRED_API_HOSTS.indexOf(host) < 0 ? repaired : "";
        }).filter(function (b) { return !!b; });
        if (ls.showBadge === undefined) cfg.showBadge = false;
        if (ls.showSkipNotice === undefined) cfg.showSkipNotice = true;
        return cfg;
    }

    let cfg = buildConfig();
    const version = HOST.version || "0.0.0";

    try {
        window.addEventListener("storage", function (e) {
            if (!e || (e.key !== "bsb_config" && e.key !== "bsb_config_t")) return;
            cfg = buildConfig();
            debug("config reloaded from storage");
            ensureLookup(true);
        });
    } catch (_) {}

    function debug() {
        if (!cfg.debug) return;
        try { console.log.apply(console, ["[bsb]"].concat([].slice.call(arguments))); } catch (_) {}
    }

    debug("content loaded", { href: location.href, version, apiBase: cfg.apiBase, injector: HOST.injector });

    // Sweep away leftovers from an older payload. Our own button (id
    // bsb-ctrl-btn) is left alone - an older build's button has the class only.
    (function blockBsbButtonInsert() {
        // An older build may have wrapped these with a stricter filter; undo it
        // first so this build's rules are the only ones in force.
        function restorePatched() {
            try {
                const o = window.__bsbOrigProto;
                if (!o) return;
                if (o.appendChild) Element.prototype.appendChild = o.appendChild;
                if (o.insertBefore) Element.prototype.insertBefore = o.insertBefore;
                if (o.append) Element.prototype.append = o.append;
                if (o.replaceWith) Element.prototype.replaceWith = o.replaceWith;
                if (o.innerHTML) Object.defineProperty(Element.prototype, "innerHTML", o.innerHTML);
                delete window.__bsbOrigProto;
            } catch (_) {}
        }
        restorePatched();
        if (window.__bsbButtonBlock === "v2") return;
        window.__bsbButtonBlock = "v2";

        function isForeignBsbBtn(node) {
            if (!node || node.nodeType !== 1) return false;
            if (node.id === "bsb-ctrl-btn") return false;
            const cls = (node.className || "").toString();
            return cls.indexOf("bsb-ctrl-btn") >= 0;
        }
        function patch(proto, name) {
            const orig = proto[name];
            if (!orig) return;
            proto[name] = function (child) {
                try {
                    if (isForeignBsbBtn(child)) {
                        try { child.remove(); } catch (_) {}
                        return child;
                    }
                } catch (_) {}
                return orig.apply(this, arguments);
            };
        }
        try {
            // remember the untouched functions so a later build can restore them
            window.__bsbOrigProto = {
                appendChild: Element.prototype.appendChild,
                insertBefore: Element.prototype.insertBefore,
                append: Element.prototype.append,
                replaceWith: Element.prototype.replaceWith,
                innerHTML: Object.getOwnPropertyDescriptor(Element.prototype, "innerHTML")
            };
            patch(Element.prototype, "appendChild");
            patch(Element.prototype, "insertBefore");
            patch(Element.prototype, "append");
            if (Element.prototype.replaceWith) {
                const origRep = Element.prototype.replaceWith;
                Element.prototype.replaceWith = function () {
                    try {
                        const args = Array.prototype.slice.call(arguments).filter(function (n) { return !isForeignBsbBtn(n); });
                        return origRep.apply(this, args);
                    } catch (_) {
                        return origRep.apply(this, arguments);
                    }
                };
            }
            // strip a foreign button from innerHTML assignments (old UI rebuilt the bar)
            const idesc = Object.getOwnPropertyDescriptor(Element.prototype, "innerHTML");
            if (idesc && idesc.set) {
                Object.defineProperty(Element.prototype, "innerHTML", {
                    configurable: true,
                    enumerable: idesc.enumerable,
                    get: function () { return idesc.get.call(this); },
                    set: function (v) {
                        if (typeof v === "string" && /bsb-ctrl-btn/i.test(v) && v.indexOf('id="bsb-ctrl-btn"') < 0) {
                            v = v
                                .replace(/<div[^>]*class=["'][^"']*bsb-ctrl-btn[^"']*["'][^>]*>[\s\S]*?<\/div>/gi, "")
                                .replace(/<[^>]*bsb-ctrl-btn[^>]*>[^<]*<\/[^>]+>/gi, "")
                                .replace(/<[^>]*bsb-ctrl-btn[^>]*\/?>/gi, "");
                        }
                        return idesc.set.call(this, v);
                    }
                });
            }
        } catch (_) {}
    })();

    function destroyResidentUi() {
        try {
            document.querySelectorAll(".bsb-ctrl-btn:not(#bsb-ctrl-btn), #bsb-status-badge").forEach(function (el) {
                try { el.remove(); } catch (_) {
                    try { el.parentNode && el.parentNode.removeChild(el); } catch (__) {}
                }
            });
        } catch (_) {}
    }
    destroyResidentUi();
    try {
        if (window.__bsbKillMo) { try { window.__bsbKillMo.disconnect(); } catch (_) {} }
        const killMo = new MutationObserver(function () { destroyResidentUi(); });
        killMo.observe(document.documentElement || document, { childList: true, subtree: true });
        window.__bsbKillMo = killMo;
    } catch (_) {}
    if (window.__bsbKillTimer) { try { clearInterval(window.__bsbKillTimer); } catch (_) {} }
    window.__bsbKillTimer = setInterval(destroyResidentUi, 200);

    try {
        document.querySelectorAll("#bsb-status-badge").forEach(function (el) {
            try { el.remove(); } catch (_) {}
        });
    } catch (_) {}

    let video = null;
    let videoKey = "";
    let segments = [];
    let skipFlags = [];
    let mutedByUs = false;
    let pollingTimer = null;
    let lastLookupAt = 0;
    let lookupInFlightKey = "";
    let badgeEl = null;
    let lastSkipCount = 0;
    let programmaticSeek = false;   // 我们自己发起的跳转，seeked 时不要清空「已跳过」标记
    function parseQuery() {
        try {
            const u = new URL(location.href);
            return {
                bvid: u.searchParams.get("bvid") || u.searchParams.get("BV") || null,
                cid: u.searchParams.get("cid") || null,
                aid: u.searchParams.get("aid") || null,
                page: u.searchParams.get("page") || "1"
            };
        } catch (_) {
            return { bvid: null, cid: null, aid: null, page: "1" };
        }
    }

    function parseBvAnywhere(url) {
        const m = String(url || location.href).match(/BV[0-9A-Za-z]+/);
        return m ? m[0] : null;
    }

    function readInitialState() {
        try {
            const s = window.__INITIAL_STATE__;
            if (s && (s.bvid || s.aid) && s.cid) {
                return { bvid: s.bvid || null, aid: s.aid || null, cid: String(s.cid) };
            }
        } catch (_) {}
        try {
            const p = window.player && window.player.getManifest && window.player.getManifest();
            if (p && p.cid && (p.bvid || p.aid)) {
                return { bvid: p.bvid || null, aid: p.aid || null, cid: String(p.cid) };
            }
        } catch (_) {}
        return null;
    }

    /** Official PC client: bilipc player.html?bvid=&cid=&aid= */
    function resolveVideoId() {
        const q = parseQuery();
        const fromState = readInitialState();
        const bvid = (fromState && fromState.bvid) || q.bvid || parseBvAnywhere();
        const cid = (fromState && fromState.cid) || q.cid || null;
        const aid = (fromState && fromState.aid) || q.aid || null;
        if (!bvid) return null;
        return {
            bvid: bvid,
            cid: cid ? String(cid) : null,
            aid: aid ? String(aid) : null,
            key: bvid + "+" + (cid || "")
        };
    }

    function findVideoElement() {
        const candidates = document.querySelectorAll("video");
        for (const v of candidates) {
            if (v.readyState > 0 || (v.duration && isFinite(v.duration) && v.duration > 0)) return v;
        }
        return candidates[0] || null;
    }

    /** 只有跳过/静音会真正执行；整段标记(full)/高光(poi)只展示，绝不自动跳或静音。 */
    function isAutoActionable(action) {
        return window.__BSB_API.isAutoActionable(action, cfg.actionPreferences || {});
    }

    function ensureBadge() {
        if (!cfg.showBadge) return null;
        // dedupe leftover badges from re-inject
        try {
            const all = document.querySelectorAll("#bsb-status-badge");
            for (let i = 1; i < all.length; i++) all[i].remove();
        } catch (_) {}
        if (badgeEl && badgeEl.isConnected) return badgeEl;
        badgeEl = document.getElementById("bsb-status-badge");
        if (badgeEl) return badgeEl;
        try {
            badgeEl = document.createElement("div");
            badgeEl.id = "bsb-status-badge";
            badgeEl.style.cssText = [
                "position:fixed",
                "right:12px",
                "bottom:70px",
                "z-index:999999",
                "padding:6px 10px",
                "border-radius:6px",
                "font:12px/1.4 system-ui,sans-serif",
                "color:#fff",
                "background:rgba(0,0,0,0.65)",
                "border:1px solid rgba(255,255,255,0.15)",
                "pointer-events:none",
                "max-width:240px"
            ].join(";");
            badgeEl.textContent = "BSB v" + version + " …";
            (document.body || document.documentElement).appendChild(badgeEl);
        } catch (_) {
            badgeEl = null;
        }
        return badgeEl;
    }

    function setBadge(text, color) {
        if (!cfg.showBadge) return;
        // floating badge removed by default; hook kept for debug configs
        try {
            let el = document.getElementById("bsb-status-badge");
            if (!el) return;
            el.textContent = text;
            if (color) el.style.background = color;
        } catch (_) {}
    }

    /** v0.18 协议查询：hash 前缀 + 多节点回退 + 结果规范化都在 __BSB_API 里完成。 */
    async function fetchSegments(bvid, cid, force) {
        const api = window.__BSB_API;
        if (!api) return [];
        const list = await api.fetchSegments({
            bvid: bvid,
            cid: cid,
            apiBase: cfg.apiBase,
            apiBases: cfg.apiBases || [],
            minVotes: cfg.minVotes || 0,
            categories: cfg.categories || {},
            actionPreferences: cfg.actionPreferences || {},
            noCache: force === true   // 用户「重新查询」/设置变更要真的回源，不能吃 5 分钟缓存
        });
        debug("fetchSegments", bvid, cid, list === null ? "all-bases-failed" : list.length);
        return list;
    }

    async function maybeReportView(seg) {
        // 旧 viewedVideoSponsorTime 上报默认关闭；新节点也不要求上报，只在用户显式开启时才发。
        if (cfg.sendViewPing !== true) return;
        if (!seg || !seg.uuid) return;
        const base = String(cfg.apiBase || "").replace(/\/+$/, "");
        try {
            fetch(base + "/api/viewedVideoSponsorTime", {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    "origin": cfg.originHeader || "electron-bsb-patcher",
                    "x-ext-version": cfg.xExtVersion || "0.5.1"
                },
                body: JSON.stringify({ UUID: seg.uuid })
            }).catch(() => {});
        } catch (_) {}
    }

    function resetSkipFlags() {
        skipFlags = segments.map(() => false);
    }

    function activeSegmentAt(t) {
        const buf = cfg.skipBufferSec || 0.15;
        for (let i = 0; i < segments.length; i++) {
            const s = segments[i];
            // 整段标记/高光只做展示：既不自动执行，也不能挡住它覆盖范围内的真实跳过片段
            if (!isAutoActionable(s.actionType)) continue;
            if (t + buf >= s.start && t < s.end) return { seg: s, index: i };
        }
        return null;
    }

    function endMuteIfNeeded(t, v) {
        if (!mutedByUs || !v) return;
        const anyMuteActive = segments.some((s) => s.actionType === "mute" && t >= s.start && t < s.end);
        if (!anyMuteActive) {
            try { v.muted = false; } catch (_) {}
            mutedByUs = false;
        }
    }

    /** The player page replaces its <video> element when it switches videos or reloads the
     *  media pipeline; a stale reference then never receives timeupdate and nothing skips. */
    function videoFromEvent(ev) {
        const t = ev && ev.target;
        return t && t.tagName === "VIDEO" ? t : null;
    }

    function ensureVideo(candidate) {
        let v = candidate && candidate.isConnected ? candidate : null;
        if (!v) v = findVideoElement();
        if (!v) {
            if (video && !video.isConnected) video = null;
            return null;
        }
        if (v !== video || !video.isConnected) attachVideo(v);
        return video;
    }

    function tick(ev) {
        if (!cfg.enabled) return;
        const v = ensureVideo(videoFromEvent(ev));
        if (!v) return;
        let t = v.currentTime;
        if (!isFinite(t)) return;

        // 用户手动拖回已跳过的片段时允许再次跳过；我们自己的跳转（programmaticSeek）不算。
        if (ev && ev.type === "seeked") {
            if (programmaticSeek) {
                programmaticSeek = false;
            } else {
                skipFlags = segments.map(() => false);
            }
        }

        const hit = activeSegmentAt(t);
        endMuteIfNeeded(t, v);
        if (!hit) return;

        const { seg, index } = hit;
        const action = seg.actionType || "skip";
        // full / poi 是展示标记：永不自动跳/静音（查询时也已保证不会进入这里）
        if (!isAutoActionable(action)) {
            skipFlags[index] = true;
            return;
        }
        if (skipFlags[index]) {
            if (action === "mute" && !v.muted) {
                try { v.muted = true; mutedByUs = true; } catch (_) {}
            }
            return;
        }

        if (action === "skip") {
            const target = Math.min(seg.end + 0.05, (v.duration || seg.end) - 0.05);
            debug("SKIP", seg.category, t.toFixed(2), "->", target.toFixed(2));
            try { programmaticSeek = true; v.currentTime = target; } catch (_) { programmaticSeek = false; }
            skipFlags[index] = true;
            lastSkipCount += 1;
            if (cfg.showSkipNotice && window.__bsbUI && window.__bsbUI.showNotice) {
                window.__bsbUI.showNotice({
                    category: seg.category,
                    actionType: action,
                    start: seg.start,
                    end: seg.end,
                    votes: seg.votes,
                    uuid: seg.uuid
                });
            }
            maybeReportView(seg);
        } else if (action === "mute") {
            debug("MUTE", seg.category, t.toFixed(2));
            try { v.muted = true; mutedByUs = true; } catch (_) {}
            skipFlags[index] = true;
            if (cfg.showSkipNotice && window.__bsbUI && window.__bsbUI.showNotice) {
                window.__bsbUI.showNotice({
                    category: seg.category,
                    actionType: action,
                    start: seg.start,
                    end: seg.end,
                    votes: seg.votes,
                    uuid: seg.uuid
                });
            }
            maybeReportView(seg);
        } else {
            skipFlags[index] = true;
        }
    }

    function attachVideo(v) {
        if (!v || !v.isConnected) return;
        if (v === video && video.isConnected) return;
        if (video && video !== v) {
            try {
                video.removeEventListener("timeupdate", tick);
                video.removeEventListener("seeked", tick);
            } catch (_) {}
        }
        video = v;
        debug("video attached", { duration: v.duration, ready: v.readyState });
        try {
            v.addEventListener("timeupdate", tick);
            v.addEventListener("seeked", tick);
        } catch (_) {}
        tick();
    }

    function ensureLookup(force) {
        const id = resolveVideoId();
        if (!id) {
            setBadge("BSB v" + version + " · 未解析到 BV", "rgba(120,0,0,0.75)");
            return;
        }
        const key = id.key;
        if (!force && key === videoKey && segments.length) return;

        // 多节点回退最坏要跑好几个 4s 超时，1s 轮询不能再叠请求；同一视频只保留一次在途查询。
        if (!force && lookupInFlightKey === key) return;

        const now = Date.now();
        if (!force && now - lastLookupAt < 1200) return;
        lastLookupAt = now;

        if (key !== videoKey) {
            videoKey = key;
            segments = [];
            resetSkipFlags();
            lastSkipCount = 0;
        }

        debug("lookup", id.bvid, id.cid);
        setBadge("BSB v" + version + " · 查询 " + id.bvid, "rgba(0,0,0,0.55)");

        const lookupKey = key;
        lookupInFlightKey = lookupKey;
        fetchSegments(id.bvid, id.cid, force).then((list) => {
            if (lookupInFlightKey === lookupKey) lookupInFlightKey = "";
            if (videoKey !== lookupKey) { debug("stale lookup dropped", lookupKey); return; }   // 已切走
            const failed = list === null;   // 所有候选节点都不可用（网络/超时/非 JSON）
            segments = list || [];
            resetSkipFlags();
            debug("segments", segments.length, segments);
            if (failed) {
                setBadge("BSB · 查询失败（数据源不可用）", "rgba(120,0,0,0.75)");
            } else if (segments.length) {
                setBadge("BSB · " + id.bvid + " · " + segments.length + " 段", "rgba(0,80,140,0.85)");
            } else {
                setBadge("BSB · " + id.bvid + " · 无片段", "rgba(70,70,70,0.8)");
            }
            if (window.__bsbUI) {
                try {
                    window.__bsbUI.renderPreviewBar(segments);
                    window.__bsbUI.refresh && window.__bsbUI.refresh();
                } catch (_) {}
            }
            if (window.__bsb) window.__bsb.__uiDirty = true;
            tick();
        }).catch((e) => {
            if (lookupInFlightKey === lookupKey) lookupInFlightKey = "";
            if (videoKey !== lookupKey) return;
            debug("lookup fail", e);
            setBadge("BSB · 查询失败", "rgba(120,0,0,0.75)");
        });
    }

    function startPolling() {
        if (pollingTimer) return;
        pollingTimer = setInterval(function () {
            // 播放器换视频/重建 media 管道时会替换 <video>，这里每轮都校验并重挂，
            // 否则旧的 detached 引用收不到 timeupdate，跳过就再也不触发。
            ensureVideo();
            ensureLookup(false);
        }, 1000);
    }

    let lastHref = location.href;
    function onMaybeNavigate() {
        if (location.href !== lastHref) {
            lastHref = location.href;
            videoKey = "";
            segments = [];
            skipFlags = [];
            lastSkipCount = 0;
            debug("navigate", lastHref);
        }
        ensureLookup(true);
        ensureVideo();
    }

    try {
        window.addEventListener("hashchange", onMaybeNavigate);
        window.addEventListener("popstate", onMaybeNavigate);
        const wrap = function (type) {
            const orig = history[type];
            return function () {
                const r = orig.apply(this, arguments);
                setTimeout(onMaybeNavigate, 0);
                return r;
            };
        };
        history.pushState = wrap("pushState");
        history.replaceState = wrap("replaceState");
    } catch (_) {}

    try {
        const mo = new MutationObserver(function () {
            if (!video || !video.isConnected) ensureVideo();
        });
        mo.observe(document.documentElement || document, { childList: true, subtree: true });
        window.__bsbWatchMo = mo;
    } catch (_) {}

    // media 事件不冒泡，但 capture 阶段依然会经过 document：用它兜住「换 <video>」的瞬间，
    // 不依赖 1 秒轮询也能在第一个 timeupdate 就重新挂上监听并立刻执行跳过。
    try {
        const MEDIA_EVENTS = ["timeupdate", "seeked", "playing", "loadedmetadata", "durationchange"];
        const onMediaEvent = function (ev) {
            const t = ev && ev.target;
            if (!t || t.tagName !== "VIDEO" || !t.isConnected) return;
            if (t !== video || !video.isConnected) attachVideo(t);
            if (t === video) tick(ev);
        };
        MEDIA_EVENTS.forEach(function (type) { document.addEventListener(type, onMediaEvent, true); });
        window.__bsbMediaUnbind = function () {
            MEDIA_EVENTS.forEach(function (type) { try { document.removeEventListener(type, onMediaEvent, true); } catch (_) {} });
        };
    } catch (_) {}

    onMaybeNavigate();
    startPolling();

    window.__bsb = {
        get config() { return cfg; },
        get segments() { return segments; },
        get video() { return video; },
        get videoId() { return resolveVideoId(); },
        refresh: function (force) { ensureLookup(force !== false); },
        /** release timers/observers so a newer build can take over this page */
        stop: function () {
            try { if (pollingTimer) clearInterval(pollingTimer); } catch (_) {}
            pollingTimer = null;
            try { if (window.__bsbKillTimer) clearInterval(window.__bsbKillTimer); } catch (_) {}
            try { window.__bsbKillTimer = null; } catch (_) {}
            try { window.__bsbKillMo && window.__bsbKillMo.disconnect(); } catch (_) {}
            try { window.__bsbWatchMo && window.__bsbWatchMo.disconnect(); } catch (_) {}
            try { if (window.__bsbMediaUnbind) window.__bsbMediaUnbind(); } catch (_) {}
            try { window.__bsbMediaUnbind = null; } catch (_) {}
            try { if (video) { video.removeEventListener("timeupdate", tick); video.removeEventListener("seeked", tick); } } catch (_) {}
            try { window.__BSB_CONTENT_LOADED__ = false; } catch (_) {}
            debug("stopped (superseded)");
        },
        version: version,
        __uiDirty: false
    };

    debug("ready", version, "id", resolveVideoId());
    // UI layer may load after content
    setTimeout(function () {
        if (window.__bsbUI) {
            try {
                window.__bsbUI.renderPreviewBar(segments);
                window.__bsbUI.refresh && window.__bsbUI.refresh();
            } catch (_) {}
        }
    }, 300);
})();
