// ==UserScript==
// @name         Torn OC 2.0 Daily Payout
// @namespace    http://tampermonkey.net/
// @version      0.2.1
// @description  Estimates min/max/avg/daily payout per slot for OC 2.0 crimes, with a 24h API price cache. Optionally weights success by who's already in the crime.
// @author       rem4rk
// @author       PedroXimenez
// @license      MIT
// @match        https://*.torn.com/factions.php*
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_xmlhttpRequest
// @grant        GM_registerMenuCommand
// @connect      api.torn.com
// @connect      tornprobability.com
// ==/UserScript==

(function () {
    'use strict';

    // --- Configuration & data ---
    const CACHE_DURATION = 24 * 60 * 60 * 1000;

    // =====================================================================
    // TUNING — assumptions and placeholders we aren't fully sure of.
    // Adjust here (and resave) when better data shows up. The user-facing
    // "success baseline" lives in settings (default 80%) so it can be
    // changed at runtime without editing this file.
    //
    // Anything else we're unsure of should be added here too, so unknowns
    // are easy to find in one place.
    // =====================================================================
    const ASSUMPTIONS = {
        // When an antecedent in a chain crime succeeds, what fraction of
        // the time does it actually spawn the next scenario? Assuming 50%
        chainSpawnProbability: 0.5,

        // For "additional possibility of" drop groups (currently just the
        // Window of Opportunity secondary), what fraction of completions
        // grant a drop from that group at all? Items inside the group are
        // assumed uniformly distributed.
        secondaryDropProbability: 0.5,

        // Cesium-137 isn't returning a market price from the API
        cesium137FallbackValue: 500_000_000,
    };

    // Default percent assumed for a single OC succeeding. Overridable from
    // the settings panel — this is just the starting value when no user
    // setting exists yet.
    const DEFAULT_SUCCESS_BASELINE_PCT = 80;

    // Weighted success: the success chance assumed for whoever fills an
    // open role (e.g. the faction's minimum to join).
    const DEFAULT_ASSUMED_JOIN_PCT = 70;

    // Role weights from tornprobability.com, the endpoint JohnNash's "Torn OC
    // Weights Under Roles" reads: { "StageFright": { "Sniper": 46.3, ... } },
    // summing to ~100 per crime.
    const ROLE_WEIGHTS_URL = 'https://tornprobability.com:3000/api/GetRoleWeights';
    const ROLE_WEIGHTS_KEY = 'ocRoleWeights';
    // Fitted from crowdsourced outcomes, so they move slowly: refetch weekly.
    const ROLE_WEIGHTS_CACHE_MS = 7 * 24 * 60 * 60 * 1000;
    // Pause after a failed fetch so a dead server isn't hit on every DOM change.
    const FETCH_RETRY_MS = 10 * 60 * 1000;

    // `slots` is the participant count from (and matches `days` since
    // each member has a 24h planning window and slots plan sequentially).
    //
    // Chain crimes: an antecedent has `chainsTo` and no payout of its own —
    // when it succeeds it spawns the next scenario, and that follow-on's
    // payout is split equally across every participant in every crime in the
    // chain. So a No Reserve participant and a Bidding War participant get
    // the same per-head share of Bidding War's cash.
    //
    // Cash payouts (`payout` range + `payoutAvg`) come from crowdsourced
    // outcome data collected by "Torn OC Scenario Tracker" by Allenone
    // [2033011] — https://www.torn.com/forums.php#/p=threads&f=67&t=16458267&b=0&a=0
    // — as charted on tornprobability.com (Nov 2026 snapshot): min/max over
    // every recorded *successful* outcome, and `payoutAvg` weighted by how
    // often each outcome was seen. Failure outcomes are barely recorded
    // there, so success odds come from settings (baseline or role-weighted).
    // Where `payoutAvg` is absent the midpoint of the range is used. The
    // Torncity wiki remains the source for lengths, slots and item drops.
    //
    // Items are valued at market price by default — the game pays out the
    // market value of items as cash when a faction picks the cash-equivalent
    // option. Counter Offer is the documented exception (uses sell value),
    // signalled with `valuation: 'sell'`.
    //
    // For probabilistic drops (e.g. "1× A or 1× B or 1× C") each option has
    // a `weight` so its expected contribution is `qty × price × weight`.
    // Weights default to 1 for always-drops.
    const OC_DATA = {
        'First Aid and Abet':       { days: 3, slots: 3, items: [
            { id: 66,  name: 'Morphine',                qty: [4, 26] },
            { id: 365, name: 'Box of Medical Supplies', qty: [1, 2] },
            // OR-branch: 50% gets Small First Aid Kits, 50% gets First Aid Kits.
            { id: 68,  name: 'Small First Aid Kit',     qty: [2, 2], weight: 0.5 },
            { id: 67,  name: 'First Aid Kit',           qty: [3, 4], weight: 0.5 },
        ] },
        'Mob Mentality':            { days: 4, slots: 4, payout: [512_000, 1_440_000], payoutAvg: 1_077_408 },
        'Pet Project':              { days: 3, slots: 3, payout: [406_000, 810_000], payoutAvg: 665_598 },
        // tornprobability chart still marked in-progress for this one.
        'Thou Shalt Not Steal':     { days: 3, slots: 3, payout: [687_000, 1_358_000], payoutAvg: 1_208_132 },
        'Disorderly Conduct':       { days: 4, slots: 4, payout: [968_000, 1_988_000], payoutAvg: 1_643_880 },
        'Cash Me If You Can':       { days: 3, slots: 3, payout: [811_000, 1_616_000], payoutAvg: 1_436_838 },
        'Best of the Lot':          { days: 4, slots: 4, items: [
            // Single-item drop, 1/3 each.
            { id: 523, name: 'Mercia SLR', qty: [1, 1], weight: 1 / 3 },
            { id: 518, name: 'Echo R8',    qty: [1, 1], weight: 1 / 3 },
            { id: 520, name: 'Lolo 458',   qty: [1, 1], weight: 1 / 3 },
        ] },
        'Smoke and Wing Mirrors':   { days: 4, slots: 4, items: [
            // Single-item drop, 1/3 each.
            { id: 522, name: 'Veloria LFA',        qty: [1, 1], weight: 1 / 3 },
            { id: 517, name: 'Weston Marlin 177',  qty: [1, 1], weight: 1 / 3 },
            { id: 521, name: 'Lambrini Torobravo', qty: [1, 1], weight: 1 / 3 },
        ] },
        'Market Forces':            { days: 5, slots: 5, payout: [4_385_000, 8_748_000], payoutAvg: 7_502_553 },
        'Gaslight the Way':         { days: 6, slots: 6, items: [
            // Wiki lists 5 possible items with no quantity — assume 1 of one,
            // uniformly distributed.
            { id: 984, name: 'Bottle of Moonshine', qty: [1, 1], weight: 1 / 5 },
            { id: 987, name: 'Can of Crocozade',    qty: [1, 1], weight: 1 / 5 },
            { id: 986, name: 'Can of Damp Valley',  qty: [1, 1], weight: 1 / 5 },
            { id: 985, name: 'Can of Goose Juice',  qty: [1, 1], weight: 1 / 5 },
            { id: 151, name: 'Pixie Sticks',        qty: [1, 1], weight: 1 / 5 },
        ] },
        'Snow Blind':               { days: 4, slots: 4, payout: [5_492_000, 10_640_000], payoutAvg: 9_745_626 },
        'Plucking the Lotus Petal': { days: 4, slots: 4, payout: [4_675_000, 9_294_000], payoutAvg: 8_265_514 },
        'Stage Fright':             { days: 6, slots: 6, items: [
            { id: 206, name: 'Xanax', qty: [10, 30] },
        ] },
        'Guardian Angels':          { days: 3, slots: 3, payout: [4_501_000, 9_000_000], payoutAvg: 7_401_061 },
        // Honey Trap / Leave No Trace swapped tiers in Jan 2026 (patch #418);
        // the wiki's cash figures for the two are still pre-swap.
        'Honey Trap':               { days: 3, slots: 3, payout: [6_751_000, 13_500_000], payoutAvg: 10_975_206 },
        // Wiki doesn't enumerate Counter Offer items but says the reward
        // uses sell value (not market). Without an item list we keep a
        // coarse cash placeholder; Wiki estimates the total at ≥$24M.
        'Counter Offer':            { days: 5, slots: 5, payout: [24000000, 40000000] }, // TODO: items not enumerated; cash placeholder
        'No Reserve':               { days: 3, slots: 3, chainsTo: 'Bidding War' },
        'Bidding War':              { days: 6, slots: 6, payout: [70_840_000, 133_999_000], payoutAvg: 108_250_084 },
        'Leave No Trace':           { days: 3, slots: 3, payout: [13_501_000, 26_999_000], payoutAvg: 22_772_185 },
        // tornprobability chart still marked in-progress for this one.
        'Dish It Out':              { days: 5, slots: 5, payout: [24_751_000, 49_498_000], payoutAvg: 40_610_657 },
        'Sneaky Git Grab':          { days: 4, slots: 4, payout: [19_753_000, 39_499_000], payoutAvg: 33_728_763 },
        'Blast from the Past':      { days: 6, slots: 6, payout: [95_868_000, 215_676_000], payoutAvg: 152_696_631 },
        'Window of Opportunity':    { days: 5, slots: 5, items: (() => {
            // Primary: 1× Painting OR 1× Cutlass, 50/50.
            // Secondary group: Wiki says "additional possibility of" one of
            // five — drop probability is unknown so it's gated on
            // ASSUMPTIONS.secondaryDropProbability and uniformly distributed
            // across the five candidates.
            const sec = ASSUMPTIONS.secondaryDropProbability / 5;
            return [
                { id: 1508, name: 'Priceless Painting',         qty: [1, 1], weight: 0.5 },
                { id: 615,  name: 'Naval Cutlass',              qty: [1, 1], weight: 0.5 },
                { id: 454,  name: 'Vairocana Buddha Sculpture', qty: [8, 8], weight: sec },
                { id: 458,  name: 'Shabti Sculpture',           qty: [2, 2], weight: sec },
                { id: 456,  name: 'Companion Script : Ubay',    qty: [2, 2], weight: sec },
                { id: 453,  name: 'Ganesha Sculpture',          qty: [1, 1], weight: sec },
                { id: 538,  name: 'Medieval Helmet',            qty: [4, 4], weight: sec },
            ];
        })() },
        'Cleared for Takeoff':      { days: 6, slots: 6, payout: [105_387_000, 209_999_000], payoutAvg: 175_260_757 },
        'Break the Bank':           { days: 6, slots: 6, payout: [195_103_000, 395_996_000], payoutAvg: 309_535_110 },
        'Ship Happens':             { days: 5, slots: 5, items: [
            // Single-item drop, assumed 1/3 each. Vendor-only (market price
            // 0), so these value at their Jewelry Store sell price.
            { id: 1554, name: 'Ruby Brooch',           qty: [1, 1], weight: 1 / 3 },
            { id: 1556, name: 'Emerald Plastron',      qty: [1, 1], weight: 1 / 3 },
            { id: 1555, name: 'Alexandrite Manchette', qty: [1, 1], weight: 1 / 3 },
        ] },
        'Clinical Precision':       { days: 4, slots: 4, payout: [61_317_000, 122_600_000], payoutAvg: 102_566_000 },
        'Stacking the Deck':        { days: 4, slots: 4, chainsTo: 'Ace in the Hole' },
        'Ace in the Hole':          { days: 5, slots: 5, payout: [280_005_000, 579_998_000], payoutAvg: 464_950_945 },
        'Manifest Cruelty':         { days: 4, slots: 4, chainsTo: 'Gone Fission' },
        'Gone Fission':             { days: 5, slots: 5, chainsTo: 'Crane Reaction' },
        'Crane Reaction':           { days: 6, slots: 6, items: [
            // Cesium-137 has no market price (as of 2026-11 the API gives a
            // $500M sell price, which is used); ASSUMPTIONS.cesium137FallbackValue
            // only applies if the API ever stops returning one.
            { id: 336, name: 'Cesium-137', qty: [1, 3], priceFallback: ASSUMPTIONS.cesium137FallbackValue },
        ] },
        'Lock Stock':               { days: 5, slots: 5, chainsTo: 'Hostile Takeover' },
        'Hostile Takeover':         { days: 6, slots: 6, payout: [481_775_000, 874_913_000], payoutAvg: 703_251_123 },
    };

    // Lookup from a normalized title to the canonical OC_DATA key, used by
    // resolveChain so callers can pass a DOM title in any whitespace/case.
    const OC_NAMES_BY_NORM = Object.fromEntries(
        Object.keys(OC_DATA).map(k => [normalizeTitle(k), k]),
    );

    // Walk the chainsTo links forward to the terminal, and Object.entries
    // backwards to find any antecedents, returning the full chain (root → ...
    // → terminal). Standalone crimes return [name].
    function resolveChain(name) {
        const canonical = OC_NAMES_BY_NORM[normalizeTitle(name)];
        if (!canonical) return [name];

        const forward = [canonical];
        let cur = OC_DATA[canonical];
        while (cur && cur.chainsTo) {
            const childCanon = OC_NAMES_BY_NORM[normalizeTitle(cur.chainsTo)];
            if (!childCanon || forward.includes(childCanon)) break; // cycle guard
            forward.push(childCanon);
            cur = OC_DATA[childCanon];
        }

        const backward = [];
        let target = canonical;
        while (true) {
            const parent = Object.entries(OC_DATA).find(([, v]) =>
                v.chainsTo && OC_NAMES_BY_NORM[normalizeTitle(v.chainsTo)] === target,
            );
            if (!parent || backward.includes(parent[0])) break;
            backward.unshift(parent[0]);
            target = parent[0];
        }
        return [...backward, ...forward];
    }

    // Whitespace/badge wrappers around the rendered title can break exact-key
    // lookups, so resolve via a normalized map instead. Also strip diacritics
    // because Torn occasionally renders accents (e.g. "Guardian Ángels") that
    // don't appear in our static OC_DATA keys.
    function normalizeTitle(s) {
        return (s || '')
            .normalize('NFD')
            .replace(/[̀-ͯ]/g, '')
            .replace(/\s+/g, ' ')
            .trim()
            .toLowerCase();
    }
    const OC_DATA_BY_TITLE = Object.fromEntries(
        Object.entries(OC_DATA).map(([k, v]) => [normalizeTitle(k), v]),
    );

    // --- Settings ---
    const SETTINGS_KEY = 'ocSettings';
    const DEFAULT_SETTINGS = {
        apiKey: '',
        factionPayout: 90,
        successBaseline: DEFAULT_SUCCESS_BASELINE_PCT,
        assumedJoinPct: DEFAULT_ASSUMED_JOIN_PCT,
        marketCache: {},
        lastMarketSync: 0,
        // Off by default: many people already run a weights script, and two
        // weight boxes per role is noise.
        showRoleWeights: false,
        // Weight this crime's success by the members already in it. Falls
        // back to the flat baseline whenever weights are unavailable.
        weightedSuccess: true,
    };

    function normalizeSettings(raw) {
        const s = raw && typeof raw === 'object' ? raw : {};
        const payout = Number(s.factionPayout);
        const baseline = Number(s.successBaseline);
        const assumedJoin = Number(s.assumedJoinPct);
        const sync = Number(s.lastMarketSync);
        // Cache values used to be raw numbers (market price only). They're
        // now {market, sell} objects — wipe entries that don't match the new
        // shape so we resync. Validate every entry rather than just the
        // first, in case storage is mixed-format from a partial migration.
        let marketCache = s.marketCache && typeof s.marketCache === 'object' ? s.marketCache : {};
        const hasInvalid = Object.values(marketCache).some(
            v => v == null || typeof v !== 'object' || Array.isArray(v),
        );
        if (hasInvalid) marketCache = {};
        return {
            apiKey: typeof s.apiKey === 'string' ? s.apiKey : DEFAULT_SETTINGS.apiKey,
            factionPayout: Number.isFinite(payout) ? payout : DEFAULT_SETTINGS.factionPayout,
            successBaseline: Number.isFinite(baseline) && baseline >= 0 && baseline <= 100
                ? baseline
                : DEFAULT_SUCCESS_BASELINE_PCT,
            assumedJoinPct: Number.isFinite(assumedJoin) && assumedJoin >= 0 && assumedJoin <= 100
                ? assumedJoin
                : DEFAULT_ASSUMED_JOIN_PCT,
            marketCache,
            lastMarketSync: marketCache === s.marketCache && Number.isFinite(sync) ? sync : 0,
            showRoleWeights: typeof s.showRoleWeights === 'boolean' ? s.showRoleWeights : DEFAULT_SETTINGS.showRoleWeights,
            weightedSuccess: typeof s.weightedSuccess === 'boolean' ? s.weightedSuccess : DEFAULT_SETTINGS.weightedSuccess,
        };
    }

    let settings = normalizeSettings(GM_getValue(SETTINGS_KEY, DEFAULT_SETTINGS));

    function saveSettings(patch) {
        settings = normalizeSettings({ ...settings, ...patch });
        GM_setValue(SETTINGS_KEY, settings);
    }

    // --- CSS module class detection ---
    // Generic prefixes like "wrapper" / "panel" can collide with unrelated
    // React components. We (a) check hashed (CSS-module) selectors first,
    // (b) anchor matches on real class-token boundaries (otherwise a class
    // like `crimeWrapper___xxx` would falsely match prefix `wrapper`), and
    // (c) skip a global cache so a wrong first match can't poison the
    // session.
    function findClass(prefix) {
        // [class*=...] matches substrings, so we still verify each candidate
        // by splitting className into actual tokens.
        const candidates = document.querySelectorAll(`[class*="${prefix}___"]`);
        for (const el of candidates) {
            const cn = typeof el.className === 'string'
                ? el.className
                : (el.className?.baseVal || '');
            const hit = cn.split(/\s+/).find(t => t.startsWith(`${prefix}___`));
            if (hit) return hit;
        }

        for (const sheet of document.styleSheets) {
            try {
                for (const rule of sheet.cssRules || []) {
                    if (rule.selectorText) {
                        // Require a `.` before the prefix so we don't match
                        // mid-token (e.g. `.crimeWrapper___xxx`).
                        const m = rule.selectorText.match(new RegExp(`\\.(${prefix}___\\w+)`));
                        if (m) return m[1];
                    }
                }
            } catch (e) {
                // Cross-origin stylesheets throw on access
            }
        }

        if (document.querySelector(`.${prefix}`)) return prefix;

        return null;
    }

    // --- Theme ---
    // Torn marks dark mode with `d-mode` on the body; the absence of that
    // class means the user is on light mode. We pick a palette accordingly
    // so our overlay blends in either way.
    const THEMES = {
        dark: {
            bg: '#000',
            border: '#37bcd6',
            textPrimary: '#fff',
            textHint: '#ccc',
            textMuted: '#888',
            accentGreen: '#00ff00',
            accentAmber: '#ffb300',
            accentCyan: '#37bcd6',
            accentBlue: '#4d9fff',
            divider: '#333',
            shadow: '1px 1px 0px #000, -1px -1px 0px #000',
            buttonBg: '#222',
            buttonBorder: '#444',
            noticeBg: '#1a1208',
            noticeBorder: '#5a3a00',
        },
        light: {
            bg: '#f5f5f5',
            border: '#2a8aa8',
            textPrimary: '#111',
            textHint: '#333',
            textMuted: '#666',
            accentGreen: '#0a7000',
            accentAmber: '#aa6000',
            accentCyan: '#2a8aa8',
            accentBlue: '#1a5fb4',
            divider: '#ccc',
            shadow: 'none',
            buttonBg: '#e8e8e8',
            buttonBorder: '#bbb',
            noticeBg: '#fff5e5',
            noticeBorder: '#cca366',
        },
    };
    // Detect Torn's current theme from the actual rendered body background
    // rather than guessing from class names (Torn's `d-mode` body class
    // doesn't reliably switch off in light mode). Anything darker than
    // mid-grey is treated as dark.
    function isDarkMode() {
        if (!document.body) return true;
        const bg = getComputedStyle(document.body).backgroundColor;
        const m = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
        if (!m) return true;
        const luminance = +m[1] * 0.299 + +m[2] * 0.587 + +m[3] * 0.114;
        return luminance < 128;
    }
    function currentTheme() {
        return isDarkMode() ? THEMES.dark : THEMES.light;
    }

    const escapeHtml = (str) => String(str).replace(/[&<>"']/g, c => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    })[c]);

    // --- Style helper ---
    const fText = (color, size = '12px', bold = 'bold') => `
        color: ${color} !important;
        font-size: ${size} !important;
        font-weight: ${bold} !important;
        text-shadow: ${currentTheme().shadow} !important;
        background: transparent !important;
        font-family: 'Courier New', monospace !important;
    `;

    // --- API & caching ---
    let syncInFlight = false;
    let pendingForceSync = false;
    let lastMarketAttempt = 0;

    // Persisted across re-renders so the user's collapse state survives
    // settings changes that re-inject the panel. Defaults closed; the
    // no-API-key state forces it open in injectControlPanel anyway.
    let panelExpanded = false;

    function formatRelativeTime(ts) {
        if (!ts || typeof ts !== 'number') return 'never';
        const ms = Date.now() - ts;
        if (ms < 60_000) return 'just now';
        if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m ago`;
        if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)}h ago`;
        return `${Math.floor(ms / 86_400_000)}d ago`;
    }

    function maskApiKey(key) {
        if (!key) return 'none';
        return key.length <= 3 ? key : `…${key.slice(-3)}`;
    }

    // Brief amber background flash to confirm a setting save in place. Used
    // when we want to show "saved" without re-rendering the panel.
    function flashSaved(el) {
        if (!el) return;
        const prev = { bg: el.style.backgroundColor, transition: el.style.transition, padding: el.style.padding, radius: el.style.borderRadius };
        el.style.transition = 'background-color 0.18s ease';
        el.style.backgroundColor = 'rgba(255, 179, 0, 0.55)';
        el.style.padding = '0 4px';
        el.style.borderRadius = '2px';
        setTimeout(() => {
            el.style.backgroundColor = prev.bg;
            setTimeout(() => {
                el.style.transition = prev.transition;
                el.style.padding = prev.padding;
                el.style.borderRadius = prev.radius;
            }, 220);
        }, 450);
    }

    function syncMarketPrices(force = false) {
        if (!settings.apiKey) {
            console.log('[OC] No API key — skipping sync.');
            return;
        }
        if (syncInFlight) {
            // The in-flight call captured the previous apiKey in its URL, so
            // a force-sync after a key change must run once it finishes.
            if (force) {
                pendingForceSync = true;
                console.log('[OC] Sync in flight — queued force-sync.');
            } else {
                console.log('[OC] Sync already in flight — skipping.');
            }
            return;
        }

        const fresh = Date.now() - settings.lastMarketSync < CACHE_DURATION
            && Object.keys(settings.marketCache).length > 0;
        if (!force && fresh) {
            console.log('[OC] Market cache fresh (<24h).');
            return;
        }
        if (!force && Date.now() - lastMarketAttempt < FETCH_RETRY_MS) return;
        lastMarketAttempt = Date.now();

        console.log('[OC] Syncing market prices via Torn API...');
        syncInFlight = true;

        const finishAndDrainQueue = () => {
            syncInFlight = false;
            if (pendingForceSync) {
                pendingForceSync = false;
                syncMarketPrices(true);
            }
        };

        GM_xmlhttpRequest({
            method: 'GET',
            url: `https://api.torn.com/v2/torn/items?key=${encodeURIComponent(settings.apiKey)}`,
            onload: (res) => {
                try {
                    const data = JSON.parse(res.responseText);
                    if (data.error) {
                        console.log('[OC] API error:', data.error);
                    } else if (Array.isArray(data.items)) {
                        const next = {};
                        data.items.forEach(i => {
                            const v = i?.value;
                            if (!v) return;
                            // Treat 0/null as "no price" — some items have a
                            // market_price of 0 because they're vendor-only,
                            // so we want to fall back to sell rather than
                            // value those at $0.
                            const m = v.market_price;
                            const s = v.sell_price;
                            const market = typeof m === 'number' && m > 0 ? m : null;
                            const sell = typeof s === 'number' && s > 0 ? s : null;
                            if (market != null || sell != null) {
                                next[i.id] = { market, sell };
                            }
                        });
                        saveSettings({
                            marketCache: next,
                            lastMarketSync: Date.now(),
                        });
                        const lastSyncEl = document.getElementById('oc-last-sync');
                        if (lastSyncEl) {
                            lastSyncEl.textContent = formatRelativeTime(settings.lastMarketSync);
                            flashSaved(lastSyncEl);
                        }
                        console.log(`[OC] Synced ${Object.keys(next).length} items, redrawing.`);
                        redrawStats();
                    } else {
                        console.log('[OC] Unexpected response shape; cache unchanged.');
                    }
                } catch (e) {
                    console.log('[OC] Parse error:', e);
                }
                finishAndDrainQueue();
            },
            onerror: (err) => {
                console.log('[OC] HTTP error:', err);
                finishAndDrainQueue();
            },
        });
    }

    // --- Role weights (tornprobability.com) ---
    // Lookup key for both crime and role names: the API writes
    // "GuardianÁngels" / "Muscle1" where the page shows "Guardian Angels" /
    // "Muscle #1", so strip accents, case and anything non-alphanumeric.
    function weightKey(s) {
        return (s || '')
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .toLowerCase()
            .replace(/[^a-z0-9]/g, '');
    }

    // Re-key the API payload; the fit has a few tiny negatives, clamp to 0.
    function parseRoleWeights(raw) {
        const out = {};
        for (const [crime, roles] of Object.entries(raw)) {
            out[weightKey(crime)] = Object.fromEntries(Object.entries(roles)
                .filter(([, w]) => typeof w === 'number')
                .map(([role, w]) => [weightKey(role), Math.max(0, w)]));
        }
        return out;
    }

    let roleWeights = GM_getValue(ROLE_WEIGHTS_KEY, { data: null, fetchedAt: 0 });
    let roleWeightsInFlight = false;
    const roleWeightsStatus = () => roleWeights.data ? `loaded ${formatRelativeTime(roleWeights.fetchedAt)}` : 'not loaded';
    let roleWeightsLastAttempt = 0;

    // `force` skips the weekly cache and the retry pause.
    function syncRoleWeights(force = false) {
        if (roleWeightsInFlight) return;
        const now = Date.now();
        if (!force) {
            if (!(settings.showRoleWeights || settings.weightedSuccess)) return;
            if (roleWeights.data && now - roleWeights.fetchedAt < ROLE_WEIGHTS_CACHE_MS) return;
            if (now - roleWeightsLastAttempt < FETCH_RETRY_MS) return;
        }
        roleWeightsInFlight = true;
        roleWeightsLastAttempt = now;
        const fail = (why) => {
            roleWeightsInFlight = false;
            console.log('[OC] Role weights fetch failed:', why);
        };
        GM_xmlhttpRequest({
            method: 'GET',
            url: ROLE_WEIGHTS_URL,
            timeout: 15_000,
            onload: (res) => {
                let data;
                try {
                    data = parseRoleWeights(JSON.parse(res.responseText));
                } catch (e) {
                    return fail(`HTTP ${res.status}, ${e}`);
                }
                if (res.status !== 200 || !Object.values(data).some(t => Object.keys(t).length)) {
                    return fail(`HTTP ${res.status}, no usable weights`);
                }
                roleWeightsInFlight = false;
                roleWeights = { data, fetchedAt: Date.now() };
                GM_setValue(ROLE_WEIGHTS_KEY, roleWeights);
                const statusEl = document.getElementById('oc-weights-status');
                if (statusEl) {
                    statusEl.textContent = roleWeightsStatus();
                    flashSaved(statusEl);
                }
                redrawStats();
            },
            onerror: () => fail('request failed'),
            ontimeout: () => fail('timed out'),
        });
    }

    // Weight for one role of one crime, or null if unknown. A page role
    // "Muscle #1" is tried as "muscle1" and then as plain "muscle", since the
    // API only numbers roles that appear more than once.
    function lookupRoleWeight(crimeTitle, roleTitle) {
        const table = roleWeights.data?.[weightKey(crimeTitle)];
        if (!table) return null;
        const key = weightKey(roleTitle);
        if (key in table) return table[key];
        const base = key.replace(/\d+$/, '');
        return base !== key && base in table ? table[base] : null;
    }

    // Your player id, from the page's hidden #torn-user JSON.
    function myPlayerId() {
        try {
            return String(JSON.parse(document.getElementById('torn-user')?.value || '{}').id || '');
        } catch (e) {
            return '';
        }
    }

    // Each role slot on a card: title, the success chance in its header,
    // whether a member holds it (profile link, not waitingJoin), and whether
    // that member is you. Open slots show *your* chance, filled ones the
    // member's.
    function readSlots(crime, slotHeaderClass, successClass) {
        const me = myPlayerId();
        return Array.from(crime.querySelectorAll(`.${slotHeaderClass}`)).map(header => {
            const el = header.parentElement;
            const chance = parseFloat(header.querySelector(`.${successClass}`)?.textContent);
            const waiting = Array.from(el.classList).some(c => c.startsWith('waitingJoin___'));
            const member = el.querySelector('a[href*="profiles.php?XID="]')?.getAttribute('href').match(/XID=(\d+)/)?.[1];
            const filled = !waiting && !!member;
            return {
                el,
                role: header.querySelector('[class*="title___"]')?.textContent.trim() || '',
                chance: Number.isFinite(chance) ? chance : null,
                filled,
                mine: filled && !!me && member === me,
            };
        });
    }

    // Σ(weight × chance) / Σweight: filled roles use the member's chance,
    // open ones `openPct`. Returns { rate, parts }, or { rate: null, reason }
    // and the caller falls back to the flat baseline.
    function estimateWeightedSuccess(title, config, slots, openPct) {
        if (!roleWeights.data) return { rate: null, reason: 'role weights not loaded' };
        if (slots.length !== config.slots) return { rate: null, reason: `found ${slots.length} of ${config.slots} roles on the card` };
        let sumW = 0;
        let sumWC = 0;
        const parts = [];
        for (const s of slots) {
            const w = lookupRoleWeight(title, s.role);
            if (w == null) return { rate: null, reason: `no weight for ${s.role}` };
            if (s.filled && s.chance == null) return { rate: null, reason: `no success chance shown for ${s.role}` };
            const c = s.filled ? s.chance : openPct;
            sumW += w;
            sumWC += w * c;
            parts.push({ role: s.role, weight: w, chance: c, filled: s.filled });
        }
        if (sumW <= 0) return { rate: null, reason: 'role weights are all 0' };
        return { rate: sumWC / sumW / 100, parts };
    }

    // Small "34.0%" role-weight label under each role. Skipped on any slot that
    // already has the Torn OC Weights Under Roles script's own box.
    function drawRoleWeights(title, slots) {
        const t = currentTheme();
        // Rounded as shown, so roles that display the same value tie. ▲ / ▼
        // mark the crime's highest / lowest role: grey if someone already
        // holds it, blue if you can take it. When the top (or bottom) role is
        // taken, the highest (or lowest) role you can take gets a blue mark
        // too. Open roles where your chance is under the joiner % (your
        // faction's minimum) are greyed and unmarked. Your own role counts as
        // one you can take, so ▲ shows whether a better one was open.
        const shown = slots.map(s => {
            const w = lookupRoleWeight(title, s.role);
            return w == null ? null : Number(w.toFixed(1));
        });
        const known = shown.filter(w => w != null);
        const minPct = settings.assumedJoinPct;
        const takeable = slots.map(s => s.mine || (!s.filled && !(s.chance != null && s.chance < minPct)));
        const open = shown.filter((w, i) => w != null && takeable[i]);
        const [hi, lo] = [Math.max(...known), Math.min(...known)];
        const [openHi, openLo] = [Math.max(...open), Math.min(...open)];
        const spread = known.length > 1 && hi !== lo;
        const openSpread = open.length > 1 && openHi !== openLo;
        slots.forEach((s, i) => {
            const existing = s.el.querySelector(':scope > .oc-eff-weight');
            const w = settings.showRoleWeights && !s.el.querySelector('.oc-weight-box') ? shown[i] : null;
            if (w == null) {
                existing?.remove();
                return;
            }
            const isOpenPick = openSpread && takeable[i];
            let mark = '';
            const takenByOther = s.filled && !s.mine;
            if (takenByOther || takeable[i]) {
                if (spread && (w === hi || (isOpenPick && w === openHi))) mark = '▲';
                else if (spread && (w === lo || (isOpenPick && w === openLo))) mark = '▼';
            }
            const markColor = takenByOther ? t.textMuted : t.accentBlue;
            const textColor = takeable[i] ? t.accentCyan : t.textMuted;
            // Only touch the DOM when something visible changes, so our own
            // mutation doesn't keep re-triggering the observer.
            const key = `${w}|${mark}|${mark && markColor}|${textColor}`;
            if (existing?.dataset.k === key) return;
            const label = existing || document.createElement('div');
            label.className = 'oc-eff-weight';
            label.dataset.k = key;
            label.title = 'Role weight: how much this role counts towards success. Grey ▲ / ▼: highest / lowest role on this crime, already taken. Blue ▲ / ▼: highest / lowest you can take. Grey weight: taken, or your chance is under your joiner %.';
            label.setAttribute('style', `${fText(textColor, '10px', 'normal')} text-align:center; padding:2px 0; border-top:1px solid ${t.divider};`);
            label.textContent = `${w.toFixed(1)}%`;
            if (mark) {
                const b = document.createElement('b');
                b.setAttribute('style', `font-family: Arial, Helvetica, sans-serif !important; color: ${markColor} !important;`);
                b.textContent = ` ${mark}`;
                label.appendChild(b);
            }
            if (!existing) s.el.appendChild(label);
        });
    }

    // --- UI ---
    function injectControlPanel() {
        if (document.getElementById('oc-persistent-panel')) return;

        // Anchor directly under the Recruiting / Planning / Completed tab
        // bar — that's `buttonsContainer___xxx` in Torn's DOM. We insert as
        // a sibling immediately after it.
        const tabsClass = findClass('buttonsContainer');
        const tabsEl = tabsClass ? document.querySelector(`.${tabsClass}`) : null;
        if (!tabsEl?.parentElement) return;

        const t = currentTheme();
        const noKey = !settings.apiKey;

        // Eye-catching when no key is set: amber, thicker border, opens by
        // default. Otherwise blends in with the existing card UI.
        const borderColor = noKey ? t.accentAmber : t.border;
        const borderWidth = noKey ? '2px' : '1px';
        const headerColor = noKey ? t.accentAmber : t.accentCyan;
        const headerWeight = noKey ? 'bold' : 'normal';

        const btnStyle = `
            background:${t.buttonBg};
            color:${t.textPrimary};
            border:1px solid ${t.buttonBorder};
            padding:4px 10px;
            cursor:pointer;
            font-family: 'Courier New', monospace;
            font-size:11px;
        `;

        const apiBtnAccent = noKey
            ? ` background:${t.accentAmber}; color:#000; border-color:${t.accentAmber}; font-weight:bold;`
            : '';

        // Settings rows: label, control, short hint. Percentages are number
        // fields saved on change; on/off options are switches.
        const label = (text) => `<span style="${fText(t.textPrimary, '11px', 'normal')}">${text}</span>`;
        const hint = (text) => `<span style="${fText(t.textMuted, '10px', 'normal')}">${text}</span>`;
        const pctInput = (key) => `<span style="${fText(t.accentGreen, '11px')}"><input type="number" min="0" max="100" step="1" data-pct="${key}" value="${settings[key]}" style="width:4.5em; background:${t.buttonBg}; color:${t.textPrimary}; border:1px solid ${t.buttonBorder}; font-family:'Courier New', monospace; font-size:11px; padding:1px 4px;"> %</span>`;
        const toggleSwitch = (key) => {
            const on = settings[key];
            return `<button type="button" role="switch" aria-checked="${on}" data-switch="${key}" style="
                position:relative; width:30px; height:16px; padding:0; cursor:pointer; border-radius:8px;
                border:1px solid ${on ? t.accentGreen : t.buttonBorder};
                background:${on ? t.accentGreen : t.buttonBg};">
                <span style="position:absolute; top:1px; ${on ? 'right' : 'left'}:1px; width:12px; height:12px; border-radius:50%; background:${on ? t.bg : t.textMuted};"></span>
            </button>`;
        };
        const sectionTitle = (text) => `<div style="${fText(t.textMuted, '10px', 'normal')} text-transform:uppercase; letter-spacing:0.05em; margin:2px 0 6px;">${text}</div>`;
        const grid = 'display:grid; grid-template-columns: max-content max-content 1fr; gap:6px 12px; align-items:center;';

        // No-API-key state forces open; otherwise honour the persisted
        // `panelExpanded` toggle state so settings changes don't snap the
        // panel shut.
        const initiallyOpen = noKey || panelExpanded;

        const panel = document.createElement('div');
        panel.id = 'oc-persistent-panel';
        panel.setAttribute('style', `
            background:${t.bg};
            border:${borderWidth} solid ${borderColor};
            margin:8px 0;
            border-radius:3px;
            box-sizing:border-box;
        `);
        panel.innerHTML = `
            <div class="oc-toggle" role="button" tabindex="0" style="
                cursor:pointer;
                padding:8px 12px;
                user-select:none;
                display:flex;
                align-items:center;
                gap:8px;
                ${fText(headerColor, '12px', headerWeight)}
            ">
                <span class="oc-chevron" style="display:inline-block; width:10px;">${initiallyOpen ? '▼' : '▶'}</span>
                <span style="flex:1;">${noKey ? '⚠ OC Efficiency — API key needed' : 'OC Efficiency settings'}</span>
                <span class="oc-toggle-summary" style="${fText(t.textMuted, '11px', 'normal')} display:${initiallyOpen ? 'none' : 'inline'};">${panelSummary(t)}</span>
            </div>
            <div class="oc-body" style="
                display:${initiallyOpen ? 'block' : 'none'};
                padding:8px 12px 10px;
                border-top:1px solid ${t.divider};
            ">
                ${noKey ? `
                    <div style="${fText(t.textPrimary, '11px', 'normal')} margin-bottom:10px; line-height:1.4;">
                        Add a Torn API key so the script can fetch market and sell prices for item-reward crimes (Stage Fright, Window of Opportunity, Crane Reaction, etc.). Cash-reward crimes work without one.
                    </div>
                ` : ''}
                ${sectionTitle('Settings')}
                <div style="${grid}">
                    ${label('Faction payout')} ${pctInput('factionPayout')} ${hint('share of the payout your faction passes on')}
                    ${label('Success baseline')} ${pctInput('successBaseline')} ${hint('flat success chance, used when weighting is off or unavailable and for later chain steps')}
                    ${label('Weighted success')} ${toggleSwitch('weightedSuccess')} ${hint("weight each crime's success by who's in it")}
                    ${label('Assume joiners at')} ${pctInput('assumedJoinPct')} ${hint('success chance assumed for whoever fills an open role')}
                    ${label('Show role weights')} ${toggleSwitch('showRoleWeights')} ${hint('weight label under each role')}
                </div>
                <div style="border-top:1px solid ${t.divider}; margin-top:10px; padding-top:8px;">
                    ${sectionTitle('Status')}
                    <div style="${grid}">
                        ${hint('API key')} ${hint(`<span id="oc-api-key-display">${maskApiKey(settings.apiKey)}</span>`)} <span><button id="oc-btn-api" style="${btnStyle}${apiBtnAccent}">${settings.apiKey ? 'Update' : 'Set API key'}</button></span>
                        ${hint('Last market sync')} ${hint(`<span id="oc-last-sync">${formatRelativeTime(settings.lastMarketSync)}</span>`)} <span><button id="oc-btn-sync" style="${btnStyle}">Force market sync</button></span>
                        ${hint('Role weights')} ${hint(`<span id="oc-weights-status">${roleWeightsStatus()}</span>`)} <span><button id="oc-btn-weights-sync" style="${btnStyle}">Force weights sync</button></span>
                    </div>
                </div>
            </div>
        `;
        tabsEl.parentElement.insertBefore(panel, tabsEl.nextElementSibling);

        const toggleEl = panel.querySelector('.oc-toggle');
        const bodyEl = panel.querySelector('.oc-body');
        const chevronEl = panel.querySelector('.oc-chevron');
        const summaryEl = panel.querySelector('.oc-toggle-summary');
        const togglePanel = () => {
            const wasOpen = bodyEl.style.display !== 'none';
            const nowOpen = !wasOpen;
            bodyEl.style.display = nowOpen ? 'block' : 'none';
            chevronEl.textContent = nowOpen ? '▼' : '▶';
            summaryEl.style.display = nowOpen ? 'none' : 'inline';
            panelExpanded = nowOpen;
        };
        toggleEl.addEventListener('click', togglePanel);
        toggleEl.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                togglePanel();
            }
        });

        document.getElementById('oc-btn-sync').onclick = () => syncMarketPrices(true);
        document.getElementById('oc-btn-api').onclick = promptApiKey;
        document.getElementById('oc-btn-weights-sync').onclick = () => syncRoleWeights(true);
        panel.querySelectorAll('[data-switch]').forEach(el => {
            el.onclick = () => applySetting({ [el.dataset.switch]: !settings[el.dataset.switch] });
        });
        panel.querySelectorAll('[data-pct]').forEach(el => {
            el.onchange = () => {
                const num = parseFloat(el.value);
                if (num >= 0 && num <= 100) applySetting({ [el.dataset.pct]: num }, false);
                else el.value = settings[el.dataset.pct];
            };
        });
    }

    const panelSummary = (t) =>
        `<span style="color:${t.accentGreen};">${settings.factionPayout}%</span> cut · <span style="color:${t.accentGreen};">${settings.weightedSuccess ? 'weighted' : `${settings.successBaseline}%`}</span> success`;

    // Save a setting and redraw the cards. Switches also rebuild the panel
    // (kept open) to show their new state; number fields don't, because they
    // save on blur and a rebuild would swallow the click that caused it.
    function applySetting(patch, rebuildPanel = true) {
        saveSettings(patch);
        if (rebuildPanel) {
            panelExpanded = true;
            document.getElementById('oc-persistent-panel')?.remove();
        } else {
            const summary = document.querySelector('#oc-persistent-panel .oc-toggle-summary');
            if (summary) summary.innerHTML = panelSummary(currentTheme());
        }
        syncRoleWeights();
        redrawStats();
    }

    function promptPct(key, message) {
        const v = prompt(message, String(settings[key]));
        if (v == null) return;
        const num = parseFloat(v);
        if (num >= 0 && num <= 100) applySetting({ [key]: num });
    }

    const promptPayout = () => promptPct('factionPayout', 'Enter Faction Payout % (e.g. 90):');
    const promptSuccessBaseline = () => promptPct('successBaseline',
        `Enter the assumed per-crime success rate (0–100).\n\nThis is what we multiply payouts by to estimate expected earnings. With weighted success on, it only covers later chain steps and crimes the weighting can't handle. Chain antecedents are discounted further by ${(ASSUMPTIONS.chainSpawnProbability * 100).toFixed(0)}% per spawn.`);
    const promptAssumedJoin = () => promptPct('assumedJoinPct',
        'Assume faction-mates join open roles at what success chance? (0–100)\n\nUsed by weighted success, e.g. your faction\'s minimum to join.');
    const toggleWeightedSuccess = () => applySetting({ weightedSuccess: !settings.weightedSuccess });
    const toggleRoleWeights = () => applySetting({ showRoleWeights: !settings.showRoleWeights });

    function promptApiKey() {
        const v = prompt(
            'Enter your Torn API key.\n\nNeeded to fetch market prices for item-reward crimes (Stage Fright, Crane Reaction, Gone Fission). Cash-reward crimes work without one.',
            settings.apiKey,
        );
        if (v == null) return;
        const trimmed = v.trim();
        if (trimmed) {
            saveSettings({ apiKey: trimmed });
            // Re-inject so the no-key warning state and button styling update.
            // Keep the panel visible after a key save — it's a meaningful
            // change worth showing.
            panelExpanded = true;
            document.getElementById('oc-persistent-panel')?.remove();
            syncMarketPrices(true);
            scheduleUpdate(true);
            flashSaved(document.getElementById('oc-api-key-display'));
        }
    }

    // --- Time-until-execution parsing ---
    // A card's phase icon says what its timer counts down to. On "expiring"
    // cards it's the time until the crime times out, not until it executes,
    // so those use the nominal length instead. The timer's
    // aria-label is a structured string like "2 days 22 hours 6 minutes 55
    // seconds". Per-slot caps render as "24 hours" (no minutes/seconds),
    // which we exclude so we don't confuse them with the queue timer.
    function parseRemainingDays(crimeEl) {
        const phase = crimeEl.querySelector('[class*="iconContainer___"][aria-label]')?.getAttribute('aria-label');
        if (phase === 'expiring') return null;
        for (const el of crimeEl.querySelectorAll('[aria-label]')) {
            const lbl = (el.getAttribute('aria-label') || '').trim();
            const m = lbl.match(/^(?:(\d+)\s*days?\s*)?(?:(\d+)\s*hours?\s*)?(?:(\d+)\s*minutes?\s*)?(?:(\d+)\s*seconds?\s*)?$/i);
            if (!m) continue;
            const d = Number(m[1] || 0);
            const h = Number(m[2] || 0);
            const mi = Number(m[3] || 0);
            const s = Number(m[4] || 0);
            // Per-slot 24h caps don't include minutes/seconds; require finer
            // granularity to be confident this is the queue timer.
            if (mi === 0 && s === 0) continue;
            const days = d + h / 24 + mi / 1440 + s / 86400;
            if (days > 0) return days;
        }
        return null;
    }

    function formatRemaining(days) {
        if (days >= 1) return `${days.toFixed(1)}d`;
        const hours = days * 24;
        if (hours >= 1) return `${hours.toFixed(1)}h`;
        return `${Math.round(hours * 60)}m`;
    }

    // --- Stats rendering ---
    let loggedDraw = false;
    function drawStats() {
        // OC cards are identified by a unique [data-oc-id] attribute on the
        // outer wrapper — far more reliable than guessing among the multiple
        // `wrapper___xxx` CSS-module classes Torn uses on this page.
        const titleClass = findClass('panelTitle');
        const panelClass = findClass('panel');
        const successClass = findClass('successChance');
        const joinButtonClass = findClass('joinButton');
        const slotHeaderClass = findClass('slotHeader');

        const cards = document.querySelectorAll('[data-oc-id]');

        if (!loggedDraw && cards.length > 0) {
            loggedDraw = true;
            const titles = Array.from(cards).map(c =>
                titleClass ? c.querySelector(`.${titleClass}`)?.innerText : null
            );
            const matched = titles.filter(t => OC_DATA_BY_TITLE[normalizeTitle(t)]).length;
            console.log(`[OC] drawStats: ${cards.length} cards, ${matched} matched OC_DATA. classes:`, { titleClass, panelClass, successClass, joinButtonClass });
            console.log('[OC] titles:', titles);
        }

        if (!titleClass || !panelClass) return;

        const factionRate = settings.factionPayout / 100;
        const market = settings.marketCache;

        cards.forEach(crime => {
            const title = crime.querySelector(`.${titleClass}`)?.innerText;
            const config = OC_DATA_BY_TITLE[normalizeTitle(title)];
            const target = crime.querySelector(`.${panelClass}`);
            const slots = readSlots(crime, slotHeaderClass, successClass);
            drawRoleWeights(title, slots);
            if (!config || !target) return;

            // Redraw only when the slots changed (someone joined or left, a
            // member's chance moved); settings changes and new weights go
            // through redrawStats, which clears rows.
            const signature = slots.map(s => `${s.role}:${s.filled ? s.chance : 'open'}`).join('|');
            const existingRow = crime.querySelector('.ev-display-final');
            if (existingRow?.dataset.sig === signature) return;
            existingRow?.remove();

            // Walk the chain to find which crime actually pays out and how
            // wide the participant pool is. Non-chain crimes resolve to
            // [name] with pool=slots and hops=1.
            const chainNames = resolveChain(title) || [title];
            const chainConfigs = chainNames.map(n => OC_DATA_BY_TITLE[normalizeTitle(n)]).filter(Boolean);
            const terminal = chainConfigs[chainConfigs.length - 1];
            if (!terminal) return;

            // --- Compute the breakdown step by step, keeping each intermediate
            //     value so the details panel can show its work.

            // 1. Raw payout from the terminal crime in the chain. Cash comes
            //    from terminal.payout; items are summed at the per-crime
            //    valuation (market by default, sell for Counter Offer-style
            //    crimes), with optional per-item weights for probabilistic
            //    OR-branches and a quantity range.
            const valuation = terminal.valuation || 'market';
            const itemBreakdown = [];
            let rawLow = 0;
            let rawHigh = 0;
            if (terminal.payout) {
                rawLow = terminal.payout[0];
                rawHigh = terminal.payout[1];
            }
            if (terminal.items) {
                terminal.items.forEach(it => {
                    const cached = market[it.id];
                    // Default valuation is market, with sell as a fallback for
                    // items that have no market price (vendor-only loot like
                    // sculptures and Naval Cutlass). Sell-explicit crimes
                    // (Counter Offer) never fall back. As a last resort we
                    // use the per-item priceFallback for items that haven't
                    // started trading yet (e.g. Cesium-137).
                    let price = null;
                    let priceFromFallback = false;
                    if (cached) {
                        if (valuation === 'sell') {
                            price = cached.sell;
                        } else {
                            price = cached.market ?? cached.sell;
                        }
                    }
                    if (price == null && it.priceFallback != null) {
                        price = it.priceFallback;
                        priceFromFallback = true;
                    }
                    const weight = it.weight ?? 1;
                    const itemLow = (price ?? 0) * it.qty[0] * weight;
                    const itemHigh = (price ?? 0) * it.qty[1] * weight;
                    rawLow += itemLow;
                    rawHigh += itemHigh;
                    itemBreakdown.push({
                        id: it.id,
                        name: it.name || `item #${it.id}`,
                        qtyLow: it.qty[0],
                        qtyHigh: it.qty[1],
                        weight,
                        price,
                        priceFromFallback,
                        subtotalLow: itemLow,
                        subtotalHigh: itemHigh,
                    });
                });
            }

            // 2. Pool: every slot in every crime in the chain shares one head.
            const pool = chainConfigs.reduce((s, c) => s + (c.slots || 1), 0);

            // 3. Hops: each unfinished crime adds a per-crime success factor
            //    since the chain only pays out if every step succeeds.
            //    Terminal = 1 hop (its own success); antecedent = 2; root of
            //    a 3-hop chain = 3. Antecedents also need to spawn the next
            //    crime (n-1 spawn events for an n-step chain).
            //    With weighted success on, this crime's own step is weighted
            //    by its members; later chain steps use the baseline.
            const successRate = settings.successBaseline / 100;
            const spawnRate = ASSUMPTIONS.chainSpawnProbability;
            const hops = chainConfigs.length - chainConfigs.findIndex(c => c === config);
            const weighted = settings.weightedSuccess
                ? estimateWeightedSuccess(title, config, slots, settings.assumedJoinPct)
                : null;
            const thisRate = weighted?.rate ?? successRate;
            const successFactor = thisRate * (successRate ** (hops - 1)) * (spawnRate ** (hops - 1));

            // 4. Apply faction cut, then success factor, then divide by pool.
            const factionLow = rawLow * factionRate;
            const factionHigh = rawHigh * factionRate;
            const adjLow = factionLow * successFactor;
            const adjHigh = factionHigh * successFactor;
            const min = adjLow / pool;
            const max = adjHigh / pool;
            // Observed average when we have one (cash-only crimes); payouts
            // skew towards the top of the range, so the midpoint undersells.
            const useObservedAvg = terminal.payoutAvg != null && !terminal.items;
            const avg = useObservedAvg
                ? terminal.payoutAvg * factionRate * successFactor / pool
                : (min + max) / 2;

            // 5. DAILY denominator depends on whether you can still join. Cards
            //    with a join button represent a real "if I take this slot now,
            //    here's my $/day until payout" decision — use the queue
            //    countdown. Cards without one are full and not actionable, so
            //    show the nominal-length rate for consistent comparison.
            const hasJoin = joinButtonClass && crime.querySelector(`.${joinButtonClass}`);
            const remainingDays = hasJoin ? parseRemainingDays(crime) : null;
            const usingRemaining = remainingDays != null && remainingDays > 0;
            const daysForRate = usingRemaining ? remainingDays : config.days;
            const daily = avg / daysForRate;
            const dailyLabel = usingRemaining
                ? `DAILY (${formatRemaining(remainingDays)} left)`
                : `DAILY (${config.days}d nominal)`;

            // --- Assemble the details breakdown
            const fmt = (n) => `$${Math.floor(n).toLocaleString()}`;
            const fmtRange = (a, b) => `${fmt(a)} – ${fmt(b)}`;
            const qtyRange = (a, b) => a === b ? `${a}` : `${a}–${b}`;

            const chainPoolLine = chainNames.length > 1
                ? chainNames.map((n, i) => `${n} (${chainConfigs[i].slots})`).join(' → ') + ` = ${pool} slots`
                : `${pool} slots (${title}, standalone)`;

            const crimeLine = chainNames.length === 1
                ? title
                : hops === 1
                    ? `${title} — chain payout (final step)`
                    : `${title} — chain antecedent, ${hops - 1} hop${hops > 2 ? 's' : ''} to payout`;

            // Item rows: name, qty range, price (market or sell), optional
            // chance weight, and weighted subtotal range. Items with no
            // cached price show that explicitly so it's clear why a $0
            // contribution arose.
            const t = currentTheme();

            const itemRowsHtml = itemBreakdown.map(it => {
                let priceCell;
                if (it.price == null) {
                    priceCell = `<em style="color:${t.textMuted}">price not cached</em>`;
                } else if (it.priceFromFallback) {
                    priceCell = `${fmt(it.price)} <span style="color:${t.textMuted}">(fallback)</span>`;
                } else {
                    priceCell = fmt(it.price);
                }
                const subCell = it.price != null ? fmtRange(it.subtotalLow, it.subtotalHigh) : '—';
                const weightLabel = it.weight !== 1
                    ? ` <span style="color:${t.textMuted}">(× ${(it.weight * 100).toFixed(it.weight < 0.1 ? 1 : 0)}% chance)</span>`
                    : '';
                return `<span style="${fText(t.textPrimary, '11px', 'normal')}">${qtyRange(it.qtyLow, it.qtyHigh)} × ${it.name}${weightLabel} @ ${priceCell} = ${subCell}</span>`;
            }).join('<br>');

            const pct = (r, d = 1) => `${(r * 100).toFixed(d)}%`;
            const thisRateLabel = weighted?.rate != null
                ? `${pct(thisRate)} weighted`
                : `${pct(thisRate, 0)} baseline`;
            const successDetail = hops > 1
                ? `${thisRateLabel} × ${pct(successRate, 0)}^${hops - 1} × ${pct(spawnRate, 0)}^${hops - 1} = ${pct(successFactor)} (every chain step succeeds and spawns)`
                : `${pct(successFactor)} (${weighted?.rate != null ? 'weighted by members' : 'per-crime baseline'})`;

            let weightingDetail = '';
            if (weighted?.rate != null) {
                weightingDetail = weighted.parts.map(p =>
                    `${escapeHtml(p.role)}: ${p.chance}%${p.filled ? '' : ` <span style="color:${t.textMuted}">(open, assumed)</span>`} × ${p.weight.toFixed(1)}% weight`,
                ).join('<br>');
            } else if (weighted) {
                weightingDetail = `<span style="color:${t.textMuted}">flat baseline: ${escapeHtml(weighted.reason)}</span>`;
            }

            const lblStyle = `${fText(t.textMuted, '10px', 'normal')} text-transform:uppercase; letter-spacing:0.04em; white-space:nowrap;`;
            const valStyle = `${fText(t.textPrimary, '11px', 'normal')}`;

            const detailRow = (label, value) =>
                `<span style="${lblStyle}">${label}</span><span style="${valStyle}">${value}</span>`;

            const row = document.createElement('div');
            row.className = 'ev-display-final';
            row.dataset.sig = signature;
            row.setAttribute('style', `background:${t.bg} !important; border-top:1px solid ${t.border} !important; border-bottom:1px solid ${t.border} !important; padding:6px 10px; box-sizing:border-box; width:100%;`);
            row.innerHTML = `
                <div class="ev-summary" style="display:flex; align-items:center; gap:12px; flex-wrap:wrap;">
                    <span style="${fText(t.accentCyan, '11px')}">${dailyLabel}:</span>
                    <span style="${fText(t.accentAmber, '13px')}">${fmt(daily)}</span>
                    <span style="${fText(t.textMuted, '10px', 'normal')}">(${fmt(avg)} total · ${pct(thisRate, 0)} success)</span>
                    <button type="button" class="ev-toggle" style="background:${t.buttonBg}; color:${t.accentCyan}; border:1px solid ${t.accentCyan}; width:18px; height:18px; line-height:1; border-radius:50%; cursor:pointer; padding:0; font-family: 'Courier New', monospace; font-weight:bold; font-size:11px; margin-left:auto;">?</button>
                </div>
                <div class="ev-details" style="display:none; border-top:1px solid ${t.divider}; margin-top:6px; padding-top:6px;">
                    <div style="display:grid; grid-template-columns: max-content 1fr; gap:3px 14px; align-items:baseline;">
                        ${detailRow('Crime', crimeLine)}
                        ${detailRow('Chain pool', chainPoolLine)}
                        ${terminal.payout ? detailRow(
                            chainNames.length > 1 ? `Terminal cash` : 'Raw payout',
                            `${fmtRange(terminal.payout[0], terminal.payout[1])}${terminal.payoutAvg != null ? `, avg ${fmt(terminal.payoutAvg)}` : ''}${chainNames.length > 1 ? ` (from ${chainNames[chainNames.length - 1]})` : ''}`,
                        ) : ''}
                        ${terminal.items ? detailRow(`Items (${valuation} value)`, itemRowsHtml) : ''}
                        ${terminal.items ? detailRow('Raw value', fmtRange(rawLow, rawHigh)) : ''}
                        ${detailRow('Faction cut', `${(factionRate * 100).toFixed(1)}% → ${fmtRange(factionLow, factionHigh)}`)}
                        ${weightingDetail ? detailRow('Role weighting', weightingDetail) : ''}
                        ${detailRow('Success', successDetail)}
                        ${detailRow('After success', fmtRange(adjLow, adjHigh))}
                        ${detailRow('Per slot', `${fmtRange(min, max)} <span style="color:${t.textMuted}">(÷ ${pool})</span>`)}
                        <span style="${fText(t.accentGreen, '11px')}">AVG</span>
                        <span style="${fText(t.accentGreen, '11px')}">${fmt(avg)}</span>
                        <span style="${fText(t.accentAmber, '11px')}">DAILY</span>
                        <span style="${fText(t.accentAmber, '11px')}">${fmt(daily)} <span style="color:${t.textMuted}; font-weight:normal">(÷ ${usingRemaining ? formatRemaining(remainingDays) + ' remaining' : config.days + 'd nominal'})</span></span>
                    </div>
                </div>
            `;

            const details = row.querySelector('.ev-details');
            row.querySelector('.ev-toggle').addEventListener('click', () => {
                details.style.display = details.style.display === 'none' ? 'block' : 'none';
            });

            // Insert above the slots row. The slots area is a sibling of the
            // scenario header inside the OC card's contentLayer, so we anchor
            // off the scenario element. Fall back to appending into the panel
            // if the structure ever changes.
            const scenarioClass = findClass('scenario');
            const scenarioEl = scenarioClass ? crime.querySelector(`.${scenarioClass}`) : null;
            if (scenarioEl?.parentElement) {
                scenarioEl.parentElement.insertBefore(row, scenarioEl.nextElementSibling);
            } else {
                target.appendChild(row);
            }
        });
    }

    function redrawStats() {
        document.querySelectorAll('.ev-display-final').forEach(el => el.remove());
        scheduleUpdate(true);
    }

    // --- DOM update batching (re-entry guard + RAF coalescing) ---
    const enqueueUpdate = typeof window.requestAnimationFrame === 'function'
        ? (cb) => window.requestAnimationFrame(cb)
        : (cb) => setTimeout(cb, 50);
    let isUpdating = false;
    let updateScheduled = false;

    function scheduleUpdate(runImmediately = false) {
        if (runImmediately) {
            updateScheduled = false;
            doUpdate();
            return;
        }
        if (updateScheduled) return;
        updateScheduled = true;
        enqueueUpdate(() => {
            updateScheduled = false;
            doUpdate();
        });
    }

    function removeOcUi() {
        document.getElementById('oc-persistent-panel')?.remove();
        document.querySelectorAll('.ev-display-final, .oc-eff-weight').forEach(el => el.remove());
    }

    let loggedGate = false;
    function doUpdate() {
        if (isUpdating) return;
        isUpdating = true;
        try {
            const onYourFaction = window.location.search.includes('step=your');
            const onCrimesTab = window.location.hash.includes('tab=crimes');
            if (!loggedGate) {
                loggedGate = true;
                console.log(`[OC] gate: step=your=${onYourFaction}, tab=crimes=${onCrimesTab}, hash="${window.location.hash}"`);
            }
            if (!onYourFaction || !onCrimesTab) {
                // Wrong page (different faction subtab or different faction-page
                // step) — tear down so the panel doesn't bleed across tabs.
                removeOcUi();
                return;
            }
            // Cash-reward crimes still work without an API key; only the
            // item-reward ones (Stage Fright, Crane Reaction, Gone Fission)
            // need market prices. The panel itself explains this when no key
            // is set, so we render unconditionally.
            if (settings.apiKey) syncMarketPrices();
            syncRoleWeights();
            injectControlPanel();
            drawStats();
        } finally {
            isUpdating = false;
        }
    }

    // --- Init ---
    console.log('[OC] Script v4.0 initialized.');

    GM_registerMenuCommand('OC: Set API key', promptApiKey);
    GM_registerMenuCommand('OC: Set faction payout %', promptPayout);
    GM_registerMenuCommand('OC: Set success baseline %', promptSuccessBaseline);
    GM_registerMenuCommand('OC: Force market sync', () => syncMarketPrices(true));
    GM_registerMenuCommand('OC: Force role weights sync', () => syncRoleWeights(true));
    GM_registerMenuCommand('OC: Toggle weighted success', toggleWeightedSuccess);
    GM_registerMenuCommand('OC: Set assumed joiner success %', promptAssumedJoin);
    GM_registerMenuCommand('OC: Toggle role weights', toggleRoleWeights);

    function start() {
        // Modal gating, API sync, and panel injection all happen inside
        // doUpdate() so they only run on tab=crimes — not on
        // members/war/armoury/etc.
        const observer = new MutationObserver(() => scheduleUpdate());
        observer.observe(document.body, { childList: true, subtree: true });
        scheduleUpdate();
    }

    if (document.body) {
        start();
    } else {
        document.addEventListener('DOMContentLoaded', start);
    }
})();
