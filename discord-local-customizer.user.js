// ==UserScript==
// @name         Rebels Multi-Site Customizer
// @namespace    local.rebels.customizer
// @version      13.0.0
// @description  Local-only customization for Discord, YouTube, TikTok, WhatsApp Web and Snapchat Web. Nothing is sent anywhere by default.
// @match        https://discord.com/*
// @match        https://ptb.discord.com/*
// @match        https://canary.discord.com/*
// @match        https://www.youtube.com/*
// @match        https://www.tiktok.com/*
// @match        https://web.whatsapp.com/*
// @match        https://web.snapchat.com/*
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
     * §2b  SITES
     * Every site this script knows about, and which one the current page is.
     * Discord keeps its own existing modules untouched; the other sites use
     * the lighter, generic modules defined further down.
     * ================================================================ */

    /** A small flat-colour badge, built from shapes rather than a traced logo. */
    function siteBadge(site) {
        const parts = {
            discord: '<circle cx="24" cy="24" r="24" fill="#5865F2"/>'
                + '<circle cx="16" cy="25" r="3.4" fill="#fff"/><circle cx="32" cy="25" r="3.4" fill="#fff"/>'
                + '<path d="M14 32c6 4 14 4 20 0" stroke="#fff" stroke-width="2.6" fill="none" stroke-linecap="round"/>',
            youtube: '<rect x="2" y="9" width="44" height="30" rx="9" fill="#FF0033"/>'
                + '<path d="M20 16l13 8-13 8z" fill="#fff"/>',
            tiktok: '<circle cx="24" cy="24" r="24" fill="#010101"/>'
                + '<path d="M29 12v15.2a5.2 5.2 0 1 1-4.4-5.1v4.3a1.4 1.4 0 1 0 1.2 1.4V12z" fill="#25F4EE" transform="translate(-1,-1)"/>'
                + '<path d="M29 12v15.2a5.2 5.2 0 1 1-4.4-5.1v4.3a1.4 1.4 0 1 0 1.2 1.4V12z" fill="#FE2C55" transform="translate(1,1)"/>'
                + '<path d="M29 12v15.2a5.2 5.2 0 1 1-4.4-5.1v4.3a1.4 1.4 0 1 0 1.2 1.4V12z" fill="#fff"/>'
                + '<path d="M29 12c0 3.2 2.3 5.6 5.4 5.9V22a9 9 0 0 1-5.4-1.9z" fill="#fff" opacity="0"/>',
            whatsapp: '<circle cx="24" cy="24" r="24" fill="#25D366"/>'
                + '<path d="M24 13a11 11 0 0 0-9.4 16.7L13 35l5.5-1.4A11 11 0 1 0 24 13z" fill="#fff"/>'
                + '<path d="M24 15.3a8.7 8.7 0 0 0-7.4 13.2l.3.5-.9 3.3 3.4-.9.5.3A8.7 8.7 0 1 0 24 15.3z" fill="#25D366"/>'
                + '<path d="M20.4 19.9c-.3-.6-.5-.6-.8-.6h-.6c-.2 0-.6.1-.9.4-.3.3-1.2 1.1-1.2 2.7s1.2 3.2 1.4 3.4c.2.2 2.3 3.6 5.7 4.9 2.8 1.1 3.4.9 4 .8.6-.1 1.9-.8 2.2-1.5.3-.7.3-1.3.2-1.5-.1-.1-.3-.2-.6-.4l-2.2-1.1c-.3-.1-.5-.2-.7.2-.2.3-.8 1-1 1.3-.2.2-.4.2-.7.1-.3-.1-1.4-.5-2.7-1.6-1-.9-1.7-2-1.9-2.3-.2-.3 0-.5.1-.6l.5-.6c.2-.2.2-.3.3-.5.1-.2 0-.4 0-.6-.1-.2-.7-1.8-1-2.4z" fill="#fff"/>',
            snapchat: '<circle cx="24" cy="24" r="24" fill="#FFFC00"/>'
                + '<path d="M24 11c4.4 0 7 3.4 7 7.6 0 2 .2 3.6.5 4.4.3.8 2.4 1.7 3.5 2.1.5.2.4 1-.1 1.2-.6.3-1.6.5-2 .9-.3.3 0 1.4-.4 1.7-.5.4-2.4 0-3.4.5-1 .6-1.7 2.3-5.1 2.3s-4.1-1.7-5.1-2.3c-1-.5-2.9-.1-3.4-.5-.4-.3-.1-1.4-.4-1.7-.4-.4-1.4-.6-2-.9-.5-.2-.6-1-.1-1.2 1.1-.4 3.2-1.3 3.5-2.1.3-.8.5-2.4.5-4.4 0-4.2 2.6-7.6 7-7.6z" fill="#000" fill-opacity="0" stroke="#000" stroke-width="1.6"/>',
        };
        return `<svg viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">${parts[site] ?? ''}</svg>`;
    }

    /** host: exact hostnames; hostSuffix: anything ending in this (covers subdomains). */
    const SITES = Object.freeze([
        { id: 'discord', name: 'Discord', accent: '#5865F2', host: ['discord.com', 'ptb.discord.com', 'canary.discord.com'] },
        { id: 'youtube', name: 'YouTube', accent: '#FF0033', hostSuffix: 'youtube.com' },
        { id: 'tiktok', name: 'TikTok', accent: '#FE2C55', hostSuffix: 'tiktok.com' },
        { id: 'whatsapp', name: 'WhatsApp Web', accent: '#25D366', host: ['web.whatsapp.com'] },
        { id: 'snapchat', name: 'Snapchat', accent: '#FFFC00', host: ['web.snapchat.com', 'snapchat.com'] },
    ]);

    function detectSite() {
        const host = location.hostname;
        return SITES.find((site) => site.host?.includes(host)
            || (site.hostSuffix && (host === site.hostSuffix || host.endsWith(`.${site.hostSuffix}`)))) ?? null;
    }

    const CurrentSite = detectSite();

    /* ================================================================
     * §2c  MEDIA TWEAKS
     * One small, robust feature shared by every non-Discord site: muting,
     * volume and playback speed on plain <video>/<audio> elements. These
     * tags don't change from one site redesign to the next, unlike class
     * names, so this keeps working even when a site's own markup shifts.
     * ================================================================ */

    const MediaTweaks = (() => {
        let getSettings = null;
        let observer = null;
        const done = new WeakSet();

        function apply(media) {
            const s = getSettings?.();
            if (!s || done.has(media)) return;
            done.add(media);
            if (s.mute) media.muted = true;
            if (s.volume >= 0) media.volume = s.volume / 100;
            if (s.speed) media.playbackRate = s.speed;
        }

        function scan(root = document) {
            for (const media of root.querySelectorAll?.('video, audio') ?? []) apply(media);
        }

        function start(settingsGetter) {
            getSettings = settingsGetter;
            scan();
            observer = new MutationObserver(guard('mediaTweaks', (records) => {
                for (const record of records) {
                    for (const node of record.addedNodes) {
                        if (!(node instanceof Element)) continue;
                        if (node.matches?.('video, audio')) apply(node);
                        else scan(node);
                    }
                }
            }));
            observer.observe(document.documentElement, { childList: true, subtree: true });
            disposers.push(() => observer.disconnect());
        }

        /** Re-apply to everything already on the page (after a settings change). */
        function reapply() {
            done.clear ? null : null; // WeakSet has no clear(); new one is cheap and correct here
            scan();
        }

        return { start, reapply: () => scan() };
    })();

    /* ================================================================
     * §2d  PER-SITE SETTINGS
     * A small, independent settings store for each non-Discord site, kept
     * separate from Discord's own `state.settings` so neither can corrupt
     * the other.
     * ================================================================ */

    function createSiteSettings(siteId, defaults, sanitize) {
        const key = `ldc.site.${siteId}.v1`;
        let value = sanitize(Storage.read(key), defaults);
        const save = debounce(() => Storage.write(key, value), 250);
        const listeners = new Set();
        return {
            get: () => value,
            update(mutator) {
                const draft = clone(value);
                mutator(draft);
                value = sanitize(draft, defaults);
                save();
                listeners.forEach((fn) => guard('siteSettingsListener', fn)());
            },
            onChange(fn) {
                listeners.add(fn);
            },
        };
    }

    /* ================================================================
     * §10e  WATCH LOG
     * A small shared logger for YouTube and TikTok: what you watched and
     * when, kept on this device only. One entry per video you land on.
     * ================================================================ */

    function createWatchLog(siteId) {
        const key = `ldc.watchlog.${siteId}.v1`;
        const MAX = 1000;
        let entries = Array.isArray(Storage.read(key)) ? Storage.read(key) : [];
        entries = entries.filter((e) => e && typeof e.title === 'string' && Number.isFinite(e.at)).slice(-MAX);
        const save = debounce(() => Storage.write(key, entries), 1000);
        let lastKey = '';

        function log(title, author) {
            if (!title) return;
            const dedupe = `${title}::${author ?? ''}`;
            if (dedupe === lastKey) return;
            lastKey = dedupe;
            entries.push({ title: title.slice(0, 200), author: (author ?? '').slice(0, 120), at: Date.now() });
            if (entries.length > MAX) entries.shift();
            save();
        }

        return {
            log,
            all: () => entries.slice(),
            count: () => entries.length,
            clear() {
                entries = [];
                save();
                save.flush();
            },
        };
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
            else if (['value', 'checked', 'hidden', 'disabled'].includes(key)) element[key] = value;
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
     * §10d  GENERIC SITE PANEL
     * The same window, sidebar, SS/CS switch and card layout as Discord's
     * own panel, but built once and reused for every other site, driven by
     * whatever tabs that site supplies.
     * ================================================================ */

    function createSitePanel({ title, tabs, settings, onResetAll }) {
        let element = null;
        let body = null;
        let nav = null;
        let search = null;
        let groupSwitch = null;
        let resizeObserver = null;

        const pages = (group) => tabs.filter((t) => t.group === group);
        const groupOf = (id) => tabs.find((t) => t.id === id)?.group ?? 'cs';

        function applySearch() {
            const query = (search?.value ?? '').trim().toLowerCase();
            for (const section of body.querySelectorAll('.card')) {
                const title2 = section.querySelector('h3')?.textContent.toLowerCase() ?? '';
                const rows = Array.from(section.querySelectorAll('.row'));
                let visible = 0;
                for (const line of rows) {
                    const match = !query || title2.includes(query) || line.textContent.toLowerCase().includes(query);
                    line.classList.toggle('filtered', !match);
                    if (match) visible += 1;
                }
                const hit = !query || visible > 0 || section.textContent.toLowerCase().includes(query);
                section.classList.toggle('filtered', !hit);
            }
        }

        function show(tabId) {
            const tab = tabs.find((t) => t.id === tabId) ?? tabs[0];
            const scroll = settings.get().panel.tab === tab.id ? body.scrollTop : 0;
            settings.update((d) => { d.panel.tab = tab.id; });
            for (const node of nav.querySelectorAll('.tab')) {
                node.setAttribute('aria-selected', String(node.dataset.tab === tab.id));
                node.hidden = groupOf(node.dataset.tab) !== groupOf(tab.id);
            }
            for (const node of groupSwitch.children) {
                node.setAttribute('aria-pressed', String(node.dataset.group === groupOf(tab.id)));
            }
            body.replaceChildren(h('h3', { class: 'page-title', text: tab.label }), ...tab.render().filter(Boolean));
            applySearch();
            body.scrollTop = scroll;
        }

        function refresh() {
            if (element?.classList.contains('open')) show(settings.get().panel.tab);
        }

        function place(x, y) {
            const left = clamp(x, 8, Math.max(8, window.innerWidth - element.offsetWidth - 8));
            const top = clamp(y, 8, Math.max(8, window.innerHeight - element.offsetHeight - 8));
            element.style.left = `${left}px`;
            element.style.top = `${top}px`;
        }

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
                frame = requestAnimationFrame(() => { if (drag) place(clientX - drag.dx, clientY - drag.dy); });
            }));
            const end = guard('dragEnd', () => {
                if (!drag) return;
                drag = null;
                cancelAnimationFrame(frame);
                settings.update((d) => { d.panel.x = element.offsetLeft; d.panel.y = element.offsetTop; });
            });
            handle.addEventListener('pointerup', end);
            handle.addEventListener('pointercancel', end);
        }

        function build() {
            search = h('input', { type: 'text', placeholder: 'Search this page', 'aria-label': 'Search this page', oninput: () => applySearch() });
            groupSwitch = h('div', { class: 'segmented' }, ['ss', 'cs'].map((group) => h('button', {
                type: 'button', 'data-group': group, text: group.toUpperCase(),
                onclick: () => show(pages(group)[0]?.id),
            })));
            const titlebar = h('div', { class: 'titlebar' },
                h('span', { class: 'mark' }, icon('pencil', 15)),
                h('h2', { text: title }),
                groupSwitch, search,
                iconButton('close', 'Close panel', () => toggle(false)));
            nav = h('div', { class: 'nav', role: 'tablist', 'aria-orientation': 'vertical' },
                tabs.map((t) => h('button', {
                    type: 'button', class: 'tab', role: 'tab', 'data-tab': t.id, title: t.label,
                    onclick: () => { search.value = ''; show(t.id); },
                }, icon(t.glyph), h('span', { text: t.label }))),
                h('div', { class: 'spacer' }),
                onResetAll ? confirmButton('Reset all', onResetAll) : null);
            body = h('div', { class: 'body', role: 'tabpanel' });
            element = h('div', { class: 'window panel', role: 'dialog', 'aria-label': title },
                titlebar, h('div', { class: 'layout' }, nav, body));
            const p = settings.get().panel;
            element.style.width = `${p.width}px`;
            element.style.height = `${p.height}px`;
            ensureUiRoot().append(element);
            makeDraggable(titlebar);
            resizeObserver = new ResizeObserver(guard('sitePanelResize', () => {
                if (!element.classList.contains('open') || !element.offsetWidth) return;
                settings.update((d) => { d.panel.width = element.offsetWidth; d.panel.height = element.offsetHeight; });
            }));
            resizeObserver.observe(element);
            disposers.push(() => resizeObserver.disconnect());
        }

        function toggle(force) {
            ensureUiRoot();
            if (!element?.isConnected) build();
            const open = typeof force === 'boolean' ? force : !element.classList.contains('open');
            settings.update((d) => { d.panel.open = open; });
            Loader.close();
            if (open) {
                show(settings.get().panel.tab);
                const { x, y } = settings.get().panel;
                place(x >= 0 ? x : window.innerWidth - element.offsetWidth - 72, y >= 0 ? y : 72);
            }
            element.classList.toggle('open', open);
        }

        return {
            toggle,
            refresh,
            isOpen: () => Boolean(element?.classList.contains('open')),
            reflow() { if (element?.classList.contains('open')) place(element.offsetLeft, element.offsetTop); },
        };
    }

    /* ================================================================
     * §10f  YOUTUBE MOD
     * ================================================================ */

    const YouTubeMod = (() => {
        const DEFAULTS = {
            theme: { enabled: false, accent: '#ff0033', trueBlack: false },
            hideShorts: false, hideEndCards: false,
            media: { mute: false, volume: -1, speed: 0 },
            rememberSpeed: false,
            log: { enabled: false },
            panel: { x: -1, y: -1, width: 560, height: 560, tab: 'home', open: false },
        };

        function sanitize(raw, d = DEFAULTS) {
            const s = isPlainObject(raw) ? raw : {};
            const theme = isPlainObject(s.theme) ? s.theme : {};
            const media = isPlainObject(s.media) ? s.media : {};
            const panel = isPlainObject(s.panel) ? s.panel : {};
            return {
                theme: {
                    enabled: validBool(theme.enabled, d.theme.enabled),
                    accent: validColor(theme.accent) || d.theme.accent,
                    trueBlack: validBool(theme.trueBlack, d.theme.trueBlack),
                },
                hideShorts: validBool(s.hideShorts, d.hideShorts),
                hideEndCards: validBool(s.hideEndCards, d.hideEndCards),
                media: {
                    mute: validBool(media.mute, d.media.mute),
                    volume: validNumber(media.volume, -1, 100, d.media.volume),
                    speed: validNumber(media.speed, 0, 3, d.media.speed),
                },
                rememberSpeed: validBool(s.rememberSpeed, d.rememberSpeed),
                log: { enabled: validBool(s.log?.enabled, d.log.enabled) },
                panel: {
                    x: validNumber(panel.x, -1, 10000, d.panel.x), y: validNumber(panel.y, -1, 10000, d.panel.y),
                    width: validNumber(panel.width, 360, 1000, d.panel.width), height: validNumber(panel.height, 320, 1000, d.panel.height),
                    tab: typeof panel.tab === 'string' ? panel.tab : d.panel.tab, open: validBool(panel.open, d.panel.open),
                },
            };
        }

        const settings = createSiteSettings('youtube', DEFAULTS, sanitize);
        const watchLog = createWatchLog('youtube');
        let panel = null;

        function themeRules() {
            const s = settings.get();
            if (!s.theme.enabled) return '';
            const bg = s.theme.trueBlack ? '#000' : '#0f0f0f';
            let css = rule('html, body, ytd-app, #content, #page-manager', { 'background-color': bg, color: '#f1f1f1' });
            css += rule('#masthead-container, ytd-masthead', { 'background-color': bg });
            css += rule('a.yt-simple-endpoint, #logo-icon, ytd-topbar-logo-renderer', { filter: 'none' });
            css += rule(':root', { '--yt-spec-call-to-action': s.theme.accent, '--yt-spec-brand-button-background': s.theme.accent });
            css += rule('.ytp-progress-bar .ytp-play-progress, .ytp-swatch-color-new', { 'background-color': `${s.theme.accent} !important` });
            return css;
        }

        function layoutRules() {
            const s = settings.get();
            let css = '';
            if (s.hideShorts) {
                css += rule('ytd-rich-shelf-renderer[is-shorts], ytd-reel-shelf-renderer, '
                    + 'ytd-guide-entry-renderer:has(a[title="Shorts"]), ytd-mini-guide-entry-renderer:has(a[title="Shorts"])', { display: 'none' });
            }
            if (s.hideEndCards) css += rule('.ytp-ce-element, .ytp-endscreen-content, .ytp-pause-overlay', { display: 'none' });
            return css;
        }

        function renderCss() {
            setStyle('ldc-site-style-youtube', themeRules() + layoutRules());
        }

        /** Title first, channel name is a bonus if a matching element happens to exist. */
        function currentVideo() {
            const title = document.querySelector('h1.ytd-watch-metadata, ytd-watch-metadata h1, h1.title')?.textContent?.trim()
                || document.title.replace(/ - YouTube$/, '').trim();
            const author = document.querySelector('ytd-channel-name#channel-name a, #owner #channel-name a, #channel-name a')
                ?.textContent?.trim() ?? '';
            return { title, author };
        }

        function onNavigate() {
            renderCss();
            MediaTweaks.reapply();
            if (!settings.get().log.enabled) return;
            if (!/\/watch(\?|$)/.test(location.pathname + location.search) && !location.pathname.startsWith('/shorts/')) return;
            setTimeout(() => {
                const { title, author } = currentVideo();
                if (title) watchLog.log(title, author);
            }, 1200);
        }

        /* ---------- tabs ---------- */
        const hint = (text) => h('p', { class: 'hint', text });

        function renderHome() {
            const s = settings.get();
            return [
                h('div', { class: 'stats' },
                    h('div', { class: 'stat' }, h('b', { text: String(watchLog.count()) }), h('span', { text: 'Logged videos' })),
                    h('div', { class: 'stat' }, h('b', { text: s.theme.enabled ? 'On' : 'Off' }), h('span', { text: 'Theme' })),
                    h('div', { class: 'stat' }, h('b', { text: s.log.enabled ? 'On' : 'Off' }), h('span', { text: 'Watch log' }))),
                card('Quick switches',
                    toggleRow('Dark theme', s.theme.enabled, (v) => { settings.update((d) => { d.theme.enabled = v; }); renderCss(); }),
                    toggleRow('Hide Shorts shelf', s.hideShorts, (v) => { settings.update((d) => { d.hideShorts = v; }); renderCss(); }),
                    toggleRow('Log videos I watch', s.log.enabled, (v) => {
                        settings.update((d) => { d.log.enabled = v; });
                        if (v) onNavigate();
                    })),
            ];
        }

        function renderAppearance() {
            const s = settings.get();
            return [
                card('Theme',
                    toggleRow('Enable dark theme', s.theme.enabled, (v) => { settings.update((d) => { d.theme.enabled = v; }); renderCss(); }),
                    colorRow('Accent color', s.theme.accent, (v) => { settings.update((d) => { d.theme.accent = v; }); renderCss(); }, '#ff0033'),
                    toggleRow('True black (instead of dark grey)', s.theme.trueBlack,
                        (v) => { settings.update((d) => { d.theme.trueBlack = v; }); renderCss(); })),
                card('Layout',
                    toggleRow('Hide Shorts shelf', s.hideShorts, (v) => { settings.update((d) => { d.hideShorts = v; }); renderCss(); }),
                    toggleRow('Hide end-of-video suggestion cards', s.hideEndCards,
                        (v) => { settings.update((d) => { d.hideEndCards = v; }); renderCss(); })),
            ];
        }

        function renderPlayback() {
            const s = settings.get();
            const set = (fn) => { settings.update(fn); MediaTweaks.reapply(); };
            return [
                card('Every video',
                    toggleRow('Start muted', s.media.mute, (v) => set((d) => { d.media.mute = v; })),
                    rangeRow('Default volume', { min: -1, max: 100, value: s.media.volume, off: -1 }, (v) => set((d) => { d.media.volume = v; })),
                    rangeRow('Playback speed', { min: 0, max: 2, step: 0.25, value: s.media.speed, off: 0, unit: 'x' },
                        (v) => set((d) => { d.media.speed = v; }))),
            ];
        }

        function renderWatchLog() {
            const entries = watchLog.all().slice().reverse();
            if (entries.length === 0) {
                return [h('div', { class: 'empty', text: 'No videos logged yet. Turn on the watch log under Home.' })];
            }
            return [
                hint(`${entries.length} video(s), newest first.`),
                ...entries.slice(0, 100).map((e) => h('div', { class: 'line' },
                    h('div', { class: 'line-body' },
                        h('div', {}, h('b', { text: e.title })),
                        e.author ? h('div', { class: 'hint', text: e.author }) : null,
                        h('time', { class: 'hint', text: new Date(e.at).toLocaleString() })))),
                h('div', { class: 'buttons' }, confirmButton('Clear watch log', () => { watchLog.clear(); panel?.refresh(); })),
            ];
        }

        function renderStats() {
            const entries = watchLog.all();
            if (entries.length === 0) return [h('div', { class: 'empty', text: 'No data yet.' })];
            const counts = new Map();
            for (const e of entries) if (e.author) counts.set(e.author, (counts.get(e.author) ?? 0) + 1);
            const ranked = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 8);
            return [
                hint(`${entries.length} video(s) logged.`),
                card('Most-watched channels', ...ranked.map(([name, count]) => h('div', { class: 'rank' },
                    h('div', { class: 'entry-head' }, h('b', { text: name }), h('span', { text: String(count) })),
                    h('i', { style: `width:${Math.round((count / (ranked[0]?.[1] || 1)) * 100)}%` })))),
            ];
        }

        const TABS = [
            { id: 'home', label: 'Home', glyph: 'home', group: 'cs', render: renderHome },
            { id: 'appearance', label: 'Appearance', glyph: 'brush', group: 'cs', render: renderAppearance },
            { id: 'playback', label: 'Playback', glyph: 'play', group: 'cs', render: renderPlayback },
            { id: 'watchlog', label: 'Watch log', glyph: 'list', group: 'ss', render: renderWatchLog },
            { id: 'stats', label: 'Stats', glyph: 'data', group: 'ss', render: renderStats },
        ];

        function openPanel() {
            if (!panel) {
                panel = createSitePanel({
                    title: 'YouTube Mod', tabs: TABS, settings,
                    onResetAll: () => { settings.update((d) => Object.assign(d, clone(DEFAULTS))); panel.refresh(); },
                });
            }
            panel.toggle(true);
        }

        function init() {
            renderCss();
            MediaTweaks.start(() => settings.get().media);
            onNavigate();
            window.addEventListener('yt-navigate-finish', guard('ytNavigate', onNavigate));
            let lastHref = location.href;
            const poll = setInterval(() => {
                if (location.href !== lastHref) {
                    lastHref = location.href;
                    onNavigate();
                }
            }, 1500);
            disposers.push(() => clearInterval(poll));
        }

        return { init, openPanel, title: 'YouTube Mod' };
    })();

    /* ================================================================
     * §10g  TIKTOK MOD
     * ================================================================ */

    const TikTokMod = (() => {
        const DEFAULTS = {
            theme: { enabled: false, accent: '#fe2c55' },
            compact: false,
            media: { mute: false, volume: -1, speed: 0 },
            log: { enabled: false },
            panel: { x: -1, y: -1, width: 560, height: 560, tab: 'home', open: false },
        };

        function sanitize(raw, d = DEFAULTS) {
            const s = isPlainObject(raw) ? raw : {};
            const theme = isPlainObject(s.theme) ? s.theme : {};
            const media = isPlainObject(s.media) ? s.media : {};
            const panel = isPlainObject(s.panel) ? s.panel : {};
            return {
                theme: { enabled: validBool(theme.enabled, d.theme.enabled), accent: validColor(theme.accent) || d.theme.accent },
                compact: validBool(s.compact, d.compact),
                media: {
                    mute: validBool(media.mute, d.media.mute),
                    volume: validNumber(media.volume, -1, 100, d.media.volume),
                    speed: validNumber(media.speed, 0, 3, d.media.speed),
                },
                log: { enabled: validBool(s.log?.enabled, d.log.enabled) },
                panel: {
                    x: validNumber(panel.x, -1, 10000, d.panel.x), y: validNumber(panel.y, -1, 10000, d.panel.y),
                    width: validNumber(panel.width, 360, 1000, d.panel.width), height: validNumber(panel.height, 320, 1000, d.panel.height),
                    tab: typeof panel.tab === 'string' ? panel.tab : d.panel.tab, open: validBool(panel.open, d.panel.open),
                },
            };
        }

        const settings = createSiteSettings('tiktok', DEFAULTS, sanitize);
        const watchLog = createWatchLog('tiktok');
        let panel = null;

        function renderCss() {
            const s = settings.get();
            let css = '';
            if (s.theme.enabled) {
                css += rule('body, #main-content-homepage_hot, #main-content-video_detail', { 'background-color': '#000', color: '#f1f1f1' });
                css += rule('[class*="DivHeaderContainer"], [class*="DivTopBar"]', { 'background-color': '#000' });
                css += rule('[class*="StyledSwitchThumb"], [class*="PlayIcon"], [class*="DivActionItem"] [fill="#FE2C55"]',
                    { fill: s.theme.accent, color: s.theme.accent });
            }
            if (s.compact) css += rule('[class*="DivCommentListContainer"], [class*="DivCardContainer"]', { padding: '4px !important' });
            setStyle('ldc-site-style-tiktok', css);
        }

        /** The username is part of the URL itself, so it never depends on markup. */
        function videoFromPath() {
            const match = location.pathname.match(/^\/@([\w.]+)\/video\/(\d+)/);
            if (!match) return null;
            const title = document.title.replace(/ \| TikTok$/, '').trim();
            return { title: title || `Video ${match[2]}`, author: `@${match[1]}` };
        }

        function onNavigate() {
            renderCss();
            MediaTweaks.reapply();
            if (!settings.get().log.enabled) return;
            setTimeout(() => {
                const video = videoFromPath();
                if (video) watchLog.log(video.title, video.author);
            }, 900);
        }

        const hint = (text) => h('p', { class: 'hint', text });

        function renderHome() {
            const s = settings.get();
            return [
                h('div', { class: 'stats' },
                    h('div', { class: 'stat' }, h('b', { text: String(watchLog.count()) }), h('span', { text: 'Logged videos' })),
                    h('div', { class: 'stat' }, h('b', { text: s.theme.enabled ? 'On' : 'Off' }), h('span', { text: 'Theme' })),
                    h('div', { class: 'stat' }, h('b', { text: s.log.enabled ? 'On' : 'Off' }), h('span', { text: 'Watch log' }))),
                card('Quick switches',
                    toggleRow('Dark theme', s.theme.enabled, (v) => { settings.update((d) => { d.theme.enabled = v; }); renderCss(); }),
                    toggleRow('Start videos muted', s.media.mute, (v) => { settings.update((d) => { d.media.mute = v; }); MediaTweaks.reapply(); }),
                    toggleRow('Log videos I watch', s.log.enabled, (v) => {
                        settings.update((d) => { d.log.enabled = v; });
                        if (v) onNavigate();
                    })),
            ];
        }

        function renderAppearance() {
            const s = settings.get();
            return [
                card('Theme',
                    toggleRow('Enable dark theme', s.theme.enabled, (v) => { settings.update((d) => { d.theme.enabled = v; }); renderCss(); }),
                    colorRow('Accent color', s.theme.accent, (v) => { settings.update((d) => { d.theme.accent = v; }); renderCss(); }, '#fe2c55'),
                    toggleRow('Compact lists', s.compact, (v) => { settings.update((d) => { d.compact = v; }); renderCss(); })),
            ];
        }

        function renderPlayback() {
            const s = settings.get();
            const set = (fn) => { settings.update(fn); MediaTweaks.reapply(); };
            return [
                card('Every video',
                    toggleRow('Start muted', s.media.mute, (v) => set((d) => { d.media.mute = v; })),
                    rangeRow('Default volume', { min: -1, max: 100, value: s.media.volume, off: -1 }, (v) => set((d) => { d.media.volume = v; })),
                    rangeRow('Playback speed', { min: 0, max: 2, step: 0.25, value: s.media.speed, off: 0, unit: 'x' },
                        (v) => set((d) => { d.media.speed = v; }))),
            ];
        }

        function renderWatchLog() {
            const entries = watchLog.all().slice().reverse();
            if (entries.length === 0) return [h('div', { class: 'empty', text: 'No videos logged yet. Turn on the watch log under Home.' })];
            return [
                hint(`${entries.length} video(s), newest first.`),
                ...entries.slice(0, 100).map((e) => h('div', { class: 'line' },
                    h('div', { class: 'line-body' },
                        h('div', {}, h('b', { text: e.title })),
                        e.author ? h('div', { class: 'hint', text: e.author }) : null,
                        h('time', { class: 'hint', text: new Date(e.at).toLocaleString() })))),
                h('div', { class: 'buttons' }, confirmButton('Clear watch log', () => { watchLog.clear(); panel?.refresh(); })),
            ];
        }

        function renderStats() {
            const entries = watchLog.all();
            if (entries.length === 0) return [h('div', { class: 'empty', text: 'No data yet.' })];
            const counts = new Map();
            for (const e of entries) if (e.author) counts.set(e.author, (counts.get(e.author) ?? 0) + 1);
            const ranked = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 8);
            return [
                hint(`${entries.length} video(s) logged.`),
                card('Most-watched creators', ...ranked.map(([name, count]) => h('div', { class: 'rank' },
                    h('div', { class: 'entry-head' }, h('b', { text: name }), h('span', { text: String(count) })),
                    h('i', { style: `width:${Math.round((count / (ranked[0]?.[1] || 1)) * 100)}%` })))),
            ];
        }

        const TABS = [
            { id: 'home', label: 'Home', glyph: 'home', group: 'cs', render: renderHome },
            { id: 'appearance', label: 'Appearance', glyph: 'brush', group: 'cs', render: renderAppearance },
            { id: 'playback', label: 'Playback', glyph: 'play', group: 'cs', render: renderPlayback },
            { id: 'watchlog', label: 'Watch log', glyph: 'list', group: 'ss', render: renderWatchLog },
            { id: 'stats', label: 'Stats', glyph: 'data', group: 'ss', render: renderStats },
        ];

        function openPanel() {
            if (!panel) {
                panel = createSitePanel({
                    title: 'TikTok Mod', tabs: TABS, settings,
                    onResetAll: () => { settings.update((d) => Object.assign(d, clone(DEFAULTS))); panel.refresh(); },
                });
            }
            panel.toggle(true);
        }

        function init() {
            renderCss();
            MediaTweaks.start(() => settings.get().media);
            onNavigate();
            let lastHref = location.href;
            const poll = setInterval(() => {
                if (location.href !== lastHref) {
                    lastHref = location.href;
                    onNavigate();
                }
            }, 1200);
            disposers.push(() => clearInterval(poll));
        }

        return { init, openPanel, title: 'TikTok Mod' };
    })();

    /* ================================================================
     * §10h  WHATSAPP WEB MOD
     * Cosmetic only, on purpose: no message logging. A private, encrypted
     * chat with real people you know is not something this script reads.
     * ================================================================ */

    const WhatsAppMod = (() => {
        const DEFAULTS = {
            theme: { enabled: false, accent: '#25d366', bubbleOut: '#005c4b', bubbleIn: '#202c33' },
            compact: false,
            muteNotificationSound: false,
            panel: { x: -1, y: -1, width: 540, height: 520, tab: 'home', open: false },
        };

        function sanitize(raw, d = DEFAULTS) {
            const s = isPlainObject(raw) ? raw : {};
            const theme = isPlainObject(s.theme) ? s.theme : {};
            const panel = isPlainObject(s.panel) ? s.panel : {};
            return {
                theme: {
                    enabled: validBool(theme.enabled, d.theme.enabled),
                    accent: validColor(theme.accent) || d.theme.accent,
                    bubbleOut: validColor(theme.bubbleOut) || d.theme.bubbleOut,
                    bubbleIn: validColor(theme.bubbleIn) || d.theme.bubbleIn,
                },
                compact: validBool(s.compact, d.compact),
                muteNotificationSound: validBool(s.muteNotificationSound, d.muteNotificationSound),
                panel: {
                    x: validNumber(panel.x, -1, 10000, d.panel.x), y: validNumber(panel.y, -1, 10000, d.panel.y),
                    width: validNumber(panel.width, 360, 1000, d.panel.width), height: validNumber(panel.height, 320, 1000, d.panel.height),
                    tab: typeof panel.tab === 'string' ? panel.tab : d.panel.tab, open: validBool(panel.open, d.panel.open),
                },
            };
        }

        const settings = createSiteSettings('whatsapp', DEFAULTS, sanitize);
        let panel = null;

        function renderCss() {
            const s = settings.get();
            if (!s.theme.enabled) return setStyle('ldc-site-style-whatsapp', '');
            let css = rule('#app, .app-wrapper-web', { 'background-color': '#0b141a' });
            css += rule('[data-testid="conversation-panel-messages"], ._ajpi', { 'background-color': '#0b141a' });
            css += rule('.message-out ._akbu, [class*="message-out"] [class*="copyable-text"]', { 'background-color': `${s.theme.bubbleOut} !important` });
            css += rule('.message-in ._akbu, [class*="message-in"] [class*="copyable-text"]', { 'background-color': `${s.theme.bubbleIn} !important` });
            css += rule('[data-icon], ._ao3e svg', { color: s.theme.accent });
            if (s.compact) css += rule('[data-testid="cell-frame-container"]', { 'padding-block': '4px !important' });
            setStyle('ldc-site-style-whatsapp', css);
        }

        function applyAudioMute() {
            if (!settings.get().muteNotificationSound) return;
            for (const el of document.querySelectorAll('audio')) el.muted = true;
        }

        const hint = (text) => h('p', { class: 'hint', text });

        function renderHome() {
            const s = settings.get();
            return [
                card('Quick switches',
                    toggleRow('Theme colors', s.theme.enabled, (v) => { settings.update((d) => { d.theme.enabled = v; }); renderCss(); }),
                    toggleRow('Compact chat list', s.compact, (v) => { settings.update((d) => { d.compact = v; }); renderCss(); }),
                    toggleRow('Mute notification sound', s.muteNotificationSound, (v) => settings.update((d) => { d.muteNotificationSound = v; }))),
                card('About this mod',
                    hint('Appearance only. This does not read, log, or change any message — WhatsApp is end-to-end encrypted and this stays that way.')),
            ];
        }

        function renderAppearance() {
            const s = settings.get();
            return [
                card('Theme',
                    toggleRow('Enable theme colors', s.theme.enabled, (v) => { settings.update((d) => { d.theme.enabled = v; }); renderCss(); }),
                    colorRow('Accent', s.theme.accent, (v) => { settings.update((d) => { d.theme.accent = v; }); renderCss(); }, '#25d366'),
                    colorRow('Your bubble', s.theme.bubbleOut, (v) => { settings.update((d) => { d.theme.bubbleOut = v; }); renderCss(); }, '#005c4b'),
                    colorRow('Their bubble', s.theme.bubbleIn, (v) => { settings.update((d) => { d.theme.bubbleIn = v; }); renderCss(); }, '#202c33')),
                card('Layout', toggleRow('Compact chat list', s.compact, (v) => { settings.update((d) => { d.compact = v; }); renderCss(); })),
            ];
        }

        function renderPrivacy() {
            return [
                card('No message logging here',
                    hint('WhatsApp chats are private conversations with real people, so this mod never reads or saves message content — not even locally.'),
                    hint("If you want to keep a record of a conversation, WhatsApp's own chat export feature is the right tool for that.")),
            ];
        }

        const TABS = [
            { id: 'home', label: 'Home', glyph: 'home', group: 'cs', render: renderHome },
            { id: 'appearance', label: 'Appearance', glyph: 'brush', group: 'cs', render: renderAppearance },
            { id: 'privacy', label: 'Privacy', glyph: 'tool', group: 'ss', render: renderPrivacy },
        ];

        function openPanel() {
            if (!panel) {
                panel = createSitePanel({
                    title: 'WhatsApp Mod', tabs: TABS, settings,
                    onResetAll: () => { settings.update((d) => Object.assign(d, clone(DEFAULTS))); panel.refresh(); },
                });
            }
            panel.toggle(true);
        }

        function init() {
            renderCss();
            const observer = new MutationObserver(guard('waAudioMute', applyAudioMute));
            observer.observe(document.documentElement, { childList: true, subtree: true });
            disposers.push(() => observer.disconnect());
            applyAudioMute();
        }

        return { init, openPanel, title: 'WhatsApp Mod' };
    })();

    /* ================================================================
     * §10i  SNAPCHAT MOD
     * Cosmetic only, on purpose: Snapchat is built around content that
     * disappears, and it tells people when a screenshot is taken. Saving or
     * logging anything here would work against that, so this mod doesn't.
     * ================================================================ */

    const SnapchatMod = (() => {
        const DEFAULTS = {
            theme: { enabled: false, accent: '#fffc00' },
            compact: false,
            media: { mute: false, volume: -1 },
            panel: { x: -1, y: -1, width: 520, height: 480, tab: 'home', open: false },
        };

        function sanitize(raw, d = DEFAULTS) {
            const s = isPlainObject(raw) ? raw : {};
            const theme = isPlainObject(s.theme) ? s.theme : {};
            const media = isPlainObject(s.media) ? s.media : {};
            const panel = isPlainObject(s.panel) ? s.panel : {};
            return {
                theme: { enabled: validBool(theme.enabled, d.theme.enabled), accent: validColor(theme.accent) || d.theme.accent },
                compact: validBool(s.compact, d.compact),
                media: {
                    mute: validBool(media.mute, d.media.mute),
                    volume: validNumber(media.volume, -1, 100, d.media.volume),
                },
                panel: {
                    x: validNumber(panel.x, -1, 10000, d.panel.x), y: validNumber(panel.y, -1, 10000, d.panel.y),
                    width: validNumber(panel.width, 360, 1000, d.panel.width), height: validNumber(panel.height, 320, 1000, d.panel.height),
                    tab: typeof panel.tab === 'string' ? panel.tab : d.panel.tab, open: validBool(panel.open, d.panel.open),
                },
            };
        }

        const settings = createSiteSettings('snapchat', DEFAULTS, sanitize);
        let panel = null;

        function renderCss() {
            const s = settings.get();
            if (!s.theme.enabled) return setStyle('ldc-site-style-snapchat', '');
            let css = rule('body', { 'background-color': '#111', color: '#f1f1f1' });
            css += rule('[class*="accent"], [class*="Accent"]', { color: s.theme.accent });
            if (s.compact) css += rule('[class*="conversationListItem"]', { padding: '4px !important' });
            setStyle('ldc-site-style-snapchat', css);
        }

        const hint = (text) => h('p', { class: 'hint', text });

        function renderHome() {
            const s = settings.get();
            return [
                card('Quick switches',
                    toggleRow('Theme colors', s.theme.enabled, (v) => { settings.update((d) => { d.theme.enabled = v; }); renderCss(); }),
                    toggleRow('Start video/voice muted', s.media.mute, (v) => { settings.update((d) => { d.media.mute = v; }); MediaTweaks.reapply(); })),
                card('About this mod', hint('Appearance only. Snaps and chats are meant to disappear — this mod never saves or logs them.')),
            ];
        }

        function renderAppearance() {
            const s = settings.get();
            return [
                card('Theme',
                    toggleRow('Enable theme colors', s.theme.enabled, (v) => { settings.update((d) => { d.theme.enabled = v; }); renderCss(); }),
                    colorRow('Accent', s.theme.accent, (v) => { settings.update((d) => { d.theme.accent = v; }); renderCss(); }, '#fffc00'),
                    toggleRow('Compact chat list', s.compact, (v) => { settings.update((d) => { d.compact = v; }); renderCss(); })),
                card('Media', toggleRow('Start muted', s.media.mute, (v) => { settings.update((d) => { d.media.mute = v; }); MediaTweaks.reapply(); })),
            ];
        }

        function renderPrivacy() {
            return [card('No content logging here', hint('Snapchat is built around things that disappear, so this mod never saves or reads snaps, chats, or stories.'))];
        }

        const TABS = [
            { id: 'home', label: 'Home', glyph: 'home', group: 'cs', render: renderHome },
            { id: 'appearance', label: 'Appearance', glyph: 'brush', group: 'cs', render: renderAppearance },
            { id: 'privacy', label: 'Privacy', glyph: 'tool', group: 'ss', render: renderPrivacy },
        ];

        function openPanel() {
            if (!panel) {
                panel = createSitePanel({
                    title: 'Snapchat Mod', tabs: TABS, settings,
                    onResetAll: () => { settings.update((d) => Object.assign(d, clone(DEFAULTS))); panel.refresh(); },
                });
            }
            panel.toggle(true);
        }

        function init() {
            renderCss();
            MediaTweaks.start(() => settings.get().media);
        }

        return { init, openPanel, title: 'Snapchat Mod' };
    })();

    /* ================================================================
     * §10j  SCRIPT LOADER
     * Appears once the loading screen is done. Shows every site this script
     * knows, with its badge and name, and opens that site's mod when you
     * pick it. Only the site the current page actually matches can be
     * opened — the rest are shown dimmed, so nothing here pretends to do
     * something it can't.
     * ================================================================ */

    const LOADER_CSS = `
.loader-back { position: fixed; inset: 0; z-index: 2147483200; display: grid; place-items: center;
  background: rgba(0,0,0,.6); animation: loaderFade .2s ease; backdrop-filter: blur(2px); }
.loader-card { width: min(360px, calc(100vw - 32px)); background: #1b1c1f; border: 1px solid rgba(255,255,255,.08);
  border-radius: 16px; box-shadow: 0 24px 64px rgba(0,0,0,.55); overflow: hidden;
  animation: loaderPop .32s cubic-bezier(.22,1,.36,1) backwards; }
.loader-head { padding: 18px 20px 10px; color: #fff; }
.loader-head h2 { margin: 0 0 2px; font-size: 17px; letter-spacing: -.01em; }
.loader-head p { margin: 0; font-size: 12px; color: #9a9ca3; }
.loader-list { display: flex; flex-direction: column; gap: 6px; padding: 10px 12px 16px; }
.loader-row { display: flex; align-items: center; gap: 12px; padding: 10px 12px; border-radius: 10px; border: 0;
  background: #232427; color: #f2f2f2; text-align: left; cursor: pointer;
  animation: loaderRow .3s cubic-bezier(.22,1,.36,1) backwards; transition: background .12s, transform .12s; }
.loader-row:hover:not(:disabled) { background: #2d2e33; transform: translateX(2px); }
.loader-row:disabled { cursor: default; opacity: .4; }
.loader-row svg { width: 28px; height: 28px; flex: none; }
.loader-row .name { font-weight: 650; font-size: 14px; }
.loader-row .sub { font-size: 11px; color: #9a9ca3; }
.loader-row.here { box-shadow: 0 0 0 1.5px var(--siteAccent, #5865f2) inset; }
.loader-row.here .name::after { content: "  •  here"; color: var(--siteAccent, #5865f2); font-weight: 700; font-size: 10px; }
.loader-close { margin: 0 12px 14px; padding: 8px; border: 0; border-radius: 8px; background: transparent;
  color: #9a9ca3; font-size: 12px; cursor: pointer; width: calc(100% - 0px); text-align: center; }
.loader-close:hover { color: #fff; background: #232427; }
@keyframes loaderFade { from { opacity: 0; } }
@keyframes loaderPop { from { opacity: 0; scale: .92; translate: 0 10px; } }
@keyframes loaderRow { from { opacity: 0; translate: -10px 0; } }
@media (prefers-reduced-motion: reduce) { .loader-card, .loader-row { animation: none !important; } }
`;

    const Loader = (() => {
        let host = null;

        const OPENERS = {
            discord: () => Panel.toggle(true),
            youtube: () => YouTubeMod.openPanel(),
            tiktok: () => TikTokMod.openPanel(),
            whatsapp: () => WhatsAppMod.openPanel(),
            snapchat: () => SnapchatMod.openPanel(),
        };

        function close() {
            host?.remove();
            host = null;
        }

        function show() {
            close();
            const root = ensureUiRoot();
            const list = h('div', { class: 'loader-list' }, SITES.map((site, i) => {
                const here = CurrentSite?.id === site.id;
                return h('button', {
                    type: 'button', class: `loader-row${here ? ' here' : ''}`, style: `animation-delay:${i * 45}ms; --siteAccent:${site.accent}`,
                    disabled: !here, 'aria-label': here ? `Open ${site.name} mod` : `${site.name} — open ${site.name} to use this`,
                    onclick: here ? guard('loaderOpen', () => { close(); OPENERS[site.id]?.(); }) : null,
                }, h('span', { 'aria-hidden': 'true' }), h('div', {},
                    h('div', { class: 'name', text: site.name }),
                    h('div', { class: 'sub', text: here ? 'Click to open its tools' : `Open ${site.name} to use this` })));
            }));
            // innerHTML the badges in, after creation, so `h` never has to parse raw markup.
            list.querySelectorAll('.loader-row > span').forEach((slot, i) => { slot.outerHTML = siteBadge(SITES[i].id); });

            host = document.createElement('div');
            host.id = 'ldc-loader';
            const inner = host.attachShadow({ mode: 'open' });
            inner.append(
                h('style', { text: LOADER_CSS }),
                h('div', {
                    class: 'loader-back', onclick: (event) => { if (event.target.classList.contains('loader-back')) close(); },
                },
                    h('div', { class: 'loader-card' },
                        h('div', { class: 'loader-head' }, h('h2', { text: 'Script Loader' }), h('p', { text: 'Pick a site to open its tools.' })),
                        list,
                        h('button', { type: 'button', class: 'loader-close', text: 'Close', onclick: close }))));
            document.documentElement.appendChild(host);
        }

        return { show, close, isOpen: () => host !== null };
    })();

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
                    timeout: 8000,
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
                method: 'GET', url: `${baseUrl()}/health`, timeout: 8000,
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
            Loader.close();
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

        function sync() {
            if (!document.body) return;
            const root = ensureUiRoot();
            if (!node) {
                node = h('button', {
                    type: 'button', class: 'launcher', title: 'Script Loader', 'aria-label': 'Open Script Loader',
                    onclick: () => (Loader.isOpen() ? Loader.close() : Loader.show()),
                });
                node.append(icon('pencil'));
                root.append(node);
            }
            node.hidden = !state.settings.launcherVisible;
        }
        return { sync };
    })();

    /* ================================================================
     * §10b  THE REBELS LOADING SCREEN
     * A grey silhouette in a tilted fedora, animated and glitching, with the
     * name REBELS. Shown from document-start; always removes itself on a
     * timer, so it can never leave Discord stuck behind it. Click or press
     * Escape to skip.
     * ================================================================ */

    /**
     * The loading screen's sound, embedded as an MP3 so nothing is downloaded.
     * Original, composed for this script: a low thud, a dark swelling chord, and a stab.
     * Browsers may block sound until you click the page; play() reports that.
     */
    const LOADING_SOUND_MS = 3400;
    const LOADING_SOUND_BASE64 = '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';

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

    const Splash = (() => {
        const CSS = `
.screen { position: fixed; inset: 0; z-index: 2147483647; cursor: pointer; background: #000; overflow: hidden;
  display: flex; align-items: center; justify-content: center;
  transition: opacity .6s ease, scale .6s ease; }
.screen.out { opacity: 0; scale: 1.04; pointer-events: none; }
.stage { position: relative; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 30px; }
.halo { position: absolute; width: 360px; height: 360px; border-radius: 50%;
  background: radial-gradient(circle, rgba(255,80,110,.08), transparent 70%); }
.rig { position: relative; display: flex; flex-direction: column; align-items: center; gap: 30px; }
.figure { width: min(42vw, 230px); height: auto; filter: drop-shadow(0 18px 26px rgba(0,0,0,.6));
  animation: rise 1s cubic-bezier(.22,1,.36,1) backwards, float 3.4s ease-in-out 1s infinite; }
.figure.jolt { animation-name: rise, jolt; animation-duration: 1s, .18s; animation-timing-function: cubic-bezier(.22,1,.36,1), steps(2,end); }
.hat { transform-origin: 104px 58px; transform: translate(14px, -4px) rotate(-22deg);
  animation: hatDrop .85s cubic-bezier(.3,1.5,.55,1) .3s backwards; }
.eye { animation: glint 2.2s steps(1,end) .9s infinite; }
.word-stack { position: relative; }
.word { display: flex; gap: .16em; font-size: clamp(34px, 8.5vw, 76px); font-weight: 900;
  letter-spacing: .12em; font-family: Consolas, "Liberation Mono", monospace; }
.word-base { position: relative; z-index: 2; color: #f2f2f2; text-shadow: 0 0 22px rgba(255,255,255,.2); }
.word-base span { display: inline-block; opacity: 0; animation: letterUp .45s cubic-bezier(.22,1,.36,1) forwards; }
.ghost { position: absolute; inset: 0; z-index: 1; pointer-events: none; opacity: 0; mix-blend-mode: screen; }
.ghost-r { color: #ff2b4d; animation: ghostIn .05s 1.5s forwards, glitchR 2.3s steps(2,end) 1.5s infinite; }
.ghost-c { color: #27e8ff; animation: ghostIn .05s 1.5s forwards, glitchC 2.7s steps(2,end) 1.5s infinite; }
.slice { position: absolute; inset: 0; z-index: 3; background: #f2f2f2; opacity: 0; pointer-events: none;
  animation: sliceFlash 3.8s steps(1,end) 1.5s infinite; mix-blend-mode: difference; }
.bar { width: min(260px, 55vw); height: 2px; background: rgba(255,255,255,.14); border-radius: 2px; overflow: hidden;
  opacity: 0; animation: fadeIn .4s ease 1.5s forwards; }
.bar i { display: block; height: 100%; background: #e8e8e8; transform-origin: left; animation: fill linear forwards; }
.sound { position: absolute; bottom: 14%; left: 0; right: 0; text-align: center; pointer-events: none;
  font: 12px monospace; letter-spacing: .25em; text-transform: uppercase; color: rgba(255,255,255,.55); }
.still .figure, .still .hat, .still .eye, .still .word-base span, .still .bar, .still .ghost, .still .slice {
  animation: none !important; opacity: 1 !important; }
.still .ghost, .still .slice { display: none; }
.still .hat { transform: translate(14px, -4px) rotate(-22deg); }
@keyframes rise { from { opacity: 0; translate: 0 26px; } }
@keyframes float { 0%, 100% { translate: 0 0; } 50% { translate: 0 -7px; } }
@keyframes jolt { 0% { translate: 0 0; } 30% { translate: -5px 0; } 60% { translate: 4px 0; } 100% { translate: 0 0; } }
@keyframes hatDrop { from { opacity: 0; transform: translate(14px, -50px) rotate(-6deg); } to { transform: translate(14px, -4px) rotate(-22deg); } }
@keyframes glint { 0%, 55% { opacity: .55; background: #c23b4a; } 60%, 100% { opacity: 1; } }
@keyframes letterUp { from { opacity: 0; translate: 0 14px; } to { opacity: 1; translate: 0 0; } }
@keyframes ghostIn { to { opacity: .8; } }
@keyframes glitchR {
  0%, 100% { clip-path: inset(0 0 88% 0); translate: 0 0; }
  8% { clip-path: inset(4% 0 70% 0); translate: -5px 0; }
  22% { clip-path: inset(40% 0 20% 0); translate: 4px 0; }
  23% { clip-path: inset(0 0 0 0); translate: -6px 0; opacity: .5; }
  24% { clip-path: inset(60% 0 5% 0); translate: 3px 0; opacity: .8; }
  55% { clip-path: inset(15% 0 55% 0); translate: -3px 0; }
  78% { clip-path: inset(70% 0 2% 0); translate: 5px 0; }
}
@keyframes glitchC {
  0%, 100% { clip-path: inset(70% 0 10% 0); translate: 0 0; }
  12% { clip-path: inset(10% 0 65% 0); translate: 5px 0; }
  23% { clip-path: inset(0 0 0 0); translate: 6px 0; opacity: .5; }
  24% { clip-path: inset(30% 0 45% 0); translate: -4px 0; opacity: .8; }
  48% { clip-path: inset(55% 0 20% 0); translate: 4px 0; }
  82% { clip-path: inset(5% 0 75% 0); translate: -5px 0; }
}
@keyframes sliceFlash {
  0%, 60%, 64%, 100% { opacity: 0; }
  61% { opacity: .5; clip-path: inset(30% 0 48% 0); }
  62% { opacity: 0; }
  63% { opacity: .35; clip-path: inset(65% 0 10% 0); }
}
@keyframes fadeIn { to { opacity: 1; } }
@keyframes fill { from { transform: scaleX(0); } to { transform: scaleX(1); } }
`;
        const DURATION_MS = LOADING_SOUND_MS; // matches the composed sound
        const WORD = 'REBELS';
        const GLITCH_CHARS = '#%&XZ$01?!+*';

        /** A plain, line-art gangster silhouette: fedora, coat, nothing fussy. */
        const FIGURE_SVG = `
<svg class="figure" viewBox="0 0 208 260" xmlns="http://www.w3.org/2000/svg">
  <ellipse cx="104" cy="214" rx="58" ry="10" fill="#000" opacity=".35"/>
  <path class="coat" d="M60 258 L48 146 Q44 108 66 92 L142 92 Q164 108 160 146 L148 258
    Q104 246 60 258 Z" fill="#4b4c50"/>
  <path d="M104 92 L96 160 L112 160 Z" fill="#37383b"/>
  <circle cx="104" cy="70" r="30" fill="#4b4c50"/>
  <circle class="eye" cx="94" cy="76" r="2.6" fill="#c23b4a"/>
  <circle class="eye" cx="114" cy="76" r="2.6" fill="#c23b4a"/>
  <g class="hat">
    <ellipse cx="104" cy="58" rx="54" ry="13" fill="#232326"/>
    <path d="M70 55 Q74 24 104 22 Q134 24 138 55 Q104 44 70 55 Z" fill="#2c2d30"/>
    <rect x="70" y="47" width="68" height="6" rx="2" fill="#14151a"/>
  </g>
</svg>`;

        let host = null;
        let timer = 0;
        let scrambleTimer = 0;
        let joltTimer = 0;

        function remove() {
            clearTimeout(timer);
            clearTimeout(scrambleTimer);
            clearTimeout(joltTimer);
            Jingle.stop();
            host?.remove();
            host = null;
        }

        /** Skip ahead to the fade-out. */
        function dismiss() {
            const screen = host?.shadowRoot.querySelector('.screen');
            if (!screen || screen.classList.contains('out')) return;
            screen.classList.add('out');
            clearTimeout(timer);
            timer = setTimeout(remove, 650);
            if (document.body) Watcher.playEntrance();
        }

        /** Briefly scramble one or two letters of the base word, then restore them. */
        function scheduleScramble(spans, still) {
            if (still || !host) return;
            scrambleTimer = setTimeout(() => {
                if (!host) return;
                const picks = new Set();
                const count = 1 + Math.floor(Math.random() * 2);
                while (picks.size < count) picks.add(Math.floor(Math.random() * spans.length));
                for (const i of picks) spans[i].textContent = GLITCH_CHARS[Math.floor(Math.random() * GLITCH_CHARS.length)];
                setTimeout(() => {
                    if (!host) return;
                    for (const i of picks) spans[i].textContent = WORD[i];
                }, 90 + Math.random() * 70);
                scheduleScramble(spans, still);
            }, 1800 + Math.random() * 1600);
        }

        /** A quick sideways jolt on the figure, echoing the word's glitch. */
        function scheduleJolt(figureEl, still) {
            if (still || !host) return;
            joltTimer = setTimeout(() => {
                if (!host) return;
                figureEl.classList.add('jolt');
                setTimeout(() => figureEl?.classList.remove('jolt'), 200);
                scheduleJolt(figureEl, still);
            }, 2200 + Math.random() * 1800);
        }

        function show() {
            remove();
            const m = state.settings.motion;
            const still = !m.force && prefersReducedMotion();
            host = document.createElement('div');
            host.id = 'ldc-splash';
            const root = host.attachShadow({ mode: 'open' });

            const buildWord = (letter, i) => h('span', { text: letter, style: `animation-delay:${1.0 + i * 0.07}s` });
            const baseSpans = Array.from(WORD, buildWord);
            const wordStack = h('div', { class: 'word-stack' },
                h('div', { class: 'word word-base' }, baseSpans),
                h('div', { class: 'word ghost ghost-r', 'aria-hidden': 'true', text: WORD }),
                h('div', { class: 'word ghost ghost-c', 'aria-hidden': 'true', text: WORD }),
                h('div', { class: 'slice', 'aria-hidden': 'true' }));

            const prompt = h('div', { class: 'sound' });
            const bar = h('i', { style: `animation-duration:${DURATION_MS - 1500}ms` });
            const figureWrap = h('div', { class: 'rig' });
            figureWrap.innerHTML = FIGURE_SVG;
            const figureEl = figureWrap.querySelector('.figure');
            figureWrap.append(wordStack, h('div', { class: 'bar' }, bar));

            // A click retries blocked sound instead of dismissing; once sound has
            // played (or was never wanted), a click dismisses as normal.
            const onClick = guard('splashClick', () => {
                if (prompt.textContent) {
                    Jingle.play().then((started) => {
                        if (started) prompt.textContent = '';
                    }).catch(() => {});
                    return;
                }
                dismiss();
            });

            const screen = h('div', {
                class: `screen${still ? ' still' : ''}`, role: 'status', 'aria-label': 'Loading',
                onclick: onClick,
            }, h('div', { class: 'halo' }), figureWrap, prompt);

            root.append(h('style', { text: CSS }), screen);
            scheduleScramble(baseSpans, still);
            scheduleJolt(figureEl, still);

            const mount = () => {
                if (!host) return;
                document.documentElement.appendChild(host);
                timer = setTimeout(dismiss, still ? 1500 : DURATION_MS);
                if (m.sound) {
                    Jingle.play().then((started) => {
                        if (!host) return;
                        if (!started) prompt.textContent = 'Click for sound';
                    }).catch((error) => log.warn('Sound failed:', error));
                }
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
            Loader.close();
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
        window.__localDiscordCustomizer = { destroy, version: '13.0.0' };

        // Logged and registered before anything else can fail, so "is it running?" is easy to answer.
        log.info(`Script started, version 13.0.0, site: ${CurrentSite?.id ?? 'unrecognised'}.`);
        if (typeof GM_registerMenuCommand === 'function') {
            GM_registerMenuCommand('Open Rebels script loader', () => {
                if (document.body) (Loader.isOpen() ? Loader.close() : Loader.show());
            });
        }

        if (state.settings.motion.splash && !safeMode) guard('splash', Splash.show)();

        await whenBodyReady();

        let reopenedPanel = false;
        if (CurrentSite?.id === 'discord') {
            CssEngine.renderAll();
            Menu.start();
            Watcher.start();
            Sync.restart();
            if (state.settings.panel.open) {
                Panel.toggle(true);
                reopenedPanel = true;
            }
        } else if (CurrentSite) {
            const siteMods = { youtube: YouTubeMod, tiktok: TikTokMod, whatsapp: WhatsAppMod, snapchat: SnapchatMod };
            guard('siteInit', () => siteMods[CurrentSite.id]?.init())();
        }
        Launcher.sync();
        setTimeout(markHealthy, 20000);
        listen(window, 'pagehide', markHealthy);
        if (safeMode) toast('Safe mode: themes and animations are off because the page kept crashing.', true);

        listen(window, 'resize', () => Panel.reflow());
        listen(window, 'pagehide', () => {
            saveSettings.flush();
            saveEdits.flush();
            Logger.flush();
        });

        // Once the loading screen is done, hand off to the script loader — unless
        // a panel the person left open last time has already been restored.
        const afterSplash = () => {
            if (Splash.isOpen()) {
                setTimeout(afterSplash, 150);
                return;
            }
            if (CurrentSite?.id === 'discord' && document.body) Watcher.playEntrance();
            if (!reopenedPanel) Loader.show();
        };
        afterSplash();

        log.info(`Ready. ${Edits.count()} saved edit(s), storage: ${Storage.backend}.`);
    }

    main().catch((error) => log.error('Startup failed:', error));
})();
