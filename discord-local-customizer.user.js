// ==UserScript==
// @name         Discord Local Customizer
// @namespace    local.discord.customizer
// @version      10.2.3
// @description  Discord local styling, themes, sync and optional own-message auto-deletion.
// @match        https://discord.com/*
// @match        https://ptb.discord.com/*
// @match        https://canary.discord.com/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        GM_xmlhttpRequest
// @connect      *
// @grant        GM_setClipboard
// @run-at       document-start
// @noframes
// ==/UserScript==

/*
 * Language: JavaScript (ES2022). Runtime: userscript manager or console injection. Target: Discord web client.
 *
 * LAYOUT OF THIS FILE
 *   §1  Constants and selector registry
 *   §2  Logging and small helpers
 *   §3  Validation (everything that ends up in CSS passes through here)
 *   §4  Storage (GM_* with a localStorage fallback)
 *   §5  Message discovery (DOM ids first, React fiber as fallback)
 *   §6  CSS engine (per-message, global, and interface themes)
 *   §7  Delete & retype animation
 *   §8  UI toolkit (shadow root, form controls, toasts)
 *   §9  Per-message editor modal
 *   §10 Master panel
 *   §11 Context menu injection
 *   §12 Observers, hotkeys, lifecycle
 *
 * DESIGN RULES
 *   - No network requests and no calls into Discord's API or stores.
 *   - React-owned nodes are never rewritten. Styling is done with stylesheets keyed on
 *     message ids, and animation runs on a throwaway clone of the message.
 *   - Every Discord selector lives in SELECTORS so a client update is a one-place fix.
 */

(() => {
    'use strict';

    /* ================================================================
     * §1  CONSTANTS AND SELECTOR REGISTRY
     * ================================================================ */

    // Guard against double injection (console paste twice, or two managers).
    if (window.__localDiscordCustomizer) {
        window.__localDiscordCustomizer.destroy();
    }

    /** Version of the persisted data shape. Bump when the layout changes. */
    const SCHEMA_VERSION = 1;

    /** Storage keys. Kept separate so clearing edits never touches settings. */
    const STORE_KEYS = Object.freeze({
        settings: 'ldc.settings.v1',
        edits: 'ldc.edits.v1',
    });

    /** Ids of the <style> elements the script owns. */
    const STYLE_IDS = Object.freeze({
        base: 'ldc-style-base',
        global: 'ldc-style-global',
        messages: 'ldc-style-messages',
        theme: 'ldc-style-theme',
        motion: 'ldc-style-motion',
    });

    /** Upper bound on saved per-message edits. The oldest are pruned first. */
    const MAX_EDITS = 5000;

    /** Longest message (in animation units) that is animated; longer ones apply instantly. */
    const MAX_ANIMATION_UNITS = 2500;

    /**
     * Discord appends a build hash to class names (for example "sidebar_ab12cd"),
     * so every class selector matches on the stable prefix only.
     * These are best-effort: the Diagnostics tab shows which ones match right now.
     */
    const SELECTORS = Object.freeze({
        messageRow: 'li[id^="chat-messages-"]',
        messageContent: '[id^="message-content-"]',
        messageList: '[data-list-id="chat-messages"]',
        chatMain: 'main[class*="chatContent_"]',
        chatArea: 'div[class*="chat_"]',
        guildRail: 'nav[class*="guilds_"]',
        sidebar: 'div[class*="sidebar_"], div[class*="sidebarList_"]',
        channelList: '#channels, nav[class*="container_"] div[class*="scroller_"]',
        privateChannels: 'nav[class*="privateChannels_"]',
        channelRow: 'li[class*="containerDefault_"], li[class*="channel_"]',
        channelName: '[class*="name__"], [class*="channelName_"], [class*="overflow__"]',
        selectedRow: '[class*="modeSelected_"], [class*="selected_"]',
        header: 'section[class*="title_"]',
        inputBox: '[class*="channelTextArea_"] [class*="scrollableContainer_"]',
        inputText: '[class*="channelTextArea_"] [role="textbox"]',
        userPanel: 'section[class*="panels_"], div[class*="panels_"]',
        memberList: 'aside[class*="membersWrap_"], div[class*="members_"]',
        contextMenu: '#message, #message-actions',
        menuItem: '[role="menuitem"]',
        mention: '[class*="mention"]',
    });

    /** Font choices. Only these exact stacks can be written into CSS. */
    const FONT_STACKS = Object.freeze({
        '': 'Discord default',
        'Arial, Helvetica, sans-serif': 'Arial',
        'Verdana, Geneva, sans-serif': 'Verdana',
        '"Trebuchet MS", sans-serif': 'Trebuchet',
        '"Segoe UI", system-ui, sans-serif': 'Segoe UI',
        'Georgia, "Times New Roman", serif': 'Georgia',
        '"Times New Roman", serif': 'Times New Roman',
        '"Courier New", monospace': 'Courier New',
        'Consolas, "Liberation Mono", monospace': 'Consolas',
        '"Comic Sans MS", "Comic Neue", cursive': 'Comic Sans',
        'Impact, "Arial Narrow", sans-serif': 'Impact',
        '"Brush Script MT", cursive': 'Brush Script',
        'system-ui, sans-serif': 'System UI',
    });

    const FONT_WEIGHTS = Object.freeze({
        '': 'Default', 300: 'Light', 400: 'Regular', 500: 'Medium', 600: 'Semibold', 700: 'Bold', 800: 'Extra bold',
    });

    const FONT_STYLES = Object.freeze({ '': 'Default', normal: 'Normal', italic: 'Italic' });

    /** Colour slots of the interface theme. Empty string means "leave Discord alone". */
    const THEME_COLOR_FIELDS = Object.freeze([
        ['rail', 'Server rail'],
        ['sidebar', 'Sidebar background'],
        ['channelText', 'Channel names'],
        ['channelSelected', 'Selected channel'],
        ['chat', 'Message area'],
        ['members', 'Member list'],
        ['input', 'Message box'],
        ['inputText', 'Message box text'],
        ['header', 'Top bar'],
        ['headerText', 'Top bar text'],
        ['accent', 'Accent and buttons'],
        ['mention', 'Mentions'],
        ['link', 'Links'],
    ]);

    /** Ready-made interface themes. Keys match THEME_COLOR_FIELDS. */
    const THEME_PRESETS = Object.freeze({
        'Discord default': {},
        Midnight: {
            rail: '#0b0d17', sidebar: '#111427', channelText: '#9aa3c7', channelSelected: '#232a4d',
            chat: '#151931', members: '#111427', input: '#1d2240', inputText: '#e3e7ff',
            header: '#151931', headerText: '#e3e7ff', accent: '#6c7bff', mention: '#9ba6ff', link: '#72c7ff',
        },
        'True black': {
            rail: '#000000', sidebar: '#000000', channelText: '#a3a6ad', channelSelected: '#1a1b1f',
            chat: '#000000', members: '#000000', input: '#111214', inputText: '#f2f3f5',
            header: '#000000', headerText: '#f2f3f5', accent: '#5865f2', mention: '#c9cdfb', link: '#00a8fc',
        },
        Nord: {
            rail: '#242933', sidebar: '#2e3440', channelText: '#aab4c8', channelSelected: '#434c5e',
            chat: '#3b4252', members: '#2e3440', input: '#434c5e', inputText: '#eceff4',
            header: '#3b4252', headerText: '#eceff4', accent: '#5e81ac', mention: '#88c0d0', link: '#8fbcbb',
        },
        Forest: {
            rail: '#0f1a14', sidebar: '#16241c', channelText: '#98b3a3', channelSelected: '#24402f',
            chat: '#1b2b22', members: '#16241c', input: '#23372b', inputText: '#e4f2e9',
            header: '#1b2b22', headerText: '#e4f2e9', accent: '#2d8f5b', mention: '#8be0ae', link: '#6fd3c4',
        },
        Rose: {
            rail: '#1c0f16', sidebar: '#27151f', channelText: '#c9a0b4', channelSelected: '#45223a',
            chat: '#2f1a26', members: '#27151f', input: '#3d2232', inputText: '#ffe6f1',
            header: '#2f1a26', headerText: '#ffe6f1', accent: '#d6457f', mention: '#ff9ec4', link: '#ffb3d1',
        },
    });

    /** Factory settings. Loaded data is merged over a deep copy of this object. */
    const DEFAULT_SETTINGS = Object.freeze({
        schema: SCHEMA_VERSION,
        contextMenuEnabled: true,
        autoDelete: { enabled: false, delayMs: 60000 },
        launcherVisible: true,
        hotkey: { ctrl: true, shift: true, alt: false, code: 'KeyM' },
        font: { family: '', size: 0, weight: '', style: '' },
        colors: { text: '', background: '', accent: '' },
        animation: {
            enabled: true,       // master switch for delete & retype
            automatic: false,    // replay when an edited message first scrolls into view
            unit: 'char',        // 'char' or 'word'
            style: 'typewriter', // 'typewriter', 'fade', 'glitch'
            deleteMs: 18,
            typeMs: 32,
            pauseMs: 250,
            cursor: true,
            ignoreReducedMotion: false,
        },
        myThemes: [],
        log: { enabled: false },
        share: { enabled: false, url: '', room: '', send: true, receive: true },
        alerts: { enabled: false, words: '' },
        burst: { enabled: true, counter: true, every: 10, from: 'random', power: 'big', colors: 'fire', flightMs: 900, shake: true, sound: true },
        iconShape: 'rounded', // 'default', 'rounded', 'circle'
        motion: {
            discord: true,   // master switch for Discord interface animations
            messages: true,  // messages slide in
            hover: true,     // channels, server icons and buttons react to the pointer
            popups: true,    // menus and dialogs pop open
            speed: 'normal', // 'slow', 'normal', 'fast'
            panel: true,     // this script's own panel
            panelStyle: 'rise', // 'rise', 'zoom', 'slide'
            force: true,        // animate even if the system asks for reduced motion
            splash: true,       // MYSTIC loading screen on page load
            sound: true,        // jingle on the loading screen
            volume: 35,         // jingle volume, 0 to 100
        },
        theme: {
            enabled: false,
            colors: {},
            chatPadding: -1,     // -1 keeps Discord's own value
            inputRadius: -1,
            channelSpacing: -1,
            compact: false,
            hideMembers: false,
            hideGiftButtons: false,
        },
        panel: { x: -1, y: -1, width: 720, height: 600, tab: 'home', open: false },
    });

    /* ================================================================
     * §2  LOGGING AND SMALL HELPERS
     * ================================================================ */

    const LOG_PREFIX = '%c[LocalCustomizer]';
    const LOG_STYLE = 'color:#8ea1ff;font-weight:700';

    /** Ring buffer of recent warnings and errors, shown in the Diagnostics tab. */
    const recentProblems = [];

    const log = {
        info: (...args) => console.info(LOG_PREFIX, LOG_STYLE, ...args),
        warn: (...args) => {
            remember('warn', args);
            console.warn(LOG_PREFIX, LOG_STYLE, ...args);
        },
        error: (...args) => {
            remember('error', args);
            console.error(LOG_PREFIX, LOG_STYLE, ...args);
        },
    };

    /** Keep the last 30 problems as plain strings. */
    function remember(level, args) {
        const text = args.map((a) => (a instanceof Error ? a.message : String(a))).join(' ');
        recentProblems.push(`${new Date().toLocaleTimeString()} ${level}: ${text}`);
        if (recentProblems.length > 30) recentProblems.shift();
    }

    /** Wrap a callback so an exception is logged instead of killing an observer. */
    function guard(label, fn) {
        return function guarded(...args) {
            try {
                return fn.apply(this, args);
            } catch (error) {
                log.error(`${label} failed:`, error);
                return undefined;
            }
        };
    }

    /** Deep copy of plain JSON data. */
    const clone = (value) => JSON.parse(JSON.stringify(value));

    const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

    const clamp = (n, min, max) => Math.min(max, Math.max(min, n));

    const prefersReducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    /** Trailing-edge debounce with a flush() for page unload. */
    function debounce(fn, wait) {
        let timer = 0;
        let pending = null;
        const run = () => {
            clearTimeout(timer);
            timer = 0;
            if (!pending) return;
            const args = pending;
            pending = null;
            fn(...args);
        };
        const debounced = (...args) => {
            pending = args;
            clearTimeout(timer);
            timer = setTimeout(run, wait);
        };
        debounced.flush = run;
        return debounced;
    }

    /** Disposers for every global listener and observer, run by destroy(). */
    const disposers = [];

    function listen(target, type, handler, options) {
        const wrapped = guard(`listener:${type}`, handler);
        target.addEventListener(type, wrapped, options);
        disposers.push(() => target.removeEventListener(type, wrapped, options));
    }

    /** Resolve once document.body exists (we start at document-start). */
    function whenBodyReady() {
        return new Promise((resolve) => {
            if (document.body) return resolve();
            const observer = new MutationObserver(() => {
                if (!document.body) return;
                observer.disconnect();
                resolve();
            });
            // Watch the document itself: <html> may not exist yet this early.
            observer.observe(document, { childList: true, subtree: true });
        });
    }

    /** querySelector that tolerates a selector the browser rejects. */
    function safeQuery(selector, root = document) {
        try {
            return root.querySelector(selector);
        } catch (error) {
            log.warn('Bad selector', selector, error);
            return null;
        }
    }

    function safeQueryAll(selector, root = document) {
        try {
            return Array.from(root.querySelectorAll(selector));
        } catch (error) {
            log.warn('Bad selector', selector, error);
            return [];
        }
    }

    /**
     * Turn "a, b" plus a suffix into "a suffix, b suffix".
     * Needed because several SELECTORS entries are comma lists.
     */
    function within(selectorList, suffix) {
        return selectorList.split(',').map((part) => `${part.trim()} ${suffix}`).join(', ');
    }

    /* ================================================================
     * §3  VALIDATION
     * Imported JSON and stored data are untrusted: a hand-edited value must
     * not be able to break out of a CSS declaration.
     * ================================================================ */

    const HEX_COLOR = /^#[0-9a-f]{6}$/i;
    const SNOWFLAKE = /^\d{15,22}$/;
    const EDIT_KEY = /^\d{15,22}:\d{15,22}$/;

    const validColor = (v) => (typeof v === 'string' && HEX_COLOR.test(v) ? v.toLowerCase() : '');

    const validChoice = (v, table, fallback = '') =>
        (Object.prototype.hasOwnProperty.call(table, v) ? String(v) : fallback);

    /** Number in range, or the fallback when it is missing or not finite. */
    function validNumber(v, min, max, fallback) {
        const n = Number(v);
        if (v === '' || v === null || !Number.isFinite(n)) return fallback;
        return clamp(n, min, max);
    }

    const validBool = (v, fallback) => (typeof v === 'boolean' ? v : fallback);

    /** Font block shared by global settings and per-message edits. size 0 = default. */
    function sanitizeFont(raw) {
        const src = isPlainObject(raw) ? raw : {};
        const size = validNumber(src.size, 0, 48, 0);
        return {
            family: validChoice(src.family, FONT_STACKS),
            size: size > 0 ? Math.max(8, Math.round(size)) : 0,
            weight: validChoice(src.weight, FONT_WEIGHTS),
            style: validChoice(src.style, FONT_STYLES),
        };
    }

    /** One stored per-message edit. */
    function sanitizeEdit(raw) {
        const src = isPlainObject(raw) ? raw : {};
        return {
            text: typeof src.text === 'string' ? src.text.slice(0, 4000) : '',
            font: sanitizeFont(src.font),
            color: validColor(src.color),
            background: validColor(src.background),
            animate: validBool(src.animate, false),
            updated: validNumber(src.updated, 0, Number.MAX_SAFE_INTEGER, Date.now()),
        };
    }

    /** True when an edit would change nothing on screen. */
    function isEmptyEdit(edit) {
        const f = edit.font;
        return !edit.text && !f.family && !f.size && !f.weight && !f.style && !edit.color && !edit.background;
    }

    /** User-saved themes: short names and validated colours only. */
    function sanitizeThemes(raw) {
        if (!Array.isArray(raw)) return [];
        return raw.filter(isPlainObject).slice(0, 12).map((theme) => {
            const colors = {};
            for (const [key] of THEME_COLOR_FIELDS) {
                const value = validColor(theme.colors?.[key]);
                if (value) colors[key] = value;
            }
            return { name: String(theme.name ?? '').slice(0, 24) || 'My theme', colors };
        });
    }

    function sanitizeMotion(raw) {
        const src = isPlainObject(raw) ? raw : {};
        const d = DEFAULT_SETTINGS.motion;
        const flag = (name) => validBool(src[name], d[name]);
        return {
            discord: flag('discord'),
            messages: flag('messages'),
            hover: flag('hover'),
            popups: flag('popups'),
            speed: ['slow', 'normal', 'fast'].includes(src.speed) ? src.speed : d.speed,
            panel: flag('panel'),
            force: flag('force'),
            splash: flag('splash'),
            sound: flag('sound'),
            volume: validNumber(src.volume, 0, 100, d.volume),
            panelStyle: ['rise', 'zoom', 'slide'].includes(src.panelStyle) ? src.panelStyle : d.panelStyle,
        };
    }

    function sanitizeBurst(raw) {
        const src = isPlainObject(raw) ? raw : {};
        const d = DEFAULT_SETTINGS.burst;
        const pick = (key, allowed) => (allowed.includes(src[key]) ? src[key] : d[key]);
        return {
            enabled: validBool(src.enabled, d.enabled),
            counter: validBool(src.counter, d.counter),
            every: Math.round(validNumber(src.every, 1, 50, d.every)),
            from: pick('from', ['left', 'right', 'top', 'bottom', 'random']),
            power: pick('power', ['small', 'big', 'huge']),
            colors: pick('colors', ['fire', 'neon', 'ice', 'rainbow']),
            flightMs: validNumber(src.flightMs, 300, 2500, d.flightMs),
            shake: validBool(src.shake, d.shake),
            sound: validBool(src.sound, d.sound),
        };
    }

    /** Rebuild a complete, valid settings object from anything. */
    function sanitizeSettings(raw) {
        const d = DEFAULT_SETTINGS;
        const s = isPlainObject(raw) ? raw : {};
        const hk = isPlainObject(s.hotkey) ? s.hotkey : {};
        const colors = isPlainObject(s.colors) ? s.colors : {};
        const anim = isPlainObject(s.animation) ? s.animation : {};
        const theme = isPlainObject(s.theme) ? s.theme : {};
        const themeColors = isPlainObject(theme.colors) ? theme.colors : {};
        const panel = isPlainObject(s.panel) ? s.panel : {};

        const cleanThemeColors = {};
        for (const [key] of THEME_COLOR_FIELDS) {
            const value = validColor(themeColors[key]);
            if (value) cleanThemeColors[key] = value;
        }

        return {
            schema: SCHEMA_VERSION,
            contextMenuEnabled: validBool(s.contextMenuEnabled, d.contextMenuEnabled),
            autoDelete: { enabled: validBool(s.autoDelete?.enabled, false), delayMs: Math.round(validNumber(s.autoDelete?.delayMs, 10000, 86400000, 60000)) },
            launcherVisible: validBool(s.launcherVisible, d.launcherVisible),
            hotkey: {
                ctrl: validBool(hk.ctrl, d.hotkey.ctrl),
                shift: validBool(hk.shift, d.hotkey.shift),
                alt: validBool(hk.alt, d.hotkey.alt),
                code: /^(Key[A-Z]|Digit\d|F\d{1,2})$/.test(hk.code) ? hk.code : d.hotkey.code,
            },
            font: sanitizeFont(s.font),
            colors: {
                text: validColor(colors.text),
                background: validColor(colors.background),
                accent: validColor(colors.accent),
            },
            animation: {
                enabled: validBool(anim.enabled, d.animation.enabled),
                automatic: validBool(anim.automatic, d.animation.automatic),
                unit: anim.unit === 'word' ? 'word' : 'char',
                style: ['typewriter', 'fade', 'glitch'].includes(anim.style) ? anim.style : 'typewriter',
                deleteMs: validNumber(anim.deleteMs, 2, 200, d.animation.deleteMs),
                typeMs: validNumber(anim.typeMs, 2, 300, d.animation.typeMs),
                pauseMs: validNumber(anim.pauseMs, 0, 2000, d.animation.pauseMs),
                cursor: validBool(anim.cursor, d.animation.cursor),
                ignoreReducedMotion: validBool(anim.ignoreReducedMotion, false),
            },
            theme: {
                enabled: validBool(theme.enabled, false),
                colors: cleanThemeColors,
                chatPadding: validNumber(theme.chatPadding, -1, 64, -1),
                inputRadius: validNumber(theme.inputRadius, -1, 28, -1),
                channelSpacing: validNumber(theme.channelSpacing, -1, 12, -1),
                compact: validBool(theme.compact, false),
                hideMembers: validBool(theme.hideMembers, false),
                hideGiftButtons: validBool(theme.hideGiftButtons, false),
            },
            myThemes: sanitizeThemes(s.myThemes),
            log: { enabled: validBool(s.log?.enabled, false) },
            share: {
                enabled: validBool(s.share?.enabled, false),
                url: typeof s.share?.url === 'string' ? s.share.url.slice(0, 200) : '',
                room: typeof s.share?.room === 'string' && /^[A-Za-z0-9_-]{6,40}$/.test(s.share.room) ? s.share.room : '',
                send: validBool(s.share?.send, true),
                receive: validBool(s.share?.receive, true),
            },
            alerts: {
                enabled: validBool(s.alerts?.enabled, false),
                words: typeof s.alerts?.words === 'string' ? s.alerts.words.slice(0, 200) : '',
            },
            burst: sanitizeBurst(s.burst),
            iconShape: ['default', 'rounded', 'circle'].includes(s.iconShape) ? s.iconShape : d.iconShape,
            motion: sanitizeMotion(s.motion),
            panel: {
                x: validNumber(panel.x, -1, 10000, -1),
                y: validNumber(panel.y, -1, 10000, -1),
                width: validNumber(panel.width, 360, 1100, d.panel.width),
                height: validNumber(panel.height, 320, 1000, d.panel.height),
                tab: typeof panel.tab === 'string' ? panel.tab : d.panel.tab,
                open: validBool(panel.open, false),
            },
        };
    }

    /** Keep only well-formed keys and values, newest MAX_EDITS entries. */
    function sanitizeEditMap(raw) {
        if (!isPlainObject(raw)) return {};
        const entries = Object.entries(raw)
            .filter(([key]) => EDIT_KEY.test(key))
            .map(([key, value]) => [key, sanitizeEdit(value)])
            .filter(([, edit]) => !isEmptyEdit(edit))
            .sort((a, b) => b[1].updated - a[1].updated)
            .slice(0, MAX_EDITS);
        return Object.fromEntries(entries);
    }

    /* ================================================================
     * §4  STORAGE
     * ================================================================ */

    /**
     * Discord removes window.localStorage from its page. A same-origin iframe
     * still exposes it, which is what the console-injection fallback uses.
     */
    function obtainLocalStorage() {
        try {
            if (window.localStorage) return window.localStorage;
        } catch (error) {
            log.warn('localStorage blocked:', error);
        }
        try {
            const frame = document.createElement('iframe');
            frame.style.display = 'none';
            document.documentElement.appendChild(frame);
            const descriptor = Object.getOwnPropertyDescriptor(frame.contentWindow, 'localStorage');
            const storage = descriptor?.get?.call(frame.contentWindow) ?? null;
            frame.remove();
            return storage;
        } catch (error) {
            log.warn('No localStorage fallback:', error);
            return null;
        }
    }

    const Storage = (() => {
        const hasGM = typeof GM_getValue === 'function' && typeof GM_setValue === 'function';
        const fallback = hasGM ? null : obtainLocalStorage();
        const memory = new Map();

        function read(key) {
            try {
                const raw = hasGM ? GM_getValue(key, null) : (fallback?.getItem(key) ?? memory.get(key) ?? null);
                return raw ? JSON.parse(raw) : null;
            } catch (error) {
                log.error(`Could not read ${key}:`, error);
                return null;
            }
        }

        function write(key, value) {
            const raw = JSON.stringify(value);
            try {
                if (hasGM) GM_setValue(key, raw);
                else if (fallback) fallback.setItem(key, raw);
                else memory.set(key, raw);
                return true;
            } catch (error) {
                log.error(`Could not save ${key}:`, error);
                memory.set(key, raw);
                return false;
            }
        }

        const backend = hasGM ? 'userscript storage' : fallback ? 'localStorage' : 'memory only (lost on reload)';
        return { read, write, backend };
    })();

    /** In-memory state; the single source of truth while the page is open. */
    const state = {
        settings: sanitizeSettings(Storage.read(STORE_KEYS.settings)),
        edits: sanitizeEditMap(Storage.read(STORE_KEYS.edits)),
    };

    /**
     * Crash-loop guard. A counter goes up at every start and is cleared once the
     * page survives 20 seconds or closes normally. After two starts in a row
     * that did neither, the visual extras stay off for this session.
     */
    const BOOT_KEY = 'ldc.boot.v1';
    const failedStarts = Number(Storage.read(BOOT_KEY)) || 0;
    const safeMode = failedStarts >= 2;
    Storage.write(BOOT_KEY, failedStarts + 1);
    const markHealthy = () => Storage.write(BOOT_KEY, 0);

    const saveSettings = debounce(() => Storage.write(STORE_KEYS.settings, state.settings), 250);
    const saveEdits = debounce(() => Storage.write(STORE_KEYS.edits, state.edits), 250);

    const Edits = {
        key: (channelId, messageId) => `${channelId}:${messageId}`,
        get: (key) => state.edits[key] ?? null,
        count: () => Object.keys(state.edits).length,

        /** Save or, when the edit is empty, delete. */
        set(key, edit) {
            if (!EDIT_KEY.test(key)) {
                log.warn('Refusing to store edit with malformed key', key);
                return;
            }
            const clean = sanitizeEdit({ ...edit, updated: Date.now() });
            if (isEmptyEdit(clean)) delete state.edits[key];
            else state.edits[key] = clean;
            if (Edits.count() > MAX_EDITS) state.edits = sanitizeEditMap(state.edits);
            saveEdits();
            CssEngine.renderMessages();
            Sync.push(key);
        },

        remove(key) {
            delete state.edits[key];
            saveEdits();
            CssEngine.renderMessages();
            Sync.push(key);
        },

        clear() {
            const keys = Object.keys(state.edits).slice(0, 200);
            state.edits = {};
            saveEdits();
            saveEdits.flush();
            CssEngine.renderMessages();
            keys.forEach((key) => Sync.push(key));
        },
    };

    /** Change settings through one function so CSS and disk stay in step. */
    function updateSettings(mutator) {
        const draft = clone(state.settings);
        mutator(draft);
        state.settings = sanitizeSettings(draft);
        saveSettings();
        CssEngine.renderGlobal();
        CssEngine.renderTheme();
        CssEngine.renderMotion();
        Launcher.sync();
    }

    /** JSON backup of everything the script stores. */
    function exportData() {
        return JSON.stringify({
            app: 'discord-local-customizer',
            schema: SCHEMA_VERSION,
            exportedAt: new Date().toISOString(),
            settings: state.settings,
            edits: state.edits,
        }, null, 2);
    }

    /** Validate fully before replacing anything. Throws with a readable message. */
    function importData(text) {
        let data;
        try {
            data = JSON.parse(text);
        } catch {
            throw new Error('That is not valid JSON.');
        }
        if (!isPlainObject(data) || data.app !== 'discord-local-customizer') {
            throw new Error('This file was not exported by Local Customizer.');
        }
        if (data.schema !== SCHEMA_VERSION) {
            throw new Error(`Unsupported schema version: ${data.schema}.`);
        }
        const settings = sanitizeSettings(data.settings);
        const edits = sanitizeEditMap(data.edits);
        state.settings = settings;
        state.edits = edits;
        saveSettings();
        saveEdits();
        saveSettings.flush();
        saveEdits.flush();
        CssEngine.renderAll();
        Launcher.sync();
        return Object.keys(edits).length;
    }

    /* ================================================================
     * §5  MESSAGE DISCOVERY
     * Rows are <li id="chat-messages-{channel}-{message}">. A reply preview
     * carries the *referenced* message's content id, so content is always
     * looked up by the row's own message id.
     * ================================================================ */

    /** Walk up the React fiber tree looking for a `message` prop. */
    function messageFromFiber(element) {
        try {
            // Userscript sandboxes wrap DOM nodes; expando properties live on the raw node.
            const node = element.wrappedJSObject ?? element;
            const fiberKey = Object.keys(node).find((k) => k.startsWith('__reactFiber$'));
            let fiber = fiberKey ? node[fiberKey] : null;
            for (let depth = 0; fiber && depth < 30; depth += 1, fiber = fiber.return) {
                const message = fiber.memoizedProps?.message;
                if (message && SNOWFLAKE.test(message.id) && SNOWFLAKE.test(message.channel_id)) {
                    return { channelId: message.channel_id, messageId: message.id };
                }
            }
        } catch (error) {
            log.warn('Fiber lookup failed:', error);
        }
        return null;
    }

    /** Identify the message that contains `element`, or null. */
    function describeMessage(element) {
        if (!(element instanceof Element)) return null;
        const row = element.closest(SELECTORS.messageRow);
        if (!row) return null;

        let ids = null;
        const match = /^chat-messages-(\d+)-(\d+)$/.exec(row.id);
        if (match) ids = { channelId: match[1], messageId: match[2] };
        else ids = messageFromFiber(row);
        if (!ids) return null;

        return {
            ...ids,
            row,
            key: Edits.key(ids.channelId, ids.messageId),
            content: row.querySelector(`[id="message-content-${ids.messageId}"]`),
        };
    }

    /** Find a currently mounted message by its storage key. Discord virtualises the list. */
    function findMessage(key) {
        const [channelId, messageId] = key.split(':');
        const row = document.getElementById(`chat-messages-${channelId}-${messageId}`);
        return row ? describeMessage(row) : null;
    }

    /* ================================================================
     * §6  CSS ENGINE
     * ================================================================ */

    /** Create or update one of our <style> elements. */
    function setStyle(id, css) {
        let tag = document.getElementById(id);
        if (!tag) {
            tag = document.createElement('style');
            tag.id = id;
            (document.head ?? document.documentElement).appendChild(tag);
        }
        if (tag.textContent !== css) tag.textContent = css;
    }

    /** Build "selector { decls }" or nothing when there are no declarations. */
    function rule(selector, declarations) {
        const body = Object.entries(declarations)
            .filter(([, value]) => value !== '' && value !== null && value !== undefined)
            .map(([property, value]) => `  ${property}: ${value} !important;`)
            .join('\n');
        return body ? `${selector} {\n${body}\n}\n` : '';
    }

    /** CSS declarations for a font block. */
    function fontDeclarations(font) {
        return {
            'font-family': font.family,
            'font-size': font.size ? `${font.size}px` : '',
            'line-height': font.size ? '1.375' : '',
            'font-weight': font.weight,
            'font-style': font.style,
        };
    }

    /**
     * Text colour must also reach spans, bold text and headings inside the message.
     * Links, mentions and code keep their own colours so they stay recognisable.
     */
    function colorRules(selector, color) {
        if (!color) return '';
        const inner = `${selector} :not(a):not(a *):not(code):not(pre *):not([class*="mention"])`;
        return rule(`${selector}, ${inner}`, { color });
    }

    /** Full rule set for one saved message edit. */
    function editRules(key, edit) {
        const [channelId, messageId] = key.split(':');
        const row = `li[id="chat-messages-${channelId}-${messageId}"]`;
        const selector = `${row} :is([id="message-content-${messageId}"], [data-ldc-view="${key}"])`;
        // Replaced text: hide Discord's node. Running animations hide it via :has().
        const hide = edit.text
            ? rule(`${row} [id="message-content-${messageId}"]`, { display: 'none' })
            : '';
        return hide + rule(selector, {
            ...fontDeclarations(edit.font),
            'background-color': edit.background,
            'border-radius': edit.background ? '4px' : '',
            padding: edit.background ? '2px 6px' : '',
        }) + colorRules(selector, edit.color);
    }

    /** Rules for the "every message" font and colour settings. */
    function globalRules() {
        const { font, colors } = state.settings;
        // :where() keeps specificity low so per-message edits always win.
        const selector = ':where(li[id^="chat-messages-"]) :is([id^="message-content-"], .ldc-view)';
        let css = rule(selector, {
            ...fontDeclarations(font),
            'background-color': colors.background,
        });
        css += colorRules(selector, colors.text);
        if (colors.accent) {
            css += rule('[id^="message-content-"] a', { color: colors.accent });
        }
        return css;
    }

    /**
     * Server icons. At rest they are circles and ease into a soft rounded shape
     * on hover or selection, so they never turn into a hard square. Discord's SVG
     * mask has to go for that, so unread badges get a ring to separate them.
     */
    function iconRules() {
        const shape = state.settings.iconShape;
        if (safeMode || shape === 'default') return '';
        const rail = ':is(nav[class*="guilds_"], [data-list-id="guildsnav"])';
        const art = `${rail} foreignObject > *`;
        let css = rule(`${rail} foreignObject`, { mask: 'none', '-webkit-mask': 'none' });
        css += rule(art, {
            'border-radius': '50%',
            overflow: 'hidden',
            transition: 'border-radius .35s cubic-bezier(.22,1,.36,1)',
        });
        css += rule(`${art} :is(img, div)`, { 'border-radius': 'inherit' });
        if (shape === 'rounded') {
            const active = [
                `${rail} [data-list-item-id]:hover foreignObject > *`,
                `${rail} [data-list-item-id][aria-selected="true"] foreignObject > *`,
                `${rail} [class*="selected_"] foreignObject > *`,
            ].join(', ');
            css += rule(active, { 'border-radius': '36%' });
        }
        css += rule(`${rail} :is([class*="lowerBadge_"], [class*="upperBadge_"])`, {
            'border-radius': '12px',
            'box-shadow': `0 0 0 3px ${state.settings.theme.colors.rail || 'var(--background-tertiary, #1e1f22)'}`,
        });
        return css;
    }

    /** Translate the interface theme into CSS. Removing the style tag reverts it. */
    function themeRules() {
        const theme = state.settings.theme;
        if (safeMode || !theme.enabled) return '';
        const c = theme.colors;
        const S = SELECTORS;
        let css = '';

        // Discord's design tokens. Both older and newer names are set.
        css += rule('html, .theme-dark, .theme-light', {
            '--background-primary': c.chat,
            '--background-base-lower': c.chat,
            '--background-secondary': c.sidebar,
            '--background-base-lowest': c.rail,
            '--background-secondary-alt': c.sidebar,
            '--background-tertiary': c.rail,
            '--channeltextarea-background': c.input,
            '--channels-default': c.channelText,
            '--brand-500': c.accent,
            '--brand-experiment': c.accent,
            '--text-link': c.link,
        });

        css += rule(S.guildRail, { 'background-color': c.rail });
        css += rule(S.sidebar, { 'background-color': c.sidebar });
        css += rule(`${S.channelList}, ${S.privateChannels}`, { 'background-color': c.sidebar });
        css += rule(within(S.channelList, '[class*="name_"]'), { color: c.channelText });
        css += rule(within(S.privateChannels, '[class*="name_"]'), { color: c.channelText });
        css += rule('[class*="modeSelected_"] [class*="link_"], [class*="selected_"] > [class*="link_"]', {
            'background-color': c.channelSelected,
        });
        if (theme.channelSpacing >= 0) {
            css += rule('#channels li', { 'padding-block': `${theme.channelSpacing}px` });
        }

        css += rule(`${S.chatArea}, ${S.chatMain}, ${S.messageList}`, { 'background-color': c.chat });
        css += rule(S.memberList, { 'background-color': c.members });
        if (theme.chatPadding >= 0) {
            // Shrinks on narrow windows so messages keep their width.
            css += rule(S.messageList, { 'padding-inline': `min(${theme.chatPadding}px, 4vw)` });
        }

        css += rule(S.inputBox, {
            'background-color': c.input,
            'border-radius': theme.inputRadius >= 0 ? `${theme.inputRadius}px` : '',
        });
        css += rule(S.inputText, { color: c.inputText });

        css += rule(S.header, { 'background-color': c.header });
        css += rule(within(S.header, 'h1, section[class*="title_"] h2'), { color: c.headerText });

        css += rule('button[class*="colorBrand_"], button[class*="primary_"]', { 'background-color': c.accent });
        css += rule(S.mention, {
            color: c.mention,
            'background-color': c.mention ? `${c.mention}26` : '',
        });
        css += rule('[id^="message-content-"] a, [class*="anchor_"][href]', { color: c.link });

        css += themeFinish(theme);

        if (theme.compact) {
            css += rule('[class*="cozyMessage_"]', { 'min-height': '1.375rem', 'padding-block': '0' });
            css += rule('[class*="groupStart_"]', { 'margin-top': '6px' });
            css += rule('#channels [class*="link_"]', { 'padding-block': '1px' });
            css += rule(S.header, { 'min-height': '40px', height: '40px' });
        }
        if (theme.hideMembers) {
            css += rule(S.memberList, { display: 'none' });
        }
        if (theme.hideGiftButtons) {
            css += rule('[class*="channelTextArea_"] button[aria-label*="gift" i]', { display: 'none' });
        }
        return css;
    }

    /** Shared polish: smooth colour changes, rounded rows, hover, focus and scrollbars. */
    function themeFinish(theme) {
        const c = theme.colors;
        const S = SELECTORS;
        let css = rule(`${S.guildRail}, ${S.sidebar}, ${S.chatArea}, ${S.memberList}, ${S.header}, ${S.inputBox}`, {
            transition: 'background-color .2s ease, color .2s ease, border-radius .2s ease',
        });
        const rowLink = '#channels [class*="link_"]';
        css += rule(rowLink, { 'border-radius': '8px', transition: 'background-color .12s ease' });
        if (c.channelSelected) {
            css += rule(`${rowLink}:hover`, {
                'background-color': `color-mix(in srgb, ${c.channelSelected} 55%, transparent)`,
            });
        }
        if (c.header || c.chat) {
            css += rule(S.header, { 'box-shadow': '0 1px 0 rgba(255,255,255,.06)' });
        }
        if (c.accent) {
            css += rule(within(S.inputBox, ':focus-within').replace(/ :focus-within/g, ':focus-within'), {
                'box-shadow': `0 0 0 1px ${c.accent}`,
            });
            css += rule('::-webkit-scrollbar-thumb', {
                'background-color': `color-mix(in srgb, ${c.accent} 55%, transparent)`,
                'border-radius': '8px',
            });
        }
        css += '@media (prefers-reduced-motion: reduce) { * { transition-duration: 0s !important; } }\n';
        return css;
    }

    /**
     * Interface animations, independent of the colour theme. Selectors lean on
     * ids, ARIA roles and element names, which change less than class names.
     * Keyframes use translate/scale so Discord's own transforms keep working.
     */
    function motionRules() {
        const m = state.settings.motion;
        if (safeMode || !m.discord) return '';
        const k = { slow: 1.7, normal: 1, fast: 0.55 }[m.speed];
        const t = (ms) => `${Math.round(ms * k)}ms`;
        const ease = 'cubic-bezier(.22,1,.36,1)';
        const enter = (name, ms, delay = 0) => ({ animation: `${name} ${t(ms)} ${ease} ${t(delay)} backwards` });
        // Large lists mount rows while you scroll, so entrances are limited to startup.
        const entering = (list) => list.split(',').map((part) => `html.ldc-entering ${part.trim()}`).join(', ');
        let css = '@keyframes ldc-up { from { opacity: 0; translate: 0 10px; } }\n'
            + '@keyframes ldc-left { from { opacity: 0; translate: -16px 0; } }\n'
            + '@keyframes ldc-right { from { opacity: 0; translate: 16px 0; } }\n'
            + '@keyframes ldc-down { from { opacity: 0; translate: 0 -12px; } }\n'
            + '@keyframes ldc-pop { from { opacity: 0; scale: .94; } }\n';
        // Large regions, when they first appear.
        css += rule(entering('nav[aria-label], [class*="guilds_"]'), enter('ldc-left', 720));
        css += rule(entering('[class*="sidebarList_"], [class*="sidebar_"]'), enter('ldc-left', 760, 60));
        css += rule(entering('main, [class*="chatContent_"]'), enter('ldc-up', 760, 100));
        css += rule(entering('aside, [class*="membersWrap_"]'), enter('ldc-right', 760, 140));
        css += rule(entering('section[aria-label]'), enter('ldc-down', 660));
        if (m.messages) {
            css += rule(entering(SELECTORS.messageRow), enter('ldc-up', 620));
            css += rule(entering('[id^="message-accessories-"] > *, [class*="reaction_"]'), enter('ldc-pop', 450, 80));
        }
        // Rows and icons, as they are mounted.
        css += rule(entering('[data-list-item-id^="channels___"], [data-list-item-id^="private-channels"]'), enter('ldc-left', 460));
        css += rule(entering('[data-list-item-id^="members"], [class*="member_"]'), enter('ldc-right', 460));
        css += rule(entering('[data-list-item-id^="guildsnav___"]'), enter('ldc-pop', 560));
        if (m.hover) {
            const rows = '[data-list-item-id^="channels___"], [data-list-item-id^="private-channels"], [data-list-item-id^="members"]';
            const icons = '[data-list-item-id^="guildsnav___"]';
            const controls = 'button, [role="button"]:not([data-list-item-id]), [role="tab"]';
            css += rule(`${rows}, ${icons}, ${controls}`, {
                transition: `translate ${t(280)} ${ease}, scale ${t(280)} ${ease}, filter ${t(280)} ease, background-color ${t(280)} ease, color ${t(280)} ease`,
            });
            css += rule(within(rows, '').replace(/ ,/g, ',').trim().split(', ').map((x) => `${x}:hover`).join(', '), { translate: '3px 0' });
            css += rule(icons.split(', ').map((x) => `${x}:hover`).join(', '), { scale: '1.08' });
            css += rule(controls.split(', ').map((x) => `${x}:hover`).join(', '), { scale: '1.04', filter: 'brightness(1.1)' });
            css += rule('button:active, [role="button"]:active', { scale: '.96' });
            css += rule(SELECTORS.inputBox, { transition: `box-shadow ${t(220)} ease, translate ${t(220)} ${ease}` });
            css += rule(`${SELECTORS.inputBox}:focus-within`, { translate: '0 -3px' });
        }
        if (m.popups) {
            css += rule('[role="menu"], [role="tooltip"], [role="listbox"]', enter('ldc-pop', 280));
            css += rule('[role="menuitem"]', enter('ldc-left', 320, 30));
            css += rule('[role="dialog"]', enter('ldc-pop', 440));
        }
        return m.force ? css : `@media (prefers-reduced-motion: no-preference) {\n${css}}\n`;
    }

    /** Replay the chat entrance when you switch channel, even if Discord reuses the nodes. */
    function animateRouteChange() {
        const m = state.settings.motion;
        if (!m.discord || (!m.force && prefersReducedMotion())) return;
        const duration = { slow: 900, normal: 600, fast: 320 }[m.speed];
        for (const node of safeQueryAll('main, [data-list-id="chat-messages"]')) {
            node.animate?.(
                [{ opacity: 0, translate: '0 12px' }, { opacity: 1, translate: '0 0' }],
                { duration, easing: 'cubic-bezier(.22,1,.36,1)' },
            );
        }
    }

    /** The panel is in a shadow root, so it is switched with attributes on the host. */
    function syncPanelMotion() {
        if (!uiHost) return;
        const m = state.settings.motion;
        const on = m.panel && (m.force || !prefersReducedMotion());
        uiHost.setAttribute('data-motion', on ? 'on' : 'off');
        uiHost.setAttribute('data-style', m.panelStyle);
        uiHost.style.setProperty('--speed', { slow: 1.7, normal: 1, fast: 0.55 }[m.speed]);
    }

    /** Styles that live in the page (not the shadow root): menu item and animation clone. */
    const PAGE_CSS = `
.ldc-view { white-space: break-spaces; overflow-wrap: anywhere; min-height: 1.375em; }
[id^="message-content-"]:has(+ .ldc-view[data-ldc-animating]) { display: none !important; }
.ldc-view[data-ldc-text]::after {
  content: " (local edit)"; font: italic 400 11px sans-serif; color: #949ba4;
}
.ldc-cursor {
  display: inline-block; width: 2px; height: 1.05em; margin-left: 1px;
  vertical-align: text-bottom; background: currentColor;
  animation: ldc-blink 0.9s steps(1) infinite;
}
.ldc-menu-item { cursor: pointer; }
.ldc-menu-item:hover, .ldc-menu-item:focus-visible {
  background: var(--brand-500, #5865f2) !important; color: #fff !important; outline: none;
}
@keyframes ldc-blink { 50% { opacity: 0; } }
@media (prefers-reduced-motion: reduce) {
  .ldc-view, .ldc-cursor { animation: none !important; }
}
`;

    const CssEngine = {
        renderBase: () => setStyle(STYLE_IDS.base, PAGE_CSS),
        renderGlobal: () => setStyle(STYLE_IDS.global, globalRules() + iconRules()),
        renderTheme: () => setStyle(STYLE_IDS.theme, themeRules()),
        renderMotion() {
            setStyle(STYLE_IDS.motion, motionRules());
            syncPanelMotion();
        },
        renderMessages() {
            setStyle(
                STYLE_IDS.messages,
                Sync.rules() + Object.entries(state.edits).map(([key, edit]) => editRules(key, edit)).join(''),
            );
            Animator.sync();
        },
        renderAll() {
            CssEngine.renderBase();
            CssEngine.renderGlobal();
            CssEngine.renderTheme();
            CssEngine.renderMotion();
            CssEngine.renderMessages();
        },
        removeAll: () => Object.values(STYLE_IDS).forEach((id) => document.getElementById(id)?.remove()),
    };

    /* ================================================================
     * §7  LOCAL TEXT VIEW AND DELETE & RETYPE ANIMATION
     * Discord's own node is never rewritten. It is hidden by a stylesheet and
     * our "view" node sits beside it. Each animation frame is computed from the
     * elapsed time, so if Discord redraws the message the view is simply put
     * back and carries on where it was.
     * ================================================================ */

    const Animator = (() => {
        /** key -> { from, to, start, before, timer } for animations in flight. */
        const running = new Map();

        const segmenter = typeof Intl !== 'undefined' && Intl.Segmenter
            ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
            : null;

        /** Split text so emoji and combined characters are never cut in half. */
        function split(text, unit) {
            if (unit === 'word') return text.match(/\s*\S+\s*|\s+/g) ?? [];
            if (segmenter) return Array.from(segmenter.segment(text), (s) => s.segment);
            return Array.from(text);
        }

        /** The real message as plain text: emoji by their alt text, no "(edited)". */
        function originalText(content) {
            const copy = content.cloneNode(true);
            copy.querySelectorAll('time, [class*="timestamp_"], [class*="edited_"]').forEach((n) => n.remove());
            copy.querySelectorAll('img[alt]').forEach((img) => img.replaceWith(img.alt));
            return copy.textContent;
        }

        const GLITCH_SYMBOLS = '!<>-_\\/[]{}=+*^?#%&@$01';

        const scramble = (piece) => piece.replace(/\S/gu,
            () => GLITCH_SYMBOLS[Math.floor(Math.random() * GLITCH_SYMBOLS.length)]);

        /**
         * What should be on screen `elapsed` milliseconds into an animation:
         * `text` is drawn plainly and `tail` holds the units carrying the effect.
         *   typewriter: no tail, units simply appear and disappear
         *   fade:       each unit dissolves out, then materialises in
         *   glitch:     units at the edge are scrambled with colour fringes
         */
        function frameAt(from, to, elapsed) {
            const { unit, style, deleteMs, typeMs, pauseMs } = state.settings.animation;
            const oldUnits = split(from.slice(0, MAX_ANIMATION_UNITS), unit);
            const newUnits = split(to.slice(0, MAX_ANIMATION_UNITS), unit);
            // How many steps one unit takes to finish its effect.
            const span = style === 'typewriter' ? 0 : unit === 'word' ? 3 : 8;
            const deleteEnd = (oldUnits.length + span) * deleteMs;
            const typeStart = deleteEnd + pauseMs;
            const typeEnd = typeStart + (newUnits.length + span) * typeMs;
            const typing = elapsed >= typeStart;
            const units = typing ? newUnits : oldUnits;
            const progress = typing ? (elapsed - typeStart) / typeMs : elapsed / deleteMs;
            const done = elapsed >= typeEnd + pauseMs;

            // `level` runs from 0 (gone) to 1 (settled) for the unit at `index`.
            const level = (index) => {
                const step = typing ? progress - index : progress - (units.length - 1 - index);
                const amount = span ? clamp(step / span, 0, 1) : (step >= 1 ? 1 : 0);
                return typing ? amount : 1 - amount;
            };

            let text = '';
            const tail = [];
            units.forEach((piece, index) => {
                const value = level(index);
                if (value <= 0) return;
                if (value >= 1) text += piece;
                else if (style === 'fade') tail.push({ text: piece, opacity: value.toFixed(2), shadow: '' });
                else tail.push({ text: scramble(piece), opacity: '1', shadow: '-2px 0 #ff2d6f, 2px 0 #19e3ff' });
            });
            return { text, tail, typing, done };
        }

        /** Draw a frame into an element, using inline styles so it works in any root. */
        function paintFrame(element, frame, animating) {
            if (element.children.length !== 3) {
                element.replaceChildren(...[0, 1, 2].map(() => document.createElement('span')));
            }
            const [words, tail, cursor] = element.children;
            if (words.textContent !== frame.text) words.textContent = frame.text;
            const signature = JSON.stringify(frame.tail);
            if (tail.dataset.signature !== signature) {
                tail.dataset.signature = signature;
                tail.replaceChildren(...frame.tail.map((item) => {
                    const node = document.createElement('span');
                    node.textContent = item.text;
                    node.style.opacity = item.opacity;
                    node.style.textShadow = item.shadow;
                    return node;
                }));
            }
            const wanted = animating && state.settings.animation.cursor ? '▏' : '';
            if (cursor.textContent !== wanted) cursor.textContent = wanted;
        }

        const viewSelector = (key) => `[data-ldc-view="${key}"]`;

        /** Find or create the view node beside the real message. */
        function ensureView(message) {
            let view = message.row.querySelector(viewSelector(message.key));
            if (!view) {
                view = document.createElement('div');
                view.className = `${message.content.className} ldc-view`;
                view.setAttribute('data-ldc-view', message.key);
            }
            if (view.previousElementSibling !== message.content) message.content.after(view);
            return view;
        }

        /** Bring one mounted message in line with its edit and any animation. */
        function syncMessage(message) {
            if (!message?.content) return;
            const edit = Edits.get(message.key);
            const job = running.get(message.key);
            if (!job && !edit?.text) {
                message.row.querySelector(viewSelector(message.key))?.remove();
                return;
            }
            const view = ensureView(message);
            view.toggleAttribute('data-ldc-text', Boolean(edit?.text));
            view.toggleAttribute('data-ldc-animating', Boolean(job));
            if (!job) {
                view.removeAttribute('style');
                paintFrame(view, { text: edit.text, tail: [] }, false);
                return;
            }
            const frame = frameAt(job.from, job.to, performance.now() - job.start);
            // Old look while deleting; the stylesheet supplies the new look while typing.
            if (frame.typing || !job.before) view.removeAttribute('style');
            else for (const [property, value] of job.before) view.style.setProperty(property, value, 'important');
            paintFrame(view, frame, true);
        }

        /** Update every mounted row and drop views that no longer belong. */
        function sync() {
            for (const row of safeQueryAll(SELECTORS.messageRow)) {
                const message = describeMessage(row);
                if (message) syncMessage(message);
            }
        }

        function cancel(key) {
            const job = running.get(key);
            if (!job) return;
            clearInterval(job.timer);
            running.delete(key);
            syncMessage(findMessage(key));
        }

        function snapshotStyle(element) {
            const computed = getComputedStyle(element);
            return ['font-family', 'font-size', 'font-weight', 'font-style', 'color', 'background-color']
                .map((property) => [property, computed.getPropertyValue(property)]);
        }

        /**
         * Delete the visible text and retype the saved text.
         * `auto` marks a replay nobody asked for, which respects reduced motion.
         * Returns a short reason when nothing could be played, otherwise ''.
         */
        function play(key, { before = null, from = null, auto = false } = {}) {
            const message = findMessage(key);
            if (!state.settings.animation.enabled) return 'Animation is turned off.';
            if (!message?.content) return 'Scroll the message into view first.';
            if (auto && blockedByMotionSetting()) return 'Skipped for reduced motion.';
            cancel(key);
            const real = originalText(message.content);
            const to = Edits.get(key)?.text || real;
            if (!to) return 'That message has no text to animate.';
            const job = { from: from ?? real, to, before, start: performance.now(), timer: 0 };
            running.set(key, job);
            job.timer = setInterval(guard('animationFrame', () => {
                if (frameAt(job.from, job.to, performance.now() - job.start).done) cancel(key);
                else syncMessage(findMessage(key));
            }), 16);
            syncMessage(message);
            return '';
        }

        /** The same animation on a panel preview element. Returns a stop function. */
        function preview(element, from, to) {
            const start = performance.now();
            const timer = setInterval(guard('previewFrame', () => {
                const frame = frameAt(from, to, performance.now() - start);
                if (frame.done || !element.isConnected) {
                    clearInterval(timer);
                    element.textContent = to;
                    return;
                }
                paintFrame(element, frame, true);
            }), 16);
            return () => clearInterval(timer);
        }

        /** Only affects automatic replays. */
        const blockedByMotionSetting = () =>
            prefersReducedMotion() && !state.settings.animation.ignoreReducedMotion;

        return {
            play,
            preview,
            sync,
            cancel,
            originalText,
            snapshotStyle,
            blockedByMotionSetting,
            cancelAll: () => Array.from(running.keys()).forEach(cancel),
            removeViews: () => document.querySelectorAll('.ldc-view').forEach((view) => view.remove()),
        };
    })();

    /* ================================================================
     * §8  UI TOOLKIT
     * Our panel and modal live in a shadow root, so Discord's CSS (and our
     * own theme overrides) cannot restyle them.
     * ================================================================ */

    const UI_CSS = `
:host { all: initial; }
* { box-sizing: border-box; font-family: "gg sans", "Noto Sans", "Helvetica Neue", Arial, sans-serif; }
.window {
  position: fixed; z-index: 2147483000; display: flex; flex-direction: column;
  background: #313338; color: #dbdee1; border: 1px solid #1e1f22; border-radius: 10px;
  box-shadow: 0 16px 48px rgba(0,0,0,.55); font-size: 14px; line-height: 1.4;
}
.panel {
  resize: both; overflow: hidden; min-width: 360px; min-height: 320px;
  max-width: calc(100vw - 16px); max-height: calc(100vh - 16px);
  opacity: 0; transform: translateY(8px) scale(.98); pointer-events: none; visibility: hidden;
  transition: opacity .16s ease, transform .16s ease, visibility 0s .16s;
}
.panel.open { opacity: 1; transform: none; pointer-events: auto; visibility: visible; transition: opacity .16s, transform .16s; }
.titlebar {
  display: flex; align-items: center; gap: 8px; padding: 10px 12px; cursor: grab;
  background: #2b2d31; border-bottom: 1px solid #1e1f22; user-select: none; touch-action: none;
}
.titlebar:active { cursor: grabbing; }
.titlebar h2 { margin: 0; flex: 1; font-size: 15px; color: #f2f3f5; }
.tabs { display: flex; gap: 2px; padding: 6px 8px; background: #2b2d31; flex-wrap: wrap; }
.tab {
  background: transparent; color: #b5bac1; border: 0; border-radius: 4px;
  padding: 6px 10px; cursor: pointer; font-size: 13px; font-weight: 500;
}
.tab:hover { background: #35373c; color: #dbdee1; }
.tab[aria-selected="true"] { background: #404249; color: #fff; }
.body { flex: 1; overflow: auto; padding: 4px 16px 16px; scrollbar-width: thin; scrollbar-color: #1a1b1e transparent; }
h3 { margin: 16px 0 8px; font-size: 14px; color: #f2f3f5; }
.hint { margin: 4px 0 8px; color: #949ba4; font-size: 12px; }
.row { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-height: 36px; }
.row > label { flex: 1; cursor: pointer; }
.control { display: flex; align-items: center; gap: 6px; }
select, input[type="number"], input[type="text"], textarea {
  background: #1e1f22; color: #dbdee1; border: 1px solid #1e1f22; border-radius: 4px;
  padding: 6px 8px; font-size: 13px; min-width: 0;
}
select { width: 190px; }
input[type="number"] { width: 90px; }
textarea { width: 100%; height: 130px; resize: vertical; font-family: Consolas, monospace; }
input[type="color"] { width: 36px; height: 26px; padding: 0; border: 0; background: none; cursor: pointer; }
input[type="range"] { width: 150px; accent-color: #5865f2; }
.value { min-width: 56px; text-align: right; color: #b5bac1; font-size: 12px; }
.switch { appearance: none; width: 40px; height: 22px; border-radius: 11px; background: #80848e;
  position: relative; cursor: pointer; margin: 0; transition: background .15s; flex: none; }
.switch::after { content: ""; position: absolute; top: 3px; left: 3px; width: 16px; height: 16px;
  border-radius: 50%; background: #fff; transition: transform .15s; }
.switch:checked { background: #23a55a; }
.switch:checked::after { transform: translateX(18px); }
.button { background: #4e5058; color: #fff; border: 0; border-radius: 4px; padding: 7px 14px;
  font-size: 13px; font-weight: 500; cursor: pointer; transition: filter .12s; }
.button:hover { filter: brightness(1.12); }
.button.primary { background: #5865f2; }
.button.danger { background: #da373c; }
.button.small { padding: 3px 8px; font-size: 12px; }
.close { background: transparent; border: 0; color: #b5bac1; font-size: 20px; cursor: pointer; line-height: 1; }
.close:hover { color: #fff; }
:focus-visible { outline: 2px solid #00a8fc; outline-offset: 1px; }
.buttons { display: flex; flex-wrap: wrap; gap: 8px; margin: 8px 0; }
.backdrop { position: fixed; inset: 0; z-index: 2147483100; display: grid; place-items: center;
  background: rgba(0,0,0,.65); animation: fade .15s ease; }
.modal { position: relative; width: min(480px, calc(100vw - 24px)); max-height: calc(100vh - 32px); animation: pop .18s ease; }
.footer { display: flex; justify-content: flex-end; gap: 8px; padding: 12px 16px; background: #2b2d31; border-radius: 0 0 10px 10px; }
.preview { background: #2b2d31; border-radius: 6px; padding: 10px 12px; max-height: 110px; overflow: auto;
  white-space: pre-wrap; overflow-wrap: anywhere; font-size: 16px; }
.toast { position: fixed; left: 50%; bottom: 28px; transform: translateX(-50%); z-index: 2147483200;
  background: #111214; color: #f2f3f5; padding: 9px 16px; border-radius: 6px; font-size: 13px;
  box-shadow: 0 8px 24px rgba(0,0,0,.45); animation: pop .18s ease; }
.toast.error { background: #a12d31; }
.launcher { position: fixed; z-index: 2147482000; right: 16px; bottom: 84px; width: 40px; height: 40px;
  border-radius: 50%; border: 0; background: #5865f2; color: #fff; font-size: 18px; cursor: pointer;
  box-shadow: 0 6px 18px rgba(0,0,0,.4); transition: transform .12s; }
.launcher:hover { transform: scale(1.08); }
.status { display: flex; justify-content: space-between; gap: 12px; padding: 3px 0; font-size: 12px; }
.ok { color: #43c279; }
.missing { color: #f0b232; }
.problems { font-size: 11px; color: #b5bac1; white-space: pre-wrap; font-family: Consolas, monospace; }
[hidden] { display: none !important; }
@keyframes fade { from { opacity: 0; } }
@keyframes pop { from { opacity: 0; scale: .96; } }
`;

    /** Tiny element builder. Text always goes through textContent. */
    function h(tag, props = {}, ...children) {
        const element = document.createElement(tag);
        for (const [key, value] of Object.entries(props)) {
            if (value === undefined || value === null) continue;
            if (key.startsWith('on') && typeof value === 'function') {
                element.addEventListener(key.slice(2).toLowerCase(), guard(key, value));
            } else if (key === 'class') element.className = value;
            else if (key === 'text') element.textContent = value;
            else if (['value', 'checked', 'hidden'].includes(key)) element[key] = value;
            else element.setAttribute(key, value);
        }
        element.append(...children.flat().filter((c) => c !== null && c !== undefined));
        return element;
    }

    let uiHost = null;
    let uiRoot = null;

    /** Create the shadow host once, and re-attach it if Discord removes it. */
    function ensureUiRoot() {
        if (!uiHost) {
            uiHost = document.createElement('div');
            uiHost.id = 'ldc-ui-host';
            uiRoot = uiHost.attachShadow({ mode: 'open' });
            uiRoot.append(h('style', { text: UI_CSS + UI_CSS_POLISH + UI_CSS_REFINE }));
        }
        if (!uiHost.isConnected) document.body.appendChild(uiHost);
        syncPanelMotion();
        return uiRoot;
    }

    let toastTimer = 0;

    function toast(message, isError = false) {
        const root = ensureUiRoot();
        root.querySelector('.toast')?.remove();
        const node = h('div', { class: `toast${isError ? ' error' : ''}`, role: 'status', text: message });
        root.append(node);
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => node.remove(), 3200);
    }

    let fieldCounter = 0;

    /** Label on the left, control on the right. */
    function row(labelText, control, labelTarget = control) {
        fieldCounter += 1;
        const id = `ldc-field-${fieldCounter}`;
        labelTarget.id = id;
        return h('div', { class: 'row' }, h('label', { for: id, text: labelText }), control);
    }

    function toggleRow(label, checked, onChange) {
        const input = h('input', {
            type: 'checkbox', class: 'switch', checked,
            onchange: () => onChange(input.checked),
        });
        return row(label, input);
    }

    function selectRow(label, options, current, onChange) {
        const select = h('select', { onchange: () => onChange(select.value) },
            Object.entries(options).map(([value, text]) => h('option', { value, text })));
        select.value = String(current);
        return row(label, select);
    }

    /** Slider with a live value. `off` is the value that means "Discord default". */
    function rangeRow(label, { min, max, step = 1, value, off, unit = 'px' }, onChange) {
        const format = (n) => (n === off ? 'Default' : `${n}${unit}`);
        const output = h('span', { class: 'value', text: format(value) });
        const input = h('input', {
            type: 'range', min, max, step,
            oninput: () => {
                output.textContent = format(Number(input.value));
                onChange(Number(input.value));
            },
        });
        input.value = String(value);
        return row(label, h('div', { class: 'control' }, input, output), input);
    }

    /** Colour picker plus a reset button, since <input type=color> has no empty state. */
    function colorRow(label, current, onChange, fallback = '#5865f2') {
        const input = h('input', { type: 'color' });
        input.value = current || fallback;
        const status = h('span', { class: 'value', text: current || 'Default' });
        const reset = h('button', {
            type: 'button', class: 'button small', text: 'Reset', 'aria-label': `Reset ${label}`,
            onclick: () => {
                input.value = fallback;
                status.textContent = 'Default';
                onChange('');
            },
        });
        input.addEventListener('input', guard('color', () => {
            status.textContent = input.value;
            onChange(input.value);
        }));
        return row(label, h('div', { class: 'control' }, status, input, reset), input);
    }

    function button(text, onClick, variant = '') {
        return h('button', { type: 'button', class: `button ${variant}`.trim(), text, onclick: onClick });
    }

    /** Two-click confirmation for destructive actions; confirm() would block the client. */
    function confirmButton(text, onConfirm) {
        let armed = 0;
        const node = button(text, () => {
            if (!armed) {
                node.textContent = 'Click again to confirm';
                armed = setTimeout(() => {
                    armed = 0;
                    node.textContent = text;
                }, 3000);
                return;
            }
            clearTimeout(armed);
            armed = 0;
            node.textContent = text;
            onConfirm();
        }, 'danger');
        return node;
    }

    /* ================================================================
     * §8b  VISUAL LAYER AND EXTRA CONTROLS
     * ================================================================ */

    /** Appended after UI_CSS, so these rules win. */
    const UI_CSS_POLISH = `
.window {
  --accent: #5865f2; --surface: #313338; --raised: #2b2d31; --sunken: #1e1f22;
  --line: #3f4147; --ink: #f2f3f5; --muted: #949ba4;
  background: var(--surface); border-color: var(--sunken); border-radius: 14px;
}
.panel { min-width: 520px; min-height: 420px; width: 720px; }
.panel .titlebar { border-radius: 13px 13px 0 0; padding: 12px 14px; }
.titlebar .mark {
  display: grid; place-items: center; width: 26px; height: 26px;
  border-radius: 8px; background: var(--accent); color: #fff;
}
.titlebar input { width: 190px; }
.iconbutton {
  display: inline-grid; place-items: center; width: 28px; height: 28px; padding: 0;
  background: transparent; color: #b5bac1; border: 0; border-radius: 6px; cursor: pointer;
}
.iconbutton:hover { background: #404249; color: #fff; }
.iconbutton.danger:hover { background: #da373c; }
.layout { flex: 1; min-height: 0; display: flex; }
.nav {
  width: 164px; flex: none; display: flex; flex-direction: column; gap: 2px;
  padding: 10px 8px; background: var(--raised); border-radius: 0 0 0 13px; overflow: auto;
}
.nav .tab { display: flex; align-items: center; gap: 10px; text-align: left; padding: 8px 10px; }
.nav .tab[aria-selected="true"] { background: #404249; box-shadow: inset 3px 0 0 var(--accent); }
.nav .spacer { flex: 1; }
.nav .button { width: 100%; }
.panel .body { padding: 4px 20px 24px; }
.page-title { margin: 14px 0 2px; font-size: 20px; color: var(--ink); }
.card {
  margin: 12px 0; padding: 4px 14px 10px; background: var(--raised);
  border: 1px solid var(--line); border-radius: 10px;
}
.card h3 { margin: 10px 0 6px; }
.card .row + .row { border-top: 1px solid var(--line); }
.row { min-height: 40px; }
.row.filtered, .card.filtered { display: none; }
.button { border-radius: 6px; display: inline-flex; align-items: center; justify-content: center; gap: 6px; }
.button:active { transform: translateY(1px); }
.button.primary { background: var(--accent); }
.button.ghost { background: transparent; border: 1px solid var(--line); }
.switch:checked { background: #23a55a; }
.segmented { display: inline-flex; padding: 3px; gap: 2px; background: var(--sunken); border-radius: 8px; }
.segmented button {
  border: 0; border-radius: 6px; padding: 5px 12px; cursor: pointer;
  background: transparent; color: #b5bac1; font-size: 13px;
}
.segmented button[aria-pressed="true"] { background: var(--accent); color: #fff; }
.swatches { display: flex; flex-wrap: wrap; gap: 6px; margin: 6px 0; }
.swatch {
  width: 24px; height: 24px; padding: 0; cursor: pointer; border-radius: 50%;
  border: 2px solid rgba(255,255,255,.18); transition: transform .1s;
}
.swatch:hover { transform: scale(1.18); }
.themes { display: grid; grid-template-columns: repeat(auto-fill, minmax(110px, 1fr)); gap: 10px; margin: 8px 0; }
.theme-card {
  padding: 6px; cursor: pointer; text-align: left; color: var(--ink);
  background: var(--sunken); border: 2px solid transparent; border-radius: 10px;
}
.theme-card:hover { border-color: #6d6f78; }
.theme-card[aria-pressed="true"] { border-color: var(--accent); }
.mini { display: grid; grid-template-columns: 12px 30px 1fr; height: 62px; border-radius: 6px; overflow: hidden; }
.mini > div { display: flex; flex-direction: column; gap: 4px; padding: 5px 3px; }
.mini i { display: block; height: 4px; border-radius: 2px; }
.theme-card span { display: block; margin-top: 6px; font-size: 12px; }
.chat-preview { display: flex; gap: 12px; padding: 14px; background: #313338; border-radius: 10px; }
.avatar { width: 38px; height: 38px; flex: none; border-radius: 50%; background: var(--accent); }
.chat-preview strong { color: var(--ink); font-size: 15px; }
.chat-preview .sample { color: #dbdee1; font-size: 16px; white-space: pre-wrap; overflow-wrap: anywhere; }
.stats { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; margin: 12px 0; }
.stat { padding: 12px; background: var(--raised); border: 1px solid var(--line); border-radius: 10px; }
.stat b { display: block; font-size: 22px; color: var(--ink); }
.stat span { font-size: 12px; color: var(--muted); }
.edit-item {
  display: flex; align-items: center; gap: 10px; padding: 8px 10px; margin: 6px 0;
  background: var(--raised); border: 1px solid var(--line); border-radius: 8px;
}
.edit-item .dot { width: 14px; height: 14px; flex: none; border-radius: 50%; border: 1px solid #6d6f78; }
.edit-item .text { flex: 1; min-width: 0; }
.edit-item .text div { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.empty { padding: 28px 16px; text-align: center; color: var(--muted); border: 1px dashed var(--line); border-radius: 10px; }
.modal { width: min(560px, calc(100vw - 24px)); }
.modal .body { padding: 8px 18px 18px; }
.modal .footer { flex-wrap: wrap; }
.toast { display: flex; align-items: center; gap: 12px; }
.launcher { display: grid; place-items: center; }
kbd { background: var(--sunken); border: 1px solid var(--line); border-radius: 4px; padding: 1px 6px; font-size: 12px; }
@media (max-width: 640px) {
  .panel { min-width: 320px; }
  .nav { width: 52px; } .nav .tab span, .nav .button span { display: none; }
  .titlebar input { width: 110px; }
}
`;

    /** Refinement layer: calmer surfaces and layout that follows the panel's own width. */
    const UI_CSS_REFINE = `
.window {
  --surface: #2e3035; --raised: #27292d; --sunken: #1b1c1f; --line: rgba(255,255,255,.07);
  border: 1px solid rgba(255,255,255,.08); box-shadow: 0 24px 64px rgba(0,0,0,.5), 0 2px 8px rgba(0,0,0,.3);
}
.panel { container-type: inline-size; min-width: min(360px, calc(100vw - 16px)); }
.panel .titlebar { background: var(--raised); border-bottom: 1px solid var(--line); }
.titlebar h2 { font-weight: 650; letter-spacing: -.01em; white-space: nowrap; }
.nav { border-right: 1px solid var(--line); padding: 10px; gap: 3px; }
.nav .tab { border-radius: 8px; transition: background .14s, color .14s; }
.nav .tab svg { flex: none; }
.nav .tab[aria-selected="true"] {
  background: color-mix(in srgb, var(--accent) 24%, transparent); color: #fff; box-shadow: none;
}
.body > * { animation: rise .2s ease both; }
.page-title { margin-top: 16px; letter-spacing: -.02em; }
.card { padding: 6px 16px 12px; border-radius: 12px; }
.card h3 { font-size: 11px; text-transform: uppercase; letter-spacing: .06em; color: var(--muted); }
.row { min-height: 44px; }
.stat { border-radius: 12px; }
select, input[type="text"], textarea { border: 1px solid var(--line); border-radius: 8px; transition: border-color .14s; }
select:hover, input[type="text"]:hover, textarea:hover { border-color: rgba(255,255,255,.2); }
select:focus, input[type="text"]:focus, textarea:focus { border-color: var(--accent); }
input[type="range"] { appearance: none; height: 4px; border-radius: 2px; background: var(--sunken); }
input[type="range"]::-webkit-slider-thumb {
  appearance: none; width: 16px; height: 16px; border-radius: 50%; background: #fff;
  border: 4px solid var(--accent); cursor: grab;
}
input[type="color"]::-webkit-color-swatch-wrapper { padding: 0; }
input[type="color"]::-webkit-color-swatch { border: 1px solid rgba(255,255,255,.2); border-radius: 6px; }
.button { border-radius: 8px; transition: filter .12s, transform .08s, background .12s; }
.theme-card { border-radius: 12px; transition: transform .14s, border-color .14s; }
.theme-card:hover { transform: translateY(-2px); }

@container (max-width: 600px) {
  .nav { width: 56px; padding: 8px; }
  .nav .tab { justify-content: center; }
  .nav .tab span, .nav .spacer ~ .button { display: none; }
  .titlebar input { width: 120px; }
  .panel .body { padding: 2px 12px 18px; }
}
@container (max-width: 460px) {
  .titlebar h2 { font-size: 0; }
  .titlebar input { flex: 1; width: auto; }
  .row { flex-wrap: wrap; row-gap: 4px; padding: 6px 0; }
  select { width: 100%; }
  .row > .control:has(select), .row > select { flex: 1 1 100%; }
  .stats { grid-template-columns: 1fr; }
}
@keyframes rise { from { opacity: 0; transform: translateY(4px); } }
[hidden] { display: none !important; }
.tree { position: fixed; right: 16px; bottom: 134px; z-index: 2147482500; display: flex; gap: 14px; align-items: flex-end; }
.tree::after { content: ""; position: absolute; right: 19px; bottom: -12px; width: 2px; height: 12px; background: #5865f2; }
.branch { display: flex; flex-direction: column; align-items: stretch; width: 150px; gap: 8px;
  animation: sprout .28s cubic-bezier(.22,1,.36,1) backwards; transform-origin: bottom right; }
.bronchus, .leaf { border: 1px solid rgba(255,255,255,.12); background: #27292d; color: #f2f3f5; cursor: pointer; }
.bronchus { padding: 10px; border-radius: 14px; border-bottom: 3px solid #5865f2; display: flex; flex-direction: column; align-items: center; }
.bronchus b { font-size: 18px; } .bronchus span { font-size: 11px; color: #949ba4; }
.leaves { display: flex; flex-direction: column; gap: 5px; margin-left: 12px; padding-left: 12px; border-left: 2px solid #5865f2; }
.leaf { position: relative; padding: 6px 10px; border-radius: 16px; font-size: 12px; text-align: left; animation: sprout .25s ease backwards; }
.leaf::before { content: ""; position: absolute; left: -13px; top: 50%; width: 12px; height: 2px; background: #5865f2; }
.leaf:hover, .bronchus:hover { background: #404249; }
.entry { padding: 8px 10px; margin: 6px 0; background: var(--raised); border: 1px solid var(--line); border-radius: 8px;
  content-visibility: auto; contain-intrinsic-size: auto 70px; }
.countdown { position: fixed; right: 68px; bottom: 90px; z-index: 2147482600; padding: 6px 12px; border-radius: 16px;
  background: #111214; color: #ffd60a; font-weight: 700; font-size: 13px; animation: pop .2s ease; pointer-events: none; }
.hud { position: fixed; top: 14px; left: 50%; transform: translateX(-50%); z-index: 2147482600; display: flex; gap: 12px;
  align-items: center; padding: 8px 14px; border-radius: 10px; background: #111214; color: #f2f3f5; white-space: nowrap; }
.filters { display: flex; flex-wrap: wrap; gap: 6px; margin: 8px 0; } .filters select, .filters input { flex: 1 1 140px; width: auto; }
.day { margin: 16px 0 4px; padding-bottom: 4px; border-bottom: 1px solid var(--line); font-weight: 700; color: var(--ink); }
.place { margin: 10px 0 2px; font-size: 11px; font-weight: 700; color: #8ea1ff; text-transform: uppercase; letter-spacing: .05em; }
.line { display: flex; gap: 10px; padding: 5px 4px; border-radius: 6px; content-visibility: auto; contain-intrinsic-size: auto 46px; }
.line:hover { background: var(--raised); } .line-body { min-width: 0; flex: 1; }
.line time { margin-left: 8px; font-size: 11px; color: var(--muted); }
.initial { display: inline-grid; place-items: center; width: 28px; height: 28px; flex: none; border-radius: 50%; color: #fff; font-size: 13px; font-weight: 700; }
.summary { font-size: 15px; color: var(--ink); }
.columns { display: flex; align-items: flex-end; gap: 3px; height: 120px; }
.column { flex: 1; min-width: 0; display: flex; flex-direction: column; align-items: center; justify-content: flex-end; gap: 3px; }
.column i { width: 100%; min-height: 2px; border-radius: 3px 3px 0 0; background: var(--accent); }
.column em { font-style: normal; font-size: 9px; color: var(--muted); } .column span { font-size: 10px; height: 14px; color: var(--muted); white-space: nowrap; }
.share { display: flex; flex-wrap: wrap; align-items: center; gap: 18px; }
.donut { display: grid; place-items: center; width: 120px; height: 120px; border-radius: 50%; position: relative; flex: none; }
.donut::before { content: ""; position: absolute; inset: 24px; border-radius: 50%; background: var(--raised); }
.donut b { position: relative; font-size: 22px; color: var(--ink); }
.legend { flex: 1; min-width: 150px; font-size: 12px; } .legend div { display: flex; gap: 8px; align-items: center; margin: 4px 0; }
.legend i { width: 10px; height: 10px; flex: none; border-radius: 3px; }
.who { display: flex; align-items: center; gap: 8px; } .who .initial { width: 22px; height: 22px; font-size: 11px; }
.rank { margin: 8px 0; } .rank i { display: block; height: 4px; margin-top: 4px; border-radius: 2px; background: var(--accent); }
.entry-head { display: flex; justify-content: space-between; gap: 8px; font-size: 13px; }
.entry-head span, .entry-place { font-size: 11px; color: var(--muted); }
.entry-text { white-space: pre-wrap; overflow-wrap: anywhere; max-height: 90px; overflow: auto; }
@keyframes sprout { from { opacity: 0; transform: translateY(10px) scale(.85); } }

:host { --speed: 1; }
.panel.open { transition: opacity calc(.24s * var(--speed)), transform calc(.5s * var(--speed)) cubic-bezier(.22,1,.36,1); }
:host([data-style="rise"]) .panel:not(.open) { transform: translateY(28px) scale(.97); }
:host([data-style="zoom"]) .panel:not(.open) { transform: scale(.82); }
:host([data-style="slide"]) .panel:not(.open) { transform: translateX(60px); }
.body > * { animation-duration: calc(.5s * var(--speed)); animation-timing-function: cubic-bezier(.22,1,.36,1); }
.body > :nth-child(2) { animation-delay: calc(40ms * var(--speed)); }
.body > :nth-child(3) { animation-delay: calc(80ms * var(--speed)); }
.body > :nth-child(4) { animation-delay: calc(120ms * var(--speed)); }
.body > :nth-child(n+5) { animation-delay: calc(160ms * var(--speed)); }
.nav .tab svg, .iconbutton svg { transition: transform calc(.2s * var(--speed)); }
.nav .tab:hover svg { transform: scale(1.2) rotate(-8deg); }
.iconbutton:hover svg { transform: scale(1.18); }
.button:hover { transform: translateY(-1px); }
.button:active { transform: scale(.96); }
.switch::after { transition: transform calc(.25s * var(--speed)) cubic-bezier(.34,1.25,.64,1); }
.card { transition: border-color .2s; }
.card:hover { border-color: color-mix(in srgb, var(--accent) 45%, transparent); }
.launcher { animation: pop calc(.35s * var(--speed)) ease backwards; }
.launcher:hover { transform: scale(1.1) rotate(-10deg); }
:host([data-motion="off"]) * { animation: none !important; transition: none !important; }
`;

    /** Line icons drawn as SVG paths, so nothing is loaded from elsewhere. */
    const ICON_PATHS = Object.freeze({
        home: 'M3 11l9-8 9 8M5 10v10h14V10',
        chat: 'M4 5h16v11H9l-5 4z',
        play: 'M7 5l12 7-12 7z',
        brush: 'M14 4l6 6-9 9H5v-6zM12 6l6 6',
        list: 'M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01',
        data: 'M4 6c0-4 16-4 16 0s-16 4-16 0v12c0 4 16 4 16 0V6M4 12c0 4 16 4 16 0',
        tool: 'M14 6a5 5 0 006 6l-9 9-5-5 9-9zM4 4l5 5',
        reset: 'M4 4v6h6M5 10a8 8 0 111 8',
        close: 'M6 6l12 12M18 6L6 18',
        trash: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13',
        pencil: 'M4 20l4-1L20 7l-3-3L5 16z',
    });

    function icon(name, size = 18) {
        const NS = 'http://www.w3.org/2000/svg';
        const svg = document.createElementNS(NS, 'svg');
        const attributes = {
            viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor',
            'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
        };
        for (const [key, value] of Object.entries(attributes)) svg.setAttribute(key, value);
        const path = document.createElementNS(NS, 'path');
        path.setAttribute('d', ICON_PATHS[name] ?? '');
        svg.append(path);
        return svg;
    }

    const QUICK_COLORS = Object.freeze([
        '#f2f3f5', '#ff6b6b', '#ffa94d', '#ffd43b', '#69db7c', '#38d9a9', '#4dabf7', '#748ffc', '#da77f2', '#f783ac',
    ]);

    /** One-click looks for a single message. */
    const MESSAGE_PRESETS = Object.freeze({
        Shout: { font: { family: 'Impact, "Arial Narrow", sans-serif', size: 24 }, color: '#ff6b6b' },
        Terminal: { font: { family: 'Consolas, "Liberation Mono", monospace' }, color: '#69db7c', background: '#0b0f0c' },
        Storybook: { font: { family: 'Georgia, "Times New Roman", serif', size: 18, style: 'italic' }, color: '#ffe8cc' },
        Bubblegum: { font: { family: '"Comic Sans MS", "Comic Neue", cursive', size: 18 }, color: '#f783ac' },
        Royal: { font: { family: '"Times New Roman", serif', size: 19, weight: '700' }, color: '#ffd43b', background: '#2b1a4a' },
        Whisper: { font: { size: 13, weight: '300', style: 'italic' }, color: '#949ba4' },
    });

    function card(title, ...children) {
        return h('section', { class: 'card' }, title ? h('h3', { text: title }) : null, ...children);
    }

    /** Row of mutually exclusive buttons. */
    function segmentedRow(label, options, current, onChange) {
        const group = h('div', { class: 'segmented', role: 'group' });
        for (const [value, text] of Object.entries(options)) {
            group.append(h('button', {
                type: 'button', text, 'aria-pressed': String(value === current),
                onclick: (event) => {
                    for (const node of group.children) {
                        node.setAttribute('aria-pressed', String(node === event.currentTarget));
                    }
                    onChange(value);
                },
            }));
        }
        return row(label, group);
    }

    function swatches(onPick) {
        return h('div', { class: 'swatches' }, QUICK_COLORS.map((color) => h('button', {
            type: 'button', class: 'swatch', title: color, 'aria-label': `Use color ${color}`,
            style: `background:${color}`, onclick: () => onPick(color),
        })));
    }

    function iconButton(name, label, onClick, variant = '') {
        return h('button', {
            type: 'button', class: `iconbutton ${variant}`.trim(), title: label, 'aria-label': label, onclick: onClick,
        }, icon(name, 16));
    }

    /** Toast with an action button, used for Undo. */
    function actionToast(message, actionLabel, action) {
        const root = ensureUiRoot();
        root.querySelector('.toast')?.remove();
        clearTimeout(toastTimer);
        const node = h('div', { class: 'toast', role: 'status' }, h('span', { text: message }),
            button(actionLabel, () => {
                node.remove();
                action();
            }, 'primary small'));
        root.append(node);
        toastTimer = setTimeout(() => node.remove(), 10000);
    }

    /** Fake chat message used wherever a live preview is needed. */
    function chatPreview(text) {
        const sample = h('div', { class: 'sample', text });
        const box = h('div', { class: 'chat-preview' },
            h('div', { class: 'avatar' }),
            h('div', {}, h('strong', { text: 'Preview' }), sample));
        return { box, sample };
    }

    /** Put a font and colour draft onto a preview element. */
    function paintPreview(element, look) {
        element.removeAttribute('style');
        const declarations = {
            ...fontDeclarations(look.font),
            color: look.color,
            'background-color': look.background,
        };
        for (const [property, value] of Object.entries(declarations)) {
            if (value) element.style.setProperty(property, value);
        }
    }

    /* ---------- Reset everything ---------- */

    /**
     * Put Discord and this script back to factory state. A copy of the previous
     * data is held in memory so the action can be undone until reload.
     */
    function resetEverything() {
        const backup = exportData();
        const logBackup = Logger.all();
        Logger.clear();
        Animator.cancelAll();
        Editor.close();
        state.settings = sanitizeSettings({});
        state.settings.panel.open = true;
        state.edits = {};
        saveSettings();
        saveEdits();
        saveSettings.flush();
        saveEdits.flush();
        CssEngine.renderAll();
        Watcher.resetReplayMemory();
        Launcher.sync();
        Panel.refresh();
        actionToast('Everything is back to normal.', 'Undo', () => {
            try {
                importData(backup);
                Logger.restore(logBackup);
                Panel.refresh();
                toast('Your settings and edits are restored.');
            } catch (error) {
                log.error('Undo failed:', error);
                toast('Could not undo the reset.', true);
            }
        });
    }

    /* ================================================================
     * §9  PER-MESSAGE EDITOR
     * ================================================================ */

    const Editor = (() => {
        let backdrop = null;
        let returnFocus = null;
        let stopPreview = null;

        /** Last style the user applied or copied, for "Paste last style". */
        let clipboard = null;

        function close() {
            stopPreview?.();
            stopPreview = null;
            backdrop?.remove();
            backdrop = null;
            returnFocus?.focus?.();
            returnFocus = null;
        }

        function open(key) {
            close();
            const message = findMessage(key);
            if (!message?.content) {
                toast('That message has no text to style.', true);
                return;
            }
            returnFocus = document.activeElement;
            const stored = Edits.get(key);
            const draft = sanitizeEdit(stored ? clone(stored) : { animate: state.settings.animation.enabled });
            const real = Animator.originalText(message.content);
            const shownBefore = stored?.text || real;
            const textBox = h('textarea', {
                'aria-label': 'Message text', maxlength: 4000,
                oninput: () => {
                    // Matching the real text means "no text change".
                    draft.text = textBox.value === real ? '' : textBox.value;
                    sample.textContent = textBox.value || real;
                },
            });
            textBox.value = shownBefore;
            const text = shownBefore;
            const { box, sample } = chatPreview(text);
            const controls = h('div', {});

            const refresh = () => paintPreview(sample, draft);

            /** Rebuild the controls after a preset or paste changes many values. */
            const build = () => {
                const set = (name, value) => {
                    draft.font[name] = value;
                    refresh();
                };
                const colorCard = (title, field, fallback) => card(title,
                    colorRow(title, draft[field], (v) => {
                        draft[field] = v;
                        refresh();
                    }, fallback),
                    swatches((color) => {
                        draft[field] = color;
                        build();
                    }));
                controls.replaceChildren(
                    card('Quick looks', h('div', { class: 'buttons' },
                        Object.entries(MESSAGE_PRESETS).map(([name, preset]) => button(name, () => {
                            Object.assign(draft, sanitizeEdit({ ...preset, text: draft.text, animate: draft.animate }));
                            build();
                        }, 'ghost small')),
                        clipboard ? button('Paste last style', () => {
                            Object.assign(draft, sanitizeEdit({ ...clipboard, text: draft.text, animate: draft.animate }));
                            build();
                        }, 'small') : null)),
                    card('Type',
                        selectRow('Font', FONT_STACKS, draft.font.family, (v) => set('family', v)),
                        rangeRow('Size', { min: 0, max: 48, value: draft.font.size, off: 0 },
                            (v) => set('size', v === 0 ? 0 : Math.max(8, v))),
                        selectRow('Weight', FONT_WEIGHTS, draft.font.weight, (v) => set('weight', v)),
                        segmentedRow('Style', FONT_STYLES, draft.font.style, (v) => set('style', v))),
                    colorCard('Text color', 'color', '#dbdee1'),
                    colorCard('Highlight', 'background', '#404249'),
                    card('Animation',
                        toggleRow('Delete and retype when applying', draft.animate, (v) => { draft.animate = v; })));
                refresh();
            };
            build();

            const apply = () => {
                const current = findMessage(key);
                const before = current?.content ? Animator.snapshotStyle(current.content) : null;
                Animator.cancel(key);
                if (!textBox.value.trim()) draft.text = '';
                Edits.set(key, draft);
                if (!isEmptyEdit(draft)) clipboard = clone({ ...draft, text: '' });
                const wanted = draft.animate && state.settings.animation.enabled;
                close();
                const problem = wanted ? Animator.play(key, { before, from: shownBefore }) : '';
                toast(problem || 'Saved on this device only.', Boolean(problem));
                Panel.refresh();
            };

            const remove = () => {
                Animator.cancel(key);
                Edits.remove(key);
                close();
                toast('Original style restored.');
                Panel.refresh();
            };

            const dialog = h('div', { class: 'window modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Custom local edit' },
                h('div', { class: 'titlebar' },
                    h('h2', { text: 'Custom local edit' }),
                    iconButton('close', 'Close', close)),
                h('div', { class: 'body' },
                    h('p', { class: 'hint', text: 'Only you can see this. Changed text is plain and marked "(local edit)".' }),
                    card('Message text', textBox,
                        button('Restore original text', () => {
                            textBox.value = real;
                            draft.text = '';
                            sample.textContent = real;
                        }, 'ghost small')),
                    box,
                    h('div', { class: 'buttons' },
                        button('Preview animation', () => {
                            stopPreview?.();
                            paintPreview(sample, draft);
                            stopPreview = Animator.preview(sample, real, textBox.value || real);
                        }, 'ghost small'),
                        button('Play on message', () => {
                            const problem = Animator.play(key);
                            if (problem) toast(problem, true);
                            else close();
                        }, 'ghost small')),
                    controls),
                h('div', { class: 'footer' },
                    stored ? button('Remove edit', remove, 'danger') : null,
                    button('Cancel', close),
                    button('Apply', apply, 'primary')));

            backdrop = h('div', {
                class: 'backdrop',
                onmousedown: (event) => { if (event.target === backdrop) close(); },
            }, dialog);
            ensureUiRoot().append(backdrop);
            textBox.focus();
        }

        /** Keep Tab inside the dialog. */
        function trapFocus(event) {
            if (!backdrop) return;
            const items = Array.from(backdrop.querySelectorAll('button, select, input, textarea'));
            const index = items.indexOf(uiRoot.activeElement);
            const next = (index + (event.shiftKey ? -1 : 1) + items.length) % items.length;
            event.preventDefault();
            items[next]?.focus();
        }

        return { open, close, trapFocus, isOpen: () => backdrop !== null };
    })();

    /* ================================================================
     * §9b  MESSAGE LOG
     * Records messages that Discord has actually drawn on this screen. It does
     * not read the network or your token, so channels you have not opened are
     * not included. Entries stay in this browser.
     * ================================================================ */

    const Logger = (() => {
        const KEY = 'ldc.log.v1';
        const MAX_ENTRIES = 2000;

        const clean = (raw) => (Array.isArray(raw) ? raw : [])
            .filter((e) => isPlainObject(e) && SNOWFLAKE.test(e.id))
            .slice(-MAX_ENTRIES)
            .map((e) => ({
                id: e.id,
                server: String(e.server ?? '').slice(0, 100),
                channel: String(e.channel ?? '').slice(0, 100),
                author: String(e.author ?? '').slice(0, 80),
                text: String(e.text ?? '').slice(0, 2000),
            }));

        let entries = clean(Storage.read(KEY));
        const known = new Set(entries.map((e) => e.id));
        /** Rows already handled, so each pass only costs something for new ones. */
        const handled = new WeakMap();
        let path = '';
        let settledAt = 0;
        let retry = 0;

        const save = debounce(() => Storage.write(KEY, entries), 2000);

        /** The send time is encoded in the message id itself. */
        const sentAt = (id) => Number(BigInt(id) >> 22n) + 1420070400000;

        /** The tab title reads "Discord | #channel | Server". */
        function place(channelId) {
            const [, , guildId, openChannel] = window.location.pathname.split('/');
            const parts = document.title.replace(/^\(\d+\+?\)\s*/, '').split('|')
                .map((part) => part.trim()).filter((part) => part && part !== 'Discord');
            const direct = guildId === '@me';
            return {
                server: direct ? 'Direct messages' : parts[1] || `Server ${guildId}`,
                channel: openChannel === channelId && parts[0] ? parts[0] : `Channel ${channelId}`,
            };
        }

        /** Grouped messages have no name of their own, so look upwards. */
        function authorOf(row) {
            let node = row;
            for (let i = 0; node && i < 50; i += 1, node = node.previousElementSibling) {
                const name = node.querySelector?.('[id^="message-username-"] [class*="username_"], [id^="message-username-"]');
                if (name) return name.textContent.trim();
            }
            return 'Unknown';
        }

        function scan() {
            if (!state.settings.log.enabled) return;
            // Right after switching channel the title can lag behind the messages.
            if (window.location.pathname !== path) {
                path = window.location.pathname;
                settledAt = performance.now() + 700;
            }
            if (performance.now() < settledAt) {
                clearTimeout(retry);
                retry = setTimeout(guard('logRetry', scan), 750);
                return;
            }
            let added = 0;
            for (const row of safeQueryAll(SELECTORS.messageRow)) {
                if (handled.get(row) === row.id) continue;
                const message = describeMessage(row);
                if (!message?.content) continue;
                handled.set(row, row.id);
                if (known.has(message.messageId)) continue;
                const text = Animator.originalText(message.content);
                if (!text) continue;
                known.add(message.messageId);
                entries.push({
                    id: message.messageId,
                    ...place(message.channelId),
                    author: authorOf(row),
                    text: text.slice(0, 2000),
                });
                added += 1;
            }
            if (!added) return;
            while (entries.length > MAX_ENTRIES) known.delete(entries.shift().id);
            save();
        }

        function replace(next) {
            entries = clean(next);
            known.clear();
            entries.forEach((e) => known.add(e.id));
            save();
            save.flush();
        }

        return {
            scan,
            sentAt,
            flush: save.flush,
            count: () => entries.length,
            all: () => entries.slice(),
            clear: () => replace([]),
            restore: replace,
        };
    })();

    /* ================================================================
     * §9c  MESSAGE LAUNCHER AND KEYWORD ALERTS
     * Every Nth message you send flies in and explodes where it lands. A send
     * is recognised by Enter in the message box, followed by a matching new
     * message. Everything is drawn on top of Discord; nothing is sent.
     * ================================================================ */

    const Burst = (() => {
        const COUNT_KEY = 'ldc.sent.v1';
        const PALETTES = Object.freeze({
            fire: ['#ff3b30', '#ff9500', '#ffd60a', '#fff'],
            neon: ['#ff2bd6', '#00f0ff', '#b6ff00', '#fff'],
            ice: ['#e0f7ff', '#7dd3fc', '#38bdf8', '#fff'],
            rainbow: ['#ff4d4d', '#ffa64d', '#ffe14d', '#5ce65c', '#4dc3ff', '#b366ff'],
        });
        const PARTICLES = Object.freeze({ small: 40, big: 90, huge: 180 });

        const bootAt = performance.now();
        let sent = Number(Storage.read(COUNT_KEY)) || 0;
        /** The flight in progress, so a swapped-in row can stay hidden too. */
        let flight = null;
        let path = window.location.pathname;
        let pathChangedAt = 0;

        const letters = (text) => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
        const contentOf = (row) => row.querySelector(SELECTORS.messageContent);

        /** What is typed in a message box, without the placeholder or invisible characters. */
        function typed(box) {
            const copy = box.cloneNode(true);
            copy.querySelectorAll('[data-slate-placeholder]').forEach((node) => node.remove());
            return copy.textContent.replace(/[\uFEFF\u200B]/g, '').trim();
        }

        /** A small "3 to go" tag, so the count is visible while you chat. */
        function countdown() {
            const root = ensureUiRoot();
            root.querySelector('.countdown')?.remove();
            const left = state.settings.burst.every - (sent % state.settings.burst.every);
            const tag = h('div', {
                class: 'countdown',
                text: sent % state.settings.burst.every === 0 ? 'KABOOM' : `${left} to kaboom`,
            });
            root.append(tag);
            setTimeout(() => tag.remove(), 1600);
        }

        /** The sent message may take a moment to show up; launch anyway if it never does. */
        function launchFor(key, tries = 0) {
            const row = safeQueryAll(SELECTORS.messageRow).slice(-6).reverse()
                .find((r) => key && letters(contentOf(r)?.textContent ?? '').startsWith(key));
            if (row || tries >= 4) launch(row ?? null);
            else setTimeout(guard('launchWait', () => launchFor(key, tries + 1)), 150);
        }

        function countSend(text) {
            const { enabled, every, counter } = state.settings.burst;
            sent += 1;
            Storage.write(COUNT_KEY, sent);
            if (!enabled) return;
            if (counter) countdown();
            if (sent % every === 0 && !document.hidden) launchFor(letters(text).slice(0, 20));
        }

        /**
         * A message was sent if Enter empties the box. (If the text is still
         * there, Enter only picked an autocomplete suggestion.)
         */
        function noteSend(event) {
            if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.repeat) return;
            const box = event.target instanceof Element
                && event.target.closest('[role="textbox"], [data-slate-editor="true"]');
            if (!box || box.closest(SELECTORS.messageRow)) return; // editing an old message
            const text = typed(box);
            if (!text || text.startsWith('/')) return;
            setTimeout(guard('sendCheck', () => {
                if (box.isConnected && typed(box)) return;
                countSend(text);
            }), 120);
        }

        /** Keep the real message invisible until the flying copy lands. */
        function hide(row) {
            const left = flight.landsAt - performance.now();
            if (left > 0) row.animate([{ opacity: 0 }, { opacity: 0 }], { duration: left });
        }

        function boom() {
            const Context = window.AudioContext ?? window.webkitAudioContext;
            if (!Context) return;
            const context = new Context();
            const buffer = context.createBuffer(1, context.sampleRate * 0.6, context.sampleRate);
            const data = buffer.getChannelData(0);
            for (let i = 0; i < data.length; i += 1) data[i] = (Math.random() * 2 - 1) * (1 - i / data.length) ** 3;
            const source = context.createBufferSource();
            const filter = context.createBiquadFilter();
            filter.type = 'lowpass';
            filter.frequency.value = 900;
            source.buffer = buffer;
            source.connect(filter).connect(context.destination);
            source.onended = () => context.close();
            source.start();
        }

        /** One short-lived canvas; it removes itself when the pieces have fallen. */
        function explode(x, y) {
            const options = state.settings.burst;
            const canvas = document.createElement('canvas');
            canvas.width = window.innerWidth;
            canvas.height = window.innerHeight;
            canvas.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483000';
            ensureUiRoot().append(canvas);
            const g = canvas.getContext('2d');
            const palette = PALETTES[options.colors];
            const pieces = Array.from({ length: PARTICLES[options.power] }, () => {
                const angle = Math.random() * Math.PI * 2;
                const speed = 120 + Math.random() * (options.power === 'huge' ? 800 : 500);
                return {
                    vx: Math.cos(angle) * speed, vy: Math.sin(angle) * speed - 150,
                    size: 3 + Math.random() * 7, color: palette[Math.floor(Math.random() * palette.length)],
                };
            });
            const start = performance.now();
            const draw = guard('explosion', (now) => {
                const age = Math.max(0, (now - start) / 1000);
                if (age > 1.3) return canvas.remove();
                g.clearRect(0, 0, canvas.width, canvas.height);
                g.globalAlpha = clamp(1 - age / 1.3, 0, 1);
                g.strokeStyle = palette[0];
                g.lineWidth = 6;
                g.beginPath();
                g.arc(x, y, age * 420, 0, Math.PI * 2);
                g.stroke();
                for (const p of pieces) {
                    g.fillStyle = p.color;
                    g.fillRect(x + p.vx * age, y + p.vy * age + 600 * age * age, p.size, p.size);
                }
                return requestAnimationFrame(draw);
            });
            requestAnimationFrame(draw);
            // Frames pause in background tabs, so a timer also cleans up.
            setTimeout(() => canvas.remove(), 2500);
        }

        function launch(row) {
            const options = state.settings.burst;
            const content = row && contentOf(row);
            const box = content?.getBoundingClientRect()
                ?? { left: window.innerWidth * 0.3, top: window.innerHeight * 0.6, width: 300, height: 24 };
            const directions = {
                left: [-window.innerWidth, -80], right: [window.innerWidth, -80],
                top: [0, -window.innerHeight], bottom: [0, window.innerHeight],
            };
            const from = options.from === 'random'
                ? Object.values(directions)[Math.floor(Math.random() * 4)]
                : directions[options.from];
            const ghost = h('div', { text: (content?.textContent || 'BOOM, message incoming').slice(0, 120) });
            ghost.style.cssText = `position:fixed;left:${box.left}px;top:${box.top}px;max-width:${Math.max(160, box.width)}px;`
                + 'pointer-events:none;z-index:2147483000;padding:4px 10px;border-radius:8px;'
                + 'background:#5865f2;color:#fff;font-size:16px;white-space:nowrap;overflow:hidden;'
                + `box-shadow:0 0 24px ${PALETTES[options.colors][0]}`;
            ensureUiRoot().append(ghost);
            flight = { landsAt: performance.now() + options.flightMs, text: letters(content?.textContent ?? '') };
            if (row) hide(row);
            ghost.animate([
                { translate: `${from[0]}px ${from[1]}px`, rotate: '-540deg', scale: 2.4 },
                { translate: '0 0', rotate: '0deg', scale: 1 },
            ], { duration: options.flightMs, easing: 'cubic-bezier(.5,0,.9,.6)', fill: 'both' });
            setTimeout(guard('impact', () => {
                const at = ghost.getBoundingClientRect();
                ghost.remove();
                explode(at.left + at.width / 2, at.top + at.height / 2);
                if (options.sound) guard('boom', boom)();
                if (options.shake) {
                    document.getElementById('app-mount')?.animate(
                        [0, -12, 10, -7, 4, 0].map((x) => ({ translate: `${x}px 0` })), { duration: 380 });
                }
            }), options.flightMs);
        }

        function alertOn(row) {
            const { enabled, words } = state.settings.alerts;
            if (!enabled) return;
            const text = contentOf(row)?.textContent.toLowerCase() ?? '';
            const hit = words.split(',').map((w) => w.trim().toLowerCase()).find((w) => w && text.includes(w));
            if (!hit) return;
            toast(`Keyword "${hit}" just showed up in this channel.`);
            row.animate([{ backgroundColor: '#faa81a66' }, { backgroundColor: 'transparent' }], { duration: 2500 });
        }

        /** Called with mutation records; finds messages that just arrived at the bottom. */
        function handle(records) {
            if (window.location.pathname !== path) {
                path = window.location.pathname;
                pathChangedAt = performance.now();
            }
            const rows = [];
            for (const record of records) {
                for (const node of record.addedNodes) {
                    if (node.nodeName === 'LI' && node.matches(SELECTORS.messageRow)) rows.push(node);
                }
            }
            // Many rows at once means history loading, not somebody talking.
            if (rows.length === 0 || rows.length > 3) return;
            for (const row of rows) {
                if (!row.isConnected || row.nextElementSibling?.matches(SELECTORS.messageRow)) continue;
                const text = letters(contentOf(row)?.textContent ?? '');
                // The server's copy replacing the one in flight: hide it too.
                if (flight && performance.now() < flight.landsAt && text === flight.text) {
                    hide(row);
                    continue;
                }
                if (performance.now() - bootAt > 4000 && performance.now() - pathChangedAt > 1500) alertOn(row);
            }
        }

        return {
            handle: guard('burst', handle),
            noteSend,
            boom: guard('boom', boom),
            test: () => launch(safeQueryAll(SELECTORS.messageRow).pop() ?? null),
            untilNext: () => state.settings.burst.every - (sent % state.settings.burst.every),
            sentCount: () => sent,
            resetCount() {
                sent = 0;
                Storage.write(COUNT_KEY, 0);
            },
        };
    })();

    /* ================================================================
     * §9d  ROCKET LAUNCHER
     * While armed, each click or tap fires a rocket at that spot. The blast
     * punches a hole made of square chunks, which then fly back and rebuild.
     * One canvas, animating only while something is in the air.
     * ================================================================ */

    const Rocket = (() => {
        const FLIGHT = 0.55; // seconds
        const HANG = 1.1;
        const REBUILD = 0.9;
        const MAX_ACTIVE = 4;

        let canvas = null;
        let hud = null;
        let frameId = 0;
        let rockets = [];
        let timer = 0;

        const ease = (v) => 1 - (1 - v) ** 3;

        /** Colour of whatever is at this point, so the debris looks like that spot. */
        function colorAt(x, y) {
            let node = document.elementsFromPoint(x, y).find((el) => el !== uiHost);
            for (; node; node = node.parentElement) {
                const color = getComputedStyle(node).backgroundColor;
                if (color && color !== 'transparent' && !color.endsWith(', 0)')) return color;
            }
            return '#313338';
        }

        /** Cut a ragged circle of grid cells around the target. */
        function makeHole(x, y) {
            const cell = 22;
            const radius = 95;
            const chunks = [];
            for (let cx = -radius; cx <= radius; cx += cell) {
                for (let cy = -radius; cy <= radius; cy += cell) {
                    const distance = Math.hypot(cx, cy);
                    if (distance > radius * (0.75 + Math.random() * 0.35)) continue;
                    const angle = Math.atan2(cy, cx) + (Math.random() - 0.5) * 0.7;
                    const push = 90 + Math.random() * 220;
                    chunks.push({
                        x: x + cx - cell / 2, y: y + cy - cell / 2,
                        dx: Math.cos(angle) * push, dy: Math.sin(angle) * push,
                        spin: (Math.random() - 0.5) * 9,
                        delay: (1 - distance / radius) * 0.25, // edges snap back first
                        color: colorAt(x + cx, y + cy),
                    });
                }
            }
            return { cell, chunks };
        }

        function drawRocket(g, rocket, age) {
            const p = (age / FLIGHT) ** 2;
            const x = rocket.fromX + (rocket.x - rocket.fromX) * p;
            const y = rocket.fromY + (rocket.y - rocket.fromY) * p;
            const angle = Math.atan2(rocket.y - rocket.fromY, rocket.x - rocket.fromX);
            g.save();
            g.translate(x, y);
            g.rotate(angle);
            for (let i = 0; i < 9; i += 1) {
                g.fillStyle = ['#ffd60a', '#ff9500', '#ff3b30'][i % 3];
                g.globalAlpha = 1 - i / 10;
                const size = 9 - i * 0.7;
                g.fillRect(-24 - i * 9 - size / 2, (Math.random() - 0.5) * 8 - size / 2, size, size);
            }
            g.globalAlpha = 1;
            g.fillStyle = '#e8ecf5';
            g.fillRect(-18, -6, 30, 12);
            g.fillStyle = '#ff4d6d';
            g.beginPath();
            g.moveTo(12, -6);
            g.lineTo(26, 0);
            g.lineTo(12, 6);
            g.fill();
            g.fillRect(-20, -11, 9, 5);
            g.fillRect(-20, 6, 9, 5);
            g.restore();
        }

        /** Returns false once the screen is whole again. */
        function drawBlast(g, rocket, age) {
            const { cell, chunks } = rocket.hole;
            const rebuildAge = age - HANG;
            let open = 0;
            const flying = [];
            for (const chunk of chunks) {
                const back = clamp((rebuildAge - chunk.delay) / (REBUILD - 0.25), 0, 1);
                if (back >= 1) continue;
                open += 1;
                // The empty space behind the screen.
                g.fillStyle = '#000';
                g.fillRect(chunk.x - 1, chunk.y - 1, cell + 2, cell + 2);
                const out = ease(clamp(age / 0.5, 0, 1)) * (1 - ease(back));
                flying.push([chunk, out]);
            }
            for (const [chunk, out] of flying) {
                if (out <= 0) continue;
                g.save();
                g.translate(chunk.x + cell / 2 + chunk.dx * out, chunk.y + cell / 2 + chunk.dy * out);
                g.rotate(chunk.spin * out);
                g.fillStyle = chunk.color;
                g.fillRect(-cell / 2, -cell / 2, cell - 1, cell - 1);
                g.strokeStyle = 'rgba(255,255,255,.45)';
                g.strokeRect(-cell / 2, -cell / 2, cell - 1, cell - 1);
                g.restore();
            }
            if (age < 0.45) {
                const flash = 1 - age / 0.45;
                g.globalAlpha = flash;
                g.fillStyle = '#ffd60a';
                g.beginPath();
                g.arc(rocket.x, rocket.y, 40 + age * 260, 0, Math.PI * 2);
                g.fill();
                g.globalAlpha = 1;
            }
            return open > 0;
        }

        const frame = guard('rocketFrame', (now) => {
            if (!canvas) return;
            const g = canvas.getContext('2d');
            g.clearRect(0, 0, canvas.width, canvas.height);
            rockets = rockets.filter((rocket) => {
                const age = Math.max(0, (now - rocket.start) / 1000);
                if (age < FLIGHT) {
                    drawRocket(g, rocket, age);
                    return true;
                }
                if (!rocket.hole) {
                    rocket.hole = makeHole(rocket.x, rocket.y);
                    Burst.boom();
                }
                return drawBlast(g, rocket, age - FLIGHT);
            });
            frameId = rockets.length ? requestAnimationFrame(frame) : 0;
        });

        function fire(x, y) {
            if (!canvas || rockets.length >= MAX_ACTIVE) return;
            rockets.push({
                x, y, start: performance.now(), hole: null,
                fromX: Math.random() < 0.5 ? -40 : canvas.width + 40,
                fromY: canvas.height + 40,
            });
            if (!frameId) frameId = requestAnimationFrame(frame);
        }

        function disarm() {
            cancelAnimationFrame(frameId);
            clearTimeout(timer);
            frameId = 0;
            rockets = [];
            canvas?.remove();
            hud?.remove();
            canvas = null;
            hud = null;
        }

        function arm() {
            disarm();
            const root = ensureUiRoot();
            canvas = document.createElement('canvas');
            canvas.width = window.innerWidth;
            canvas.height = window.innerHeight;
            // Below the panel and launcher button, above Discord.
            canvas.style.cssText = 'position:fixed;inset:0;z-index:2147481000;cursor:crosshair;touch-action:none';
            canvas.addEventListener('pointerdown', guard('rocketFire', (event) => {
                event.preventDefault();
                fire(event.clientX, event.clientY);
            }));
            hud = h('div', { class: 'hud' }, h('span', { text: 'Rocket mode: click anywhere' }),
                button('Stop (Esc)', disarm, 'danger small'));
            root.append(canvas, hud);
        }

        return { arm, disarm, armed: () => canvas !== null };
    })();

    /* ================================================================
     * §9e  SYNC CLIENT
     * Talks to mystic-sync-server.mjs so friends running the script can see
     * each other's message styles. Only a message key (channel:message), a
     * random owner id and a font/color style are sent. Never message text,
     * names, or anything from your Discord account.
     * ================================================================ */

    const Sync = (() => {
        const OWNER_KEY = 'ldc.owner.v1';
        const POLL_MS = 6000;
        const MAX_PUSH_ON_START = 200;

        let owner = Storage.read(OWNER_KEY);
        if (typeof owner !== 'string' || !/^[a-f0-9]{32}$/.test(owner)) {
            owner = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
            Storage.write(OWNER_KEY, owner);
        }

        /** Styles other people shared: key -> edit. Kept in memory only. */
        const shared = new Map();
        let since = 0;
        let timer = 0;
        let failures = 0;
        let status = 'Off';

        const config = () => state.settings.share;
        /** Used when no room code is set: everyone without a code lands here. */
        const PUBLIC_ROOM = 'public-default-room';

        /**
         * Requests go through GM_xmlhttpRequest, which calls out from the
         * extension itself rather than the page, so the browser's usual
         * block on a plain http:// address from an https:// page (like
         * discord.com) does not apply here — a bare IP and port, such as a
         * Wispbyte/Pterodactyl address, works. The address just needs a host;
         * "http://" is assumed when no scheme is typed. Nothing but the
         * message id, a random id for you, and your font/color choices ever
         * leaves this browser, so the tradeoff is: an unencrypted http
         * address means that data (not your Discord account, not message
         * text) could be read by something between you and the server.
         */
        function baseUrl() {
            const raw = config().url.trim();
            if (!raw) return '';
            try {
                const url = new URL(/^\w+:\/\//.test(raw) ? raw : `http://${raw}`);
                return ['http:', 'https:'].includes(url.protocol) ? url.origin : '';
            } catch {
                return '';
            }
        }

        const roomCode = () => config().room || PUBLIC_ROOM;
        const ready = () => config().enabled && baseUrl() !== '';

        function http(method, path, body) {
            return new Promise((resolve, reject) => {
                const send = typeof GM_xmlhttpRequest === 'function' ? GM_xmlhttpRequest
                    : typeof GM !== 'undefined' ? GM.xmlHttpRequest : null;
                if (!send) {
                    reject(new Error('This userscript manager cannot make outside requests.'));
                    return;
                }
                send({
                    method,
                    url: `${baseUrl()}${path}`,
                    headers: { 'content-type': 'application/json', 'x-owner': owner },
                    data: body === undefined ? undefined : JSON.stringify(body),
                    timeout: 60000,
                    onload: (r) => resolve({ status: r.status, text: r.responseText }),
                    onerror: () => reject(new Error('Could not reach the server.')),
                    ontimeout: () => reject(new Error('The server took too long.')),
                });
            });
        }

        const stylePart = (edit) => ({ font: edit.font, color: edit.color, background: edit.background });

        async function push(key) {
            if (!ready() || !config().send) return;
            const edit = Edits.get(key);
            try {
                const result = edit
                    ? await http('PUT', `/rooms/${roomCode()}/styles/${key}`, { style: stylePart(edit) })
                    : await http('DELETE', `/rooms/${roomCode()}/styles/${key}`);
                if (result.status >= 400) throw new Error(`Server said ${result.status}.`);
            } catch (error) {
                log.warn('Sync push failed:', error);
                status = error.message;
            }
        }

        let online = null;

        async function pull() {
            if (!ready() || document.hidden) return;
            try {
                const result = await http('GET', `/rooms/${roomCode()}/styles?since=${since}`);
                if (result.status !== 200) throw new Error(`Server said ${result.status}.`);
                const data = JSON.parse(result.text);
                let changed = false;
                if (config().receive) {
                    for (const [key, item] of Object.entries(data.items ?? {})) {
                        if (!EDIT_KEY.test(key) || item.owner === owner) continue;
                        shared.set(key, sanitizeEdit({ ...item.style, updated: item.updated }));
                        changed = true;
                    }
                        for (const key of data.gone ?? []) changed = shared.delete(key) || changed;
                }
                since = Number(data.now) || since;
                online = Number.isFinite(data.online) ? data.online : online;
                failures = 0;
                status = config().receive
                    ? `Connected. ${shared.size} style(s) from friends.`
                    : 'Connected. Not showing friends\' styles.';
                if (changed) CssEngine.renderMessages();
            } catch (error) {
                failures += 1;
                status = error.message;
                log.warn('Sync pull failed:', error);
            }
        }

        /** Polling backs off after errors, so a dead server costs almost nothing. */
        function schedule() {
            clearTimeout(timer);
            if (!ready()) return;
            timer = setTimeout(guard('syncPoll', async () => {
                await pull();
                schedule();
            }), failures ? Math.min(60000, POLL_MS * 2 ** failures) : POLL_MS);
        }

        function restart() {
            clearTimeout(timer);
            shared.clear();
            since = 0;
            failures = 0;
            online = null;
            if (!ready()) {
                status = config().enabled ? 'Enter a server address (an IP and port, or a URL).' : 'Off';
                CssEngine.renderMessages();
                return;
            }
            status = 'Connecting...';
            CssEngine.renderMessages();
            // Share what you already have, then start listening.
            Promise.all(Object.keys(state.edits).slice(0, MAX_PUSH_ON_START).map(push)).then(pull).then(schedule);
        }

        async function test() {
            if (!baseUrl()) throw new Error('Enter a server address first (an IP and port, or a URL).');
            const send = typeof GM_xmlhttpRequest === 'function' ? GM_xmlhttpRequest
                : typeof GM !== 'undefined' ? GM.xmlHttpRequest : null;
            if (!send) throw new Error('This userscript manager cannot make outside requests.');
            return new Promise((resolve, reject) => send({
                method: 'GET', url: `${baseUrl()}/health`, timeout: 60000,
                onload: (r) => (r.status === 200 ? resolve() : reject(new Error(`Server said ${r.status}.`))),
                onerror: () => reject(new Error('Could not reach the server.')),
                ontimeout: () => reject(new Error('The server took too long.')),
            }));
        }

        return {
            push,
            restart,
            test,
            owner: () => owner,
            status: () => status,
            online: () => online,
            publicRoom: PUBLIC_ROOM,
            remove: (key) => push(key),
            /** Style rules for shared edits, unless you have your own edit for that message. */
            rules() {
                let css = '';
                for (const [key, edit] of shared) if (!state.edits[key]) css += editRules(key, edit);
                return css;
            },
        };
    })();

    /* ================================================================
     * §10  MASTER PANEL
     * ================================================================ */

    const Panel = (() => {
        let element = null;
        let body = null;
        let nav = null;
        let search = null;
        let resizeObserver = null;
        let stopPreview = null;

        const TABS = [
            ['home', 'Home', 'home', renderHomeTab],
            ['messages', 'Messages', 'chat', renderMessagesTab],
            ['logautodelete', 'Auto-deleter', 'trash', renderAutoDeleteTab],
            ['animation', 'Animation', 'play', renderAnimationTab],
            ['interface', 'Interface', 'brush', renderInterfaceTab],
            ['edits', 'Saved edits', 'list', renderEditsTab],
            ['data', 'Backup', 'data', renderDataTab],
            ['diagnostics', 'Advanced', 'tool', renderDiagnosticsTab],
            ['burst', 'Kaboom', 'play', renderBurstTab],
            ['rocket', 'Rockets', 'tool', renderRocketTab],
            ['log', 'Message log', 'list', renderLogTab],
            ['logstats', 'Stats', 'home', renderStatsTab],
            ['logalerts', 'Alerts', 'chat', renderAlertsTab],
            ['logsetup', 'Log settings', 'tool', renderLogSetupTab],
            ['logsync', 'Sync server', 'data', renderSyncTab],
        ];

        const groupOf = (id) => (id.startsWith('log') ? 'ss' : 'cs');
        const pages = (group) => TABS.filter(([id]) => groupOf(id) === group);
        let groupSwitch = null;

        const hint = (text) => h('p', { class: 'hint', text });

        const THEME_FALLBACKS = Object.freeze({
            rail: '#1e1f22', sidebar: '#2b2d31', channelText: '#949ba4', channelSelected: '#404249',
            chat: '#313338', members: '#2b2d31', input: '#383a40', inputText: '#dbdee1',
            header: '#313338', headerText: '#f2f3f5', accent: '#5865f2', mention: '#c9cdfb', link: '#00a8fc',
        });

        /* ---------- Home tab ---------- */

        function renderHomeTab() {
            const s = state.settings;
            const stat = (value, label) => h('div', { class: 'stat' }, h('b', { text: value }), h('span', { text: label }));
            const combo = [s.hotkey.ctrl && 'Ctrl', s.hotkey.shift && 'Shift', s.hotkey.alt && 'Alt',
                s.hotkey.code.replace(/^(Key|Digit)/, '')].filter(Boolean).join(' + ');
            return [
                h('div', { class: 'stats' },
                    stat(String(Edits.count()), 'Styled messages'),
                    stat(s.theme.enabled ? 'On' : 'Off', 'Interface theme'),
                    stat(s.animation.enabled ? 'On' : 'Off', 'Animation')),
                card('Friend sync',
                    hint(Sync.status()),
                    Sync.online() !== null ? hint(`${Sync.online()} other device(s) active in this room.`) : null),
                card('Quick switches',
                    toggleRow('Interface theme', s.theme.enabled,
                        (v) => { updateSettings((d) => { d.theme.enabled = v; }); show('home'); }),
                    toggleRow('Delete and retype', s.animation.enabled, (v) => {
                        updateSettings((d) => { d.animation.enabled = v; });
                        if (!v) Animator.cancelAll();
                        show('home');
                    }),
                    toggleRow('"Custom Local Edit" in message menus', s.contextMenuEnabled,
                        (v) => updateSettings((d) => { d.contextMenuEnabled = v; }))),
                card('How to style one message',
                    hint('Right-click a message, or open its "..." menu, then choose Custom Local Edit.'),
                    h('p', { class: 'hint' }, 'Open or close this panel with ', h('kbd', { text: combo }), '.')),
                card('Start over',
                    hint('Removes every message edit and setting. You get an Undo button for 10 seconds.'),
                    h('div', { class: 'buttons' }, confirmButton('Reset everything to normal', resetEverything))),
            ];
        }

        /* ---------- Messages tab ---------- */

        function renderMessagesTab() {
            const s = state.settings;
            const { box, sample } = chatPreview('The quick brown fox jumps over the lazy dog. 0123456789');
            const repaint = () => paintPreview(sample, {
                font: state.settings.font,
                color: state.settings.colors.text,
                background: state.settings.colors.background,
            });
            const setFont = (key, value) => {
                updateSettings((d) => { d.font[key] = value; });
                repaint();
            };
            const setColor = (key, value) => {
                updateSettings((d) => { d.colors[key] = value; });
                repaint();
            };
            repaint();
            return [
                box,
                card('Font for all messages',
                    selectRow('Font', FONT_STACKS, s.font.family, (v) => setFont('family', v)),
                    rangeRow('Size', { min: 0, max: 32, value: s.font.size, off: 0 }, (v) => setFont('size', v)),
                    selectRow('Weight', FONT_WEIGHTS, s.font.weight, (v) => setFont('weight', v)),
                    segmentedRow('Style', FONT_STYLES, s.font.style, (v) => setFont('style', v))),
                card('Colors for all messages',
                    colorRow('Text', s.colors.text, (v) => setColor('text', v), '#dbdee1'),
                    swatches((color) => { setColor('text', color); show('messages'); }),
                    colorRow('Background', s.colors.background, (v) => setColor('background', v), '#313338'),
                    colorRow('Links', s.colors.accent, (v) => setColor('accent', v), '#00a8fc'),
                    hint('A custom local edit on a single message overrides these.')),
                h('div', { class: 'buttons' }, button('Reset message style', () => {
                    updateSettings((d) => {
                        d.font = clone(DEFAULT_SETTINGS.font);
                        d.colors = clone(DEFAULT_SETTINGS.colors);
                    });
                    show('messages');
                }, 'ghost')),
            ];
        }

        /* ---------- Auto-deleter tab ---------- */

        function renderAutoDeleteTab() {
            const a = state.settings.autoDelete;
            const choices = {
                '10000': '10 seconds', '30000': '30 seconds', '60000': '1 minute',
                '300000': '5 minutes', '900000': '15 minutes', '3600000': '1 hour',
                '86400000': '24 hours',
            };
            return [
                card('Delete my own new messages',
                    toggleRow('Enable auto-deletion', a.enabled, (v) => updateSettings((d) => { d.autoDelete.enabled = v; })),
                    selectRow('Keep messages for', choices, String(a.delayMs), (v) => updateSettings((d) => { d.autoDelete.delayMs = Number(v); })),
                    hint('Safety: off by default. It only attempts deletion when Discord itself displays the “Delete Message” action for that message (the UI ownership check). It only queues newly inserted messages whose displayed timestamp is within 30 seconds. Existing history is not queued.'),
                    hint('Discord UI changes can prevent a deletion; the script will leave the message alone if it cannot find the expected menu or confirmation button. Keep this disabled until you have tested it with a harmless message.')),
            ];
        }

        /* ---------- Animation tab ---------- */

        const SPEEDS = Object.freeze({
            Relaxed: { deleteMs: 40, typeMs: 70, pauseMs: 500 },
            Normal: { deleteMs: 18, typeMs: 32, pauseMs: 250 },
            Fast: { deleteMs: 8, typeMs: 14, pauseMs: 100 },
        });

        function runPreview(sample, text) {
            stopPreview?.();
            stopPreview = Animator.preview(sample, text, text);
        }

        function renderAnimationTab() {
            const a = state.settings.animation;
            const set = (key, value) => updateSettings((d) => { d.animation[key] = value; });
            const text = 'Watch me disappear and come right back.';
            const { box, sample } = chatPreview(text);
            return [
                box,
                h('div', { class: 'buttons' }, button('Play preview', () => runPreview(sample, text), 'primary')),
                card('Behavior',
                    toggleRow('Enable delete and retype', a.enabled, (v) => {
                        set('enabled', v);
                        if (!v) Animator.cancelAll();
                    }),
                    toggleRow('Replay when an edited message appears', a.automatic, (v) => {
                        set('automatic', v);
                        Watcher.resetReplayMemory();
                        Watcher.scan();
                    }),
                    toggleRow('Allow motion even if the system reduces it', a.ignoreReducedMotion,
                        (v) => { set('ignoreReducedMotion', v); show('animation'); }),
                    prefersReducedMotion()
                        ? hint('Your system asks for reduced motion. Apply and Play still animate; auto-replay needs the switch above.')
                        : null),
                card('Look',
                    segmentedRow('Unit', { char: 'Characters', word: 'Words' }, a.unit,
                        (v) => { set('unit', v); runPreview(sample, text); }),
                    segmentedRow('Effect', { typewriter: 'Typewriter', fade: 'Fade', glitch: 'Glitch' }, a.style,
                        (v) => { set('style', v); runPreview(sample, text); }),
                    toggleRow('Typing cursor', a.cursor,
                        (v) => { set('cursor', v); runPreview(sample, text); })),
                card('Timing',
                    h('div', { class: 'buttons' }, Object.entries(SPEEDS).map(([name, values]) =>
                        button(name, () => {
                            updateSettings((d) => Object.assign(d.animation, values));
                            show('animation');
                        }, 'ghost small'))),
                    rangeRow('Delete step', { min: 2, max: 200, value: a.deleteMs, unit: ' ms' },
                        (v) => set('deleteMs', v)),
                    rangeRow('Type step', { min: 2, max: 300, value: a.typeMs, unit: ' ms' },
                        (v) => set('typeMs', v)),
                    rangeRow('Pause', { min: 0, max: 2000, step: 50, value: a.pauseMs, unit: ' ms' },
                        (v) => set('pauseMs', v))),
            ];
        }

        /* ---------- Interface tab ---------- */

        /** Tiny drawing of the Discord layout in a theme's colours. */
        function miniature(colors) {
            const c = { ...THEME_FALLBACKS, ...colors };
            const bar = (color, width) => h('i', { style: `background:${color};width:${width}` });
            return h('div', { class: 'mini' },
                h('div', { style: `background:${c.rail}` }, bar(c.accent, '100%'), bar(c.channelSelected, '100%')),
                h('div', { style: `background:${c.sidebar}` },
                    bar(c.channelText, '80%'), bar(c.channelSelected, '100%'), bar(c.channelText, '60%')),
                h('div', { style: `background:${c.chat}` },
                    bar(c.headerText, '40%'), bar(c.inputText, '85%'), bar(c.link, '55%'), bar(c.input, '100%')));
        }

        const sameColors = (a, b) => JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());

        function themeCard(name, colors) {
            const theme = state.settings.theme;
            const active = theme.enabled
                ? sameColors(theme.colors, colors)
                : Object.keys(colors).length === 0;
            return h('button', {
                type: 'button', class: 'theme-card', 'aria-pressed': String(active),
                onclick: () => {
                    updateSettings((d) => {
                        d.theme.colors = clone(colors);
                        d.theme.enabled = Object.keys(colors).length > 0;
                    });
                    show('interface');
                },
            }, miniature(colors), h('span', { text: name }));
        }

        const setMotion = (key, value) => updateSettings((d) => { d.motion[key] = value; });
        const motionFlag = (label, key) => toggleRow(label, state.settings.motion[key], (v) => setMotion(key, v));

        function renderInterfaceTab() {
            const theme = state.settings.theme;
            const change = (mutator) => updateSettings((d) => {
                mutator(d.theme);
                d.theme.enabled = true;
            });
            const picker = ([key, label]) => colorRow(label, theme.colors[key] ?? '', (value) => change((t) => {
                if (value) t.colors[key] = value;
                else delete t.colors[key];
            }), THEME_FALLBACKS[key]);
            const group = (title, keys) => card(title,
                ...THEME_COLOR_FIELDS.filter(([key]) => keys.includes(key)).map(picker));
            const slider = (label, key, max) => rangeRow(label, { min: -1, max, value: theme[key], off: -1 },
                (v) => change((t) => { t[key] = v; }));
            const flag = (label, key) => toggleRow(label, theme[key], (v) => change((t) => { t[key] = v; }));
            const mine = state.settings.myThemes;
            const nameInput = h('input', { type: 'text', maxlength: 24, placeholder: 'Theme name', 'aria-label': 'Theme name' });

            return [
                card('Themes',
                    h('div', { class: 'themes' },
                        Object.entries(THEME_PRESETS).map(([name, colors]) => themeCard(name, colors)),
                        mine.map((t) => themeCard(t.name, t.colors))),
                    h('div', { class: 'buttons' }, nameInput,
                        button('Save current colors', () => {
                            const name = nameInput.value.trim();
                            if (!name || Object.keys(state.settings.theme.colors).length === 0) {
                                toast('Pick some colors and type a name first.', true);
                                return;
                            }
                            updateSettings((d) => {
                                d.myThemes = d.myThemes.filter((t) => t.name !== name);
                                d.myThemes.push({ name, colors: clone(d.theme.colors) });
                            });
                            show('interface');
                        }, 'small'),
                        mine.length ? confirmButton('Delete my themes', () => {
                            updateSettings((d) => { d.myThemes = []; });
                            show('interface');
                        }) : null)),
                group('Sidebar and channels', ['rail', 'sidebar', 'channelText', 'channelSelected']),
                group('Messages and members', ['chat', 'members', 'mention', 'link']),
                group('Message box and top bar', ['input', 'inputText', 'header', 'headerText']),
                group('Accent', ['accent']),
                card('Spacing and density',
                    slider('Message area padding', 'chatPadding', 64),
                    slider('Message box corners', 'inputRadius', 28),
                    slider('Channel spacing', 'channelSpacing', 12),
                    flag('Compact mode', 'compact'),
                    flag('Hide member list', 'hideMembers'),
                    flag('Hide gift button', 'hideGiftButtons')),
                card('Server icons',
                    segmentedRow('Shape', { default: 'Discord', rounded: 'Rounded', circle: 'Circle' },
                        state.settings.iconShape, (v) => updateSettings((d) => { d.iconShape = v; }))),
                card('Discord animations',
                    motionFlag('Animate the interface', 'discord'),
                    motionFlag('Messages slide in', 'messages'),
                    motionFlag('Hover effects', 'hover'),
                    motionFlag('Menus and dialogs pop open', 'popups'),
                    segmentedRow('Speed', { slow: 'Slow', normal: 'Normal', fast: 'Fast' }, state.settings.motion.speed,
                        (v) => setMotion('speed', v)),
                    motionFlag('Animate even if the system reduces motion', 'force')),
                card('MYSTIC loading screen',
                    motionFlag('Show when Discord loads', 'splash'),
                    motionFlag('Play the loading sound', 'sound'),
                    rangeRow('Loading sound volume', { min: 0, max: 100, step: 5, value: state.settings.motion.volume, unit: '%' },
                        (v) => setMotion('volume', v)),
                    h('div', { class: 'buttons' },
                        button('Preview loading screen', () => Splash.show(), 'primary'),
                        button('Test sound', async () => {
                            const started = await Jingle.play();
                            if (state.settings.motion.volume === 0) toast('Volume is at 0%.', true);
                            else if (started) toast(`Playing via ${Jingle.method}. Silent? Check the tab, system volume and output device.`);
                            else toast('The browser blocked audio for this site.', true);
                        }, 'ghost'))),
                card('Panel animations',
                    motionFlag('Animate this panel', 'panel'),
                    segmentedRow('Opening style', { rise: 'Rise', zoom: 'Zoom', slide: 'Slide' },
                        state.settings.motion.panelStyle, (v) => {
                            setMotion('panelStyle', v);
                            // Replay the entrance so the choice is visible.
                            element.classList.remove('open');
                            setTimeout(() => element.classList.add('open'), 280);
                        })),
                h('div', { class: 'buttons' }, confirmButton('Reset interface', () => {
                    updateSettings((d) => { d.theme = clone(DEFAULT_SETTINGS.theme); });
                    show('interface');
                    toast('Interface restored.');
                })),
            ];
        }

        /* ---------- Saved edits tab ---------- */

        function editItem([key, edit]) {
            const mounted = findMessage(key);
            const preview = edit.text.slice(0, 80)
                || mounted?.content?.textContent.slice(0, 80)
                || `Message ${key.split(':')[1]} (not on screen)`;
            const details = [
                FONT_STACKS[edit.font.family] !== 'Discord default' ? FONT_STACKS[edit.font.family] : '',
                edit.font.size ? `${edit.font.size}px` : '',
                new Date(edit.updated).toLocaleDateString(),
            ].filter(Boolean).join(', ');
            return h('div', { class: 'edit-item' },
                h('span', { class: 'dot', style: `background:${edit.color || edit.background || 'transparent'}` }),
                h('div', { class: 'text' }, h('div', { text: preview }), h('div', { class: 'hint', text: details })),
                mounted ? iconButton('play', 'Play animation', () => {
                    const problem = Animator.play(key);
                    if (problem) toast(problem, true);
                }) : null,
                mounted ? iconButton('pencil', 'Edit', () => Editor.open(key)) : null,
                iconButton('trash', 'Remove edit', () => {
                    Animator.cancel(key);
                    Edits.remove(key);
                    show('edits');
                    actionToast('Edit removed.', 'Undo', () => {
                        Edits.set(key, edit);
                        refresh();
                    });
                }, 'danger'));
        }

        function renderEditsTab() {
            const entries = Object.entries(state.edits).sort((a, b) => b[1].updated - a[1].updated);
            if (entries.length === 0) {
                return [h('div', { class: 'empty', text: 'No styled messages yet. Right-click a message and choose Custom Local Edit.' })];
            }
            return [
                hint(`Showing ${Math.min(entries.length, 100)} of ${entries.length}, newest first.`),
                ...entries.slice(0, 100).map(editItem),
                h('div', { class: 'buttons' }, confirmButton('Clear all local edits', () => {
                    Animator.cancelAll();
                    Edits.clear();
                    show('edits');
                })),
            ];
        }

        /* ---------- Backup tab ---------- */

        function download(filename, text) {
            const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
            const link = h('a', { href: url, download: filename });
            uiRoot.append(link);
            link.click();
            link.remove();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
        }

        async function copyText(text) {
            if (typeof GM_setClipboard === 'function') GM_setClipboard(text, 'text');
            else await navigator.clipboard.writeText(text);
        }

        function renderDataTab() {
            const box = h('textarea', { 'aria-label': 'Settings JSON', placeholder: 'Paste exported JSON here to import it', spellcheck: 'false' });
            const runImport = (text) => {
                try {
                    const count = importData(text);
                    toast(`Imported settings and ${count} edit(s).`);
                    show('data');
                } catch (error) {
                    log.warn('Import rejected:', error);
                    toast(error.message, true);
                }
            };
            const file = h('input', {
                type: 'file', accept: '.json,application/json', hidden: true,
                onchange: async () => {
                    const chosen = file.files?.[0];
                    file.value = '';
                    if (!chosen) return;
                    if (chosen.size > 5 * 1024 * 1024) {
                        toast('File is larger than 5 MB.', true);
                        return;
                    }
                    try {
                        runImport(await chosen.text());
                    } catch (error) {
                        log.error('Could not read file:', error);
                        toast('Could not read that file.', true);
                    }
                },
            });
            return [
                card('Export',
                    hint(`${Edits.count()} saved message edit(s). Storage: ${Storage.backend}.`),
                    h('div', { class: 'buttons' },
                        button('Download backup', () => download('discord-local-customizer.json', exportData()), 'primary'),
                        button('Copy to clipboard', async () => {
                            try {
                                await copyText(exportData());
                                toast('Copied.');
                            } catch (error) {
                                log.warn('Clipboard failed:', error);
                                box.value = exportData();
                                toast('Clipboard blocked. The JSON is in the box.', true);
                            }
                        }))),
                card('Import',
                    box,
                    h('div', { class: 'buttons' },
                        button('Import pasted JSON', () => runImport(box.value)),
                        button('Choose file', () => file.click(), 'ghost'),
                        file)),
                card('Reset',
                    h('div', { class: 'buttons' }, confirmButton('Reset everything to normal', resetEverything))),
            ];
        }

        /* ---------- Advanced tab ---------- */

        function renderDiagnosticsTab() {
            const s = state.settings;
            const checks = Object.entries(SELECTORS)
                .filter(([name]) => !['contextMenu', 'menuItem', 'mention', 'selectedRow'].includes(name))
                .map(([name, selector]) => {
                    const count = safeQueryAll(selector).length;
                    return h('div', { class: 'status' },
                        h('span', { text: name }),
                        h('span', { class: count ? 'ok' : 'missing', text: count ? `${count} found` : 'not found' }));
                });
            const letters = {};
            for (const c of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') letters[`Key${c}`] = c;
            const setKey = (key, value) => updateSettings((d) => { d.hotkey[key] = value; });
            return [
                card('Panel shortcut',
                    toggleRow('Ctrl', s.hotkey.ctrl, (v) => setKey('ctrl', v)),
                    toggleRow('Shift', s.hotkey.shift, (v) => setKey('shift', v)),
                    toggleRow('Alt', s.hotkey.alt, (v) => setKey('alt', v)),
                    selectRow('Key', letters, s.hotkey.code, (v) => setKey('code', v)),
                    hint('Ctrl+Shift+M is also Discord\'s mute shortcut. Pick another key to get mute back.'),
                    toggleRow('Show the launcher button', s.launcherVisible,
                        (v) => updateSettings((d) => { d.launcherVisible = v; }))),
                card('Selector health',
                    hint('"Not found" is normal for parts that are not on screen.'),
                    ...checks,
                    h('div', { class: 'buttons' }, button('Check again', () => show('diagnostics'), 'small'))),
                card('Recent problems',
                    h('div', { class: 'problems', text: recentProblems.join('\n') || 'None' })),
            ];
        }

        /* ---------- SS: message log ---------- */

        const clock = (ms) => new Date(ms).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
        const dayName = (ms) => new Date(ms).toLocaleDateString(undefined, { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });

        /** The same name always gets the same colour. */
        const hue = (text) => Array.from(text).reduce((sum, c) => (sum * 31 + c.codePointAt(0)) % 360, 7);
        const avatar = (name) => h('span', { class: 'initial', style: `background:hsl(${hue(name)} 55% 45%)`, text: (Array.from(name)[0] ?? '?').toUpperCase() });

        function renderLogTab() {
            const all = Logger.all().map((e) => ({ ...e, at: Logger.sentAt(e.id) })).sort((a, b) => b.at - a.at);
            const list = h('div', {});
            const choices = (label, values) => ({ '': label, ...Object.fromEntries([...new Set(values)].sort().map((v) => [v, v])) });
            const picker = (label, values) => {
                const select = h('select', { 'aria-label': label },
                    Object.entries(choices(label, values)).map(([value, text]) => h('option', { value, text })));
                return select;
            };
            const server = picker('All servers', all.map((e) => e.server));
            const channel = picker('All channels', all.map((e) => e.channel));
            const search = h('input', { type: 'text', placeholder: 'Search words or names', 'aria-label': 'Search log' });
            let limit = 60;

            const draw = () => {
                const query = search.value.trim().toLowerCase();
                const found = all.filter((e) => (!server.value || e.server === server.value)
                    && (!channel.value || e.channel === channel.value)
                    && (!query || `${e.author} ${e.text}`.toLowerCase().includes(query)));
                const nodes = [hint(`${found.length} message(s), newest first`)];
                let day = '';
                let place = '';
                for (const e of found.slice(0, limit)) {
                    const thisDay = dayName(e.at);
                    const thisPlace = `${e.server}  ›  ${e.channel}`;
                    if (thisDay !== day) {
                        nodes.push(h('div', { class: 'day', text: thisDay }));
                        place = '';
                    }
                    if (thisPlace !== place) nodes.push(h('div', { class: 'place', text: thisPlace }));
                    day = thisDay;
                    place = thisPlace;
                    nodes.push(h('div', { class: 'line' }, avatar(e.author),
                        h('div', { class: 'line-body' },
                            h('div', {}, h('b', { text: e.author, style: `color:hsl(${hue(e.author)} 75% 70%)` }),
                                h('time', { text: clock(e.at) })),
                            h('div', { class: 'entry-text', text: e.text }))));
                }
                if (found.length > limit) {
                    nodes.push(button('Show 60 more', () => {
                        limit += 60;
                        draw();
                    }, 'ghost'));
                }
                list.replaceChildren(...nodes);
            };
            let wait = 0;
            search.addEventListener('input', () => {
                clearTimeout(wait);
                wait = setTimeout(draw, 200);
            });
            server.addEventListener('change', draw);
            channel.addEventListener('change', draw);
            draw();
            return [
                state.settings.log.enabled ? null : h('div', { class: 'empty', text: 'Logging is off. Turn it on under Log settings.' }),
                h('div', { class: 'filters' }, server, channel, search, button('Refresh', () => show('log'), 'small')),
                list,
            ];
        }

        function renderLogSetupTab() {
            return [
                card('Message log',
                    toggleRow('Log messages I see', state.settings.log.enabled, (v) => {
                        updateSettings((d) => { d.log.enabled = v; });
                        Logger.scan();
                    }),
                    hint('Covers every server and DM you open while this is on. Channels you never open are not logged.'),
                    hint(`${Logger.count()} stored (newest 2,000 kept).`),
                    h('div', { class: 'buttons' },
                        button('Export log', () => download('discord-message-log.json', JSON.stringify(
                            Logger.all().map((e) => ({ ...e, sent: new Date(Logger.sentAt(e.id)).toISOString() })), null, 2)), 'primary'),
                        confirmButton('Clear log', () => {
                            Logger.clear();
                            show('logsetup');
                        }))),
                card('Screenshots',
                    hint('Not available. Discord and your browser are never told when anyone takes a screenshot.')),
            ];
        }

        /* ---------- CS: message launcher ---------- */

        function renderBurstTab() {
            const b = state.settings.burst;
            const set = (key, value) => updateSettings((d) => { d.burst[key] = value; });
            return [
                card('Fly in and explode',
                    toggleRow('Enabled', b.enabled, (v) => set('enabled', v)),
                    rangeRow('Every how many messages I send', { min: 1, max: 50, value: b.every, unit: '' },
                        (v) => set('every', v)),
                    toggleRow('Show countdown after each send', b.counter, (v) => set('counter', v)),
                    hint(`${Burst.sentCount()} counted so far. ${Burst.untilNext()} to go.`),
                    h('div', { class: 'buttons' },
                        button('Launch a test', () => Burst.test(), 'primary'),
                        button('Restart count', () => {
                            Burst.resetCount();
                            show('burst');
                        }, 'ghost'))),
                card('Style',
                    selectRow('Flies in from', { left: 'Left', right: 'Right', top: 'Top', bottom: 'Bottom', random: 'Random' },
                        b.from, (v) => set('from', v)),
                    segmentedRow('Explosion', { small: 'Small', big: 'Big', huge: 'Huge' }, b.power, (v) => set('power', v)),
                    segmentedRow('Colors', { fire: 'Fire', neon: 'Neon', ice: 'Ice', rainbow: 'Rainbow' }, b.colors,
                        (v) => set('colors', v)),
                    rangeRow('Flight time', { min: 300, max: 2500, step: 100, value: b.flightMs, unit: ' ms' },
                        (v) => set('flightMs', v)),
                    toggleRow('Screen shake', b.shake, (v) => set('shake', v)),
                    toggleRow('Boom sound', b.sound, (v) => set('sound', v))),
            ];
        }

        /* ---------- SS: stats and alerts ---------- */

        /** Vertical bars with a label under each. */
        function columns(values, labels) {
            const max = Math.max(1, ...values);
            return h('div', { class: 'columns' }, values.map((value, i) => h('div', { class: 'column', title: `${labels[i] || i}: ${value}` },
                h('em', { text: value ? String(value) : '' }),
                h('i', { style: `height:${Math.round((value / max) * 80)}px` }),
                h('span', { text: labels[i] }))));
        }

        function renderStatsTab() {
            const entries = Logger.all().map((e) => ({ ...e, at: Logger.sentAt(e.id) }));
            if (entries.length === 0) {
                return [h('div', { class: 'empty', text: 'No logged messages yet. Turn logging on under Log settings.' })];
            }
            const total = entries.length;
            const tally = (keyOf) => {
                const counts = new Map();
                for (const e of entries) counts.set(keyOf(e), (counts.get(keyOf(e)) ?? 0) + 1);
                return [...counts].sort((a, b) => b[1] - a[1]);
            };
            const hours = new Array(24).fill(0);
            for (const e of entries) hours[new Date(e.at).getHours()] += 1;
            const days = Array.from({ length: 7 }, (_, i) => {
                const date = new Date();
                date.setDate(date.getDate() - (6 - i));
                return date;
            });
            const perDay = days.map((d) => entries.filter((e) => new Date(e.at).toDateString() === d.toDateString()).length);
            const busiest = hours.indexOf(Math.max(...hours));
            const servers = tally((e) => e.server);
            const people = tally((e) => e.author);

            // Donut showing each server's share.
            let used = 0;
            const slices = servers.map(([name, count], i) => {
                const from = used;
                used += (count / total) * 360;
                return { name, count, color: `hsl(${(i * 67 + 235) % 360} 70% 62%)`, from, to: used };
            });
            const donut = h('div', {
                class: 'donut',
                style: `background:conic-gradient(${slices.map((x) => `${x.color} ${x.from}deg ${x.to}deg`).join(',')})`,
            }, h('b', { text: String(total) }));
            const legend = h('div', { class: 'legend' }, slices.slice(0, 6).map((x) => h('div', {},
                h('i', { style: `background:${x.color}` }),
                h('span', { text: `${x.name}: ${x.count} (${Math.round((x.count / total) * 100)}%)` }))));

            const board = (title, ranked, withAvatar) => card(title, ...ranked.slice(0, 5).map(([name, count], i) => h('div', { class: 'rank' },
                h('div', { class: 'entry-head' },
                    h('div', { class: 'who' }, h('span', { text: `${i + 1}.` }), withAvatar ? avatar(name) : null, h('b', { text: name })),
                    h('span', { text: `${count} · ${Math.round((count / total) * 100)}%` })),
                h('i', { style: `width:${Math.round((count / ranked[0][1]) * 100)}%` }))));

            return [
                h('p', { class: 'summary', text: `${total} messages logged. Most are from ${people[0][0]}, the busiest server is ${servers[0][0]}, and ${busiest}:00 is the busiest hour.` }),
                card('Last 7 days', columns(perDay, days.map((d) => d.toLocaleDateString(undefined, { weekday: 'short' })))),
                card('Time of day', columns(hours, hours.map((_, i) => (i % 6 === 0 ? `${i}h` : '')))),
                card('Share by server', h('div', { class: 'share' }, donut, legend)),
                board('Top people', people, true),
                board('Top channels', tally((e) => `${e.server} › ${e.channel}`), false),
            ];
        }

        /* ---------- CS: rocket launcher ---------- */

        function renderRocketTab() {
            return [
                card('Rocket launcher',
                    hint('Arm it, then click or tap anywhere. Each rocket blows a hole in the screen that rebuilds itself.'),
                    hint('While armed, clicks fire rockets and do not reach Discord. Press Escape to stop.'),
                    h('div', { class: 'buttons' }, button('Arm rockets', () => {
                        toggle(false);
                        Rocket.arm();
                    }, 'primary'))),
            ];
        }

        function renderAlertsTab() {
            const a = state.settings.alerts;
            const words = h('input', { type: 'text', maxlength: 200, placeholder: 'mystic, giveaway, update', 'aria-label': 'Keywords' });
            words.value = a.words;
            words.addEventListener('input', () => updateSettings((d) => { d.alerts.words = words.value; }));
            return [
                card('Keyword alerts',
                    toggleRow('Enabled', a.enabled, (v) => updateSettings((d) => { d.alerts.enabled = v; })),
                    h('p', { class: 'hint', text: 'Separate words with commas.' }),
                    words,
                    hint('Flashes a new message and pops a notice. Only watches the channel you have open.')),
            ];
        }

        /* ---------- SS: sync server ---------- */

        function renderSyncTab() {
            const s = state.settings.share;
            const url = h('input', { type: 'text', placeholder: '78.154.103.15:17409 or a URL', 'aria-label': 'Server address', maxlength: 200 });
            const room = h('input', { type: 'text', placeholder: 'leave blank for the shared public room', 'aria-label': 'Room code (optional)', maxlength: 40 });
            url.value = s.url;
            room.value = s.room;
            const status = h('p', { class: 'hint', text: Sync.status() });
            const online = Sync.online();
            const save = () => {
                updateSettings((d) => {
                    d.share.url = url.value.trim();
                    d.share.room = room.value.trim().replace(/[^A-Za-z0-9_-]/g, '');
                });
                room.value = state.settings.share.room;
                Sync.restart();
                status.textContent = Sync.status();
            };
            return [
                card('Share message styles with friends',
                    toggleRow('Connect', s.enabled, (v) => {
                        updateSettings((d) => { d.share.enabled = v; });
                        Sync.restart();
                        status.textContent = Sync.status();
                    }),
                    row('Server (IP:port or a URL)', url),
                    row('Room code (optional)', room),
                    h('div', { class: 'buttons' },
                        button('Save and connect', save, 'primary'),
                        button('Test server', async () => {
                            try {
                                await Sync.test();
                                toast('Server reachable.');
                            } catch (error) {
                                toast(error.message, true);
                            }
                        }, 'ghost')),
                    status,
                    online !== null ? hint(`${online} other device(s) active in this room right now.`) : null,
                    hint('No room code shares one open room with anyone else who also leaves it blank. Set the same private code as your friends to keep it to just your group.')),
                card('Privacy',
                    toggleRow('Share my styles with others in the room', s.send,
                        (v) => updateSettings((d) => { d.share.send = v; })),
                    toggleRow("See other people's styles", s.receive, (v) => {
                        updateSettings((d) => { d.share.receive = v; });
                        CssEngine.renderMessages();
                    }),
                    hint('Turning off "See other people\'s styles" still connects you and can still share yours, it just stops showing theirs.')),
                card('What gets sent',
                    hint('Only the message id, a random id for your device, and your font/color choices. Never message text, usernames, your log or anything from your Discord account.'),
                    hint(`Addresses without "https://" (like a bare IP and port) are sent as-is over plain http by this script directly, not through the page, so the connection is not encrypted — fine for style data, but do not reuse this server for anything sensitive.`)),
            ];
        }

        /* ---------- Search ---------- */

        /** Hide rows and cards on the current page that do not mention the query. */
        function applySearch() {
            const query = search.value.trim().toLowerCase();
            for (const section of body.querySelectorAll('.card')) {
                const title = section.querySelector('h3')?.textContent.toLowerCase() ?? '';
                const rows = Array.from(section.querySelectorAll('.row'));
                let visible = 0;
                for (const line of rows) {
                    const match = !query || title.includes(query) || line.textContent.toLowerCase().includes(query);
                    line.classList.toggle('filtered', !match);
                    if (match) visible += 1;
                }
                const hit = !query || visible > 0 || section.textContent.toLowerCase().includes(query);
                section.classList.toggle('filtered', !hit);
            }
        }

        /* ---------- Window management ---------- */

        function show(tabId) {
            const tab = TABS.find(([id]) => id === tabId) ?? TABS[0];
            const [id, label, , render] = tab;
            const scroll = state.settings.panel.tab === id ? body.scrollTop : 0;
            stopPreview?.();
            state.settings.panel.tab = id;
            saveSettings();
            for (const node of nav.querySelectorAll('.tab')) {
                node.setAttribute('aria-selected', String(node.dataset.tab === id));
                node.hidden = groupOf(node.dataset.tab) !== groupOf(id);
            }
            for (const node of groupSwitch.children) {
                node.setAttribute('aria-pressed', String(node.dataset.group === groupOf(id)));
            }
            body.replaceChildren(h('h3', { class: 'page-title', text: label }), ...render().filter(Boolean));
            applySearch();
            body.scrollTop = scroll;
        }

        /** Re-render the open page after data changed elsewhere. */
        function refresh() {
            if (element?.classList.contains('open')) show(state.settings.panel.tab);
        }

        /** Keep the window reachable after a resize of the browser. */
        function place(x, y) {
            const left = clamp(x, 8, Math.max(8, window.innerWidth - element.offsetWidth - 8));
            const top = clamp(y, 8, Math.max(8, window.innerHeight - element.offsetHeight - 8));
            element.style.left = `${left}px`;
            element.style.top = `${top}px`;
        }

        /** Pointer-capture dragging, throttled to one move per frame. */
        function makeDraggable(handle) {
            let drag = null;
            let frame = 0;
            handle.addEventListener('pointerdown', guard('dragStart', (event) => {
                if (event.button !== 0 || event.target.closest('button, input, .segmented')) return;
                const box = element.getBoundingClientRect();
                drag = { dx: event.clientX - box.left, dy: event.clientY - box.top };
                handle.setPointerCapture(event.pointerId);
                event.preventDefault();
            }));
            handle.addEventListener('pointermove', guard('drag', (event) => {
                if (!drag) return;
                const { clientX, clientY } = event;
                cancelAnimationFrame(frame);
                frame = requestAnimationFrame(() => {
                    if (drag) place(clientX - drag.dx, clientY - drag.dy);
                });
            }));
            const end = guard('dragEnd', () => {
                if (!drag) return;
                drag = null;
                cancelAnimationFrame(frame);
                state.settings.panel.x = element.offsetLeft;
                state.settings.panel.y = element.offsetTop;
                saveSettings();
            });
            handle.addEventListener('pointerup', end);
            handle.addEventListener('pointercancel', end);
        }

        function build() {
            search = h('input', {
                type: 'text', placeholder: 'Search this page', 'aria-label': 'Search this page',
                oninput: () => applySearch(),
            });
            groupSwitch = h('div', { class: 'segmented' }, ['ss', 'cs'].map((group) => h('button', {
                type: 'button', 'data-group': group, text: group.toUpperCase(),
                onclick: () => show(pages(group)[0][0]),
            })));
            const titlebar = h('div', { class: 'titlebar' },
                h('span', { class: 'mark' }, icon('pencil', 15)),
                h('h2', { text: 'Local Customizer' }),
                groupSwitch,
                search,
                iconButton('close', 'Close panel', () => toggle(false)));
            nav = h('div', { class: 'nav', role: 'tablist', 'aria-orientation': 'vertical' },
                TABS.map(([id, label, glyph]) => h('button', {
                    type: 'button', class: 'tab', role: 'tab', 'data-tab': id, title: label,
                    onclick: () => {
                        search.value = '';
                        show(id);
                    },
                }, icon(glyph), h('span', { text: label }))),
                h('div', { class: 'spacer' }),
                confirmButton('Reset all', resetEverything));
            body = h('div', { class: 'body', role: 'tabpanel' });
            element = h('div', { class: 'window panel', role: 'dialog', 'aria-label': 'Local Customizer' },
                titlebar, h('div', { class: 'layout' }, nav, body));
            element.style.width = `${state.settings.panel.width}px`;
            element.style.height = `${state.settings.panel.height}px`;
            ensureUiRoot().append(element);
            makeDraggable(titlebar);

            resizeObserver = new ResizeObserver(guard('panelResize', () => {
                if (!element.classList.contains('open') || !element.offsetWidth) return;
                state.settings.panel.width = element.offsetWidth;
                state.settings.panel.height = element.offsetHeight;
                saveSettings();
            }));
            resizeObserver.observe(element);
            disposers.push(() => resizeObserver.disconnect());
        }

        function toggle(force) {
            ensureUiRoot();
            if (!element?.isConnected) build();
            const open = typeof force === 'boolean' ? force : !element.classList.contains('open');
            state.settings.panel.open = open;
            Launcher.close();
            saveSettings();
            if (open) {
                show(state.settings.panel.tab);
                const { x, y } = state.settings.panel;
                place(x >= 0 ? x : window.innerWidth - element.offsetWidth - 72, y >= 0 ? y : 72);
            } else {
                stopPreview?.();
            }
            element.classList.toggle('open', open);
        }

        return {
            toggle,
            refresh,
            pages,
            openAt(id) {
                state.settings.panel.tab = id;
                toggle(true);
            },
            isOpen: () => Boolean(element?.classList.contains('open')),
            reflow() {
                if (element?.classList.contains('open')) place(element.offsetLeft, element.offsetTop);
            },
        };
    })();

    /* ---------- Launcher and branch menu ---------- */

    /**
     * The button splits into two branches, SS and CS, and each branch splits
     * into its pages. Pure CSS animation, built only when opened.
     */
    const Launcher = (() => {
        let node = null;
        let tree = null;

        function close() {
            tree?.remove();
            tree = null;
        }

        function open() {
            const branch = (group, title, subtitle) => h('div', { class: `branch ${group}` },
                h('div', { class: 'leaves' }, Panel.pages(group).map(([id, label], i) => h('button', {
                    type: 'button', class: 'leaf', text: label, style: `animation-delay:${160 + i * 35}ms`,
                    onclick: () => {
                        close();
                        Panel.openAt(id);
                    },
                }))),
                h('button', {
                    type: 'button', class: 'bronchus', 'aria-label': `${title}: ${subtitle}`,
                    onclick: () => {
                        close();
                        Panel.openAt(Panel.pages(group)[0][0]);
                    },
                }, h('b', { text: title }), h('span', { text: subtitle })));
            tree = h('div', { class: 'tree' },
                branch('ss', 'SS', 'Server activity'),
                branch('cs', 'CS', 'Client side'));
            ensureUiRoot().append(tree);
        }

        function sync() {
            if (!document.body) return;
            const root = ensureUiRoot();
            if (!node) {
                node = h('button', {
                    type: 'button', class: 'launcher', title: 'Local Customizer', 'aria-label': 'Open Local Customizer',
                    onclick: () => {
                        if (tree?.isConnected) close();
                        else if (Panel.isOpen()) Panel.toggle(false);
                        else open();
                    },
                });
                node.append(icon('pencil'));
                root.append(node);
            }
            node.hidden = !state.settings.launcherVisible;
        }
        return { sync, close };
    })();

    /* ================================================================
     * §10b  MYSTIC LOADING SCREEN
     * Shown from document-start. It always removes itself on a timer, so it
     * can never leave Discord stuck behind it. Click or press Escape to skip.
     * ================================================================ */

    /**
     * The loading screen soundtrack, embedded as an MP3 so nothing is downloaded.
     * Original track made for this script: chase theme, explosion at 6.2 s, crash at 7.5 s, game over.
     * Browsers may block sound until you click the page; play() reports that.
     */
    const LOADING_SOUND_MS = 6200;
    const LOADING_SOUND_BASE64 = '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mimKsSkkspNW7e7Maszu7e7IpiqGUkllKort4yklrN7u3JZjVKXZJLYru7erMas3u7egAMMIEFBFMNFDajEEMgcNc2jBOjD7EgIUKTEPCkMBUBEwfQYTEPCKMBcDgwPACVBTCVBNFgBjBHBQMEMCjPYH/xgcVOGBgMWWWwaGBoTYGTFgZkoMqGEuHvg3GDcYg8DBiA9EZgLBKVUOWHxilyIDlhZKHuhhILohturImOAxK4zBUGcEchq0hByRCv6YsggjDmEENBcJiMqK1MiiLN/jmC5CIKIARAnygThNHyGk0TxRJonk/+M2bGgzZPxzyLm5FyLk0RYrGRNEWmRFjFD/7pmabJpmi3LjS4gTRialIxLpwxLrGJdNVmP//oIN///+XVLMVQAEEEJEgkIg2LAmDR7BCMMcBUzdCDjExBsMp4XkwZQCDBIAeMBoBQwG//uSZMeAA4wQ051xIAIAAA0goAABHnnZOznqAAAAADSDAAAAAfUI0EbqkwCBdMwLAMTACAYsRprpeM1THBTV95y9bdBJQVAiNjvisCgj2S8QDgZBKuze+ahDhxdl8qLqssTGbkoNr//4pKIxyKTbG2tPS8rSXl////gdy5+xRwxOOlZdqNu1L39////+HKtuvT9l9SxHXdgiGZJIoai0A//////w5RZ0Urtw/WsVKS0+sYdmcf6af6Pxqh////////sb7n3+4cw/v5zspls1jKrcqv0u6WpS3P9//6RE0AVvSWPWWzbbbfb20CgjegULAGKCgedIPokkzwYqHmoLgkkjw0rcYCRGfDBso4ZYNr3Z4BuEJZvXghTLsBJyLCnXGbYhsJxGU2FdpruhFAqkFygw8eMzy3Was97uLog01mQqoCU1YwhWVW6WU4OuzeGOXaYtMCRkE5bxACXWofxmq2cOOpNy+R2Myqei+VkCwxgkEoYIA5jq7/MqetLIpXv2r1tPktciCiClYmeXeS1S01//+//7esLGf6/PPViLS2Iyif/7kmTTgAccXtBWewAAAAANIMAAAByVe1m5vIAQAAA0gwAAAHy6U0Fyj/////////////////52U0ErtS2tWt2KWam87KoAQrE0qA0nI1KpttNBAyRV0xrBA4NYow0FMwsLABF4ZHDOYggyAkPMawIMKxRMCAfUUMDwJMRgCMKwZUg0sB2CR4BDMIhKlqyKAkw0NOdmLRLVWyBjBJxT5fBTtL1gT8zX4zQ0g1JBSBKxdlS5ZivWP5brZbsSecp3zkCuHkaexCGHboK2eq3Yfe+QQ+89FD7sQFBccdqI03K3cfyq2/zz/v5+xJ3XvdZ7XXhb8O/jqrjq7jhvn/z/5/8+Nv4/8diEThmPSl/Y1v////9f//////////9mzasXr9JhbpLlepWugAOJwiuisqsq/f7e0WiUIAJpaCa0VGgDACQ4CMrCjPBYxsjBzCYaEKVGAkIcPnuwpnCsGC5hgaChdfBwo4bAZICV2QI0ybNFWTeC02cnRSaVAc+/dSwZobGdkRngAZSRuLKY9RupK7cXqGdH5WlmkGhiJgZQAv8pSyj/+5JkrgAHEV7RbncgBAAADSDAAAAciSlf+b2CEAAANIMAAACosNycz+3gZ2RjBKYiGGVCQMGAQIwbVf2CpqHvvdw7zMICy/6BBERBRGdi8zVszVa1V//////STSogVOBIeClalBHTq8rZdq48y///////4FfuGIegR/4zJ38iU6FQmRXPfwuDAqD5AImzlQAGJIRoR4VGVf99R8PhcHQ3075uFRkgwGos1AS4WLm4MCSZJ5PUywos+daobgYJMTHphYOhIEBo0Q5L0RjIQwR4FSmyRBhFh00/0sinbBlQ4OgAkaAkbvRJ+o7AlPrlc0h04r0FOzPrQiPEpWuW7DNuf3bn+F4AMnHAAKIIRAAFLatLrHn////g4wDBQKMLDmSBJkgYnDX1o1Wpu//////lA0AhwwOk+DgcqBQNiRfCtflP40u6Xn///////C4Yfiahy8/k7L4pK8eVt6phEFD38HQ+HwTEAEGDZ0kiWAEJzGRzOa8WilQrEYSM6ThMCQEFw/MRQjNRAzMYBBMVgjZuYXgGngYPCGIgOQ0nzEUbTFEF//uSZImABu5NWf5rRIQAAA0gwAAAHG09R7ncgBgAADSDAAAAy8SYzgp1ng4aBlhgTWGiN6EUFZZgBJDNxYiy9dcafgFGGiWBi0r0xc3BWFZZY5Ar/p4gUcMLNAQDAPs15/rkNZ35ZnnmtRnSEhHAFBq7cqUxmluyn/1zD/VjaOAQy6YGQTUjEM1rWWqaNf/////rwLgJIFv3frLnRXUvq2fqxl/a3cf//////9xLPX8ch+H7ysO2/9aNRrH61WllOr////+GTgAmQPWDYR0KKbFhKgACORAKBAPBEMxEAwEDsSuMlHI69UTcLzNXkQx4XASBHXMwigxcVjGpIMPDMxIFhIBjwFMHAYxQIzDQbYm9QOQvILkAxl6PlFhYAXCjWildlr8OpT4MPUgsJKXifV2VytpE4vaqlx39W+nktl9nKa1EX9tz/M7eoGYBFGuOW48ZrU2eWVizlSTmeq7eQBLZTMV5VVpZTWpqbn9/+9/4fuz8QnKSfjesbOP/vLKt///////0mV6doLMrty+klmONXLLLfP///////////9X6+f/7kmRngAclX09ucwAAAAANIMAAABvRKT+53AAQAAA0gwAAAGs8LGr1e3nYpMREFQVET///T//CQNABgUiAUiEZCoNAMBgEGyqWmHoInQbQGEIen/gCmD5BGMoUGAABAIczDUJwUW5gmFAQSYKDAGhEUA6YQgoXrEiV0Q1YgKoFKpxYa3QNRWuNsjQySuedz61CuxRFpm2xsCZdBakaZYROiXobo2PK3dmT7O9H32h6WWuRuB6JWDOmZY60goYlLqGVS7v/zn8qPe5FWG4IkFDTU12tau//////zMNMEjWD+PM/G61rda1drZb///////4fcCdoYKgTmUOS6wDQmCoNCY9/ScCw0QQyEQaEw8OiYeR//7P/xYfVAFj8ec8fj8esFgtEgaMYUWkHllhhAMZUUCxUa0OlpTsCo7psNyRzJEcMJCAJECCaaOgZxMVIEfYyYZaIwjWPFhHdLdrBpCEIAYQIj22LOtJabOPiu9VqEt50ZFSryZe+vINj8oUvXgtRdj6rmfd1XBhNWz927pDdabV2WPsxBTKCl1MJizKf////+5JkRIAG61BUbm8gBAAADSDAAAAXhZlfuZmAEAAANIMAAAD/uvI1t+2vwY4joOTBUDuFL4d//////diWu/H4vSWoxeaS2rAphiTVYecF2P//////+xXt09axU5b3bjMxRyq/KastmuSr/6QwEQfKEIXCoBSRaElACpav2XS+f3ejUWCQCBwU6tBegD8S9WrPMERzMoSAH+lYqEClC/ZEYM0XwChicgHRAsJE6wA0A+MQeFtQwaPKSTohaIAc8cZgFz4tAe6TR01MnSAK+NwUoAoMY4G9BbQtgM+LF1rYOUFzkSE6DvcWEMDjJiFybGV/oDvMDQcZQJwaYjgbI5gzBDBof9NRo9B0GIebLIGTZXOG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/p8/OSfDsO0iokmCqIoyCgFVAXllTEFNRTMuMTAwVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVf/7kGTRiPRPZsEzKRxiAAANIAAAARLVmvhnsMVAAAA0gAAABFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVElFmKMthloxbiNa5XCvShxE5H0QEexRFWYB/pxPqRdpg9kmfijTSFIail9cnDpw6cOh4PjIeLoEbE4XdXX/93U8aQrJpJJyisqWOnCx0ojYfGXq4ayiVWBgwQMI6PLZZZy2X//hkwUMDBAgYKywGCBAwjjCllsssoIGDljyy2WcstlIyaz8mUMDBAgYIMW5TKiJD1UxBTUUzLjEwMFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVf/7kmSKj/SaZKOB6R3CAAANIAAAAQAAAaQAAAAgAAA0gAAABFVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVVU=';

    const Jingle = (() => {
        let element = null;
        let context = null;
        let source = null;

        const bytes = () => Uint8Array.from(atob(LOADING_SOUND_BASE64), (c) => c.charCodeAt(0));
        // A square-root curve keeps low slider settings audible.
        const loudness = () => Math.sqrt(state.settings.motion.volume / 100);

        function stop() {
            element?.pause();
            try {
                source?.stop();
            } catch (error) {
                log.warn('Sound was already stopped:', error);
            }
            source = null;
        }

        /** true = playing, false = blocked until a click, null = this player cannot be used. */
        async function playElement() {
            try {
                element ??= new Audio(URL.createObjectURL(new Blob([bytes()], { type: 'audio/mpeg' })));
                element.currentTime = 0;
                element.volume = loudness();
                await element.play();
                return true;
            } catch (error) {
                if (error.name === 'NotAllowedError') return false;
                log.warn('Audio element failed, trying Web Audio:', error);
                return null;
            }
        }

        /** Backup player for pages that refuse the audio element. */
        async function playWebAudio() {
            const Context = window.AudioContext ?? window.webkitAudioContext;
            if (!Context) return false;
            context ??= new Context();
            if (context.state !== 'running') {
                // resume() can stay pending while blocked, so do not wait on it for long.
                await Promise.race([context.resume(), new Promise((r) => setTimeout(r, 500))]);
            }
            if (context.state !== 'running') return false;
            const buffer = await context.decodeAudioData(bytes().buffer);
            const gain = context.createGain();
            gain.gain.value = loudness();
            gain.connect(context.destination);
            source = context.createBufferSource();
            source.buffer = buffer;
            source.connect(gain);
            source.start();
            return true;
        }

        const api = {
            stop,
            method: '',
            /** Resolves true if the sound started, false if the browser blocked it. */
            async play() {
                if (state.settings.motion.volume === 0) return true;
                stop();
                const viaElement = await playElement();
                api.method = viaElement === null ? 'Web Audio' : 'audio element';
                return viaElement ?? playWebAudio();
            },
        };
        return api;
    })();

    /* ================================================================
     * §10c  SPACE 3D (WebGL)
     * Real 3D for the loading screen: smooth-shaded ships built from lofted
     * surfaces, glossy lighting with fake reflections, a nebula background,
     * additive particles and bloom. create() returns null when WebGL is not
     * available, and the plain 2D scene is used instead.
     * ================================================================ */

    const Space3D = (() => {
        /* ---------- small matrix library (column-major, like WebGL) ---------- */

        const mat = {
            mul(a, b) {
                const o = new Float32Array(16);
                for (let c = 0; c < 4; c += 1) {
                    for (let r = 0; r < 4; r += 1) {
                        o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
                    }
                }
                return o;
            },
            persp(fov, aspect, near, far) {
                const f = 1 / Math.tan(fov / 2);
                return new Float32Array([f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, (2 * far * near) / (near - far), 0]);
            },
            lookAt(e, t, up) {
                const n = (v) => { const l = Math.hypot(...v) || 1; return v.map((x) => x / l); };
                const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
                const z = n([e[0] - t[0], e[1] - t[1], e[2] - t[2]]);
                const x = n(cross(up, z));
                const y = cross(z, x);
                return new Float32Array([x[0], y[0], z[0], 0, x[1], y[1], z[1], 0, x[2], y[2], z[2], 0,
                    -(x[0] * e[0] + x[1] * e[1] + x[2] * e[2]), -(y[0] * e[0] + y[1] * e[1] + y[2] * e[2]), -(z[0] * e[0] + z[1] * e[1] + z[2] * e[2]), 1]);
            },
            /** translate * rotY * rotX * rotZ * scale */
            trs(p, yaw, pitch, roll, s) {
                const [sx, sy, sz] = typeof s === 'number' ? [s, s, s] : s;
                const [cy, sY, cp, sp, cr, sr] = [Math.cos(yaw), Math.sin(yaw), Math.cos(pitch), Math.sin(pitch), Math.cos(roll), Math.sin(roll)];
                const rz = [cr, sr, 0, -sr, cr, 0, 0, 0, 1];
                const rx = [1, 0, 0, 0, cp, sp, 0, -sp, cp];
                const ry = [cy, 0, -sY, 0, 1, 0, sY, 0, cy];
                const m3 = (a, b) => {
                    const o = new Array(9).fill(0);
                    for (let c = 0; c < 3; c += 1) for (let r = 0; r < 3; r += 1) for (let k = 0; k < 3; k += 1) o[c * 3 + r] += a[k * 3 + r] * b[c * 3 + k];
                    return o;
                };
                const r = m3(ry, m3(rx, rz));
                return new Float32Array([r[0] * sx, r[1] * sx, r[2] * sx, 0, r[3] * sy, r[4] * sy, r[5] * sy, 0, r[6] * sz, r[7] * sz, r[8] * sz, 0, p[0], p[1], p[2], 1]);
            },
            normal(m) {
                const o = [];
                for (let c = 0; c < 3; c += 1) {
                    const l2 = m[c * 4] ** 2 + m[c * 4 + 1] ** 2 + m[c * 4 + 2] ** 2 || 1;
                    o.push(m[c * 4] / l2, m[c * 4 + 1] / l2, m[c * 4 + 2] / l2);
                }
                return new Float32Array(o);
            },
        };

        /* ---------- mesh generators: flat arrays of positions and triangle indices ---------- */

        /** A fuselage: superellipse rings along z. Each section is {z, w, h, y, p}. */
        function loft(sections, ring = 20) {
            const pos = [];
            const ind = [];
            for (const s of sections) {
                for (let j = 0; j < ring; j += 1) {
                    const a = (j / ring) * Math.PI * 2;
                    const c = Math.cos(a);
                    const sn = Math.sin(a);
                    pos.push(s.w * Math.sign(c) * Math.abs(c) ** (2 / s.p), s.y + s.h * Math.sign(sn) * Math.abs(sn) ** (2 / s.p), s.z);
                }
            }
            for (let i = 0; i < sections.length - 1; i += 1) {
                for (let j = 0; j < ring; j += 1) {
                    const a = i * ring + j;
                    const b = i * ring + ((j + 1) % ring);
                    ind.push(a, b, a + ring, b, b + ring, a + ring);
                }
            }
            for (const [index, rev] of [[0, true], [sections.length - 1, false]]) {
                const centre = pos.length / 3;
                pos.push(0, sections[index].y, sections[index].z);
                for (let j = 0; j < ring; j += 1) {
                    const a = index * ring + j;
                    const b = index * ring + ((j + 1) % ring);
                    ind.push(centre, rev ? b : a, rev ? a : b);
                }
            }
            return { pos, ind };
        }

        /** A thin plate with a bevelled top edge. poly = [[x, z], ...], convex. */
        function slab(poly, y0, thick, bevel) {
            const cx = poly.reduce((s, p) => s + p[0], 0) / poly.length;
            const cz = poly.reduce((s, p) => s + p[1], 0) / poly.length;
            const pos = [];
            const ind = [];
            const n = poly.length;
            for (const [x, z] of poly) pos.push(x, y0, z);
            for (const [x, z] of poly) {
                const d = Math.hypot(x - cx, z - cz) || 1;
                pos.push(x - ((x - cx) / d) * bevel, y0 + thick, z - ((z - cz) / d) * bevel);
            }
            pos.push(cx, y0, cz, cx, y0 + thick, cz);
            for (let i = 0; i < n; i += 1) {
                const j = (i + 1) % n;
                ind.push(i, j, n + i, j, n + j, n + i, 2 * n, j, i, 2 * n + 1, n + i, n + j);
            }
            return { pos, ind };
        }

        function sphere(rx, ry, rz, lat = 14, lon = 20) {
            const pos = [];
            const ind = [];
            for (let i = 0; i <= lat; i += 1) {
                const v = (i / lat) * Math.PI;
                for (let j = 0; j <= lon; j += 1) {
                    const u = (j / lon) * Math.PI * 2;
                    pos.push(rx * Math.sin(v) * Math.cos(u), ry * Math.cos(v), rz * Math.sin(v) * Math.sin(u));
                }
            }
            for (let i = 0; i < lat; i += 1) {
                for (let j = 0; j < lon; j += 1) {
                    const a = i * (lon + 1) + j;
                    ind.push(a, a + 1, a + lon + 1, a + 1, a + lon + 2, a + lon + 1);
                }
            }
            return { pos, ind };
        }

        /** Cylinder along z from z0 to z1, radius r0 at the start and r1 at the end. */
        function tube(r0, r1, z0, z1, seg = 16) {
            const pos = [];
            const ind = [];
            for (const [r, z] of [[r0, z0], [r1, z1]]) {
                for (let j = 0; j < seg; j += 1) {
                    const a = (j / seg) * Math.PI * 2;
                    pos.push(r * Math.cos(a), r * Math.sin(a), z);
                }
            }
            for (let j = 0; j < seg; j += 1) {
                const k = (j + 1) % seg;
                ind.push(j, k, seg + j, k, seg + k, seg + j);
            }
            const c0 = pos.length / 3;
            pos.push(0, 0, z0, 0, 0, z1);
            for (let j = 0; j < seg; j += 1) ind.push(c0, (j + 1) % seg, j, c0 + 1, seg + j, seg + ((j + 1) % seg));
            return { pos, ind };
        }

        const cube = () => ({
            pos: [-1, -1, -1, -1, -1, 1, -1, 1, -1, -1, 1, 1, 1, -1, -1, 1, -1, 1, 1, 1, -1, 1, 1, 1],
            ind: [0, 1, 3, 0, 3, 2, 4, 6, 7, 4, 7, 5, 0, 4, 5, 0, 5, 1, 2, 3, 7, 2, 7, 6, 0, 2, 6, 0, 6, 4, 1, 5, 7, 1, 7, 3],
        });

        const moved = (part, dx, dy, dz, sx = 1, sy = 1, sz = 1) => ({
            pos: part.pos.map((v, i) => [v * sx + dx, v * sy + dy, v * sz + dz][i % 3]), ind: part.ind,
        });
        const mirrored = (part) => ({ pos: part.pos.map((v, i) => (i % 3 === 0 ? -v : v)), ind: part.ind });

        /** Smooth normals, with every face turned to point away from the part's middle. */
        function normalsOf(part) {
            const { pos, ind } = part;
            const count = pos.length / 3;
            const centre = [0, 0, 0].map((_, k) => {
                let sum = 0;
                for (let i = 0; i < count; i += 1) sum += pos[i * 3 + k];
                return sum / count;
            });
            const normals = new Float32Array(count * 3);
            for (let f = 0; f < ind.length; f += 3) {
                const [a, b, c] = [ind[f] * 3, ind[f + 1] * 3, ind[f + 2] * 3];
                const u = [pos[b] - pos[a], pos[b + 1] - pos[a + 1], pos[b + 2] - pos[a + 2]];
                const v = [pos[c] - pos[a], pos[c + 1] - pos[a + 1], pos[c + 2] - pos[a + 2]];
                let n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
                const mid = [0, 1, 2].map((k) => (pos[a + k] + pos[b + k] + pos[c + k]) / 3 - centre[k]);
                if (n[0] * mid[0] + n[1] * mid[1] + n[2] * mid[2] < 0) n = n.map((x) => -x);
                for (const i of [a, b, c]) for (let k = 0; k < 3; k += 1) normals[i + k] += n[k];
            }
            for (let i = 0; i < count; i += 1) {
                const l = Math.hypot(normals[i * 3], normals[i * 3 + 1], normals[i * 3 + 2]) || 1;
                for (let k = 0; k < 3; k += 1) normals[i * 3 + k] /= l;
            }
            return normals;
        }

        /** Collects parts into one interleaved buffer: pos, normal, colour, metal, emissive. */
        function collect(parts) {
            const verts = [];
            const index = [];
            for (const [part, paint] of parts) {
                const normals = normalsOf(part);
                const base = verts.length / 11;
                for (let i = 0; i < part.pos.length / 3; i += 1) {
                    const [x, y, z] = part.pos.slice(i * 3, i * 3 + 3);
                    const n = [normals[i * 3], normals[i * 3 + 1], normals[i * 3 + 2]];
                    verts.push(x, y, z, ...n, ...paint(x, y, z, n));
                }
                for (const i of part.ind) index.push(base + i);
            }
            return { verts: new Float32Array(verts), index: new Uint16Array(index) };
        }

        /** Thin dark seams every so often, so big surfaces do not look like plastic. */
        const seam = (v, period) => 1 - 0.28 * Math.max(0, 1 - Math.abs(((v / period) % 1) - 0.5) * 2 > 0.93 ? 1 : 0);

        const FIGHTER_PARTS = () => {
            const silver = (x, y, z) => {
                const stripe = Math.max(0, 1 - Math.abs(x) / 0.1) * (y > 0.15 ? 1 : 0);
                const k = seam(z + 9, 0.9);
                return [(0.78 * (1 - stripe) + 0.95 * stripe) * k, (0.8 * (1 - stripe) + 0.16 * stripe) * k, (0.88 * (1 - stripe) + 0.25 * stripe) * k, 0.75, 0];
            };
            const wing = loft([{ z: 0, w: 1, h: 1, y: 0, p: 2 }], 3);
            void wing;
            const right = slab([[0.45, 0.9], [2.8, -1.9], [2.65, -2.4], [0.5, -1.7]], -0.06, 0.12, 0.05);
            const strip = slab([[0.55, 0.7], [2.7, -1.95], [2.66, -2.1], [0.5, 0.58]], 0.05, 0.03, 0.005);
            const fin = (sign) => {
                const part = slab([[0.1, -1.1], [0.9, -2.3], [0.95, -2.55], [0.1, -2.2]], 0, 0.07, 0.03);
                const turn = sign * 1.15;
                return { pos: part.pos.map((v, i) => {
                    const k = i % 3;
                    const x = part.pos[i - k];
                    const y = part.pos[i - k + 1];
                    return k === 0 ? x * Math.cos(turn) - y * Math.sin(turn) : k === 1 ? x * Math.sin(turn) + y * Math.cos(turn) : v;
                }), ind: part.ind };
            };
            const nozzle = (e) => (x, y, z) => (z < -2.75 ? [0.5, 0.95, 1, 0.2, 1] : [0.18, 0.2, 0.26, 0.9, e]);
            return [
                [loft([{ z: -2.4, w: 0.4, h: 0.3, y: 0, p: 2.6 }, { z: -1.8, w: 0.62, h: 0.42, y: 0.02, p: 2.4 }, { z: -0.6, w: 0.66, h: 0.5, y: 0.08, p: 2.3 },
                    { z: 0.8, w: 0.46, h: 0.36, y: 0.04, p: 2.2 }, { z: 1.9, w: 0.22, h: 0.2, y: 0, p: 2 }, { z: 2.8, w: 0.015, h: 0.015, y: -0.02, p: 2 }], 20), silver],
                [right, silver], [mirrored(right), silver],
                [strip, () => [0.2, 0.9, 1, 0.3, 1]], [mirrored(strip), () => [0.2, 0.9, 1, 0.3, 1]],
                [fin(1), (x, y, z) => [0.9, 0.18, 0.28, 0.7, 0]], [fin(-1), (x, y, z) => [0.9, 0.18, 0.28, 0.7, 0]],
                [sphere(0.3, 0.24, 0.9, 12, 18), () => [0.06, 0.14, 0.3, 1, 0.12]].map((v, i) => (i === 0 ? moved(v, 0, 0.5, 0.5) : v)),
                [moved(tube(0.22, 0.2, -2.9, -1.9), 0.42, 0, 0), nozzle(0)], [moved(tube(0.22, 0.2, -2.9, -1.9), -0.42, 0, 0), nozzle(0)],
            ];
        };

        const CARRIER_PARTS = () => {
            const hull = (x, y, z) => {
                const band = Math.max(0, 1 - Math.abs(((z + 9) % 2.4) - 1.2) / 0.1);
                const k = seam(z + 9, 1.2);
                return [(0.3 + 0.35 * band) * k, (0.2 + 0.2 * band) * k, (0.62 + 0.3 * band) * k, 0.7, band * 0.35];
            };
            const wing = slab([[1.5, 1.8], [4.8, -1.8], [4.6, -3.6], [1.7, -3.1]], -0.28, 0.18, 0.07);
            const glowStrip = slab([[1.8, -3.0], [4.5, -3.5], [4.5, -3.62], [1.8, -3.12]], -0.08, 0.04, 0.01);
            const engine = (x) => [moved(tube(0.55, 0.5, -5.3, -3.9, 20), x, 0, 0), (px, py, pz) => (pz < -5.2 ? [1, 0.55, 1, 0.2, 1] : [0.16, 0.14, 0.26, 0.9, 0])];
            return [
                [loft([{ z: -4.1, w: 1.3, h: 0.75, y: 0, p: 3 }, { z: -3.2, w: 1.75, h: 0.95, y: 0, p: 3.2 }, { z: -1, w: 1.9, h: 1, y: 0.05, p: 3.4 },
                    { z: 1.5, w: 1.6, h: 0.9, y: 0.05, p: 3 }, { z: 3.3, w: 0.95, h: 0.6, y: 0, p: 2.4 }, { z: 4.9, w: 0.06, h: 0.06, y: -0.1, p: 2 }], 24), hull],
                [wing, hull], [mirrored(wing), hull],
                [glowStrip, () => [0.85, 0.4, 1, 0.3, 1]], [mirrored(glowStrip), () => [0.85, 0.4, 1, 0.3, 1]],
                [moved(sphere(0.95, 0.5, 1.6, 12, 20), 0, 0.95, 1.9), () => [0.1, 0.55, 0.75, 1, 0.35]],
                [moved(tube(0.95, 0.95, 0.74, 0.86, 28).pos.length ? { pos: tube(0.95, 0.95, 0, 0.1, 28).pos.map((v, i) => (i % 3 === 1 ? v : v)), ind: tube(0.95, 0.95, 0, 0.1, 28).ind } : null, 0, 0, 0), () => [0.3, 1, 1, 0.2, 1]],
                engine(-1.05), engine(0), engine(1.05),
            ];
        };

        /* ---------- shaders ---------- */

        const HEAD = '#ifdef GL_FRAGMENT_PRECISION_HIGH\nprecision highp float;\n#else\nprecision mediump float;\n#endif\n';

        const SRC = {
            meshVS: `attribute vec3 aPos; attribute vec3 aNor; attribute vec3 aCol; attribute vec2 aMat;
uniform mat4 uProj, uView, uModel; uniform mat3 uNM;
varying vec3 vP, vN, vC, vL; varying vec2 vM;
void main(){ vec4 w=uModel*vec4(aPos,1.); vP=w.xyz; vN=uNM*aNor; vC=aCol; vM=aMat; vL=aNor; gl_Position=uProj*uView*w; }`,
            meshFS: `${HEAD}varying vec3 vP, vN, vC, vL; varying vec2 vM;
uniform vec3 uCam, uKeyDir, uKeyCol, uRimDir, uRimCol, uFog, uTint, uAdd, uBoomCol; uniform vec4 uBoom; uniform float uEmis;
vec3 env(vec3 r){ float h=r.y*.5+.5; vec3 c=mix(vec3(.02,.02,.07),mix(vec3(.1,.45,.65),vec3(.4,.25,.85),smoothstep(.5,1.,h)),smoothstep(.2,.55,h));
  c+=vec3(1.,.75,.55)*pow(max(dot(r,normalize(uRimDir)),0.),20.)*1.6; return c; }
void main(){
  vec3 N=normalize(vN); vec3 V=normalize(uCam-vP); if(dot(N,V)<0.) N=-N;
  vec3 L=normalize(uKeyDir); float ndl=max(dot(N,L),0.); float wrap=dot(N,L)*.5+.5;
  vec3 amb=mix(vec3(.05,.04,.11),vec3(.22,.2,.4),N.y*.5+.5);
  vec3 base=vC*uTint; float metal=vM.x; float emis=vM.y*uEmis;
  vec3 diff=base*(amb+uKeyCol*(ndl*.8+wrap*.2));
  vec3 R=reflect(-V,N); vec3 e=env(R); float fr=pow(1.-max(dot(N,V),0.),4.);
  vec3 spec=uKeyCol*pow(max(dot(N,normalize(L+V)),0.),mix(18.,120.,metal))*(.25+metal*1.2);
  vec3 col=mix(diff,base*e*1.3+spec*.5,metal*.55)+spec*.55;
  col+=uRimCol*pow(1.-max(dot(N,V),0.),2.4)*(dot(N,normalize(uRimDir))*.5+.5)*.95;
  col+=e*fr*(.12+metal*.55);
  vec3 tl=uBoom.xyz-vP; float att=uBoom.w/(1.+dot(tl,tl)*.03);
  col+=uBoomCol*att*(max(dot(N,normalize(tl)),0.)*.75+.25)*(base*.8+.2);
  col+=base*emis*2.4+vec3(emis)*.12+uAdd;
  col=mix(col,uFog,clamp(1.-exp(-length(uCam-vP)*.011),0.,.75));
  gl_FragColor=vec4(col,1.); }`,
            bgVS: 'attribute vec2 aPos; void main(){ gl_Position=vec4(aPos,0.,1.); }',
            bgFS: `${HEAD}uniform vec2 uRes, uPan; uniform float uTime; uniform vec3 uBurst;
float h(vec2 p){ return fract(sin(dot(p,vec2(127.1,311.7)))*43758.5453); }
float n(vec2 p){ vec2 i=floor(p),f=fract(p); f=f*f*(3.-2.*f);
  return mix(mix(h(i),h(i+vec2(1,0)),f.x),mix(h(i+vec2(0,1)),h(i+vec2(1,1)),f.x),f.y); }
float fbm(vec2 p){ float a=.5,s=0.; for(int i=0;i<5;i++){ s+=a*n(p); p=p*2.03+vec2(1.7,9.2); a*=.5; } return s; }
void main(){ vec2 uv=(gl_FragCoord.xy-.5*uRes)/uRes.y; uv+=uPan*.12; vec2 q=uv*1.5+vec2(uTime*.012,0.);
  float a=fbm(q), b=fbm(q*2.1-a+uTime*.02);
  vec3 c=mix(vec3(.008,.01,.035),vec3(.16,.07,.36),smoothstep(.3,.85,a));
  c=mix(c,vec3(.6,.12,.5),smoothstep(.55,1.,b)*.45);
  c+=vec3(.04,.3,.45)*pow(smoothstep(.5,.95,fbm(uv*2.6+7.)),2.)*.55;
  float s=length(uv-vec2(.55,.28)); c+=vec3(1.,.6,.35)*.22/(1.+s*s*26.);
  c+=uBurst*.35/(1.+dot(uv,uv)*6.);
  gl_FragColor=vec4(c*.8,1.); }`,
            planetFS: `${HEAD}varying vec3 vP, vN, vC, vL;
uniform vec3 uCam, uKeyDir;
float h(vec2 p){ return fract(sin(dot(p,vec2(127.1,311.7)))*43758.5453); }
float n(vec2 p){ vec2 i=floor(p),f=fract(p); f=f*f*(3.-2.*f);
  return mix(mix(h(i),h(i+vec2(1,0)),f.x),mix(h(i+vec2(0,1)),h(i+vec2(1,1)),f.x),f.y); }
void main(){ vec3 N=normalize(vN); vec3 V=normalize(uCam-vP); vec3 Lc=normalize(vL);
  float band=sin(Lc.y*16.+n(vec2(Lc.x*3.+Lc.z*2.,Lc.y*9.))*3.5)*.5+.5;
  vec3 c=mix(vec3(.16,.1,.4),vec3(.85,.4,.6),band); c=mix(c,vec3(.3,.7,.9),smoothstep(.7,1.,n(Lc.xy*6.+Lc.z*4.))*.5);
  float d=max(dot(N,normalize(uKeyDir)),0.); vec3 col=c*(.05+d*1.1);
  float fr=pow(1.-max(dot(N,V),0.),3.); col+=vec3(.35,.5,1.)*fr*(.25+d*.9);
  gl_FragColor=vec4(col,1.); }`,
            spriteVS: `attribute vec3 aPos; attribute vec2 aCorner; attribute float aSize; attribute vec4 aCol; attribute float aKind;
uniform mat4 uProj, uView; varying vec2 vC; varying vec4 vCol; varying float vK;
void main(){ vC=aCorner; vCol=aCol; vK=aKind; vec4 v=uView*vec4(aPos,1.); if(aKind<.5||aKind>1.5) v.xy+=aCorner*aSize; gl_Position=uProj*v; }`,
            spriteFS: `${HEAD}varying vec2 vC; varying vec4 vCol; varying float vK;
void main(){ float r2=dot(vC,vC); float a;
  if(vK<.5) a=exp(-r2*3.6)*(1.-smoothstep(.75,1.,r2));
  else if(vK<1.5) a=exp(-vC.y*vC.y*5.)*smoothstep(1.,.55,abs(vC.x));
  else a=exp(-pow((sqrt(r2)-.8)*7.,2.))*(1.-smoothstep(.95,1.15,sqrt(r2)));
  gl_FragColor=vec4(vCol.rgb*a*vCol.a,1.); }`,
            textVS: `attribute vec3 aPos; attribute vec3 aUV; uniform mat4 uProj, uView, uModel; varying vec3 vUV;
void main(){ vUV=aUV; gl_Position=uProj*uView*uModel*vec4(aPos,1.); }`,
            textFS: `${HEAD}varying vec3 vUV; uniform sampler2D uTex; uniform float uTime, uBright; uniform vec3 uTintT;
void main(){ float a=texture2D(uTex,vUV.xy).a; if(a<.42) discard;
  vec3 c;
  if(vUV.z<.01){ float sheen=exp(-pow((vUV.x-fract(uTime*.35)*1.7+.35)*5.,2.));
    c=mix(vec3(1.),vec3(.72,.78,1.),vUV.y)+vec3(1.,.9,1.)*sheen*.9; c*=uTintT; c+=.15; }
  else c=mix(vec3(.34,.22,.85),vec3(.05,.03,.2),vUV.z)*(.7+.5*(1.-vUV.y));
  gl_FragColor=vec4(c*uBright,1.); }`,
            blitFS: `${HEAD}uniform sampler2D uTex; uniform vec2 uRes; uniform float uThresh;
void main(){ vec3 c=texture2D(uTex,gl_FragCoord.xy/uRes).rgb; float l=max(c.r,max(c.g,c.b));
  gl_FragColor=vec4(c*smoothstep(uThresh,uThresh+.3,l),1.); }`,
            blurFS: `${HEAD}uniform sampler2D uTex; uniform vec2 uRes, uDir;
void main(){ vec2 uv=gl_FragCoord.xy/uRes; vec3 s=texture2D(uTex,uv).rgb*.227;
  vec2 d=uDir/uRes;
  s+=(texture2D(uTex,uv+d*1.38).rgb+texture2D(uTex,uv-d*1.38).rgb)*.316;
  s+=(texture2D(uTex,uv+d*3.23).rgb+texture2D(uTex,uv-d*3.23).rgb)*.07;
  gl_FragColor=vec4(s,1.); }`,
            postFS: `${HEAD}uniform sampler2D uScene, uB2; uniform vec2 uRes; uniform vec4 uShock;
uniform float uBloom, uFlash, uAberr, uTime;
float h(vec2 p){ return fract(sin(dot(p,vec2(12.9898,78.233)))*43758.5453); }
void main(){ vec2 uv=gl_FragCoord.xy/uRes; float asp=uRes.x/uRes.y;
  vec2 d=uv-uShock.xy; d.x*=asp; float r=length(d); float ring=exp(-pow((r-uShock.z)*12.,2.));
  vec2 off=normalize(d+1e-5)*ring*uShock.w*.05; off.x/=asp; uv-=off;
  vec2 c=uv-.5; float ab=uAberr*(.003+.012*dot(c,c));
  vec3 col=vec3(texture2D(uScene,uv+c*ab).r,texture2D(uScene,uv).g,texture2D(uScene,uv-c*ab).b);
  col+=texture2D(uB2,uv).rgb*1.3*uBloom;
  col=col*1.2/(1.+col*.2); col*=1.-dot(c,c)*1.25;
  col+=(h(gl_FragCoord.xy+uTime)-.5)*.022; col+=uFlash;
  gl_FragColor=vec4(col,1.); }`,
        };

        /* ---------- the renderer ---------- */

        function create(canvas, tl) {
            const gl = canvas.getContext('webgl', { antialias: false, alpha: false, powerPreference: 'high-performance' })
                ?? canvas.getContext('experimental-webgl');
            if (!gl) return null;

            const compile = (type, source) => {
                const shader = gl.createShader(type);
                gl.shaderSource(shader, source);
                gl.compileShader(shader);
                if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader));
                return shader;
            };
            const program = (vs, fs, attribs) => {
                const p = gl.createProgram();
                gl.attachShader(p, compile(gl.VERTEX_SHADER, vs));
                gl.attachShader(p, compile(gl.FRAGMENT_SHADER, fs));
                attribs.forEach((name, i) => gl.bindAttribLocation(p, i, name));
                gl.linkProgram(p);
                if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
                return { p, cache: {}, attribs: attribs.length };
            };

            try {
                const progs = {
                    mesh: program(SRC.meshVS, SRC.meshFS, ['aPos', 'aNor', 'aCol', 'aMat']),
                    planet: program(SRC.meshVS, SRC.planetFS, ['aPos', 'aNor', 'aCol', 'aMat']),
                    bg: program(SRC.bgVS, SRC.bgFS, ['aPos']),
                    sprite: program(SRC.spriteVS, SRC.spriteFS, ['aPos', 'aCorner', 'aSize', 'aCol', 'aKind']),
                    text: program(SRC.textVS, SRC.textFS, ['aPos', 'aUV']),
                    blit: program(SRC.bgVS, SRC.blitFS, ['aPos']),
                    blur: program(SRC.bgVS, SRC.blurFS, ['aPos']),
                    post: program(SRC.bgVS, SRC.postFS, ['aPos']),
                };

                const use = (prog) => {
                    gl.useProgram(prog.p);
                    for (let i = 0; i < 5; i += 1) {
                        if (i < prog.attribs) gl.enableVertexAttribArray(i);
                        else gl.disableVertexAttribArray(i);
                    }
                    return prog;
                };
                const loc = (prog, name) => (prog.cache[name] ??= gl.getUniformLocation(prog.p, name));
                const us = (prog, name, unit) => {
                    const l = loc(prog, name);
                    if (l !== null) gl.uniform1i(l, unit);
                };
                const u = (prog, name, ...v) => {
                    const l = loc(prog, name);
                    if (l === null) return;
                    if (v.length === 1 && typeof v[0] === 'number') gl.uniform1f(l, v[0]);
                    else if (v.length === 1) {
                        const a = v[0];
                        if (a.length === 16) gl.uniformMatrix4fv(l, false, a);
                        else if (a.length === 9) gl.uniformMatrix3fv(l, false, a);
                        else if (a.length === 4) gl.uniform4fv(l, a);
                        else if (a.length === 3) gl.uniform3fv(l, a);
                        else gl.uniform2fv(l, a);
                    } else if (v.length === 2) gl.uniform2f(l, ...v);
                    else if (v.length === 3) gl.uniform3f(l, ...v);
                    else gl.uniform4f(l, ...v);
                };

                /* ---- geometry ---- */
                const upload = (data) => {
                    const vbo = gl.createBuffer();
                    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
                    gl.bufferData(gl.ARRAY_BUFFER, data.verts, gl.STATIC_DRAW);
                    const ibo = gl.createBuffer();
                    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
                    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, data.index, gl.STATIC_DRAW);
                    return { vbo, ibo, count: data.index.length };
                };
                const flat = (r, g, b, m, e) => () => [r, g, b, m, e];
                const meshes = {
                    fighter: upload(collect(FIGHTER_PARTS())),
                    carrier: upload(collect(CARRIER_PARTS())),
                    shard: upload(collect([[cube(), flat(0.55, 0.58, 0.66, 0.8, 0)]])),
                    planet: upload(collect([[sphere(1, 1, 1, 28, 40), flat(1, 1, 1, 0, 0)]])),
                };
                const drawMesh = (mesh) => {
                    gl.bindBuffer(gl.ARRAY_BUFFER, mesh.vbo);
                    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, mesh.ibo);
                    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 44, 0);
                    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 44, 12);
                    gl.vertexAttribPointer(2, 3, gl.FLOAT, false, 44, 24);
                    gl.vertexAttribPointer(3, 2, gl.FLOAT, false, 44, 36);
                    gl.drawElements(gl.TRIANGLES, mesh.count, gl.UNSIGNED_SHORT, 0);
                };

                const quad = gl.createBuffer();
                gl.bindBuffer(gl.ARRAY_BUFFER, quad);
                gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
                const fullscreen = () => {
                    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
                    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
                    gl.drawArrays(gl.TRIANGLES, 0, 3);
                };

                /* ---- MYSTIC as 48 stacked, textured layers (reads as solid 3D lettering) ---- */
                const LAYERS = 48;
                const label = document.createElement('canvas');
                label.width = 1024;
                label.height = 256;
                const lg = label.getContext('2d');
                lg.fillStyle = '#fff';
                lg.textAlign = 'center';
                lg.textBaseline = 'middle';
                let fontSize = 205;
                lg.font = `900 ${fontSize}px "gg sans","Helvetica Neue",Arial,sans-serif`;
                fontSize *= Math.min(1, 940 / lg.measureText('MYSTIC').width);
                lg.font = `900 ${fontSize}px "gg sans","Helvetica Neue",Arial,sans-serif`;
                lg.fillText('MYSTIC', 512, 132);
                const texture = gl.createTexture();
                gl.bindTexture(gl.TEXTURE_2D, texture);
                gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
                gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, label);
                gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
                gl.generateMipmap(gl.TEXTURE_2D);
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
                // Index topology is fixed; vertex positions are rebuilt each frame as a
                // camera-facing billboard (always readable, however the ships move),
                // with a shallow per-layer push toward the camera for extruded depth.
                const slabVerts = new Float32Array(LAYERS * 4 * 6);
                const slabIndex = [];
                for (let k = 0; k < LAYERS; k += 1) {
                    const depth = k / (LAYERS - 1);
                    const base = k * 4;
                    const o = base * 6;
                    slabVerts.set([0, 0, 0, 1, 0, depth, 0, 0, 0, 0, 0, depth, 0, 0, 0, 0, 1, depth, 0, 0, 0, 1, 1, depth], o);
                    slabIndex.push(base, base + 1, base + 2, base, base + 2, base + 3);
                }
                const textVbo = gl.createBuffer();
                gl.bindBuffer(gl.ARRAY_BUFFER, textVbo);
                gl.bufferData(gl.ARRAY_BUFFER, slabVerts.byteLength, gl.DYNAMIC_DRAW);
                const textIbo = gl.createBuffer();
                gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, textIbo);
                gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(slabIndex), gl.STATIC_DRAW);
                const identity4 = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

                /** Rebuild the billboard's world-space corners for this frame. */
                function layOutText(forward, pos, width, height, rollTowardCamera) {
                    const camRight = norm(cross([0, 1, 0], forward));
                    const camUp = cross(camRight, forward);
                    const roll = rollTowardCamera || 0;
                    const [cr, sr] = [Math.cos(roll), Math.sin(roll)];
                    const right = camRight.map((v, i) => v * cr + camUp[i] * sr);
                    const up = camUp.map((v, i) => v * cr - camRight[i] * sr);
                    for (let k = 0; k < LAYERS; k += 1) {
                        const depth = k / (LAYERS - 1);
                        // Nearer layers (smaller depth) sit closer to the camera, giving a chunky extrusion.
                        const push = (1 - depth) * 0.22;
                        const cx = pos[0] + forward[0] * -push;
                        const cy = pos[1] + forward[1] * -push;
                        const cz = pos[2] + forward[2] * -push;
                        const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
                        for (let c = 0; c < 4; c += 1) {
                            const [sx, sy] = corners[c];
                            const o = (k * 4 + c) * 6;
                            slabVerts[o] = cx + right[0] * sx * width + up[0] * sy * height;
                            slabVerts[o + 1] = cy + right[1] * sx * width + up[1] * sy * height;
                            slabVerts[o + 2] = cz + right[2] * sx * width + up[2] * sy * height;
                        }
                    }
                    gl.bindBuffer(gl.ARRAY_BUFFER, textVbo);
                    gl.bufferSubData(gl.ARRAY_BUFFER, 0, slabVerts);
                }

                /* ---- particles ---- */
                const MAX_SPRITES = 3600;
                const spriteData = new Float32Array(MAX_SPRITES * 4 * 11);
                const spriteVbo = gl.createBuffer();
                gl.bindBuffer(gl.ARRAY_BUFFER, spriteVbo);
                gl.bufferData(gl.ARRAY_BUFFER, spriteData.byteLength, gl.DYNAMIC_DRAW);
                const spriteIndex = new Uint16Array(MAX_SPRITES * 6);
                for (let i = 0; i < MAX_SPRITES; i += 1) spriteIndex.set([i * 4, i * 4 + 1, i * 4 + 2, i * 4, i * 4 + 2, i * 4 + 3], i * 6);
                const spriteIbo = gl.createBuffer();
                gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, spriteIbo);
                gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, spriteIndex, gl.STATIC_DRAW);

                /* ---- post-processing targets ---- */
                let targets = null;
                const target = (w, h, depth) => {
                    const tex = gl.createTexture();
                    gl.bindTexture(gl.TEXTURE_2D, tex);
                    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
                    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
                    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
                    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
                    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
                    const fbo = gl.createFramebuffer();
                    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
                    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
                    let rb = null;
                    if (depth) {
                        rb = gl.createRenderbuffer();
                        gl.bindRenderbuffer(gl.RENDERBUFFER, rb);
                        gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT16, w, h);
                        gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, rb);
                    }
                    return { tex, fbo, rb, w, h };
                };
                const freeTargets = () => {
                    if (!targets) return;
                    Object.values(targets).forEach((t) => {
                        gl.deleteTexture(t.tex);
                        gl.deleteFramebuffer(t.fbo);
                        if (t.rb) gl.deleteRenderbuffer(t.rb);
                    });
                };
                const resize = () => {
                    const w = canvas.width;
                    const h = canvas.height;
                    if (targets && targets.scene.w === w && targets.scene.h === h) return;
                    freeTargets();
                    const [qw, qh] = [Math.max(2, w >> 2), Math.max(2, h >> 2)];
                    targets = { scene: target(w, h, true), a2: target(qw, qh), b2: target(qw, qh) };
                };

                /* ---- scene state ---- */
                let particles = [];
                let shards = [];
                let state3d;
                const reset = () => {
                    particles = [];
                    shards = [];
                    state3d = { hit: false, collided: false, shake: 0, flash: 0, boom: 0, boomPos: [0, 0, 0], boomCol: [1, 0.55, 0.2], shock: [0.5, 0.5, 0, 0], burst: 0, bloom: 1, spin: 0 };
                };
                reset();

                const emit = (o) => {
                    if (particles.length < MAX_SPRITES - 40) particles.push({ drag: 0, kind: 0, a: 1, ...o, age: 0 });
                };

                const norm = (v) => { const l = Math.hypot(...v) || 1; return v.map((x) => x / l); };
                const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
                const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
                const rand = (lo, hi) => lo + Math.random() * (hi - lo);
                const sphereDir = () => {
                    const z = rand(-1, 1);
                    const a = rand(0, Math.PI * 2);
                    const r = Math.sqrt(1 - z * z);
                    return [r * Math.cos(a), r * Math.sin(a), z];
                };

                function explosion(pos, scale, colours) {
                    for (let i = 0; i < 120 * scale; i += 1) {
                        const d = sphereDir();
                        const s = rand(1, 8) * scale;
                        emit({ p: [...pos], v: d.map((x) => x * s), life: rand(0.5, 1.5), s0: rand(1, 2.2) * scale, s1: rand(2.5, 5) * scale, c0: [1, 0.85, 0.5], c1: colours[0], drag: 1.6 });
                    }
                    for (let i = 0; i < 140 * scale; i += 1) {
                        const d = sphereDir();
                        emit({ p: [...pos], v: d.map((x) => x * rand(6, 22) * scale), life: rand(0.5, 1.4), s0: 0.1, s1: 0.1, c0: [1, 0.9, 0.6], c1: colours[1], kind: 1, drag: 0.8 });
                    }
                    emit({ p: [...pos], v: [0, 0, 0], life: 0.9, s0: 1, s1: 22 * scale, c0: [1, 0.8, 0.5], c1: colours[0], kind: 2, a: 0.9 });
                    emit({ p: [...pos], v: [0, 0, 0], life: 0.5, s0: 3, s1: 12 * scale, c0: [1, 1, 1], c1: [1, 0.6, 0.3], a: 1.2 });
                    for (let i = 0; i < 12 * scale; i += 1) {
                        shards.push({ p: [...pos], v: sphereDir().map((x) => x * rand(2, 9) * scale), r: [rand(0, 6), rand(0, 6), rand(0, 6)], w: [rand(-4, 4), rand(-4, 4), rand(-4, 4)], s: [rand(0.1, 0.4), rand(0.05, 0.2), rand(0.1, 0.4)], life: rand(1.6, 2.6), heat: 1 });
                    }
                }

                const pointOnLine = (a, b, k) => a.map((v, i) => v + (b[i] - v) * k);

                /** One frame. Returns nothing; the picture is in the canvas. */
                function render(t, dt) {
                    resize();
                    const w = canvas.width;
                    const h = canvas.height;
                    const S = state3d;
                    if (!S.hit && t >= tl.HIT_AT) {
                        S.hit = true;
                        S.shake = 1;
                        S.flash = 0.8;
                        S.boom = 5;
                        S.boomPos = [...tl.carrierAt(tl.HIT_AT)];
                        S.shock = [0.5, 0.55, 0, 1];
                        S.burst = 1;
                        explosion(tl.carrierAt(tl.HIT_AT), 1, [[1, 0.35, 0.08], [1, 0.7, 0.2]]);
                    }
                    if (!S.collided && t >= tl.COLLIDE_AT) {
                        S.collided = true;
                        S.shake = 1.3;
                        S.flash = 1;
                        S.boom = 6;
                        S.boomPos = [...tl.ramAt(tl.COLLIDE_AT)];
                        S.shock = [0.5, 0.5, 0, 1.2];
                        S.burst = 1;
                        S.bloom = 2.2;
                        explosion(tl.ramAt(tl.COLLIDE_AT), 0.9, [[1, 0.2, 0.35], [0.7, 0.8, 1]]);
                    }

                    /* camera: behind the chaser, looking along the chase */
                    const carrier = tl.carrierAt(Math.min(t, tl.HIT_AT));
                    const chaser = t < tl.HIT_AT ? tl.chaserAt(t) : tl.ramAt(Math.min(t, tl.COLLIDE_AT));
                    const eye = [chaser[0] * 0.55, chaser[1] + 2.1, chaser[2] - 8.5];
                    const look = t < tl.HIT_AT
                        ? [(chaser[0] + carrier[0]) * 0.42, chaser[1] + 1, chaser[2] + 16]
                        : [chaser[0] * 0.3, 0.8, chaser[2] + 14];
                    const sh = S.shake * 0.35;
                    eye[0] += rand(-sh, sh);
                    eye[1] += rand(-sh, sh);
                    const view = mat.lookAt(eye, look, [Math.sin(S.shake * 0.4 * rand(-1, 1)) * 0.2, 1, 0]);
                    const proj = mat.persp(0.95, w / h, 0.3, 400);
                    const forward = norm(sub(look, eye));

                    const light = (prog) => {
                        u(prog, 'uCam', eye);
                        u(prog, 'uKeyDir', [0.45, 0.85, -0.55]);
                        u(prog, 'uKeyCol', [1.05, 0.98, 0.9]);
                        u(prog, 'uRimDir', [-0.35, 0.3, 0.9]);
                        u(prog, 'uRimCol', [0.35, 0.55, 1.1]);
                        u(prog, 'uFog', [0.03, 0.025, 0.08]);
                        u(prog, 'uBoom', [...S.boomPos, S.boom]);
                        u(prog, 'uBoomCol', S.boomCol);
                    };

                    /* ---- pass 1: the scene ---- */
                    gl.bindFramebuffer(gl.FRAMEBUFFER, targets.scene.fbo);
                    gl.viewport(0, 0, w, h);
                    gl.clearColor(0, 0, 0, 1);
                    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
                    gl.disable(gl.DEPTH_TEST);
                    gl.disable(gl.BLEND);

                    let p = use(progs.bg);
                    u(p, 'uRes', w, h);
                    u(p, 'uTime', t / 1000);
                    u(p, 'uPan', eye[0] * 0.05, 0);
                    u(p, 'uBurst', S.burst * 1, S.burst * 0.55, S.burst * 0.3);
                    fullscreen();

                    gl.enable(gl.DEPTH_TEST);
                    p = use(progs.planet);
                    light(p);
                    u(p, 'uProj', proj);
                    u(p, 'uView', view);
                    const planetModel = mat.trs([-46, 9, eye[2] + 150], t / 9000, 0.2, 0, 22);
                    u(p, 'uModel', planetModel);
                    u(p, 'uNM', mat.normal(planetModel));
                    drawMesh(meshes.planet);

                    p = use(progs.mesh);
                    light(p);
                    u(p, 'uProj', proj);
                    u(p, 'uView', view);
                    const drawShip = (mesh, pos, yaw, pitch, roll, scale = 1, tint = [1, 1, 1], add = [0, 0, 0], emis = 1) => {
                        const model = mat.trs(pos, yaw, pitch, roll, scale);
                        u(p, 'uModel', model);
                        u(p, 'uNM', mat.normal(model));
                        u(p, 'uTint', tint);
                        u(p, 'uAdd', add);
                        u(p, 'uEmis', emis);
                        drawMesh(mesh);
                    };
                    const flicker = 0.8 + Math.random() * 0.4;
                    let engineMarks = [];
                    if (t < tl.HIT_AT) {
                        const vx = tl.slope(tl.carrierAt, t);
                        drawShip(meshes.carrier, carrier, -vx * 0.012, 0, clamp(-vx * 0.04, -0.3, 0.3), 1, [1, 1, 1], [0, 0, 0], flicker);
                        for (const x of [-1.05, 0, 1.05]) engineMarks.push({ p: [carrier[0] + x, carrier[1], carrier[2] - 5.4], c: [0.9, 0.35, 1], size: 1.7 });
                    }
                    if (t < tl.COLLIDE_AT) {
                        const vx = t < tl.HIT_AT ? tl.slope(tl.chaserAt, t) : 0;
                        const roll = clamp(-vx * 0.05, -0.4, 0.4);
                        drawShip(meshes.fighter, chaser, -vx * 0.015, 0, roll, 1, [1, 1, 1], [0, 0, 0], flicker);
                        for (const x of [-0.42, 0.42]) engineMarks.push({ p: [chaser[0] + x, chaser[1], chaser[2] - 3.1], c: [0.35, 0.85, 1], size: 0.9 });
                    }
                    for (const shard of shards) {
                        const heat = clamp(shard.life / 2.2, 0, 1) * shard.heat;
                        drawShip(meshes.shard, shard.p, shard.r[0], shard.r[1], shard.r[2], shard.s, [1, 1, 1], [1.4 * heat, 0.45 * heat, 0.1 * heat], 0);
                    }

                    /* MYSTIC: rides the carrier, then is thrown out of the wreck */
                    const pop = t < tl.HIT_AT
                        ? { pos: [carrier[0], carrier[1] + 2.2, carrier[2] + 0.3], size: 1.15, yaw: Math.sin(t / 600) * 0.45 }
                        : tl.popAt(t);
                    p = use(progs.text);
                    u(p, 'uProj', proj);
                    u(p, 'uView', view);
                    u(p, 'uModel', identity4);
                    const heightQ = pop.size * 1.1;
                    layOutText(forward, pop.pos, heightQ * 2, heightQ * 0.5, pop.yaw);
                    u(p, 'uTime', t / 1000);
                    u(p, 'uBright', 1 + S.flash * 0.6);
                    u(p, 'uTintT', S.collided && S.flash > 0.4 ? [1, 0.7, 0.78] : [1, 1, 1]);
                    gl.activeTexture(gl.TEXTURE0);
                    gl.bindTexture(gl.TEXTURE_2D, texture);
                    us(p, 'uTex', 0);
                    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, textIbo);
                    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 24, 0);
                    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 24, 12);
                    gl.drawElements(gl.TRIANGLES, LAYERS * 6, gl.UNSIGNED_SHORT, 0);

                    /* ---- particles and light streaks (added on top, hidden behind solid ships) ---- */
                    for (const e of engineMarks) {
                        for (let i = 0; i < 2; i += 1) {
                            emit({ p: [...e.p].map((v) => v + rand(-0.08, 0.08)), v: [rand(-0.4, 0.4), rand(-0.4, 0.4), -rand(6, 12)], life: rand(0.25, 0.5), s0: e.size * 0.45, s1: e.size * 0.12, c0: [1, 1, 1], c1: e.c, a: 0.9 });
                        }
                        emit({ p: [...e.p], v: [0, 0, 0], life: 0.05, s0: e.size * 1.3, s1: e.size * 1.2, c0: e.c, c1: e.c, a: 0.7 });
                    }
                    if (t < tl.HIT_AT) {
                        emit({ p: [carrier[0], carrier[1] + 1, carrier[2] + 0.3], v: [0, 0, 0], life: 0.05, s0: 2.2, s1: 2.2, c0: [0.45, 0.9, 1], c1: [0.45, 0.9, 1], a: 0.35 });
                    }
                    const finalAt = tl.HIT_AT - tl.FLIGHT_MS;
                    const bolts = [];
                    [...tl.SHOTS, finalAt].forEach((at, i) => {
                        const u1 = (t - at) / tl.FLIGHT_MS;
                        const final = at === finalAt;
                        if (u1 < 0 || (final && u1 >= 1) || u1 > 1.5) return;
                        const gun = tl.chaserAt(at);
                        const start = [gun[0], gun[1], gun[2] + 2.6];
                        const end = final ? tl.carrierAt(tl.HIT_AT) : [tl.lane(i), tl.carrierAt(at + tl.FLIGHT_MS)[1], tl.carrierAt(at)[2]];
                        const head = pointOnLine(start, end, u1);
                        const dir = norm(sub(end, start));
                        bolts.push({ head, tail: head.map((v, k) => v - dir[k] * 3), final });
                    });

                    // age and update
                    particles = particles.filter((q) => {
                        q.age += dt;
                        if (q.age >= q.life) return false;
                        q.p = q.p.map((v, k) => v + q.v[k] * dt);
                        const damp = Math.max(0, 1 - q.drag * dt);
                        q.v = q.v.map((v) => v * damp);
                        return true;
                    });
                    shards = shards.filter((s) => {
                        s.life -= dt;
                        s.p = s.p.map((v, k) => v + s.v[k] * dt);
                        s.r = s.r.map((v, k) => v + s.w[k] * dt);
                        s.heat *= 1 - dt * 1.2;
                        return s.life > 0;
                    });

                    let n = 0;
                    const put = (pos, corner, size, rgba, kind) => {
                        const o = n * 11;
                        spriteData.set(pos, o);
                        spriteData[o + 3] = corner[0];
                        spriteData[o + 4] = corner[1];
                        spriteData[o + 5] = size;
                        spriteData.set(rgba, o + 6);
                        spriteData[o + 10] = kind;
                        n += 1;
                    };
                    const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
                    const streak = (a, b, width, rgba) => {
                        const side = norm(cross(sub(b, a), forward)).map((v) => v * width);
                        put(a.map((v, k) => v - side[k]), [-1, -1], 0, rgba, 1);
                        put(b.map((v, k) => v - side[k]), [1, -1], 0, rgba, 1);
                        put(b.map((v, k) => v + side[k]), [1, 1], 0, rgba, 1);
                        put(a.map((v, k) => v + side[k]), [-1, 1], 0, rgba, 1);
                    };
                    for (const q of particles) {
                        if (n + 4 > MAX_SPRITES * 4) break;
                        const k = q.age / q.life;
                        const fade = (1 - k) ** 1.6 * q.a;
                        const rgba = [q.c0[0] + (q.c1[0] - q.c0[0]) * k, q.c0[1] + (q.c1[1] - q.c0[1]) * k, q.c0[2] + (q.c1[2] - q.c0[2]) * k, fade];
                        if (q.kind === 1) {
                            const speed = Math.hypot(...q.v);
                            const len = clamp(speed * 0.07, 0.25, 2.2);
                            const d = speed > 0.01 ? q.v.map((v) => v / speed) : [0, 0, 1];
                            streak(q.p.map((v, i) => v - d[i] * len), q.p, 0.07, rgba);
                        } else {
                            const size = q.s0 + (q.s1 - q.s0) * k;
                            for (const c of corners) put(q.p, c, size, rgba, q.kind === 2 ? 2 : 0);
                        }
                    }
                    for (const bolt of bolts) {
                        streak(bolt.tail, bolt.head, bolt.final ? 0.32 : 0.17, bolt.final ? [1, 0.25, 0.5, 1.4] : [1, 0.85, 0.3, 1.2]);
                        for (const c of corners) put(bolt.head, c, bolt.final ? 1.3 : 0.7, bolt.final ? [1, 0.4, 0.6, 1] : [1, 0.9, 0.5, 0.9], 0);
                    }
                    // warp lines
                    const speed = t < tl.HIT_AT ? 40 : 70;
                    for (let i = 0; i < 70 && n + 4 <= MAX_SPRITES * 4; i += 1) {
                        const seed = i * 97.13;
                        const x = ((Math.sin(seed) * 43758.5) % 1) * 46;
                        const y = ((Math.sin(seed * 1.7) * 21345.3) % 1) * 24;
                        const z0 = eye[2] + 4 + ((((Math.sin(seed * 2.3) * 9999.1) % 1) * 90 - (t / 1000) * speed) % 90 + 90) % 90;
                        const a = [x, y, z0 + 2.6];
                        const b = [x, y, z0];
                        streak(a, b, 0.035, [0.75, 0.85, 1, clamp(1 - (z0 - eye[2]) / 90, 0, 1) * 0.9]);
                    }

                    gl.depthMask(false);
                    gl.enable(gl.BLEND);
                    gl.blendFunc(gl.ONE, gl.ONE);
                    p = use(progs.sprite);
                    u(p, 'uProj', proj);
                    u(p, 'uView', view);
                    gl.bindBuffer(gl.ARRAY_BUFFER, spriteVbo);
                    gl.bufferSubData(gl.ARRAY_BUFFER, 0, spriteData.subarray(0, n * 11));
                    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, spriteIbo);
                    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 44, 0);
                    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 44, 12);
                    gl.vertexAttribPointer(2, 1, gl.FLOAT, false, 44, 20);
                    gl.vertexAttribPointer(3, 4, gl.FLOAT, false, 44, 24);
                    gl.vertexAttribPointer(4, 1, gl.FLOAT, false, 44, 40);
                    gl.drawElements(gl.TRIANGLES, (n / 4) * 6, gl.UNSIGNED_SHORT, 0);
                    gl.depthMask(true);
                    gl.disable(gl.BLEND);
                    gl.disable(gl.DEPTH_TEST);

                    /* ---- bloom: bright pass, then two blurred scales ---- */
                    const pass = (from, to, prog, setup) => {
                        gl.bindFramebuffer(gl.FRAMEBUFFER, to.fbo);
                        gl.viewport(0, 0, to.w, to.h);
                        use(prog);
                        gl.activeTexture(gl.TEXTURE0);
                        gl.bindTexture(gl.TEXTURE_2D, from.tex);
                        us(prog, 'uTex', 0);
                        u(prog, 'uRes', to.w, to.h);
                        setup?.(prog);
                        fullscreen();
                    };
                    pass(targets.scene, targets.a2, progs.blit, (q) => u(q, 'uThresh', 0.55));
                    pass(targets.a2, targets.b2, progs.blur, (q) => u(q, 'uDir', 1.6, 0));
                    pass(targets.b2, targets.a2, progs.blur, (q) => u(q, 'uDir', 0, 1.6));
                    pass(targets.a2, targets.b2, progs.blur, (q) => u(q, 'uDir', 2.4, 0));
                    pass(targets.b2, targets.a2, progs.blur, (q) => u(q, 'uDir', 0, 2.4));

                    /* ---- final composite to the screen ---- */
                    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
                    gl.viewport(0, 0, w, h);
                    p = use(progs.post);
                    for (const [i, name, tex] of [[0, 'uScene', targets.scene], [1, 'uB2', targets.a2]]) {
                        gl.activeTexture(gl.TEXTURE0 + i);
                        gl.bindTexture(gl.TEXTURE_2D, tex.tex);
                        us(p, name, i);
                    }
                    u(p, 'uRes', w, h);
                    u(p, 'uBloom', 0.85 * S.bloom);
                    u(p, 'uFlash', S.flash * 0.35);
                    u(p, 'uAberr', 0.5 + S.shake * 2);
                    u(p, 'uTime', (t % 1000) / 10);
                    u(p, 'uShock', S.shock[0], S.shock[1], S.shock[2], S.shock[3]);
                    fullscreen();
                    gl.activeTexture(gl.TEXTURE0);

                    S.shake *= 1 - Math.min(1, dt * 3.5);
                    S.flash *= 1 - Math.min(1, dt * 4);
                    S.boom *= 1 - Math.min(1, dt * 2.4);
                    S.burst *= 1 - Math.min(1, dt * 2);
                    S.bloom += (1 - S.bloom) * Math.min(1, dt * 1.5);
                    S.shock[2] += dt * 0.9;
                    S.shock[3] *= 1 - Math.min(1, dt * 1.6);
                }

                return {
                    render,
                    reset,
                    dispose() {
                        freeTargets();
                        gl.getExtension('WEBGL_lose_context')?.loseContext();
                    },
                };
            } catch (error) {
                log.warn('WebGL scene unavailable, using the 2D version:', error);
                return null;
            }
        }

        return { create };
    })();

    const Splash = (() => {
        const CSS = `
.screen { position: fixed; inset: 0; z-index: 2147483647; cursor: pointer; }
canvas { display: block; width: 100%; height: 100%; }
.sound { position: absolute; top: 18px; left: 0; right: 0; text-align: center; pointer-events: none;
  font: 13px monospace; letter-spacing: .2em; color: rgba(255,255,255,.7); text-transform: uppercase; }
`;
        /* Timeline in milliseconds. The soundtrack hits at 6.2 s and again at 7.5 s. */
        const HIT_AT = LOADING_SOUND_MS;     // the carrier explodes at 100%
        const COLLIDE_AT = HIT_AT + 1300;    // the chaser rams MYSTIC
        const OVER_AT = COLLIDE_AT + 500;    // GAME OVER appears
        const CRUMBLE_AT = COLLIDE_AT + 1800;
        const CRUMBLE_MS = 1500;
        const FLIGHT_MS = 700;
        const SHOTS = [400, 1350, 2300, 3250, 4200];
        const DASH_MS = 500;
        const LANE = 3.6;                    // world units either side of the middle

        const ease = (v) => v * v * (3 - 2 * v);
        const easeOut = (v) => 1 - (1 - v) ** 3;
        const clamp01 = (v) => clamp(v, 0, 1);
        const lane = (i) => (i % 2 === 0 ? -LANE : LANE);
        const hex = (c) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16));

        /* ---------- tiny 3D toolkit: meshes, rotation, perspective, painter's sort ---------- */

        const merge = (...parts) => {
            const v = [];
            const f = [];
            for (const part of parts) {
                const offset = v.length;
                v.push(...part.v);
                for (const [indices, colour] of part.f) f.push([indices.map((i) => i + offset), colour]);
            }
            return { v, f };
        };

        /** Box centred at (cx, cy, cz). Vertex bits: x = 4, y = 2, z = 1. */
        function box(cx, cy, cz, hw, hh, hd, colour) {
            const v = [];
            for (const sx of [-1, 1]) for (const sy of [-1, 1]) for (const sz of [-1, 1]) {
                v.push([cx + sx * hw, cy + sy * hh, cz + sz * hd]);
            }
            const c = hex(colour);
            return { v, f: [[[0, 1, 3, 2], c], [[4, 6, 7, 5], c], [[0, 4, 5, 1], c],
                [[2, 3, 7, 6], c], [[0, 2, 6, 4], c], [[1, 5, 7, 3], c]] };
        }

        function pyramid(cx, cy, cz, hw, hh, tipZ, colour) {
            const c = hex(colour);
            return {
                v: [[cx - hw, cy - hh, cz], [cx - hw, cy + hh, cz], [cx + hw, cy - hh, cz], [cx + hw, cy + hh, cz], [cx, cy, tipZ]],
                f: [[[0, 1, 4], c], [[1, 3, 4], c], [[3, 2, 4], c], [[2, 0, 4], c]],
            };
        }

        /** The chaser: a sharp delta-wing fighter. */
        const FIGHTER = (() => {
            const white = hex('#e8ecf5');
            const grey = hex('#9aa3b8');
            const dark = hex('#5b647a');
            const red = hex('#ff4d6d');
            return {
                v: [[0, 0, 2.4], [0, 0.5, -0.6], [0, -0.35, -0.6], [-1.7, -0.05, -1.5], [1.7, -0.05, -1.5],
                    [0, 0, -1.7], [0, 1.2, -1.5], [-1.7, 0.2, -1.5], [1.7, 0.2, -1.5]],
                f: [[[0, 3, 1], white], [[0, 1, 4], white], [[0, 2, 3], grey], [[0, 4, 2], grey],
                    [[1, 3, 5], white], [[1, 5, 4], white], [[2, 5, 3], dark], [[2, 4, 5], dark],
                    [[1, 6, 5], red], [[3, 7, 5], red], [[4, 8, 5], red]],
            };
        })();

        /** The carrier MYSTIC rides on: a wide hull with a canopy, wings and twin engines. */
        const CARRIER = merge(
            box(0, 0, 0, 1.5, 0.6, 3, '#6d5bd6'),
            pyramid(0, 0, 3, 1.5, 0.6, 4.8, '#8f7cff'),
            box(0, 0.85, 0.4, 0.8, 0.28, 1.3, '#4de3ff'),
            box(-2.7, -0.2, -1.2, 1.3, 0.12, 1.3, '#4a3fa8'),
            box(2.7, -0.2, -1.2, 1.3, 0.12, 1.3, '#4a3fa8'),
            box(-1, 0, -3.4, 0.5, 0.5, 0.5, '#2c2f45'),
            box(1, 0, -3.4, 0.5, 0.5, 0.5, '#2c2f45'),
        );

        const LIGHT = [-0.4, 0.8, -0.45];

        function place(mesh, pos, yaw, pitch, roll, scale = 1) {
            const [cy, sy, cp, sp, cr, sr] = [Math.cos(yaw), Math.sin(yaw), Math.cos(pitch), Math.sin(pitch), Math.cos(roll), Math.sin(roll)];
            return mesh.v.map(([x0, y0, z0]) => {
                let [x, y, z] = [x0 * scale, y0 * scale, z0 * scale];
                let t = x * cr - y * sr;
                y = x * sr + y * cr;
                x = t;
                t = y * cp - z * sp;
                z = y * sp + z * cp;
                y = t;
                t = x * cy + z * sy;
                z = -x * sy + z * cy;
                x = t;
                return [x + pos[0], y + pos[1], z + pos[2]];
            });
        }

        let scene = null;
        let host = null;
        let frameId = 0;
        let failsafe = 0;

        /** Perspective projection from the camera; null when behind it. */
        function project(x, y, z) {
            const dz = z - scene.cam.z;
            if (dz < 0.4) return null;
            const focal = scene.height * 0.9;
            return [scene.width / 2 + ((x - scene.cam.x) / dz) * focal,
                scene.height * 0.55 - ((y - scene.cam.y) / dz) * focal, dz, focal];
        }

        /** Turn a placed mesh into depth-sorted, lit polygons. */
        function queueMesh(items, mesh, world) {
            for (const [indices, colour] of mesh.f) {
                const pts = indices.map((i) => project(...world[i]));
                if (pts.includes(null)) continue;
                const [a, b, c] = indices.map((i) => world[i]);
                let n = [(b[1] - a[1]) * (c[2] - a[2]) - (b[2] - a[2]) * (c[1] - a[1]),
                    (b[2] - a[2]) * (c[0] - a[0]) - (b[0] - a[0]) * (c[2] - a[2]),
                    (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])];
                const length = Math.hypot(...n) || 1;
                n = n.map((v) => v / length);
                const toward = n[0] * (a[0] - scene.cam.x) + n[1] * (a[1] - scene.cam.y) + n[2] * (a[2] - scene.cam.z);
                if (toward > 0) n = n.map((v) => -v); // light both sides of a face
                const light = 0.3 + 0.7 * Math.max(0, n[0] * LIGHT[0] + n[1] * LIGHT[1] + n[2] * LIGHT[2]);
                const z = pts.reduce((sum, p) => sum + p[2], 0) / pts.length;
                items.push({
                    z,
                    draw(g) {
                        g.fillStyle = `rgb(${colour[0] * light | 0},${colour[1] * light | 0},${colour[2] * light | 0})`;
                        g.beginPath();
                        pts.forEach((p, i) => (i ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1])));
                        g.closePath();
                        g.fill();
                        g.strokeStyle = 'rgba(255,255,255,.2)';
                        g.lineWidth = 1;
                        g.stroke();
                    },
                });
            }
        }

        /** A glowing disc at a world point (engines, fireballs, sparks). */
        function glow(items, pos, radius, colour, alpha = 1) {
            const p = project(...pos);
            if (!p) return;
            items.push({
                z: p[2] - 0.01,
                draw(g) {
                    g.globalAlpha = alpha;
                    g.fillStyle = colour;
                    g.beginPath();
                    g.arc(p[0], p[1], Math.max(1, (radius * p[3]) / p[2]), 0, Math.PI * 2);
                    g.fill();
                    g.globalAlpha = 1;
                },
            });
        }

        /** MYSTIC as extruded letters. `yaw` spins it; `size` is the world height. */
        function mystic(items, pos, size, yaw, tint) {
            const p = project(...pos);
            if (!p) return;
            items.push({
                z: p[2],
                draw(g) {
                    const px = Math.min((size * p[3]) / p[2], (scene.width * 0.85) / 4.9);
                    const cos = Math.cos(yaw);
                    if (Math.abs(cos) < 0.04) return;
                    g.save();
                    g.translate(p[0], p[1]);
                    g.font = `900 ${px}px "gg sans", "Helvetica Neue", Arial, sans-serif`;
                    g.textAlign = 'center';
                    g.textBaseline = 'middle';
                    const layers = 9;
                    for (let k = layers; k >= 0; k -= 1) {
                        g.save();
                        g.translate(-Math.sin(yaw) * px * 0.25 * (k / layers), px * 0.05 * (k / layers));
                        g.scale(cos, 1);
                        const front = k === 0;
                        g.fillStyle = front ? tint : `hsl(255 60% ${18 + (layers - k) * 2}%)`;
                        g.shadowColor = tint;
                        g.shadowBlur = front ? 24 : 0;
                        g.fillText('MYSTIC', 0, 0);
                        g.restore();
                    }
                    g.restore();
                },
            });
        }

        /* ---------- motion: all pure functions of time, so it stays smooth ---------- */

        function laneX(t, lag, duration, factor = 1) {
            let x = lane(0);
            SHOTS.forEach((at, i) => {
                x += (lane(i + 1) - lane(i)) * ease(clamp01((t - at - lag) / duration));
            });
            return x * factor;
        }
        const carrierAt = (t) => [laneX(t, 0, DASH_MS), 1.7 + 0.5 * Math.sin(t / 700), 24 + 0.4 * Math.sin(t / 900)];
        const chaserAt = (t) => [laneX(t, 250, 600, 0.85), -0.9 + 0.3 * Math.sin(t / 600 + 1), 9 + Math.sin(t / 1100)];
        const slope = (fn, t) => (fn(t)[0] - fn(t - 60)[0]) / 0.06;

        /** The chaser after the explosion: it surges forward toward MYSTIC. */
        function ramAt(t) {
            const u = clamp01((t - HIT_AT) / (COLLIDE_AT - HIT_AT));
            const from = chaserAt(HIT_AT);
            return [from[0] * (1 - easeOut(u)), from[1] + (0.15 - from[1]) * easeOut(u), from[2] + (14.6 - from[2]) * u * u];
        }

        /** MYSTIC after it is thrown out of the wreck. */
        function popAt(t) {
            const u = clamp01((t - HIT_AT) / (COLLIDE_AT - HIT_AT));
            const from = carrierAt(HIT_AT);
            return {
                pos: [from[0] * (1 - easeOut(u)), from[1] + 0.9 + (0.4 - from[1] - 0.9) * easeOut(u), from[2] + 0.4 + (17 - from[2] - 0.4) * easeOut(u)],
                size: 1.3 * (1 + 1.4 * easeOut(clamp01((t - HIT_AT) / 500)) + 0.6 * u),
                yaw: t >= COLLIDE_AT ? 0 : u * Math.PI * 4,
            };
        }

        function newScene(width, height) {
            const spawn = () => ({ x: (Math.random() - 0.5) * 70, y: (Math.random() - 0.5) * 40, z: Math.random() * 80 + 1 });
            return {
                width, height, start: performance.now(), last: performance.now(),
                cam: { x: 0, y: 0.6, z: 0 }, stars: Array.from({ length: 150 }, spawn), spawn,
                bits: [], hit: false, collided: false, shake: 0, flash: 0, flashColour: '#fff',
                blocks: null, skip: false, crumbleStart: 0, over: null,
            };
        }

        /** Tiny cubes of debris that fly outward in 3D. */
        function burst(pos, count, speed, colours, life = 1.4) {
            for (let i = 0; i < count; i += 1) {
                const a = Math.random() * Math.PI * 2;
                const b = Math.acos(2 * Math.random() - 1);
                const v = speed * (0.3 + Math.random());
                scene.bits.push({
                    p: [...pos], life, max: life, size: 0.08 + Math.random() * 0.16,
                    v: [Math.sin(b) * Math.cos(a) * v, Math.sin(b) * Math.sin(a) * v, Math.cos(b) * v],
                    colour: colours[Math.floor(Math.random() * colours.length)],
                });
            }
        }

        function drawStars(g, dt, speed) {
            g.strokeStyle = '#fff';
            for (const star of scene.stars) {
                const before = project(star.x, star.y, star.z);
                star.z -= dt * speed;
                const after = project(star.x, star.y, star.z);
                if (!after || star.z < scene.cam.z + 0.6) {
                    Object.assign(star, scene.spawn(), { z: scene.cam.z + 70 + Math.random() * 20 });
                    continue;
                }
                if (!before) continue;
                g.globalAlpha = clamp01(1.3 - after[2] / 80);
                g.lineWidth = clamp(2.2 - after[2] / 40, 0.5, 2.2);
                g.beginPath();
                g.moveTo(before[0], before[1]);
                g.lineTo(after[0], after[1]);
                g.stroke();
            }
            g.globalAlpha = 1;
        }

        /** Missed shots fly past the carrier; the final shot is the one that connects. */
        function queueBullets(items, t) {
            const finalAt = HIT_AT - FLIGHT_MS;
            [...SHOTS, finalAt].forEach((at, i) => {
                const u = (t - at) / FLIGHT_MS;
                const final = at === finalAt;
                if (u < 0 || (final && u >= 1) || u > 1.4) return;
                const nose = chaserAt(at);
                const start = [nose[0], nose[1], nose[2] + 2.4];
                const end = final ? carrierAt(HIT_AT) : [lane(i), carrierAt(at + FLIGHT_MS)[1], carrierAt(at)[2]];
                const p = start.map((v, k) => v + (end[k] - v) * u);
                const length = Math.hypot(...end.map((v, k) => v - start[k])) || 1;
                const tail = p.map((v, k) => v - ((end[k] - start[k]) / length) * 1.6);
                const a = project(...tail);
                const b = project(...p);
                if (!a || !b) return;
                items.push({
                    z: b[2],
                    draw(g) {
                        g.strokeStyle = final ? '#ff4d6d' : '#ffe45c';
                        g.lineWidth = Math.max(2, (0.12 * b[3]) / b[2]) * (final ? 1.8 : 1);
                        g.lineCap = 'round';
                        g.beginPath();
                        g.moveTo(a[0], a[1]);
                        g.lineTo(b[0], b[1]);
                        g.stroke();
                    },
                });
            });
        }

        function onHit() {
            scene.hit = true;
            scene.shake = 16;
            scene.flash = 1;
            scene.flashColour = '#ffe9a8';
            burst(carrierAt(HIT_AT), 110, 11, ['#ff3b30', '#ff9500', '#ffd60a', '#fff', '#8f7cff']);
        }

        function onCollide() {
            scene.collided = true;
            scene.shake = 26;
            scene.flash = 1;
            scene.flashColour = '#fff';
            burst(ramAt(COLLIDE_AT), 90, 9, ['#ff4d6d', '#e8ecf5', '#9aa3b8', '#ffd60a']);
        }

        /** "GAME OVER" drawn tiny and scaled up without smoothing, so it is chunky pixels. */
        function drawGameOver(g, t) {
            if (!scene.over) {
                scene.over = document.createElement('canvas');
                scene.over.width = 76;
                scene.over.height = 12;
                const o = scene.over.getContext('2d');
                o.fillStyle = '#ff4d6d';
                o.font = 'bold 11px monospace';
                o.textAlign = 'center';
                o.textBaseline = 'middle';
                o.fillText('GAME OVER', 38, 6.5);
            }
            if (Math.floor((t - OVER_AT) / 320) % 4 === 3) return; // blinks
            const scale = Math.max(3, Math.floor(Math.min(scene.width * 0.7, 760) / 76));
            g.imageSmoothingEnabled = false;
            g.drawImage(scene.over, (scene.width - 76 * scale) / 2, scene.height * 0.8, 76 * scale, 12 * scale);
        }

        function drawProgress(g, t) {
            const done = clamp01(t / HIT_AT);
            const width = Math.min(360, scene.width * 0.6);
            const left = (scene.width - width) / 2;
            const top = scene.height - 40;
            for (let i = 0; i < 24; i += 1) {
                g.fillStyle = i / 24 < done ? '#fff' : 'rgba(255,255,255,.15)';
                g.fillRect(left + (i * width) / 24, top, width / 24 - 3, 8);
            }
            g.fillStyle = '#fff';
            g.font = 'bold 14px monospace';
            g.textAlign = 'center';
            g.fillText(`${Math.floor(done * 100)}%`, scene.width / 2, top - 12);
        }

        /** Draw the whole scene for time t. */
        function drawScene(g, t, dt) {
            g.fillStyle = '#000';
            g.fillRect(0, 0, scene.width, scene.height);
            if (!scene.hit && t >= HIT_AT) onHit();
            if (!scene.collided && t >= COLLIDE_AT) onCollide();

            const chaser = t < COLLIDE_AT ? (t < HIT_AT ? chaserAt(t) : ramAt(t)) : null;
            const follow = chaser ?? ramAt(COLLIDE_AT);
            scene.cam.x += (follow[0] * 0.4 - scene.cam.x) * Math.min(1, dt * 3);
            scene.cam.z = Math.max(0, (follow[2] - 9) * 0.75);
            drawStars(g, dt, t < HIT_AT ? 30 : 60);

            g.save();
            if (scene.shake > 0.2) {
                g.translate((Math.random() - 0.5) * scene.shake, (Math.random() - 0.5) * scene.shake);
                scene.shake *= 0.9;
            }
            const items = [];
            const flame = (pos, size) => glow(items, pos, size * (0.8 + Math.random() * 0.5), '#ff9f1a', 0.85);

            if (t < HIT_AT) {
                const carrier = carrierAt(t);
                const vx = slope(carrierAt, t);
                queueMesh(items, CARRIER, place(CARRIER, carrier, -vx * 0.012, 0, clamp(-vx * 0.035, -0.25, 0.25)));
                flame([carrier[0] - 1, carrier[1], carrier[2] - 3.9], 0.3);
                flame([carrier[0] + 1, carrier[1], carrier[2] - 3.9], 0.3);
                mystic(items, [carrier[0], carrier[1] + 1.75, carrier[2] + 0.3], 1.3, Math.sin(t / 500) * 0.5, '#fff');
            } else {
                const pop = popAt(t);
                mystic(items, pop.pos, pop.size, pop.yaw, scene.collided && scene.flash > 0.5 ? '#ffb3c1' : '#fff');
                const age = (t - HIT_AT) / 1000;
                if (age < 0.9) glow(items, carrierAt(HIT_AT), 1.5 + age * 9, '#ff7a1a', clamp01(1 - age / 0.9) * 0.8);
            }

            if (chaser) {
                const vx = t < HIT_AT ? slope(chaserAt, t) : 0;
                queueMesh(items, FIGHTER, place(FIGHTER, chaser, -vx * 0.015, 0, clamp(-vx * 0.04, -0.3, 0.3)));
                flame([chaser[0], chaser[1], chaser[2] - 1.9], 0.22);
            }
            queueBullets(items, t);

            for (const bit of scene.bits) {
                bit.life -= dt;
                bit.p = bit.p.map((v, k) => v + bit.v[k] * dt);
                const p = project(...bit.p);
                if (!p || bit.life <= 0) continue;
                items.push({
                    z: p[2],
                    draw(ctx) {
                        ctx.globalAlpha = clamp01(bit.life / bit.max);
                        ctx.fillStyle = bit.colour;
                        const s = Math.max(1.5, (bit.size * p[3]) / p[2]);
                        ctx.fillRect(p[0] - s / 2, p[1] - s / 2, s, s);
                        ctx.globalAlpha = 1;
                    },
                });
            }
            scene.bits = scene.bits.filter((bit) => bit.life > 0);

            items.sort((a, b) => b.z - a.z); // far to near
            for (const item of items) item.draw(g);
            g.restore();

            if (scene.flash > 0.01) {
                g.globalAlpha = scene.flash * 0.85;
                g.fillStyle = scene.flashColour;
                g.fillRect(0, 0, scene.width, scene.height);
                g.globalAlpha = 1;
                scene.flash *= 0.88;
            }
            drawProgress(g, t);
            if (t >= OVER_AT) drawGameOver(g, t);
        }

        let renderer3d = null;

        function remove() {
            cancelAnimationFrame(frameId);
            clearTimeout(failsafe);
            Jingle.stop();
            renderer3d?.dispose();
            renderer3d = null;
            host?.remove();
            host = null;
            scene = null;
        }

        /** Skip: jump straight to the crumble. */
        function dismiss() {
            if (!scene || scene.blocks) return;
            scene.skip = true;
        }

        /** Freeze the current picture and cut it into big square pixels. */
        function shatter(source) {
            const picture = document.createElement('canvas');
            picture.width = source.width;
            picture.height = source.height;
            picture.getContext('2d').drawImage(source, 0, 0);
            const size = clamp(Math.round(scene.width / 24), 28, 72);
            const list = [];
            for (let y = 0; y < scene.height; y += size) {
                for (let x = 0; x < scene.width; x += size) {
                    list.push({
                        x, y,
                        delay: Math.random() * 450 + (1 - y / scene.height) * 250,
                        drift: (Math.random() - 0.5) * 160,
                    });
                }
            }
            scene.blocks = { picture, size, list };
        }

        function drawCrumble(g, elapsed) {
            const { picture, size, list } = scene.blocks;
            g.clearRect(0, 0, scene.width, scene.height); // Discord shows through the gaps
            for (const block of list) {
                const fall = Math.max(0, elapsed - block.delay) / 1000;
                const x = block.x + block.drift * fall;
                const y = block.y + 1400 * fall * fall;
                if (y > scene.height) continue;
                g.drawImage(picture, block.x, block.y, size, size, x, y, size, size);
                if (fall > 0) {
                    g.strokeStyle = 'rgba(255,255,255,.25)';
                    g.strokeRect(x, y, size, size);
                }
            }
        }

        function show() {
            remove();
            const m = state.settings.motion;
            const still = !m.force && prefersReducedMotion();
            host = document.createElement('div');
            host.id = 'ldc-splash';
            const root = host.attachShadow({ mode: 'open' });
            const canvas = document.createElement('canvas');
            const prompt = h('div', { class: 'sound' });
            const overlayStyle = 'position:absolute;inset:0;pointer-events:none';

            // Try the real 3D renderer first; a 2D canvas can still be opened on
            // this element afterward, since a failed WebGL request binds nothing.
            if (!still) {
                const timeline = { HIT_AT, COLLIDE_AT, FLIGHT_MS, SHOTS, lane, carrierAt, chaserAt, ramAt, popAt, slope };
                renderer3d = guard('space3d', () => Space3D.create(canvas, timeline))() ?? null;
            }
            const g = renderer3d ? null : canvas.getContext('2d');
            // The HUD (percent, GAME OVER) and the crumble both need a 2D surface,
            // which a WebGL canvas cannot also provide, so they get their own layer.
            const hud = renderer3d ? document.createElement('canvas') : null;
            const hg = hud?.getContext('2d') ?? null;
            const shatterCanvas = renderer3d ? document.createElement('canvas') : canvas;
            const sg = renderer3d ? shatterCanvas.getContext('2d') : g;
            if (hud) hud.style.cssText = overlayStyle;
            if (renderer3d) shatterCanvas.style.cssText = `${overlayStyle};display:none`;

            let heard = !m.sound;
            const restart = () => {
                canvas.width = window.innerWidth;
                canvas.height = window.innerHeight;
                if (hud) {
                    hud.width = canvas.width;
                    hud.height = canvas.height;
                }
                if (renderer3d) {
                    shatterCanvas.style.display = 'none';
                    canvas.style.display = '';
                    hud.style.display = '';
                    renderer3d.reset();
                }
                scene = newScene(canvas.width, canvas.height);
                clearTimeout(failsafe);
                // Frames pause in background tabs, so a timer guarantees removal.
                failsafe = setTimeout(remove, CRUMBLE_AT + CRUMBLE_MS + 3000);
            };
            const chime = async (resync) => {
                const started = await Jingle.play();
                if (!host) return;
                // Start the scene again so the explosion lands on the soundtrack's hit.
                if (started && resync) restart();
                heard = started;
                prompt.textContent = started ? '' : 'Click for sound';
            };
            const onClick = () => (heard ? dismiss() : chime(true));

            root.append(h('style', { text: CSS }),
                h('div', { class: 'screen', role: 'status', 'aria-label': 'Loading', onclick: guard('splashClick', onClick) },
                    canvas, hud, renderer3d ? shatterCanvas : null, prompt));

            const frame = guard('splashFrame', (now) => {
                if (!host || !scene) return;
                const dt = clamp((now - scene.last) / 1000, 0, 0.05);
                scene.last = now;
                const t = Math.max(0, now - scene.start);
                if (!scene.blocks) {
                    if (canvas.width !== window.innerWidth || canvas.height !== window.innerHeight) {
                        canvas.width = scene.width = window.innerWidth;
                        canvas.height = scene.height = window.innerHeight;
                        if (hud) {
                            hud.width = canvas.width;
                            hud.height = canvas.height;
                        }
                    }
                    if (renderer3d) {
                        renderer3d.render(still ? 3000 : t, still ? 0 : dt);
                        hg.clearRect(0, 0, hud.width, hud.height);
                        drawProgress(hg, still ? 3000 : t);
                        if (!still && t >= OVER_AT) drawGameOver(hg, t);
                    } else {
                        drawScene(g, still ? 3000 : t, still ? 0 : dt);
                    }
                    if (scene.skip || t >= (still ? 1500 : CRUMBLE_AT)) {
                        if (renderer3d) {
                            // Freeze what's on screen (ships + HUD) before swapping to the crumble layer.
                            const picture = document.createElement('canvas');
                            picture.width = canvas.width;
                            picture.height = canvas.height;
                            const pg = picture.getContext('2d');
                            pg.drawImage(canvas, 0, 0);
                            pg.drawImage(hud, 0, 0);
                            shatter(picture);
                            canvas.style.display = 'none';
                            hud.style.display = 'none';
                            shatterCanvas.style.display = '';
                        } else {
                            shatter(canvas);
                        }
                        scene.crumbleStart = now;
                        if (scene.skip) Jingle.stop(); // otherwise the tail rings out
                        prompt.textContent = '';
                        if (document.body) Watcher.playEntrance();
                    }
                } else {
                    const elapsed = now - scene.crumbleStart;
                    if (elapsed >= CRUMBLE_MS || still) {
                        remove();
                        return;
                    }
                    drawCrumble(sg, elapsed);
                }
                frameId = requestAnimationFrame(frame);
            });

            const mount = () => {
                if (!host) return;
                document.documentElement.appendChild(host);
                restart();
                frameId = requestAnimationFrame(frame);
                if (m.sound) chime(false).catch((error) => log.warn('Sound failed:', error));
            };
            if (document.documentElement) mount();
            else {
                const waiting = new MutationObserver(() => {
                    if (!document.documentElement) return;
                    waiting.disconnect();
                    mount();
                });
                waiting.observe(document, { childList: true });
            }
        }

        return { show, dismiss, remove, isOpen: () => host !== null };
    })();

    /* ================================================================
     * §11  CONTEXT MENU INJECTION
     * Discord renders one menu for right-click (#message) and another for the
     * "..." button (#message-actions). Neither says which message it is for,
     * so the last interaction with a message row is remembered.
     * ================================================================ */

    const Menu = (() => {
        /** { key, time } of the most recent click or right-click on a message. */
        let target = null;

        function trackInteraction(event) {
            const element = event.target;
            if (!(element instanceof Element)) return;
            // Clicks inside the menu itself must not clear the target.
            if (element.closest('[role="menu"]')) return;
            const message = describeMessage(element);
            target = message ? { key: message.key, time: Date.now() } : null;
        }

        /** Close Discord's menu the same way a user would. */
        function closeMenu(menu) {
            menu.dispatchEvent(new KeyboardEvent('keydown', {
                key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true,
            }));
        }

        function buildItem(menu, key) {
            const sample = menu.querySelector(SELECTORS.menuItem);
            if (!sample) return null;
            const item = document.createElement('div');
            // Borrow the native item's classes, minus its focus and danger states.
            item.className = String(sample.className)
                .split(/\s+/)
                .filter((name) => !/focused|colorDanger/.test(name))
                .concat('ldc-menu-item')
                .join(' ');
            item.setAttribute('role', 'menuitem');
            item.setAttribute('tabindex', '-1');
            item.id = 'ldc-custom-local-edit';

            const label = document.createElement('div');
            label.className = sample.querySelector('[class*="label_"]')?.className ?? '';
            label.textContent = 'Custom Local Edit';
            item.append(label);

            const activate = guard('menuActivate', (event) => {
                event.preventDefault();
                event.stopPropagation();
                closeMenu(menu);
                // Let Discord finish tearing the menu down before moving focus.
                setTimeout(() => Editor.open(key), 30);
            });
            item.addEventListener('click', activate);
            item.addEventListener('keydown', (event) => {
                if (event.key === 'Enter' || event.key === ' ') activate(event);
            });
            return { item, sample };
        }

        /** Add our item to any message menu currently open. */
        function inject() {
            if (!state.settings.contextMenuEnabled) return;
            if (!target) return;
            for (const menu of safeQueryAll(SELECTORS.contextMenu)) {
                if (menu.querySelector('#ldc-custom-local-edit')) continue;
                const built = buildItem(menu, target.key);
                if (!built) continue;
                // Append after the last native item so keyboard order stays sensible.
                const items = menu.querySelectorAll(SELECTORS.menuItem);
                const last = items[items.length - 1] ?? built.sample;
                last.parentElement.appendChild(built.item);
            }
        }

        return {
            inject,
            start() {
                listen(document, 'contextmenu', trackInteraction, true);
                listen(document, 'pointerdown', trackInteraction, true);
                // Keyboard users open the "..." menu with Enter or Space.
                listen(document, 'keydown', (event) => {
                    if (['Enter', ' ', 'ContextMenu'].includes(event.key)) trackInteraction(event);
                }, true);
            },
        };
    })();

    /* ================================================================
     * §12  OBSERVERS, HOTKEYS, LIFECYCLE
     * ================================================================ */

    /* ---------- Own-message auto-deleter (Discord UI only) ---------- */
    const autoDeleteMenuStyle = document.createElement('style');
    autoDeleteMenuStyle.textContent = 'html.ldc-autodelete-running [role="menu"]{visibility:hidden!important;pointer-events:none!important}';
    (document.head || document.documentElement).appendChild(autoDeleteMenuStyle);

    const AutoDelete = (() => {
        const queued = new Map();
        const attempts = new WeakMap();
        let enabledAt = Date.now();
        let scanTimer = null;
        const MAX_ATTEMPTS = 4;
        const visible = (el) => Boolean(el && el.isConnected && el.getClientRects().length);
        const textOf = (el) => (el?.textContent || '').trim().replace(/\s+/g, ' ').toLowerCase();
        const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

        function isRecent(row) {
            const time = row.querySelector('time[datetime]');
            if (!time) return null;
            const stamp = Date.parse(time.getAttribute('datetime'));
            if (!Number.isFinite(stamp)) return null;
            return stamp >= enabledAt - 30000 && stamp <= Date.now() + 5000;
        }

        function schedule(row, delay) {
            if (!row?.isConnected || queued.has(row)) return;
            const timer = setTimeout(async () => {
                queued.delete(row);
                if (!state.settings.autoDelete.enabled || !row.isConnected) return;
                const ok = await deleteThroughDiscordUi(row).catch((error) => {
                    log.warn('Auto-delete attempt failed:', error);
                    return false;
                });
                if (ok) {
                    attempts.delete(row);
                    return;
                }
                const count = (attempts.get(row) || 0) + 1;
                attempts.set(row, count);
                if (count < MAX_ATTEMPTS && row.isConnected) schedule(row, 1800 * count);
                else log.warn('Auto-delete gave up after retries; Discord did not expose a usable delete action.');
            }, delay);
            queued.set(row, timer);
        }

        function queueRow(row) {
            if (!state.settings.autoDelete.enabled || !row?.isConnected || queued.has(row)) return;
            if (!describeMessage(row)) return;
            const recent = isRecent(row);
            if (recent === null) return;
            if (!recent) return;
            if ((attempts.get(row) || 0) >= MAX_ATTEMPTS) return;
            schedule(row, state.settings.autoDelete.delayMs);
        }

        async function waitForMenu() {
            for (let i = 0; i < 20; i++) {
                const menu = safeQuery('[role="menu"]');
                if (visible(menu)) return menu;
                await wait(100);
            }
            return null;
        }

        async function deleteThroughDiscordUi(row) {
            if (!state.settings.autoDelete.enabled || !row.isConnected) return false;

            // Hide the native menu before opening it, avoiding the visible flash on mobile.
            document.documentElement.classList.add('ldc-autodelete-running');
            let menu = null;
            try {
                // On touch devices there is no hover state. Try the real toolbar action
                // if Discord has rendered it; otherwise use the context-menu event.
                const more = safeQueryAll('button,[role="button"]', row).find((button) => {
                    const label = `${button.getAttribute('aria-label') || ''} ${button.getAttribute('title') || ''}`.toLowerCase();
                    return /more|message actions|actions/.test(label) && visible(button) && !button.disabled;
                });
                if (more) {
                    more.click();
                } else {
                    const rect = row.getBoundingClientRect();
                    row.dispatchEvent(new MouseEvent('contextmenu', {
                        bubbles: true, cancelable: true, view: window,
                        clientX: Math.max(2, Math.min(window.innerWidth - 2, rect.left + Math.min(30, rect.width / 2))),
                        clientY: Math.max(2, Math.min(window.innerHeight - 2, rect.top + Math.min(20, rect.height / 2))),
                        button: 2, buttons: 2,
                    }));
                }

                menu = await waitForMenu();
                if (!menu) return false;
                const deleteItem = safeQueryAll('[role="menuitem"]', menu)
                    .find((item) => /delete message/i.test(textOf(item)));
                if (!deleteItem) return false;
                deleteItem.click();

                let dialog = null;
                for (let i = 0; i < 20; i++) {
                    dialog = safeQuery('[role="dialog"]');
                    if (visible(dialog) && /delete message/i.test(textOf(dialog))) break;
                    dialog = null;
                    await wait(100);
                }
                if (!dialog) return false;
                const confirm = safeQueryAll('button', dialog).find((button) =>
                    /^delete$/i.test(textOf(button)) && visible(button) && !button.disabled);
                if (!confirm) return false;
                confirm.click();
                await wait(350);
                return true;
            } finally {
                // The menu normally unmounts on selection; if not, remove only our
                // temporary concealment and leave Discord's own UI in control.
                document.documentElement.classList.remove('ldc-autodelete-running');
            }
        }

        function handle(records) {
            if (!state.settings.autoDelete.enabled) return;
            const candidates = new Set();
            for (const record of records) for (const node of record.addedNodes) {
                if (!(node instanceof Element)) continue;
                const ancestor = node.matches?.(SELECTORS.messageRow) ? node : node.closest?.(SELECTORS.messageRow);
                if (ancestor) candidates.add(ancestor);
                for (const row of safeQueryAll(SELECTORS.messageRow, node)) candidates.add(row);
            }
            for (const row of candidates) queueRow(row);
        }

        function reset() {
            enabledAt = Date.now();
            for (const timer of queued.values()) clearTimeout(timer);
            queued.clear();
            attempts.clear?.();
        }

        // iOS Safari can virtualize message rows and miss the exact insertion
        // mutation; periodically inspect currently mounted rows as a fallback.
        if (!scanTimer) {
            scanTimer = setInterval(() => {
                if (!state.settings.autoDelete.enabled) return;
                for (const row of safeQueryAll(SELECTORS.messageRow, document)) queueRow(row);
            }, 2000);
        }
        return { handle, reset };
    })();

    const Watcher = (() => {
        let mutationObserver = null;
        let intersectionObserver = null;
        let scheduled = 0;
        /** Keys already replayed this session, so scrolling does not loop them. */
        const replayed = new Set();
        const observedRows = new WeakSet();

        /** Start the replay when an edited row is actually on screen. */
        function onIntersect(entries) {
            for (const entry of entries) {
                if (!entry.isIntersecting) continue;
                intersectionObserver.unobserve(entry.target);
                observedRows.delete(entry.target);
                const message = describeMessage(entry.target);
                const edit = message && Edits.get(message.key);
                const config = state.settings.animation;
                if (!edit || !edit.animate || !config.enabled || !config.automatic) continue;
                if (replayed.has(message.key)) continue;
                if (!Animator.play(message.key, { auto: true })) replayed.add(message.key);
            }
        }

        function watchEditedRows() {
            const config = state.settings.animation;
            if (!config.enabled || !config.automatic) return;
            for (const row of safeQueryAll(SELECTORS.messageRow)) {
                if (observedRows.has(row)) continue;
                const message = describeMessage(row);
                if (!message || !Edits.get(message.key) || replayed.has(message.key)) continue;
                observedRows.add(row);
                intersectionObserver.observe(row);
            }
        }

        let lastPath = window.location.pathname;

        /** One pass per animation frame, however many mutations arrived. */
        const process = guard('mutationPass', () => {
            scheduled = 0;
            Menu.inject();
            Logger.scan();
            watchEditedRows();
            // Nothing to keep in place when no message text has been changed.
            if (Edits.count() > 0) Animator.sync();
            if (window.location.pathname !== lastPath) {
                lastPath = window.location.pathname;
                animateRouteChange();
            }
            // Discord can replace <head> contents or body children during hot reloads.
            if (!document.getElementById(STYLE_IDS.messages)) CssEngine.renderAll();
            if (uiHost && !uiHost.isConnected) document.body.appendChild(uiHost);
        });

        let entranceTimer = 0;
        let startedAt = 0;

        /** Turn the startup entrance effects on for a few seconds. */
        function playEntrance() {
            clearTimeout(entranceTimer);
            document.documentElement.classList.add('ldc-entering');
            entranceTimer = setTimeout(() => document.documentElement.classList.remove('ldc-entering'), 3500);
        }

        const contentText = (row) => row.querySelector(SELECTORS.messageContent)?.textContent ?? '';

        /**
         * A message that arrives at the bottom fades up while the whole list
         * glides with it, so older messages no longer snap upward. Only
         * translate and opacity are animated, which the GPU handles cheaply.
         */
        const animateArrivals = guard('arrivals', (records) => {
            const m = state.settings.motion;
            if (safeMode || !m.discord || !m.messages || document.hidden) return;
            if (performance.now() - startedAt < 4000) return;
            if (!m.force && prefersReducedMotion()) return;
            // Sending swaps a placeholder row for the real one: do not replay that.
            const removed = new Set();
            for (const record of records) {
                for (const node of record.removedNodes) {
                    if (node.nodeName === 'LI' && node.matches(SELECTORS.messageRow)) removed.add(contentText(node));
                }
            }
            const duration = { slow: 850, normal: 550, fast: 300 }[m.speed];
            const easing = 'cubic-bezier(.16,1,.3,1)';
            for (const record of records) {
                for (const node of record.addedNodes) {
                    if (node.nodeName !== 'LI' || !node.isConnected || !node.matches(SELECTORS.messageRow)) continue;
                    if (node.nextElementSibling?.matches(SELECTORS.messageRow)) continue;
                    const text = contentText(node);
                    if (text && removed.has(text)) continue;
                    const box = node.getBoundingClientRect();
                    // Scrolled up reading history: nothing moved on screen.
                    if (box.top > window.innerHeight) continue;
                    node.animate([{ opacity: 0 }, { opacity: 1 }], { duration: duration * 0.8, easing: 'ease-out' });
                    // "add" lets quick bursts stack instead of restarting.
                    node.parentElement.animate(
                        [{ translate: `0 ${Math.min(box.height, 90)}px` }, { translate: '0 0' }],
                        { duration, easing, composite: 'add' },
                    );
                }
            }
        });

        function start() {
            startedAt = performance.now();
            intersectionObserver = new IntersectionObserver(guard('intersect', onIntersect), { threshold: 0 });
            mutationObserver = new MutationObserver((records) => {
                animateArrivals(records);
                AutoDelete.handle(records);
                Burst.handle(records);
                // Batch bursts of changes: at most about eight passes a second.
                if (!scheduled) scheduled = setTimeout(process, 120);
            });
            mutationObserver.observe(document.body, { childList: true, subtree: true });
            process();
        }

        function stop() {
            clearTimeout(scheduled);
            mutationObserver?.disconnect();
            intersectionObserver?.disconnect();
        }

        return { start, stop, playEntrance, scan: watchEditedRows, resetReplayMemory: () => replayed.clear() };
    })();

    /* ---------- Keyboard handling ---------- */

    function matchesHotkey(event) {
        const hk = state.settings.hotkey;
        return event.code === hk.code
            && (event.ctrlKey || event.metaKey) === hk.ctrl
            && event.shiftKey === hk.shift
            && event.altKey === hk.alt;
    }

    const insideOurUi = (event) => uiHost !== null && event.composedPath().includes(uiHost);

    /**
     * Registered on window in the capture phase at document-start, so it runs
     * before Discord's handlers. Keys typed in our UI are kept from Discord,
     * which would otherwise move focus to the chat box.
     */
    function onKey(event) {
        if (event.type === 'keydown' && event.key === 'Escape' && Splash.isOpen()) {
            event.stopImmediatePropagation();
            Splash.dismiss();
            return;
        }
        if (event.type === 'keydown' && event.key === 'Escape') {
            Launcher.close();
            if (Rocket.armed()) {
                event.preventDefault();
                event.stopImmediatePropagation();
                Rocket.disarm();
                return;
            }
        }
        if (event.type === 'keydown' && !insideOurUi(event)) Burst.noteSend(event);
        if (event.type === 'keydown' && matchesHotkey(event) && document.body) {
            event.preventDefault();
            event.stopImmediatePropagation();
            if (!event.repeat) Panel.toggle();
            return;
        }
        if (event.type === 'keydown' && event.key === 'Escape' && (Editor.isOpen() || insideOurUi(event))) {
            event.preventDefault();
            event.stopImmediatePropagation();
            if (Editor.isOpen()) Editor.close();
            else Panel.toggle(false);
            return;
        }
        if (event.type === 'keydown' && event.key === 'Tab' && Editor.isOpen()) {
            event.stopImmediatePropagation();
            Editor.trapFocus(event);
            return;
        }
        // Stopping propagation keeps default actions (typing, toggling, sliding) intact.
        if (insideOurUi(event)) event.stopImmediatePropagation();
    }

    /** Remove every trace of the script from the page. Saved data is kept. */
    function destroy() {
        saveSettings.flush();
        saveEdits.flush();
        Logger.flush();
        Watcher.stop();
        Animator.cancelAll();
        Animator.removeViews();
        Splash.remove();
        Rocket.disarm();
        Editor.close();
        disposers.splice(0).forEach((dispose) => dispose());
        CssEngine.removeAll();
        document.getElementById('ldc-custom-local-edit')?.remove();
        uiHost?.remove();
        uiHost = null;
        uiRoot = null;
        clearTimeout(toastTimer);
        delete window.__localDiscordCustomizer;
    }

    /** Boot sequence: keys immediately, everything else once the DOM exists. */
    async function main() {
        for (const type of ['keydown', 'keypress', 'keyup', 'paste', 'copy', 'cut']) {
            listen(window, type, onKey, true);
        }
        window.__localDiscordCustomizer = { destroy, version: '10.0.0' };

        // Logged and registered before anything else can fail, so "is it running?" is easy to answer.
        log.info('Script started, version 10.0.0.');
        if (typeof GM_registerMenuCommand === 'function') {
            GM_registerMenuCommand('Toggle Local Customizer panel', () => {
                if (document.body) Panel.toggle();
            });
        }

        if (state.settings.motion.splash && !safeMode) guard('splash', Splash.show)();

        await whenBodyReady();
        CssEngine.renderAll();
        Menu.start();
        Watcher.start();
        Sync.restart();
        Launcher.sync();
        if (!Splash.isOpen()) Watcher.playEntrance();
        setTimeout(markHealthy, 20000);
        listen(window, 'pagehide', markHealthy);
        if (safeMode) toast('Safe mode: themes and animations are off because the page kept crashing.', true);

        listen(window, 'resize', () => Panel.reflow());
        listen(window, 'pagehide', () => {
            saveSettings.flush();
            saveEdits.flush();
            Logger.flush();
        });

        if (state.settings.panel.open) Panel.toggle(true);
        log.info(`Ready. ${Edits.count()} saved edit(s), storage: ${Storage.backend}.`);
    }

    main().catch((error) => log.error('Startup failed:', error));
})();
