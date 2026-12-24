import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { EventEmitter } from 'node:events';
import * as parser from '../wi-log-parser.js';
import { createPromptBreakdown } from '../prompt-breakdown.js';
import { isPersistableWorld, REPORT_LIMITS, safeLegacyLogs, sanitizeCapturedEvent, sanitizeReportMetadata } from '../metadata-safety.js';

// Run the extension entry point with host/DOM adapters. This exercises console
// boundaries, activation panel, and report callbacks without a running server.
function styleDeclaration() {
    return Object.defineProperties({}, {
        setProperty: { value(name, value) { this[name] = String(value); } },
        removeProperty: { value(name) { const old = this[name] ?? ''; delete this[name]; return old; } },
        getPropertyValue: { value(name) { return this[name] ?? ''; } },
    });
}

function eventTarget(target = {}) {
    const listeners = new Map();
    return Object.assign(target, {
        listeners,
        addEventListener(name, listener) {
            if (!listeners.has(name)) listeners.set(name, new Set());
            listeners.get(name).add(listener);
        },
        removeEventListener(name, listener) { listeners.get(name)?.delete(listener); },
        dispatch(name, fields = {}) {
            const event = { target, preventDefault() {}, stopImmediatePropagation() {}, ...fields };
            for (const listener of listeners.get(name) ?? []) listener(event);
        },
        listenerCount(name) { return listeners.get(name)?.size ?? 0; },
    });
}

class Element {
    children = [];
    classes = new Set();
    style = styleDeclaration();
    dataset = {};
    attributes = {};
    listeners = new Map();
    layoutWidth = 40;
    layoutHeight = 32;
    ownText = '';
    classList = {
        add: (...values) => values.forEach(value => this.classes.add(value)),
        remove: (...values) => values.forEach(value => this.classes.delete(value)),
        contains: value => this.classes.has(value),
        toggle: value => {
            if (this.classes.has(value)) { this.classes.delete(value); return false; }
            this.classes.add(value); return true;
        },
    };
    constructor(view = {}) { this.view = view; }
    append(...children) {
        this.children.push(...children);
        for (const child of children) child.parentNode = this;
    }
    removeChild(child) {
        this.children.splice(this.children.indexOf(child), 1);
        child.parentNode = null;
    }
    remove() { this.parentNode?.removeChild(this); }
    addEventListener(name, listener) {
        if (!this.listeners.has(name)) this.listeners.set(name, []);
        this.listeners.get(name).push(listener);
    }
    removeEventListener(name, listener) {
        const listeners = this.listeners.get(name);
        if (listeners) this.listeners.set(name, listeners.filter(value => value !== listener));
    }
    dispatch(name, fields = {}) {
        for (const listener of this.listeners.get(name) ?? []) listener({ target: this, preventDefault() {}, stopImmediatePropagation() {}, ...fields });
    }
    click() { this.dispatch('click'); }
    renderedSize(dimension) {
        let size = dimension === 'width' ? this.layoutWidth : this.layoutHeight;
        if (this.classes.has('stwii--panel')) {
            const cap = Number.parseFloat(this.style.getPropertyValue(`--stwii-visible-${dimension}`));
            if (Number.isFinite(cap)) size = Math.min(size, cap);
        }
        const inlineCap = Number.parseFloat(this.style[dimension === 'width' ? 'maxWidth' : 'maxHeight']);
        return Number.isFinite(inlineCap) ? Math.min(size, inlineCap) : size;
    }
    get offsetWidth() { return this.renderedSize('width'); }
    set offsetWidth(value) { this.layoutWidth = value; }
    get offsetHeight() { return this.renderedSize('height'); }
    set offsetHeight(value) { this.layoutHeight = value; }
    getBoundingClientRect() {
        const anchor = this.view.anchors && this.style.getPropertyValue('position-anchor') !== 'none' ? this.anchorRect : null;
        const fixedOffset = this.style.position === 'fixed' ? (this.fixedOffset ?? this.view.fixedOffset ?? {}) : {};
        const left = anchor?.left ?? ((Number.parseFloat(this.style.left) || 0) + (fixedOffset.left || 0));
        const top = anchor?.top ?? ((Number.parseFloat(this.style.top) || 0) + (fixedOffset.top || 0));
        const width = this.offsetWidth;
        const height = this.offsetHeight;
        return { left, top, right: left + width, bottom: top + height, width, height, x: left, y: top };
    }
    setAttribute(name, value) { this.attributes[name] = String(value); }
    getAttribute(name) { return this.attributes[name] ?? null; }
    set innerHTML(value) { this.children = []; this.ownText = value; }
    get textContent() { return this.ownText + this.children.map(child => child.textContent).join(' '); }
    set textContent(value) { this.children = []; this.ownText = String(value); }
}

function fixture(admin = true, handle = 'alice', extensionSettings = {}, tokenizer = async text => text.length, view = {}) {
    const commands = {};
    const initialMetadata = view.metadata ?? {};
    const eventSource = new EventEmitter();
    const consoleCalls = [];
    const tokenCalls = [];
    let popup = null;
    let saves = 0;
    let currentChatId = view.chatId === undefined ? 'chat-a' : view.chatId;
    let uuidCount = 0;
    const metadataSaves = [];
    const window = eventTarget({ innerWidth: view.width ?? 390, innerHeight: view.height ?? 844 });
    if (view.visualViewport) window.visualViewport = eventTarget({ ...view.visualViewport });
    const frames = new Map();
    const timers = new Map();
    let nextCallbackId = 0;
    const requestAnimationFrame = callback => { const id = ++nextCallbackId; frames.set(id, callback); return id; };
    const cancelAnimationFrame = id => frames.delete(id);
    const settingsHost = new Element(view);
    const document = {
        body: new Element(view), documentElement: new Element(view),
        getElementById: id => id === 'extensions_settings2' ? settingsHost : null,
        createElement(tag) {
            const element = new Element(view);
            if (tag === 'template') {
                const drawer = new Element(view);
                const input = new Element(view);
                drawer.querySelector = selector => selector === '#stwii-show-prompt-breakdown' ? input : null;
                element.content = { firstElementChild: drawer };
            }
            return element;
        },
    };
    const getComputedStyle = element => ({
        display: element.style.display || (element.classes.has('stwii--panel') && !element.classes.has('stwii--isActive') ? 'none' : 'flex'),
        position: element.style.position || 'static',
        getPropertyValue(name) {
            if (name === '--stwii-safe-left') return `${view.safeLeft ?? 0}px`;
            if (name === '--stwii-safe-bottom') return `${view.safeBottom ?? 0}px`;
            return element.style.getPropertyValue(name) || document.documentElement.style.getPropertyValue(name);
        },
    });
    Object.assign(window, { getComputedStyle, requestAnimationFrame, cancelAnimationFrame });
    const context = {
        ...parser,
        isPersistableWorld, REPORT_LIMITS, safeLegacyLogs, sanitizeCapturedEvent, sanitizeReportMetadata,
        createPromptBreakdown,
        console: Object.fromEntries(['debug', 'log', 'warn', 'error'].map(name => [name, (...args) => consoleCalls.push(args)])),
        window,
        CSS: { supports: () => view.anchors ?? false },
        document,
        getComputedStyle,
        chat: [], chat_metadata: initialMetadata, main_api: 'openai',
        extension_prompts: {},
        extension_prompt_types: { NONE: -1, IN_PROMPT: 0, IN_CHAT: 1, BEFORE_PROMPT: 2 },
        NOTE_MODULE_NAME: '2_floating_prompt',
        extension_settings: extensionSettings,
        metadata_keys: { depth: 'noteDepth', prompt: 'notePrompt' },
        world_info_position: { before: 0, after: 1, ANTop: 2, ANBottom: 3, atDepth: 4, EMTop: 5, EMBottom: 6, outlet: 7 },
        event_types: {
            GENERATION_STARTED: 'generation', GENERATION_STOPPED: 'generation-stopped',
            GENERATION_ENDED: 'generation-ended', CHAT_CHANGED: 'chat', WORLD_INFO_ACTIVATED: 'activated',
            GENERATION_AFTER_COMMANDS: 'after-commands', GENERATE_BEFORE_COMBINE_PROMPTS: 'before-combine',
            GENERATE_AFTER_COMBINE_PROMPTS: 'after-combine', GENERATE_AFTER_DATA: 'after-data',
            CHAT_COMPLETION_SETTINGS_READY: 'chat-ready',
        },
        eventSource,
        saveSettingsDebounced() { saves++; },
        getCurrentChatId: () => currentChatId,
        isChatSaving: view.isChatSaving ?? false,
        saveMetadata() {
            const snapshot = { chatId: currentChatId, metadata: structuredClone(context.chat_metadata) };
            metadataSaves.push(snapshot);
            return view.saveMetadata?.(snapshot) ?? Promise.resolve();
        },
        uuidv4: () => `00000000-0000-4000-8000-${String(++uuidCount).padStart(12, '0')}`,
        isAdmin: () => admin,
        getCurrentUserHandle: () => handle,
        getTokenCountAsync(...args) { tokenCalls.push(args); return tokenizer(...args); },
        delay: view.delay ?? (async () => {}),
        promptManager: {},
        SlashCommand: { fromProps: props => props },
        SlashCommandParser: { commands, addCommandObject(command) { commands[command.name] = command; } },
        Popup: class { constructor(element) { popup = element; } async show() {} },
        POPUP_TYPE: { TEXT: 1 },
        requestAnimationFrame,
        cancelAnimationFrame,
        setTimeout(callback) { const id = ++nextCallbackId; timers.set(id, callback); return id; },
        clearTimeout(id) { timers.delete(id); },
    };
    context.SillyTavern = {
        getContext: () => ({
            eventSource, eventTypes: context.event_types, extensionSettings, extensionPrompts: context.extension_prompts,
            getTokenCountAsync: context.getTokenCountAsync, saveSettingsDebounced: context.saveSettingsDebounced,
            t: (parts, ...values) => String.raw(parts, ...values), translate: text => text,
            renderExtensionTemplateAsync: view.renderTemplate ?? (async () => '<div></div>'),
        }),
    };
    const originalDebug = context.console.debug;
    const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
        .replace(/^import .+;\r?\n/gm, '').replace(/^export /gm, '');
    runInNewContext(source, context);
    const ready = view.activate === false ? undefined : context.onActivate();
    return {
        context, eventSource, consoleCalls, commands, tokenCalls, metadataSaves, ready, originalDebug, settingsHost,
        get promptToggle() { return settingsHost.children[0]?.querySelector('#stwii-show-prompt-breakdown'); },
        get metadata() { return context.chat_metadata; },
        get chatId() { return currentChatId; },
        setChatSaving(value) { context.isChatSaving = value; },
        switchChat(metadata, chatId, emit = true) {
            context.chat_metadata = metadata;
            currentChatId = chatId;
            if (emit) eventSource.emit('chat');
        },
        get panel() { return context.window.STWII.panel; },
        get popup() { return popup; },
        activate(entries) { return eventSource.listeners('activated')[0](entries); },
        triggered() { return JSON.parse(commands['wi-triggered'].callback()); },
        setSetting(name, value) {
            const row = { group: 0, order: 1, mes: 2, drag: 3 }[name];
            const checkbox = context.window.STWII.configPanel.children[row].children[0];
            checkbox.checked = value;
            checkbox.click();
        },
        resize(width, height) {
            context.window.innerWidth = width;
            context.window.innerHeight = height;
            window.dispatch('resize');
        },
        viewport(values, name = 'resize') {
            Object.assign(window.visualViewport, values);
            window.visualViewport.dispatch(name);
        },
        flushFrames() {
            for (let pass = 0; frames.size > 0; pass++) {
                assert.ok(pass < 20, 'animation frames must settle');
                const pending = [...frames.values()];
                frames.clear();
                for (const callback of pending) callback();
            }
        },
        get pendingFrames() { return frames.size; },
        get saves() { return saves; },
        log: (...args) => context.console.debug(...args),
        async report() { await commands['wi-report'].callback(); return popup.textContent; },
    };
}

function activeEntry(world = 'Working book', uid = 1, overrides = {}) {
    return { world, uid, key: ['trigger'], comment: `Entry ${uid}`, content: 'Entry content', position: 0, depth: 7, order: 100, sticky: 5, ...overrides };
}

function elementsWithClass(element, name) {
    return [
        ...(element.classes.has(name) ? [element] : []),
        ...element.children.flatMap(child => elementsWithClass(child, name)),
    ];
}

async function settleTokens() {
    // Let the background tokenizer and its completion callbacks finish without
    // relying on a particular number of chained promise reactions.
    await new Promise(resolve => setImmediate(resolve));
}

function totalText(f) {
    return elementsWithClass(f.panel, 'stwii--token-total')[0]?.textContent;
}

function bookTokenLabels(f) {
    return new Map(elementsWithClass(f.panel, 'stwii--token-count').map(element => [element.dataset.world, element.textContent]));
}

function assertEmptyPanel(f) {
    assert.equal(totalText(f), 'Loaded lore: 0 tokens');
    assert.ok(f.panel.textContent.includes('No active entries'));
    assert.equal(elementsWithClass(f.panel, 'stwii--entry').length, 0);
}

const reportKeys = ['stwiiBuilds', 'stwiiActivationEvents', 'stwiiLastLoopCounts', 'stwiiLastLoopEntryIds', 'stwiiLastAddedCount'];

function reportMetadata(world = 'Old lorebook') {
    const event = { world, uid: 1, primary: 'stale keyword', runId: 1, captureVersion: 2 };
    return {
        stwiiBuilds: [{ runId: 1, added: [event], logs: [] }],
        stwiiActivationEvents: [event],
        stwiiLastLoopCounts: [1],
        stwiiLastLoopEntryIds: [[parser.entryKey(world, 1)]],
        stwiiLastAddedCount: 1,
    };
}

function assertReportsRemoved(metadata) {
    for (const key of reportKeys) assert.ok(!Object.hasOwn(metadata, key), `${key} must be removed`);
}

test('manifest lifecycle hooks are public exports and disabled imports create no runtime', async () => {
    const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
    const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    assert.equal(manifest.hooks.activate, 'onActivate');
    assert.equal(manifest.hooks.clean, 'onClean');
    for (const name of [manifest.hooks.activate, manifest.hooks.clean]) assert.match(source, new RegExp(`export (?:async )?function ${name}\\b`));
    const f = fixture(true, 'alice', {}, undefined, { activate: false });
    assert.equal(typeof f.context.onActivate, 'function');
    assert.equal(typeof f.context.onClean, 'function');
    assert.equal(f.context.document.body.children.length, 0);
    assert.equal(f.eventSource.eventNames().length, 0);
    assert.equal(f.context.console.debug, f.originalDebug);
    assert.deepEqual(Object.keys(f.commands), []);
    f.log('[WI] --- START WI SCAN ---');
    assert.deepEqual(f.metadata, {});
    await f.context.onClean();
    assert.equal(f.context.document.body.children.length, 0);
    assert.equal(f.eventSource.eventNames().length, 0);
});

test('clean removes owned settings and all report keys while preserving host and other extension data', async () => {
    const timed = { sticky: { 'Host book.1': { end: 8 } } };
    const otherMetadata = { enabled: true };
    const metadata = { ...reportMetadata(), timedWorldInfo: timed, otherExtension: otherMetadata, noteDepth: 4, notePrompt: 'Keep note' };
    const otherSettings = { value: 'keep' };
    const settings = { worldInfoInfo: { group: false, drag: true, triggerPos: { left: 20, top: 30 }, custom: 'remove' }, otherExtension: otherSettings };
    const f = fixture(true, 'alice', settings, undefined, { metadata });
    await f.ready;
    f.context.chat.push({ mes: 'Preserve this user message' }, { mes: 'Preserve this reply' });
    const messages = structuredClone(f.context.chat);
    await f.context.onClean();
    assertReportsRemoved(metadata);
    assert.equal(metadata.timedWorldInfo, timed);
    assert.equal(metadata.otherExtension, otherMetadata);
    assert.equal(metadata.noteDepth, 4);
    assert.equal(metadata.notePrompt, 'Keep note');
    assert.deepEqual(f.context.chat, messages);
    assert.equal(settings.otherExtension, otherSettings);
    assert.deepEqual(Object.keys(settings.worldInfoInfo), ['cleanupGeneration']);
    const generation = settings.worldInfoInfo.cleanupGeneration;
    assert.match(generation, /^[0-9a-f-]{36}$/);
    assert.equal(metadata.stwiiDataGeneration, generation);
    assert.equal(f.saves, 1);
    assert.equal(f.metadataSaves.length, 1);
    assert.equal(f.metadataSaves[0].chatId, 'chat-a');
    assertReportsRemoved(f.metadataSaves[0].metadata);
    assert.equal(f.metadataSaves[0].metadata.stwiiDataGeneration, generation);
    assert.equal(f.context.document.body.children.length, 0);
    assert.equal(f.context.console.debug, f.originalDebug);
    assert.equal(f.eventSource.listenerCount('activated'), 0);
    assert.equal(f.eventSource.listenerCount('chat'), 0);
    assert.equal(f.eventSource.listenerCount('generation'), 0);
});

test('repeated clean rotates the generation and cleanup without a current chat skips metadata persistence', async () => {
    const f = fixture(true, 'alice', {}, undefined, { activate: false, metadata: reportMetadata() });
    await f.context.onClean();
    const first = f.context.extension_settings.worldInfoInfo.cleanupGeneration;
    Object.assign(f.metadata, reportMetadata('New history'));
    await f.context.onClean();
    const second = f.context.extension_settings.worldInfoInfo.cleanupGeneration;
    assert.notEqual(second, first);
    assertReportsRemoved(f.metadata);
    assert.equal(f.metadata.stwiiDataGeneration, second);
    assert.equal(f.saves, 2);
    assert.equal(f.metadataSaves.length, 2);

    const noChat = fixture(true, 'alice', {}, undefined, { activate: false, chatId: null, metadata: reportMetadata() });
    await noChat.context.onClean();
    assertReportsRemoved(noChat.metadata);
    assert.ok(!Object.hasOwn(noChat.metadata, 'stwiiDataGeneration'));
    assert.equal(noChat.metadataSaves.length, 0);
    assert.equal(noChat.saves, 1);
});

test('activation prunes stale generations synchronously and preserves legacy or same-generation reports', async () => {
    const generation = 'existing-cleanup-generation';
    for (const marker of [undefined, 'older-generation']) {
        const metadata = { ...reportMetadata(), ...(marker ? { stwiiDataGeneration: marker } : {}) };
        const f = fixture(true, 'alice', { worldInfoInfo: { cleanupGeneration: generation } }, undefined, { metadata });
        assertReportsRemoved(metadata);
        assert.equal(metadata.stwiiDataGeneration, generation);
        await f.ready;
        assert.equal(f.metadataSaves.length, 1);
    }
    for (const cleanupGeneration of [undefined, generation]) {
        const metadata = { ...reportMetadata(), ...(cleanupGeneration ? { stwiiDataGeneration: generation } : {}) };
        const original = structuredClone(metadata);
        const settings = cleanupGeneration ? { worldInfoInfo: { cleanupGeneration } } : {};
        const f = fixture(true, 'alice', settings, undefined, { metadata });
        await f.ready;
        assert.deepEqual(metadata, original);
        assert.equal(f.metadataSaves.length, 0);
        assert.ok((await f.report()).includes('Old lorebook'));
    }
});

test('repeated activation reuses a current runtime without duplicating listeners or UI', async () => {
    const f = fixture();
    await f.ready;
    const wrappedDebug = f.context.console.debug;
    const trigger = f.context.window.STWII.trigger;
    await f.context.onActivate();
    await f.context.onActivate();
    assert.equal(f.context.document.body.children.length, 3);
    assert.equal(f.context.window.STWII.trigger, trigger);
    assert.equal(f.context.console.debug, wrappedDebug);
    for (const event of ['generation', 'activated', 'chat']) assert.equal(f.eventSource.listenerCount(event), 1);
    assert.equal(f.metadataSaves.length, 0);
});

test('unopened chats remain untouched until opened and delayed cleanup saves preserve newer history', async () => {
    const pending = [];
    const metadataA = reportMetadata('Old A');
    const metadataB = reportMetadata('Old B');
    const originalB = structuredClone(metadataB);
    const f = fixture(true, 'alice', {}, undefined, { metadata: metadataA, saveMetadata: snapshot => new Promise(resolve => pending.push({ snapshot, resolve })) });
    const cleaning = f.context.onClean();
    const generation = f.context.extension_settings.worldInfoInfo.cleanupGeneration;
    assertReportsRemoved(metadataA);
    assert.deepEqual(metadataB, originalB, 'cleanup cannot edit an unopened chat');
    await settleTokens();
    assert.equal(pending.length, 1);
    const activation = f.context.onActivate();
    f.switchChat(metadataB, 'chat-b');
    assertReportsRemoved(metadataB);
    assert.equal(metadataB.stwiiDataGeneration, generation);
    await settleTokens();
    assert.equal(pending.length, 2);
    assert.equal(pending[0].snapshot.chatId, 'chat-a');
    assert.equal(pending[1].snapshot.chatId, 'chat-b');
    const fresh = activeEntry('Fresh B');
    start(f);
    processing(f, fresh, 'fresh keyword');
    commit(f, fresh);
    complete(f, [fresh]);
    const freshHistory = structuredClone(metadataB.stwiiBuilds);
    pending[0].resolve();
    await cleaning;
    pending[1].resolve();
    await activation;
    await settleTokens();
    assert.deepEqual(JSON.parse(JSON.stringify(metadataB.stwiiBuilds)), freshHistory);
    assert.equal(metadataB.stwiiActivationEvents[0].world, 'Fresh B');
    assert.equal(f.context.window.STWII.initialized, true, 'old save completion cannot destroy a newer runtime');
    f.switchChat(metadataA, 'chat-a');
    assert.equal(metadataA.stwiiDataGeneration, generation);
    Object.assign(metadataA, reportMetadata('Fresh A'));
    f.switchChat(metadataB, 'chat-b');
    f.switchChat(metadataA, 'chat-a');
    assert.equal(metadataA.stwiiBuilds[0].added[0].world, 'Fresh A', 'same-generation history survives reopening');
    assert.equal(pending.length, 2, 'same-generation revisits do not save another prune');
});

test('report, triggered-entry, capture, and activation guards prune a silently changed chat before using its history', async () => {
    for (const gateway of ['report', 'triggered', 'capture', 'activation']) {
        const generation = 'current-generation';
        const f = fixture(true, 'alice', { worldInfoInfo: { cleanupGeneration: generation } }, undefined, { metadata: { stwiiDataGeneration: generation } });
        const old = activeEntry('Previous chat');
        processing(f, old, 'previous keyword');
        const stale = reportMetadata('Stale secret');
        f.switchChat(stale, 'chat-b', false);
        if (gateway === 'report') assert.ok(!(await f.report()).includes('Stale secret'));
        if (gateway === 'triggered') assert.deepEqual(f.triggered(), []);
        if (gateway === 'capture') {
            commit(f, activeEntry('Fresh book'));
            assert.equal(stale.stwiiActivationEvents[0].world, 'Fresh book');
            assert.equal(stale.stwiiActivationEvents[0].primary, null, 'capture cannot inherit the previous chat draft');
        }
        if (gateway === 'activation') f.activate([activeEntry('Fresh book')]);
        assert.equal(stale.stwiiDataGeneration, generation);
        assert.ok(!stale.stwiiBuilds?.some(build => build.added?.some(entry => entry.world === 'Stale secret')));
        await settleTokens();
        assert.equal(f.metadataSaves.length, 1);
    }
});

test('cleanup invalidates pending tokens, capture callbacks, and placement frames without restoring deleted data', async () => {
    let resolveTokens;
    const f = fixture(true, 'alice', {}, () => new Promise(resolve => { resolveTokens = resolve; }));
    const entry = activeEntry('In flight');
    start(f);
    processing(f, entry, 'old keyword');
    f.activate([entry]);
    await settleTokens();
    const oldDebug = f.context.console.debug;
    const oldActivation = f.eventSource.listeners('activated')[0];
    assert.ok(f.pendingFrames > 0);
    await f.context.onClean();
    const cleaned = structuredClone(f.metadata);
    assert.equal(f.pendingFrames, 0);
    resolveTokens(100);
    oldDebug(`[WI] Entry ${entry.uid} activation successful, adding to prompt`, entry);
    oldActivation([entry]);
    f.flushFrames();
    await settleTokens();
    assert.deepEqual(f.metadata, cleaned);
    assertReportsRemoved(f.metadata);
    assert.equal(f.context.document.body.children.length, 0);
    assert.equal(f.context.console.debug, f.originalDebug);
});

test('metadata persistence failure does not restore cleared reports or owned settings', async () => {
    const f = fixture(true, 'alice', { worldInfoInfo: { drag: true } }, undefined, { metadata: reportMetadata(), saveMetadata: async () => { throw new Error('Persistence unavailable'); } });
    await assert.rejects(f.context.onClean(), /Persistence unavailable/);
    assertReportsRemoved(f.metadata);
    assert.deepEqual(Object.keys(f.context.extension_settings.worldInfoInfo), ['cleanupGeneration']);
    assert.equal(f.context.document.body.children.length, 0);
    assert.equal(f.context.console.debug, f.originalDebug);
    assert.equal(f.metadataSaves.length, 1);
    assert.equal(f.saves, 1);
});

test('activation and chat-change persistence failures leave sanitized runtime usable', async () => {
    const f = fixture(true, 'alice', { worldInfoInfo: { cleanupGeneration: 'current-generation' } }, undefined, { metadata: reportMetadata(), saveMetadata: async () => { throw new Error('Save unavailable'); } });
    await f.ready;
    assertReportsRemoved(f.metadata);
    assert.equal(f.context.window.STWII.initialized, true);
    f.switchChat(reportMetadata('Stale next chat'), 'chat-b');
    assertReportsRemoved(f.metadata);
    await settleTokens();
    assert.equal(f.context.window.STWII.initialized, true);
    f.activate([activeEntry('Fresh next chat')]);
    await settleTokens();
    assert.equal(f.triggered()[0].world, 'Fresh next chat');
    assert.equal(f.metadataSaves.length, 2);
});

test('busy host saves skip cleanup persistence and a later stale reopen retries it', async () => {
    const generation = 'current-generation';
    const staleDiskCopy = reportMetadata('Saved before cleanup');
    const f = fixture(true, 'alice', { worldInfoInfo: { cleanupGeneration: generation } }, undefined, { metadata: structuredClone(staleDiskCopy), isChatSaving: true });
    await f.ready;
    assertReportsRemoved(f.metadata);
    assert.equal(f.metadata.stwiiDataGeneration, generation);
    assert.equal(f.metadataSaves.length, 0, 'cleanup never queues behind a save for a different chat');
    f.setChatSaving(false);
    f.switchChat(structuredClone(staleDiskCopy), 'chat-a');
    assertReportsRemoved(f.metadata);
    await settleTokens();
    assert.equal(f.metadataSaves.length, 1);
    assert.equal(f.metadataSaves[0].chatId, 'chat-a');
    assert.equal(f.metadataSaves[0].metadata.stwiiDataGeneration, generation);
});

test('deferred persistence skips a changed chat target and superseded cleanup generations', async () => {
    for (const changeReference of [false, true]) {
        const metadataA = reportMetadata('Old A');
        const metadataB = reportMetadata('Old B');
        const originalB = structuredClone(metadataB);
        const f = fixture(true, 'alice', {}, undefined, { activate: false, metadata: metadataA });
        const cleaning = f.context.onClean();
        f.switchChat(changeReference ? metadataB : metadataA, 'chat-b', false);
        await cleaning;
        assert.equal(f.metadataSaves.length, 0, 'a delayed helper must not save metadata under another chat id');
        assert.deepEqual(metadataB, originalB);
        assertReportsRemoved(metadataA);
    }
    const f = fixture(true, 'alice', {}, undefined, { activate: false, metadata: reportMetadata() });
    const firstClean = f.context.onClean();
    const firstGeneration = f.context.extension_settings.worldInfoInfo.cleanupGeneration;
    const secondClean = f.context.onClean();
    const secondGeneration = f.context.extension_settings.worldInfoInfo.cleanupGeneration;
    await Promise.all([firstClean, secondClean]);
    assert.notEqual(firstGeneration, secondGeneration);
    assert.equal(f.metadataSaves.length, 1);
    assert.equal(f.metadataSaves[0].metadata.stwiiDataGeneration, secondGeneration);
});

test('a fast chat switch before persistence starts saves only the new chat cleanup', async () => {
    const metadataA = reportMetadata('Old A');
    const metadataB = reportMetadata('Old B');
    const f = fixture(true, 'alice', {}, undefined, { metadata: metadataA });
    const cleaning = f.context.onClean();
    const activation = f.context.onActivate();
    f.switchChat(metadataB, 'chat-b');
    assertReportsRemoved(metadataA);
    assertReportsRemoved(metadataB);
    assert.equal(f.metadataSaves.length, 0);
    await Promise.all([cleaning, activation]);
    await settleTokens();
    assert.equal(f.metadataSaves.length, 1);
    assert.equal(f.metadataSaves[0].chatId, 'chat-b');
    assert.equal(f.metadataSaves[0].metadata.stwiiDataGeneration, f.context.extension_settings.worldInfoInfo.cleanupGeneration);
});

test('opening an older chat scrubs private captures and saves only that chat', async () => {
    const publicEvent = { world: 'Public book', uid: 1, primary: 'public keyword' };
    const privateEvent = { world: '9Z private', uid: 2, primary: 'secret keyword' };
    const metadata = {
        stwiiActivationEvents: [publicEvent, privateEvent],
        stwiiBuilds: [{ runId: 1, added: [publicEvent, privateEvent], logs: ["[WI] Entry 2 from '9Z private' processing"] }],
        stwiiLastAddedCount: 2,
        stwiiLastLoopCounts: [2],
        stwiiLastLoopEntryIds: [[parser.entryKey('Public book', 1), parser.entryKey('9Z private', 2)]],
        otherExtension: { keep: true },
    };
    const f = fixture(false, 'alice', {}, undefined, { metadata });
    await f.ready;
    assert.equal(f.metadataSaves.length, 1);
    assert.equal(f.metadataSaves[0].chatId, 'chat-a');
    assert.doesNotMatch(JSON.stringify(f.metadataSaves[0].metadata), /9Z private|secret keyword/);
    assert.deepEqual(metadata.otherExtension, { keep: true });
    assert.equal(metadata.stwiiLastAddedCount, 1);
    assert.equal(JSON.stringify(metadata.stwiiLastLoopCounts), '[1]');
    await f.context.onActivate();
    assert.equal(f.metadataSaves.length, 1, 'a second activation must not queue another migration save');
});

test('activated books absent from the file list render without a slash-command lookup', async () => {
    const f = fixture();
    const warnings = [];
    f.context.world_names = [];
    f.commands['wi-get-timed-effect'] = { callback() {
        warnings.push('Valid World Info file name is required');
        throw new Error('The display must not reload an already activated book');
    } };
    const entry = activeEntry("Already activated book's [name]");
    f.metadata.timedWorldInfo = { sticky: { [`${entry.world}.${entry.uid}`]: { end: 4 } } };
    await f.activate([entry]);
    assert.deepEqual(warnings, []);
    assert.ok(f.panel.textContent.includes(entry.world));
    assert.ok(f.panel.textContent.includes('📌 4'));
    assert.equal(f.triggered()[0].sticky, 4);
});

test('activation renders exact names and separate countdowns for identical UIDs', async () => {
    const f = fixture();
    const names = ["Scholar's: [book]", 'The "Glass" book', '星 📚 Cafe\u0301', 'two\nlines\tand tabs', 'Book', ' Book ', 'book', '?', '', '__proto__'];
    const entries = names.map(world => activeEntry(world));
    f.metadata.timedWorldInfo = { sticky: Object.fromEntries(names.map((world, i) => [`${world}.1`, { end: i + 1 }])) };
    await f.activate(entries);
    assert.deepEqual(f.triggered().map(entry => entry.world), names);
    assert.deepEqual(f.triggered().map(entry => entry.sticky), names.map((_, i) => i + 1));
    assert.deepEqual(elementsWithClass(f.panel, 'stwii--world-name').map(element => element.textContent), names);
    assert.deepEqual(elementsWithClass(f.panel, 'stwii--sticky').map(element => element.textContent), names.map((_, i) => `📌 ${i + 1}`));
});

test('remaining sticky duration counts only non-system messages and is an integer', async () => {
    const f = fixture();
    f.context.chat.push({ mes: 'User message' }, { is_system: true, mes: 'System message' }, { is_system: false, mes: 'Assistant message' });
    f.metadata.timedWorldInfo = { sticky: { 'Working book.1': { start: 0, end: 8.75 } } };
    await f.activate([activeEntry()]);
    assert.equal(f.triggered()[0].sticky, 6);
    assert.ok(f.panel.textContent.includes('📌 6'));
});

test('missing, malformed, and expired sticky metadata leave entries visible without an indicator', async () => {
    const cases = [
        undefined, null, {}, { sticky: null }, { sticky: {} },
        ...[null, false, 'invalid', {}, { end: null }, { end: '8' }, { end: NaN }, { end: Infinity }, { end: -Infinity }, { end: 0 }, { end: 1 }, { end: -4 }]
            .map(effect => ({ sticky: { 'Working book.1': effect } })),
    ];
    for (const metadata of cases) {
        const f = fixture();
        f.context.chat.push({ mes: 'First' }, { mes: 'Second' });
        f.metadata.timedWorldInfo = metadata;
        await f.activate([activeEntry()]);
        assert.equal(f.triggered()[0].sticky, 0);
        assert.ok(f.panel.textContent.includes('Working book'));
        assert.ok(f.panel.textContent.includes('Entry 1'));
        assert.equal(elementsWithClass(f.panel, 'stwii--sticky')[0].textContent, '');
        assert.ok(!f.panel.textContent.includes('NaN'));
    }
});

test('activation and rendering preserve frozen host entries and timed-effect metadata', async () => {
    const f = fixture();
    f.metadata.noteDepth = 2;
    const entry = Object.freeze(activeEntry('Frozen book', 1, { key: Object.freeze(['trigger']), position: 2 }));
    const original = JSON.stringify(entry);
    f.metadata.timedWorldInfo = Object.freeze({ sticky: Object.freeze({ 'Frozen book.1': Object.freeze({ end: 3 }) }) });
    f.context.extension_prompts[f.context.NOTE_MODULE_NAME] = { value: 'Prepared note', position: 1, depth: 2, role: 0 };
    start(f);
    complete(f, [entry]);
    await f.activate(Object.freeze([entry]));
    assert.equal(JSON.stringify(entry), original);
    assert.equal(f.metadata.timedWorldInfo.sticky['Frozen book.1'].end, 3);
    const [displayEntry] = f.triggered();
    assert.equal(displayEntry.type, 'wi');
    assert.equal(displayEntry.sticky, 3);
    assert.equal(displayEntry.depth, 2.1);
    assert.equal(entry.sticky, 5);
    assert.equal(entry.depth, 7);
    assert.ok(!Object.hasOwn(entry, 'type'));
});

test('activation completes synchronously without a timed-effect command and clears on chat change', async () => {
    const f = fixture();
    assert.ok(!Object.hasOwn(f.commands, 'wi-get-timed-effect'));
    const result = f.activate([activeEntry()]);
    await result;
    assert.equal(result, undefined);
    assert.equal(f.triggered().length, 1);
    f.eventSource.emit('chat');
    await Promise.resolve();
    assert.deepEqual(f.triggered(), []);
    assertEmptyPanel(f);
});

test('disabled and empty activation lists clear the previous entries and retain the empty placeholder', async () => {
    const f = fixture();
    await f.activate([activeEntry(), activeEntry('Disabled book', 2, { disable: true })]);
    assert.deepEqual(f.triggered().map(entry => entry.world), ['Working book']);
    assert.ok(!f.panel.textContent.includes('Disabled book'));
    for (const entries of [[activeEntry('Disabled book', 2, { disable: true })], []]) {
        await f.activate(entries);
        assert.deepEqual(f.triggered(), []);
        assertEmptyPanel(f);
    }
});

test('token counts render asynchronously from joined entry content with no padding argument', async () => {
    const f = fixture(true, 'alice', {}, async text => ({ 'first\nsecond': 11, other: 7 }[text]));
    f.context.chat.push({ mes: 'Chat text must not count' });
    f.metadata.notePrompt = 'Author note must not count';
    const a = activeEntry("Scholar's: [book] 📚", 1, { content: 'first', comment: 'Title must not count' });
    const b = activeEntry(a.world, 2, { content: 'second', key: ['Keyword must not count'] });
    const c = activeEntry('  Other\nbook  ', 1, { content: 'other' });
    assert.equal(f.activate([a, b, c]), undefined, 'activation stays synchronous');
    assert.equal(totalText(f), 'Loaded lore: Counting…');
    assert.ok(f.panel.textContent.includes('Title must not count'), 'entries render before tokenization completes');
    assert.equal(f.tokenCalls.length, 0, 'tokenization begins after the synchronous activation handler');
    await settleTokens();
    assert.deepEqual(f.tokenCalls, [['first\nsecond'], ['other']]);
    assert.equal(totalText(f), 'Loaded lore: ≈18 tokens');
    assert.deepEqual([...bookTokenLabels(f)], [[a.world, '≈11 tokens'], [c.world, '≈7 tokens']]);
});

test('token counts preserve exact lorebook identities even when names differ only by whitespace or case', async () => {
    const f = fixture();
    const names = ['Book', ' Book ', 'book', '星\nCafe\u0301', '__proto__', ''];
    f.activate(names.map((world, i) => activeEntry(world, 1, { content: 'x'.repeat(i + 1) })));
    await settleTokens();
    assert.deepEqual([...bookTokenLabels(f)], names.map((world, i) => [world, `≈${i + 1} tokens`]));
    assert.equal(totalText(f), 'Loaded lore: ≈21 tokens');
});

test('visible token totals follow admin and hidden-lorebook rules in both panel layouts', async () => {
    const entries = ['Public', '9Z hidden', '9Z Universal Commands', 'Z-alice-notes', 'Z-bob-notes']
        .map(world => activeEntry(world, 1, { content: world }));
    entries.push(activeEntry('Disabled', 2, { content: 'disabled', disable: true }));
    for (const admin of [false, true]) {
        for (const group of [false, true]) {
            const f = fixture(admin, 'alice', { worldInfoInfo: { group, mes: false } }, async () => 2);
            f.activate(entries);
            await settleTokens();
            const expected = admin ? entries.slice(0, 5) : [entries[0], entries[2], entries[3]];
            assert.deepEqual(f.tokenCalls.map(args => args[0]), expected.map(entry => entry.content));
            assert.deepEqual([...bookTokenLabels(f).keys()], expected.map(entry => entry.world));
            assert.equal(totalText(f), `Loaded lore: ≈${expected.length * 2} tokens`);
            assert.equal(elementsWithClass(f.panel, 'stwii--token-breakdown').length, group ? 0 : 1);
        }
    }
});

test('panel, badge, and wi-triggered expose only visible entries to non-admin users', async () => {
    const entries = [
        activeEntry('Public', 1, { content: 'Public content' }),
        activeEntry('9Z private', 2, { content: '9Z content', comment: '9Z comment' }),
        activeEntry('Z-bob-private', 3, { content: 'Bob content', comment: 'Bob comment' }),
        activeEntry('Z-alice-own', 4, { content: 'Alice content' }),
    ];
    for (const group of [false, true]) {
        const f = fixture(false, 'alice', { worldInfoInfo: { group } });
        f.activate(entries);
        await settleTokens();
        assert.deepEqual(f.triggered().map(entry => entry.world), ['Public', 'Z-alice-own']);
        assert.equal(f.context.window.STWII.trigger.getAttribute('data-stwii--badge-count'), '2');
        assert.match(f.panel.textContent, /\(hidden entries\)/);
        assert.doesNotMatch(f.panel.textContent, /9Z private|Z-bob-private|9Z comment|Bob comment/);
        assert.ok(elementsWithClass(f.panel, 'stwii--entry').every(element => !/9Z private|Z-bob-private|9Z content|Bob content/.test(element.title ?? '')));
        assert.deepEqual(f.tokenCalls.map(args => args[0]), ['Public content', 'Alice content']);
        assert.equal(elementsWithClass(f.panel, 'stwii--world-name').some(element => /9Z private|Z-bob-private/.test(element.textContent)), false);
    }
    const admin = fixture(true, 'alice');
    admin.activate(entries);
    assert.equal(admin.triggered().length, 4);
    assert.equal(admin.context.window.STWII.trigger.getAttribute('data-stwii--badge-count'), '4');
    assert.match(admin.panel.textContent, /9Z private|Z-bob-private/);
});

test('only hidden activations leave one generic placeholder and no private count or token request', async () => {
    for (const group of [false, true]) {
        const f = fixture(false, 'alice', { worldInfoInfo: { group } });
        f.activate([activeEntry('9Z private', 1, { content: 'secret' }), activeEntry('Z-bob-private', 2, { content: 'other secret' })]);
        await settleTokens();
        assert.deepEqual(f.triggered(), []);
        assert.equal(f.context.window.STWII.trigger.getAttribute('data-stwii--badge-count'), '0');
        assert.equal(totalText(f), 'Loaded lore: 0 tokens');
        assert.deepEqual(f.tokenCalls, []);
        assert.equal(elementsWithClass(f.panel, 'stwii--entry').length, 1);
        assert.match(f.panel.textContent, /\(hidden entries\)/);
        assert.doesNotMatch(f.panel.textContent, /9Z private|Z-bob-private|secret/);
    }
});

test('empty content and empty activations show zero without calling the tokenizer', async () => {
    const f = fixture();
    f.activate([activeEntry('Empty', 1, { content: '' }), activeEntry('Empty', 2, { content: undefined })]);
    await settleTokens();
    assert.deepEqual(f.tokenCalls, []);
    assert.equal(totalText(f), 'Loaded lore: 0 tokens');
    assert.equal(bookTokenLabels(f).get('Empty'), '0 tokens');
    f.activate([]);
    await settleTokens();
    assertEmptyPanel(f);
    assert.deepEqual(f.tokenCalls, []);
});

test('tokenizer failures leave entries usable and successful book counts visible', async () => {
    for (const failure of [new Error('Tokenizer unavailable'), NaN, Infinity, -1]) {
        const f = fixture(true, 'alice', {}, async text => {
            if (text === 'good') return 4;
            if (failure instanceof Error) throw failure;
            return failure;
        });
        f.activate([activeEntry('Good book', 1, { content: 'good' }), activeEntry('Failed book', 1, { content: 'bad' })]);
        await settleTokens();
        assert.equal(totalText(f), 'Loaded lore: Unavailable');
        assert.deepEqual([...bookTokenLabels(f)], [['Good book', '≈4 tokens'], ['Failed book', 'Unavailable']]);
        assert.equal(f.triggered().length, 2);
        assert.ok(f.panel.textContent.includes('Entry 1'));
    }
});

test('settings redraws retain pending and settled counts with a per-book breakdown when ungrouped', async () => {
    let resolve;
    const f = fixture(true, 'alice', { worldInfoInfo: { mes: false } }, () => new Promise(done => { resolve = done; }));
    f.activate([activeEntry()]);
    await settleTokens();
    f.setSetting('group', false);
    assert.equal(totalText(f), 'Loaded lore: Counting…');
    assert.equal(bookTokenLabels(f).get('Working book'), 'Counting…');
    resolve(1234);
    await settleTokens();
    assert.equal(totalText(f), 'Loaded lore: ≈1,234 tokens');
    f.setSetting('order', false);
    await settleTokens();
    assert.equal(f.tokenCalls.length, 1);
    assert.equal(totalText(f), 'Loaded lore: ≈1,234 tokens');
    assert.equal(bookTokenLabels(f).get('Working book'), '≈1,234 tokens');
    const [breakdown] = elementsWithClass(f.panel, 'stwii--token-breakdown');
    assert.ok(breakdown.textContent.includes('Working book'));
    assert.ok(breakdown.textContent.includes('≈1,234 tokens'));
});

test('a late count from an older activation cannot replace the newest panel count', async () => {
    const pending = new Map();
    const f = fixture(true, 'alice', {}, text => new Promise(resolve => pending.set(text, resolve)));
    f.activate([activeEntry('Old', 1, { content: 'old' })]);
    await settleTokens();
    f.activate([activeEntry('New', 1, { content: 'new' })]);
    await settleTokens();
    pending.get('new')(9);
    await settleTokens();
    assert.equal(totalText(f), 'Loaded lore: ≈9 tokens');
    pending.get('old')(99);
    await settleTokens();
    assert.equal(totalText(f), 'Loaded lore: ≈9 tokens');
    assert.deepEqual([...bookTokenLabels(f)], [['New', '≈9 tokens']]);
    assert.deepEqual(f.triggered().map(entry => entry.world), ['New']);
});

test('chat changes, zero-entry scans, and teardown invalidate pending token counts', async () => {
    const clearActions = [
        f => f.eventSource.emit('chat'),
        f => f.log('[WI] Adding 0 entries to prompt'),
        f => f.context.window.STWII.destroy(),
    ];
    for (const clear of clearActions) {
        let resolve;
        const f = fixture(true, 'alice', {}, () => new Promise(done => { resolve = done; }));
        f.activate([activeEntry()]);
        await settleTokens();
        clear(f);
        const afterClear = f.panel.textContent;
        assertEmptyPanel(f);
        resolve(100);
        await settleTokens();
        assert.equal(f.panel.textContent, afterClear);
        assert.deepEqual(f.triggered(), []);
    }
});

test('token counting preserves frozen host data and the existing wi-triggered schema', async () => {
    const f = fixture();
    f.metadata.noteDepth = 2;
    const entry = Object.freeze(activeEntry('Frozen', 1, { key: Object.freeze(['key']), content: 'payload' }));
    const original = JSON.stringify(entry);
    const metadataKeys = Object.keys(f.metadata);
    f.activate(Object.freeze([entry]));
    const beforeCount = f.triggered();
    await settleTokens();
    assert.equal(JSON.stringify(entry), original);
    assert.deepEqual(f.triggered(), beforeCount);
    assert.deepEqual(Object.keys(f.metadata), metadataKeys);
    assert.ok(!Object.keys(f.triggered()[0]).some(key => /token/i.test(key)));
    assert.equal(totalText(f), 'Loaded lore: ≈7 tokens');
});

test('a saved desktop trigger position is visible on the first phone load and after rotation', () => {
    const settings = { worldInfoInfo: { triggerPos: { left: 1100, top: 900 } } };
    const f = fixture(true, 'alice', settings);
    const trigger = f.context.window.STWII.trigger;
    assert.equal(trigger.style.left, '350px');
    assert.equal(trigger.style.top, '812px');
    assert.deepEqual(settings.worldInfoInfo.triggerPos, { left: 350, top: 812 });
    assert.equal(f.saves, 1);
    f.resize(844, 390);
    assert.equal(trigger.style.left, '350px');
    assert.equal(trigger.style.top, '358px');
    assert.equal(f.saves, 2);
    f.resize(844, 390);
    assert.equal(f.saves, 2, 'an unchanged position does not save repeatedly');
});

test('default, valid, and negative saved trigger positions are handled independently', () => {
    const defaults = fixture();
    assert.equal(defaults.context.window.STWII.trigger.style.position, 'fixed');
    assertPosition(defaults.context.window.STWII.trigger, 8, 804);
    assert.equal(defaults.context.extension_settings.worldInfoInfo?.triggerPos, undefined);
    assert.equal(defaults.saves, 0);
    const valid = fixture(true, 'alice', { worldInfoInfo: { triggerPos: { left: 12, top: 30 } } });
    assert.equal(valid.context.window.STWII.trigger.style.left, '12px');
    assert.equal(valid.context.window.STWII.trigger.style.top, '30px');
    assert.equal(valid.saves, 0);
    const negative = fixture(true, 'alice', { worldInfoInfo: { triggerPos: { left: -15, top: -20 } } });
    assert.equal(negative.context.window.STWII.trigger.style.left, '0px');
    assert.equal(negative.context.window.STWII.trigger.style.top, '0px');
});

function mobileFixture(view = {}, settings = {}) {
    return fixture(true, 'alice', settings, undefined, view);
}

function assertPosition(element, left, top) {
    const rect = element.getBoundingClientRect();
    assert.equal(rect.left, left);
    assert.equal(rect.top, top);
}

function assertInside(element, bounds, margin = 0) {
    const rect = element.getBoundingClientRect();
    assert.ok(rect.left >= bounds.left + margin, `left ${rect.left} must fit within ${bounds.left + margin}`);
    assert.ok(rect.top >= bounds.top + margin, `top ${rect.top} must fit within ${bounds.top + margin}`);
    assert.ok(rect.right <= bounds.left + bounds.width - margin, `right ${rect.right} must fit visible width`);
    assert.ok(rect.bottom <= bounds.top + bounds.height - margin, `bottom ${rect.bottom} must fit visible height`);
}

test('all reset entry points remove a saved position and immediately restore the visible default', () => {
    const resetActions = [
        f => f.context.window.STWII.configPanel.children[4].click(),
        f => f.commands['wi-position-reset'].callback(),
        f => f.context.window.STWII.resetWiTriggerPosition(),
    ];
    for (const reset of resetActions) {
        const settings = { worldInfoInfo: { drag: true, triggerPos: { left: 120, top: 300 } } };
        const f = mobileFixture({}, settings);
        const trigger = f.context.window.STWII.trigger;
        assertPosition(trigger, 120, 300);
        reset(f);
        assert.ok(!Object.hasOwn(settings.worldInfoInfo, 'triggerPos'));
        assert.equal(settings.worldInfoInfo.drag, true);
        assertPosition(trigger, 8, 804);
        assert.equal(f.saves, 1, 'reset persists its deletion exactly once');
        assert.ok(f.pendingFrames > 0, 'reset schedules a follow-up layout check');
        f.flushFrames();
        assertPosition(trigger, 8, 804);
        assert.equal(f.saves, 1, 'follow-up placement does not create or persist a custom position');
    }
});

test('reset after an actual drag returns the icon to the mobile bottom-left corner', () => {
    const settings = { worldInfoInfo: { drag: true } };
    const f = mobileFixture({}, settings);
    const trigger = f.context.window.STWII.trigger;
    trigger.dispatch('pointerdown', { button: 0, pointerType: 'touch', pointerId: 1, clientX: 20, clientY: 816 });
    f.context.window.dispatch('pointermove', { pointerId: 1, clientX: 120, clientY: 616 });
    f.context.window.dispatch('pointerup', { pointerId: 1 });
    assertPosition(trigger, 108, 604);
    assert.deepEqual({ ...settings.worldInfoInfo.triggerPos }, { left: 108, top: 604 });
    assert.equal(f.saves, 1);
    f.context.window.STWII.configPanel.children[4].click();
    assertPosition(trigger, 8, 804);
    assert.ok(!Object.hasOwn(settings.worldInfoInfo, 'triggerPos'));
    assert.equal(f.saves, 2);
    f.flushFrames();
    assertPosition(trigger, 8, 804);
    assert.equal(f.saves, 2);
});

test('the default icon follows window and visual viewport changes without saving a custom position', () => {
    const f = mobileFixture();
    const trigger = f.context.window.STWII.trigger;
    f.resize(844, 390);
    assertPosition(trigger, 8, 350);
    f.flushFrames();
    assertPosition(trigger, 8, 350);
    assert.equal(f.saves, 0);
    assert.equal(f.context.extension_settings.worldInfoInfo?.triggerPos, undefined);

    const v = mobileFixture({ visualViewport: { offsetLeft: 12, offsetTop: 70, width: 320, height: 480 } });
    const visualTrigger = v.context.window.STWII.trigger;
    assertPosition(visualTrigger, 20, 510);
    v.viewport({ offsetLeft: 24, offsetTop: 120, width: 280, height: 300 });
    assertPosition(visualTrigger, 32, 380);
    v.viewport({ offsetTop: 200 }, 'scroll');
    assertPosition(visualTrigger, 32, 460);
    v.flushFrames();
    assertPosition(visualTrigger, 32, 460);
    assert.equal(v.saves, 0);
    assert.equal(v.context.extension_settings.worldInfoInfo?.triggerPos, undefined);
});

test('safe-area insets apply to the default and malformed visual viewports fall back to window dimensions', () => {
    const safe = mobileFixture({ safeLeft: 11, safeBottom: 23, visualViewport: { offsetLeft: 50, offsetTop: 70, width: 320, height: 480 } });
    assertPosition(safe.context.window.STWII.trigger, 69, 487);
    assert.equal(safe.saves, 0);
    for (const visualViewport of [
        { offsetLeft: 10, offsetTop: 20, width: 0, height: 300 },
        { offsetLeft: 10, offsetTop: 20, width: 300, height: -1 },
        { offsetLeft: 10, offsetTop: 20, width: NaN, height: 400 },
    ]) {
        const f = mobileFixture({ visualViewport });
        assertPosition(f.context.window.STWII.trigger, 8, 804);
        assert.equal(f.saves, 0);
    }
});

test('saved coordinates clamp to the visible viewport and persist only when clamping changes them', () => {
    const settings = { worldInfoInfo: { triggerPos: { left: 1000, top: 1000 } } };
    const f = mobileFixture({ visualViewport: { offsetLeft: 50, offsetTop: 100, width: 280, height: 420 } }, settings);
    const trigger = f.context.window.STWII.trigger;
    assertPosition(trigger, 290, 488);
    assert.deepEqual(settings.worldInfoInfo.triggerPos, { left: 290, top: 488 });
    assert.equal(f.saves, 1);
    f.viewport({ offsetLeft: 80, offsetTop: 160 }, 'scroll');
    assertPosition(trigger, 290, 488);
    assert.equal(f.saves, 1);
    f.viewport({ width: 120, height: 180 });
    assertPosition(trigger, 160, 308);
    assert.deepEqual(settings.worldInfoInfo.triggerPos, { left: 160, top: 308 });
    assert.equal(f.saves, 2);
    f.flushFrames();
    assert.equal(f.saves, 2);
});

test('fixed placement compensates for containing-block offsets for defaults, saved positions, and reset', () => {
    const view = { fixedOffset: { left: 73, top: -120 } };
    const defaults = mobileFixture(view);
    assertPosition(defaults.context.window.STWII.trigger, 8, 804);
    const settings = { worldInfoInfo: { triggerPos: { left: 30, top: 60 } } };
    const saved = mobileFixture(view, settings);
    assertPosition(saved.context.window.STWII.trigger, 30, 60);
    assert.deepEqual(settings.worldInfoInfo.triggerPos, { left: 30, top: 60 });
    assert.equal(saved.saves, 0);
    saved.commands['wi-position-reset'].callback();
    assertPosition(saved.context.window.STWII.trigger, 8, 804);
    saved.flushFrames();
    assertPosition(saved.context.window.STWII.trigger, 8, 804);
    assert.equal(saved.saves, 1);
});

test('oversized active panels are capped and positioned within the visible viewport while inactive panels stay put', () => {
    const bounds = { left: 20, top: 100, width: 300, height: 400 };
    const f = mobileFixture({ visualViewport: { offsetLeft: bounds.left, offsetTop: bounds.top, width: bounds.width, height: bounds.height } });
    const panel = f.panel;
    panel.offsetWidth = 1000;
    panel.offsetHeight = 1000;
    panel.style.left = '999px';
    panel.style.top = '999px';
    panel.classList.add('stwii--isActive');
    const config = f.context.window.STWII.configPanel;
    config.style.left = '777px';
    config.style.top = '777px';
    f.viewport({});
    f.flushFrames();
    assert.equal(panel.style.getPropertyValue('--stwii-visible-width'), '292px');
    assert.equal(panel.style.getPropertyValue('--stwii-visible-height'), '392px');
    assertInside(panel, bounds, 4);
    assert.equal(config.style.left, '777px');
    assert.equal(config.style.top, '777px');
    config.offsetWidth = 1000;
    config.offsetHeight = 1000;
    config.classList.add('stwii--isActive');
    f.viewport({}, 'scroll');
    f.flushFrames();
    assertInside(config, bounds, 4);
});

test('panel fallback handles unavailable, offscreen, and broken anchor positioning with containing-block offsets', () => {
    for (const anchors of [false, true]) {
        for (const anchorRect of [{ left: 600, top: 600 }, { left: 0, top: 0 }]) {
            const f = mobileFixture({ anchors, fixedOffset: { left: 45, top: -90 } });
            const panel = f.panel;
            panel.offsetWidth = 180;
            panel.offsetHeight = 220;
            panel.anchorRect = anchorRect;
            panel.classList.add('stwii--isActive');
            f.resize(390, 844);
            f.flushFrames();
            assertInside(panel, { left: 0, top: 0, width: 390, height: 844 }, 4);
            assert.equal(panel.style.position, 'fixed');
            if (anchors) assert.equal(panel.style.getPropertyValue('position-anchor'), 'none');
        }
    }
});

test('destroy removes viewport listeners and cancels deferred position reconciliation', () => {
    const f = mobileFixture({ visualViewport: { offsetLeft: 0, offsetTop: 0, width: 390, height: 844 } });
    const win = f.context.window;
    assert.equal(win.listenerCount('resize'), 1);
    assert.equal(win.visualViewport.listenerCount('resize'), 1);
    assert.equal(win.visualViewport.listenerCount('scroll'), 1);
    f.resize(844, 390);
    assert.ok(f.pendingFrames > 0);
    win.STWII.destroy();
    assert.equal(win.listenerCount('resize'), 0);
    assert.equal(win.visualViewport.listenerCount('resize'), 0);
    assert.equal(win.visualViewport.listenerCount('scroll'), 0);
    assert.equal(f.pendingFrames, 0);
    const before = win.STWII.trigger.getBoundingClientRect();
    f.resize(120, 120);
    f.viewport({ width: 100, height: 100 });
    f.flushFrames();
    assert.deepEqual(win.STWII.trigger.getBoundingClientRect(), before);
});

function start(f, dry = false) {
    f.log(`[WI] --- START WI SCAN (on 2 messages, trigger = normal)${dry ? ' (DRY RUN)' : ''} ---`);
}
function processing(f, entry, keyword) {
    f.log(`[WI] Entry ${entry.uid}`, `from '${entry.world}' processing`, entry);
    f.log(`[WI] Entry ${entry.uid}`, 'activated by primary key match', keyword);
}
function commit(f, entry) {
    f.log(`[WI] Entry ${entry.uid} activation successful, adding to prompt`, entry);
}
function complete(f, entries, dry = false) {
    f.log('[WI] --- LOOP #1 RESULT ---');
    f.log(`[WI] Successfully activated ${entries.length} new entries to prompt. ${entries.length} total entries activated.`, entries);
    f.log('[WI] --- BUILDING PROMPT ---');
    f.log(`[WI] ${dry ? 'Hypothetically adding' : 'Adding'} ${entries.length} entries to prompt`);
    f.log(`[WI] --- DONE${dry ? ' (DRY RUN)' : ''} ---`);
}

test('actual capture and report separate duplicate UIDs with unusual names', async () => {
    const f = fixture();
    const a = { world: "Scholar's: notes 📚", uid: 1 };
    const b = { world: '  Other\nbook [II]  ', uid: 1 };
    start(f);
    f.log('[WI] --- LOOP #1 START ---');
    processing(f, a, 'apple');
    processing(f, b, 'banana');
    commit(f, b);
    commit(f, a);
    complete(f, [a, b]);
    assert.equal(f.metadata.stwiiActivationEvents[0].primary, 'banana');
    assert.equal(f.metadata.stwiiActivationEvents[1].primary, 'apple');
    assert.equal(f.metadata.stwiiLastLoopEntryIds[0][0], parser.entryKey(b.world, b.uid));
    const report = await f.report();
    assert.ok(report.includes(a.world));
    assert.ok(report.includes(b.world));
    assert.ok(report.includes('(apple)'));
    assert.ok(report.includes('(banana)'));
    assert.ok(report.includes('Loop 1: 2 entries'));
    assert.ok(f.consoleCalls.length > 0, 'original console calls are forwarded');
});

test('new captures persist only public structured events, safe counts, and no diagnostic text', async () => {
    for (const admin of [false, true]) {
        const f = fixture(admin, 'alice');
        const entries = [
            { world: 'Public book', uid: 1, key: ['public key'] },
            { world: '9Z private', uid: 2, key: ['private key'] },
            { world: 'Z-alice-own', uid: 3, key: ['own key'] },
        ];
        start(f);
        f.log('[WI] --- LOOP #1 START ---');
        for (const entry of entries) {
            processing(f, entry, `${entry.world} keyword`);
            commit(f, entry);
        }
        complete(f, entries);
        assert.deepEqual(Array.from(f.metadata.stwiiActivationEvents, event => event.world), ['Public book']);
        assert.deepEqual(Array.from(f.metadata.stwiiBuilds[0].added, event => event.world), ['Public book']);
        assert.equal(f.metadata.stwiiBuilds[0].logs, undefined);
        assert.equal(f.metadata.stwiiLastAddedCount, 1);
        assert.equal(JSON.stringify(f.metadata.stwiiLastLoopCounts), '[1]');
        assert.equal(JSON.stringify(f.metadata.stwiiLastLoopEntryIds), JSON.stringify([[parser.entryKey('Public book', 1)]]));
        assert.doesNotMatch(JSON.stringify(f.metadata), /9Z private|Z-alice-own|private key|own key/);
        assert.ok(!Object.hasOwn(f.metadata.stwiiActivationEvents[0], 'keys'));
        assert.match(await f.report(), /Public book/);
    }
});

test('a large scan keeps the latest bounded build events and matching visible loop count', () => {
    const f = fixture();
    const entries = Array.from({ length: REPORT_LIMITS.buildEvents + 25 }, (_, i) => ({ world: 'Public book', uid: i + 1 }));
    start(f);
    f.log('[WI] --- LOOP #1 START ---');
    for (const entry of entries) {
        processing(f, entry, 'keyword');
        commit(f, entry);
    }
    complete(f, entries);
    const latest = f.metadata.stwiiBuilds[0].added;
    assert.equal(latest.length, REPORT_LIMITS.buildEvents);
    assert.equal(latest[0].uid, 26);
    assert.equal(f.metadata.stwiiLastAddedCount, REPORT_LIMITS.buildEvents);
    assert.equal(f.metadata.stwiiLastLoopCounts[0], REPORT_LIMITS.buildEvents);
    assert.equal(f.metadata.stwiiLastLoopEntryIds[0].length, REPORT_LIMITS.buildEvents);
    assert.ok(Buffer.byteLength(JSON.stringify(f.metadata)) <= REPORT_LIMITS.reportBytes);
});

test('dry runs preserve the latest actual report and scan details', async () => {
    const f = fixture();
    const entry = { world: 'Saved book', uid: 1 };
    start(f);
    f.log('[WI] --- LOOP #1 START ---');
    processing(f, entry, 'saved');
    commit(f, entry);
    complete(f, [entry]);
    const report = await f.report();
    start(f, true);
    f.log('[WI] --- LOOP #1 START ---');
    processing(f, entry, 'dry keyword');
    commit(f, entry);
    complete(f, [entry], true);
    assert.equal(f.metadata.stwiiBuilds.length, 1);
    assert.equal(f.metadata.stwiiActivationEvents.length, 1);
    assert.equal(await f.report(), report);
});

test('zero-activation loops retain their place in per-loop IDs', async () => {
    const f = fixture();
    const entry = { world: 'Second loop', uid: 2 };
    start(f);
    f.log('[WI] --- LOOP #1 START ---');
    f.log('[WI] --- LOOP #1 RESULT ---');
    f.log('[WI] No new entries activated.');
    f.log('[WI] --- LOOP #2 START ---');
    processing(f, entry, 'second');
    commit(f, entry);
    f.log('[WI] --- LOOP #2 RESULT ---');
    f.log('[WI] Successfully activated 1 new entries to prompt.', [entry]);
    f.log('[WI] --- BUILDING PROMPT ---');
    f.log('[WI] Adding 1 entries to prompt');
    f.log('[WI] --- DONE ---');
    assert.equal(JSON.stringify(f.metadata.stwiiLastLoopCounts), '[0,1]');
    assert.equal(JSON.stringify(f.metadata.stwiiLastLoopEntryIds[0]), '[]');
    assert.ok((await f.report()).includes('Loop 2: 1 entries'));
});

test('chat changes clear in-progress attribution before later commits', () => {
    const f = fixture();
    const entry = { world: 'Shared book', uid: 1 };
    start(f);
    processing(f, entry, 'old chat keyword');
    f.eventSource.emit('chat');
    commit(f, entry);
    assert.equal(f.metadata.stwiiActivationEvents.at(-1).primary, null);
    assert.equal(f.context.window.STWII.currentRunId, null);
});

test('historical report IDs, fallback keywords, and hidden-book rules remain compatible', async () => {
    const f = fixture(false, 'alice');
    const events = [
        { world: "Reader's: book", uid: 1 },
        { world: '9Z hidden', uid: 2, primary: 'secret' },
        { world: '9Z Universal Commands', uid: 3, primary: 'universal' },
        { world: 'Z-alice-notes', uid: 4, primary: 'mine' },
        { world: 'Z-bob-notes', uid: 5, primary: 'theirs' },
    ];
    f.metadata.stwiiBuilds = [{ added: events, logs: [
        '[WI] --- LOOP #1 START ---',
        "[WI] Entry 1 from 'Reader's: book' processing",
        '[WI] Entry 1 activated by primary key match restored',
        '[WI] --- LOOP #1 RESULT ---',
    ] }];
    f.metadata.stwiiLastLoopCounts = [events.length];
    f.metadata.stwiiLastLoopEntryIds = [events.map(entry => `${entry.world}:${entry.uid}`)];
    const report = await f.report();
    assert.ok(report.includes("Reader's: book"));
    assert.ok(report.includes('(restored)'));
    assert.ok(report.includes('9Z Universal Commands'));
    assert.ok(report.includes('Z-alice-notes'));
    assert.ok(report.includes('Loop 1: 3 entries'));
    assert.ok(!report.includes('9Z hidden'));
    assert.ok(!report.includes('Z-bob-notes'));
    assert.ok(!report.includes('secret'));
});

test('scan marker text in a lorebook name never starts a different build', () => {
    const f = fixture();
    const entry = { world: 'A [WI] --- START WI SCAN --- title', uid: 1 };
    start(f);
    const runId = f.context.window.STWII.currentRunId;
    processing(f, entry, 'keyword');
    commit(f, entry);
    complete(f, [entry]);
    assert.equal(f.metadata.stwiiBuilds[0].runId, runId);
    assert.equal(f.metadata.stwiiBuilds[0].added[0].primary, 'keyword');
});

test('a delayed empty badge update cannot replace a newer chat activation', async () => {
    const pending = [];
    const f = fixture(true, 'alice', {}, undefined, {
        delay: milliseconds => new Promise(resolve => pending.push({ milliseconds, resolve })),
    });
    const trigger = f.context.window.STWII.trigger;
    f.activate([activeEntry('Old chat')]);
    f.switchChat({}, 'chat-b');
    f.activate([activeEntry('New chat')]);
    for (const wait of [...pending].sort((a, b) => a.milliseconds - b.milliseconds)) {
        wait.resolve();
        await Promise.resolve();
    }
    await settleTokens();
    assert.equal(trigger.getAttribute('data-stwii--badge-count'), '1');
    assert.deepEqual(f.triggered().map(entry => entry.world), ['New chat']);
    assert.ok(![...trigger.classes].some(name => name.startsWith('stwii--badge-')));
});

test('silent same-generation and legacy chat switches reset drafts, active entries, and pending tokens', async () => {
    for (const generation of [undefined, 'current-generation']) {
        for (const gateway of ['triggered', 'report', 'capture', 'activation']) {
            let resolveOld;
            const stamp = generation ? { stwiiDataGeneration: generation } : {};
            const settings = generation ? { worldInfoInfo: { cleanupGeneration: generation } } : {};
            const f = fixture(true, 'alice', settings, text => text === 'old content'
                ? new Promise(resolve => { resolveOld = resolve; }) : Promise.resolve(2), { metadata: { ...stamp } });
            const old = activeEntry('Same book', 1, { content: 'old content' });
            f.activate([old]);
            processing(f, old, 'keyword from chat A');
            await settleTokens();
            const metadataB = { ...reportMetadata('Saved B history'), ...stamp };
            f.switchChat(metadataB, 'chat-b', false);
            if (gateway === 'triggered') assert.deepEqual(f.triggered(), []);
            if (gateway === 'report') assert.ok((await f.report()).includes('Saved B history'));
            if (gateway === 'capture') {
                commit(f, activeEntry('Same book'));
                assert.equal(metadataB.stwiiActivationEvents.at(-1).primary, null);
            }
            if (gateway === 'activation') f.activate([activeEntry('New B entry', 2, { content: 'new content' })]);
            resolveOld(99);
            await settleTokens();
            assert.equal(metadataB.stwiiBuilds[0].added[0].world, 'Saved B history');
            if (gateway === 'activation') {
                assert.equal(totalText(f), 'Loaded lore: ≈2 tokens');
                assert.deepEqual(f.triggered().map(entry => entry.world), ['New B entry']);
            } else {
                assertEmptyPanel(f);
                assert.deepEqual(f.triggered(), []);
            }
        }
    }
});

test('message-history toggles use the activation snapshot even when initially grouped or disabled', () => {
    for (const initialSettings of [{}, { group: false, mes: false }]) {
        const f = fixture(true, 'alice', { worldInfoInfo: initialSettings });
        f.context.chat.push({ mes: 'Original first sentence.' }, { mes: 'Original last sentence.' });
        f.activate([activeEntry()]);
        f.context.chat[0].mes = 'Edited after activation.';
        f.context.chat.push({ mes: 'Added after activation.' });
        f.setSetting('group', false);
        f.setSetting('mes', true);
        const excerpts = elementsWithClass(f.panel, 'stwii--messages').map(element => element.textContent).join(' ');
        assert.ok(excerpts.includes('Original first sentence.'));
        assert.ok(excerpts.includes('Original last sentence.'));
        assert.ok(!excerpts.includes('Edited after activation.'));
        assert.ok(!excerpts.includes('Added after activation.'));
    }
});

test('swipe snapshots omit the old response once and survive repeated layout toggles', () => {
    const f = fixture();
    f.context.chat.push({ mes: 'User question.' }, { mes: 'Previous response to replace.' });
    f.eventSource.emit('generation', 'swipe');
    f.activate([activeEntry()]);
    f.context.chat.push({ mes: 'New response after activation.' });
    for (let i = 0; i < 3; i++) {
        f.setSetting('group', false);
        f.setSetting('mes', true);
        const excerpts = elementsWithClass(f.panel, 'stwii--messages').map(element => element.textContent).join(' ');
        assert.ok(excerpts.includes('User question.'));
        assert.ok(!excerpts.includes('Previous response to replace.'));
        assert.ok(!excerpts.includes('New response after activation.'));
        f.setSetting('mes', false);
        f.setSetting('group', true);
    }
});

test('prepared Author Note survives WI completion and redraws without being replaced by live settings or WI text', () => {
    const f = fixture(true, 'alice', { worldInfoInfo: { group: false } });
    const note = { value: 'Prepared substituted note.', position: 1, depth: 2, role: 0 };
    f.context.extension_prompts[f.context.NOTE_MODULE_NAME] = note;
    f.metadata.notePrompt = 'Raw metadata note.';
    f.metadata.noteDepth = 7;
    const entry = activeEntry('AN book', 1, { position: 2 });
    start(f);
    note.value = 'WI top. Prepared substituted note. WI bottom.';
    complete(f, [entry]);
    f.activate([entry]);
    note.value = 'Changed after activation.';
    note.depth = 9;
    f.setSetting('group', true);
    f.setSetting('group', false);
    const [row] = elementsWithClass(f.panel, 'stwii--note');
    assert.ok(row.title.includes('Prepared substituted note.'));
    assert.ok(!row.title.includes('WI top.'));
    assert.ok(!row.title.includes('Changed after activation.'));
    assert.ok(!row.title.includes('Raw metadata note.'));
    assert.equal(f.triggered()[0].depth, 2.1);
});

test('empty prepared notes still place AN anchors and non-chat notes use a separate context row', () => {
    const empty = fixture(true, 'alice', { worldInfoInfo: { group: false } });
    empty.context.extension_prompts[empty.context.NOTE_MODULE_NAME] = { value: '', position: 1, depth: 3, role: 0 };
    const anchored = [activeEntry('AN book', 1, { position: 2 }), activeEntry('AN book', 2, { position: 3 })];
    start(empty);
    complete(empty, anchored);
    empty.activate(anchored);
    assert.deepEqual(empty.triggered().map(entry => entry.depth), [3.1, 3]);
    assert.equal(elementsWithClass(empty.panel, 'stwii--note').length, 0);
    for (const [position, location] of [[0, 'after story'], [2, 'before story'], [-1, null]]) {
        const f = fixture(true, 'alice', { worldInfoInfo: { group: false } });
        f.context.extension_prompts[f.context.NOTE_MODULE_NAME] = { value: 'Prepared outside-chat note.', position, depth: 2, role: 0 };
        start(f);
        complete(f, anchored);
        f.activate(anchored);
        const rows = elementsWithClass(f.panel, 'stwii--note-context');
        assert.equal(rows.length, location ? 1 : 0);
        if (location) {
            assert.ok(rows[0].textContent.includes(`Author's Note — ${location}`));
            assert.ok(rows[0].title.includes('Prepared outside-chat note.'));
        }
    }
});

test('a prepared note cannot leak through stopped, ended, superseded, changed, or cleaned scan contexts', async () => {
    const invalidators = [
        f => f.eventSource.emit('generation-stopped'),
        f => f.eventSource.emit('generation-ended'),
        f => f.eventSource.emit('generation', 'normal'),
        f => f.switchChat({}, 'chat-b'),
        async f => { await f.context.onClean(); await f.context.onActivate(); },
    ];
    for (const invalidate of invalidators) {
        const f = fixture(true, 'alice', { worldInfoInfo: { group: false } });
        f.context.extension_prompts[f.context.NOTE_MODULE_NAME] = { value: 'Cancelled scan note.', position: 1, depth: 2, role: 0 };
        start(f);
        complete(f, [activeEntry()]);
        await invalidate(f);
        f.activate([activeEntry()]);
        f.setSetting('group', false);
        assert.equal(elementsWithClass(f.panel, 'stwii--note').length, 0);
        assert.ok(!f.panel.textContent.includes('Cancelled scan note.'));
    }
    const dry = fixture(true, 'alice', { worldInfoInfo: { group: false } });
    dry.context.extension_prompts[dry.context.NOTE_MODULE_NAME] = { value: 'Dry scan note.', position: 1, depth: 2, role: 0 };
    start(dry, true);
    complete(dry, [activeEntry()], true);
    dry.activate([activeEntry()]);
    assert.equal(elementsWithClass(dry.panel, 'stwii--note').length, 0);
});

test('entry titles use keyword fallback for empty comments and stable case-insensitive sorting', () => {
    for (const order of [false, true]) {
        const f = fixture(true, 'alice', { worldInfoInfo: { order } });
        f.activate([
            activeEntry('Titles', 1, { comment: 'Alpha' }),
            activeEntry('Titles', 2, { comment: 'ALPHA' }),
            activeEntry('Titles', 3, { comment: '', key: ['Beta'] }),
            activeEntry('Titles', 4, { comment: 'zebra' }),
        ]);
        assert.deepEqual(elementsWithClass(f.panel, 'stwii--title').map(element => element.textContent), ['Alpha', 'ALPHA', 'Beta', 'zebra']);
        f.setSetting('order', !order);
        assert.deepEqual(elementsWithClass(f.panel, 'stwii--title').map(element => element.textContent), ['Alpha', 'ALPHA', 'Beta', 'zebra']);
    }
});

test('message excerpts retain prose between fenced blocks and omit undefined when no prose remains', () => {
    const f = fixture(true, 'alice', { worldInfoInfo: { group: false } });
    f.context.chat.push({ mes: ['```js', 'first code block', '```', 'Middle prose survives.', '```text', 'second code block', '```'].join('\n') });
    f.activate([activeEntry()]);
    assert.ok(elementsWithClass(f.panel, 'stwii--messages')[0].textContent.includes('Middle prose survives.'));
    for (const message of ['```text\ncode only\n```', '   ', '<div></div>']) {
        const empty = fixture(true, 'alice', { worldInfoInfo: { group: false } });
        empty.context.chat.push({ mes: message });
        empty.activate([activeEntry()]);
        const excerpts = elementsWithClass(empty.panel, 'stwii--messages');
        assert.equal(elementsWithClass(excerpts[0], 'stwii--first')[0].textContent, '');
        assert.ok(!excerpts[0].textContent.includes('undefined'));
        assert.ok(!excerpts[0].title.includes('undefined'));
    }
});

test('the latest completed empty build and explicit zero count do not revive retained activation history', async () => {
    for (const completedBuild of [true, false]) {
        const f = fixture();
        Object.assign(f.metadata, reportMetadata('Retained old entry'));
        if (completedBuild) f.metadata.stwiiBuilds.push({ added: [], logs: [] });
        else delete f.metadata.stwiiBuilds;
        f.metadata.stwiiLastAddedCount = 0;
        f.metadata.stwiiLastLoopCounts = [];
        const report = await f.report();
        assert.ok(!report.includes('Retained old entry'));
        assert.ok(report.includes('Entries added to WI: 0'));
    }
});

test('normal and early zero-entry scans clear the current report while dry zero-entry scans preserve it', async () => {
    for (const early of [false, true]) {
        const f = fixture();
        const entry = activeEntry('Previous real entry');
        start(f);
        processing(f, entry, 'previous keyword');
        commit(f, entry);
        complete(f, [entry]);
        f.activate([entry]);
        const previousReport = await f.report();
        start(f, true);
        if (early) f.log('[WI] Found 0 world lore entries. Sorted by strategy');
        else complete(f, [], true);
        assert.equal(await f.report(), previousReport);
        assert.deepEqual(f.triggered().map(value => value.world), ['Previous real entry']);
        start(f);
        if (early) f.log('[WI] Found 0 world lore entries. Sorted by strategy');
        else complete(f, []);
        const emptyReport = await f.report();
        assert.ok(!emptyReport.includes('Previous real entry'));
        assert.ok(emptyReport.includes('Entries added to WI: 0'));
        assert.equal(f.metadata.stwiiLastAddedCount, 0);
        assertEmptyPanel(f);
    }
});

function renderedLoopEntries(f) {
    const loops = new Map();
    let current = null;
    for (const child of f.popup.children) {
        if (child.classes.has('stwii-report-subtitle') && /^Loop \d+$/.test(child.textContent)) {
            current = child.textContent;
            loops.set(current, []);
        } else if (current && child.children.length && !child.classes.has('stwii-report-summary')) {
            loops.get(current).push(...child.children.map(value => value.textContent));
            current = null;
        }
    }
    return loops;
}

test('historical loop fallback retains hidden and malformed source slots when assigning visible entries', async () => {
    const f = fixture(false, 'alice');
    const events = [
        { world: '9Z hidden', uid: 1, primary: 'private' }, null,
        { world: 'Visible loop two', uid: 2, primary: 'second' },
        { world: 'Invalid UID', uid: -1 },
        { world: 'Visible loop three', uid: 3, primary: 'third' },
    ];
    f.metadata.stwiiBuilds = [{ added: events, logs: [] }];
    f.metadata.stwiiLastLoopCounts = [2, 1, 2];
    const report = await f.report();
    assert.ok(report.includes('Loop 1: 0 entries'));
    assert.ok(report.includes('Loop 2: 1 entries'));
    assert.ok(report.includes('Loop 3: 1 entries'));
    const loops = renderedLoopEntries(f);
    assert.ok(!loops.has('Loop 1'));
    assert.ok(loops.get('Loop 2').join(' ').includes('Visible loop two'));
    assert.ok(!loops.get('Loop 2').join(' ').includes('Visible loop three'));
    assert.ok(loops.get('Loop 3').join(' ').includes('Visible loop three'));
    assert.ok(!report.includes('9Z hidden'));
    assert.ok(!report.includes('Invalid UID'));
});

test('malformed historical records, optional fields, logs, and loop counts cannot break report rendering', async () => {
    const f = fixture();
    f.metadata.stwiiBuilds = [{ added: [
        null, 42, 'invalid', { world: 'Bad UID', uid: null }, { world: {}, uid: 1 },
        { world: 'Valid event', uid: 7, comment: {}, primary: {}, secondary: [null, {}, 'valid secondary'], logic: {}, captureVersion: 2 },
    ], logs: [null, {}, 42, '[WI] --- LOOP #1 START ---', '[WI] --- LOOP #1 RESULT ---'] }];
    f.metadata.stwiiLastLoopCounts = [Infinity, -3, '6'];
    const before = structuredClone(f.metadata);
    const report = await f.report();
    assert.ok(report.includes('Valid event'));
    assert.ok(report.includes('valid secondary'));
    assert.ok(report.includes('Entries added to WI: 1'));
    assert.ok(!report.includes('[object Object]'));
    assert.ok(!report.includes('Bad UID'));
    assert.deepEqual(f.metadata, before);
});

test('literal no-keyword text retains its hits separately from uncaptured keywords', async () => {
    const f = fixture();
    f.metadata.stwiiBuilds = [{ added: [
        { world: 'Literal keyword', uid: 1, primary: '(no keyword)', captureVersion: 2 },
        { world: 'Literal keyword', uid: 1, primary: '(no keyword)', captureVersion: 2 },
        { world: 'Uncaptured keyword', uid: 2, captureVersion: 2 },
    ], logs: [] }];
    const report = await f.report();
    const table = elementsWithClass(f.popup, 'stwii-report-table')[0];
    const rows = table.children.at(-1).children;
    const literal = rows.find(row => row.children[0].textContent === '(no keyword)');
    const uncaptured = rows.find(row => row.children[0].textContent === 'No keyword captured');
    assert.ok(literal);
    assert.ok(uncaptured);
    assert.equal(literal.children[1].textContent, '2');
    assert.equal(uncaptured.children[1].textContent, '1');
    assert.ok(literal.textContent.includes('Literal keyword'));
    assert.ok(!literal.textContent.includes('Uncaptured keyword'));
    assert.ok(report.includes('Unique keywords: 2'));
});

test('an explicit latest zero count overrides a retained nonempty build', async () => {
    const f = fixture();
    f.metadata.stwiiBuilds = [{ added: [{ world: 'Older completed run', uid: 1, primary: 'old keyword', captureVersion: 2 }], logs: [] }];
    f.metadata.stwiiLastAddedCount = 0;
    const report = await f.report();
    assert.ok(report.includes('Entries added to WI: 0'));
    assert.ok(!report.includes('Older completed run'));
    assert.ok(!report.includes('old keyword'));
});

function promptFixture(tokenizer, admin = true) {
    return fixture(admin, 'alice', { worldInfoInfo: { showPromptBreakdown: true } }, tokenizer);
}

function promptSection(f) {
    return elementsWithClass(f.panel, 'stwii--prompt-breakdown')[0];
}

function beginPrompt(f, type = 'normal', dry = false) {
    f.eventSource.emit('generation', type, {}, dry);
    f.eventSource.emit('after-commands', type, {}, dry);
}

function prepareMessages(f, fields) {
    const leaves = fields.map(([identifier, content, tokens, role = 'system']) => ({ identifier, content, tokens, role }));
    f.context.promptManager.messages = { flatten: () => leaves };
    const prompt = Object.freeze(leaves.map(({ content, role }) => Object.freeze({ content, role })));
    f.eventSource.emit('after-data', Object.freeze({ prompt }), false);
    return prompt;
}

function sendText(f, text) {
    beginPrompt(f);
    f.eventSource.emit('before-combine', { main: text, storyString: text });
    f.eventSource.emit('after-combine', { prompt: text, dryRun: false });
    f.eventSource.emit('after-data', { prompt: text }, false);
    f.eventSource.emit('generation-ended');
}

test('native drawer has one opt-in control, preserves preferences and does no prompt work while off', async () => {
    const html = readFileSync(new URL('../settings.html', import.meta.url), 'utf8');
    assert.equal(html.match(/<input\b/g).length, 1);
    assert.match(html, /inline-drawer-toggle inline-drawer-header/);
    assert.match(html, /class="checkbox_label" for="stwii-show-prompt-breakdown"/);
    assert.doesNotMatch(html, /style=/);
    const settings = { worldInfoInfo: { group: false } };
    const f = fixture(true, 'alice', settings);
    await f.ready;
    await f.context.onActivate();
    assert.equal(f.settingsHost.children.length, 1);
    assert.equal(f.promptToggle.checked, false);
    assert.equal(f.eventSource.listenerCount('after-data'), 0);
    sendText(f, 'off');
    await settleTokens();
    assert.equal(promptSection(f), undefined);
    assert.deepEqual(f.tokenCalls, []);
    f.promptToggle.checked = true;
    f.promptToggle.dispatch('change');
    assert.equal(f.saves, 1);
    assert.deepEqual(settings.worldInfoInfo, { group: false, showPromptBreakdown: true });
    assert.match(promptSection(f).textContent, /Waiting for generation/);
    sendText(f, 'private input');
    await settleTokens();
    assert.match(promptSection(f).textContent, /Main Prompt/);
    f.promptToggle.checked = false;
    f.promptToggle.dispatch('change');
    assert.equal(promptSection(f), undefined);
    assert.equal(f.eventSource.listenerCount('chat-ready'), 0);
    assert.equal(f.saves, 2);
    assert.deepEqual(settings.worldInfoInfo, { group: false, showPromptBreakdown: false });
    assert.deepEqual(f.metadata, {});
});

test('a pending settings template cannot reattach after cleanup or replace the new drawer', async () => {
    let finish;
    let calls = 0;
    const f = fixture(true, 'alice', {}, undefined, {
        renderTemplate: () => ++calls === 1 ? new Promise(resolve => { finish = resolve; }) : '<div></div>',
    });
    await f.context.onClean();
    await f.context.onActivate();
    finish('<div></div>');
    await f.ready;
    assert.equal(f.settingsHost.children.length, 1);
    assert.equal(f.promptToggle.checked, false);
});

test('the submitted request determines prompt order and totals with in-chat lore and grouped messages', async () => {
    const f = promptFixture();
    await f.ready;
    assert.equal(f.promptToggle.checked, true);
    beginPrompt(f, 'swipe');
    f.context.extension_prompts.customDepthWI_1_0 = { value: 'Lore text', position: 1, role: 0, depth: 1 };
    f.context.promptManager.serviceSettings = { prompts: [{ identifier: 'custom', name: '<b>My prompt</b>' }] };
    f.activate([activeEntry('Guide', 1, { content: 'Lore text' })]);
    const messages = prepareMessages(f, [
        ['personaDescription', 'Private persona', 30], ['custom', 'Private prompt', 20],
        ['chatHistory-1', 'Hello', 5, 'user'], ['chatHistory-2', 'Hi', 6, 'assistant'],
        ['chatHistory-3', 'Lore text', 8], ['chatHistory-4', 'Next', 7, 'user'], ['scenario', 'Trimmed', 999],
    ]);
    f.eventSource.emit('chat-ready', { type: 'quiet', messages: [{ role: 'system', content: 'Background' }] });
    f.eventSource.emit('chat-ready', { messages: [messages[1], messages[0], ...messages.slice(2, -1)] });
    f.eventSource.emit('generation-ended');
    await settleTokens();
    const section = promptSection(f);
    assert.equal(f.panel.children[0], section);
    assert.match(section.textContent, /Prompt breakdown ≈76 tokens/);
    assert.deepEqual(elementsWithClass(section, 'stwii--token-row').map(x => x.textContent), [
        '1. <b>My prompt</b> ≈20 tokens', '2. Persona Description ≈30 tokens', '3. Chat History (2 messages) ≈11 tokens',
        '4. World Info (in-chat) ≈8 tokens', '5. Chat History (1 message) ≈7 tokens',
    ]);
    assert.equal(totalText(f), 'Loaded lore: ≈9 tokens');
    assert.deepEqual(f.tokenCalls, [['Lore text']]);
    assert.doesNotMatch(section.textContent, /Private|Trimmed|Hello|Lore text/);
    f.setSetting('group', false);
    assert.equal(promptSection(f), section);
    assert.deepEqual(f.metadata, {});
});

test('positive text input is counted exactly once and unaffected by negative CFG and dry runs', async () => {
    const f = promptFixture(async text => text.trim().includes('\n') ? 45 : 10);
    const prompt = 'Persona text\nMain text\n';
    beginPrompt(f, 'continue');
    f.eventSource.emit('before-combine', Object.freeze({ persona: 'Persona text', main: 'Main text', storyString: prompt }));
    f.eventSource.emit('after-combine', { prompt, dryRun: false });
    f.eventSource.emit('before-combine', { storyString: 'Negative', scenario: 'Negative' });
    f.eventSource.emit('after-data', Object.freeze({ prompt, negative_prompt: 'Negative' }), false);
    assert.deepEqual(f.tokenCalls, []);
    f.eventSource.emit('generation-ended');
    await settleTokens();
    assert.deepEqual(f.tokenCalls, [[prompt], ['Persona text\n'], ['Main text\n']]);
    const displayed = promptSection(f).textContent;
    assert.match(displayed, /≈45 tokens.*1. Persona Description ≈10 tokens.*2. Main Prompt ≈10 tokens/);
    assertEmptyPanel(f);
    for (const [type, dry] of [['normal', true], ['quiet', false]]) {
        beginPrompt(f, type, dry);
        f.eventSource.emit('before-combine', { main: 'Different', storyString: 'Different' });
        f.eventSource.emit('after-data', { prompt: 'Different' }, dry);
        f.eventSource.emit('generation-ended');
    }
    await settleTokens();
    assert.equal(promptSection(f).textContent, displayed);
    assert.equal(f.tokenCalls.length, 3);
    assert.deepEqual(f.metadata, {});
});

test('hidden lore suppresses mixed counts and totals for both completion modes', async () => {
    const f = promptFixture(undefined, false);
    for (const chatMode of [true, false]) {
        beginPrompt(f);
        f.activate([activeEntry('Z-bob-secret', 1, { content: 'Classified' })]);
        if (chatMode) {
            const messages = prepareMessages(f, [
                ['charDescription', 'Public', 12], ['worldInfoBefore', 'Classified', 900], ['authorsNote', 'Mixed', 800],
            ]);
            f.eventSource.emit('chat-ready', { messages });
        } else {
            const input = 'Public\nClassified';
            f.eventSource.emit('before-combine', { description: 'Public', worldInfoBefore: 'Classified', storyString: input });
            f.eventSource.emit('after-data', { input }, false);
        }
        f.eventSource.emit('generation-ended');
        await settleTokens();
        assert.match(promptSection(f).textContent, /Hidden entries.*Character Description/);
        assert.doesNotMatch(promptSection(f).textContent, /Classified|Mixed|900|800|World Info|Author/);
        assert.equal(totalText(f), 'Loaded lore: 0 tokens');
    }
    assert.deepEqual(f.tokenCalls, [['Public\n']]);
});

test('failed estimates remain local and late results cannot cross generations, toggles, cleanup or chat switches', async () => {
    for (const action of ['newer', 'disable', 'clean', 'switch', 'silent']) {
        let finish;
        const f = promptFixture(text => text === 'Old' ? new Promise(resolve => { finish = resolve; }) : Promise.reject(new Error('offline')));
        await f.ready;
        sendText(f, 'Old');
        await settleTokens();
        assert.match(promptSection(f).textContent, /Counting…/);
        if (action === 'newer') sendText(f, 'New');
        if (action === 'disable') {
            f.promptToggle.checked = false;
            f.promptToggle.dispatch('change');
        }
        if (action === 'clean') {
            await f.context.onClean();
            assert.equal(f.settingsHost.children.length, 0);
            assert.equal(f.eventSource.listenerCount('chat-ready'), 0);
            await f.context.onActivate();
            assert.equal(f.promptToggle.checked, false);
        }
        if (action === 'switch' || action === 'silent') f.switchChat({}, 'chat-b', action === 'switch');
        finish(876);
        await settleTokens();
        assert.doesNotMatch(f.panel.textContent, /876|Counting…/);
        if (action === 'newer') assert.match(promptSection(f).textContent, /Unavailable/);
        if (action === 'switch' || action === 'silent') assert.match(promptSection(f).textContent, /Waiting for generation/);
    }
});

test('stop and chat changes discard pending submissions before tokenization', async () => {
    const f = promptFixture();
    for (const stop of [true, false]) {
        beginPrompt(f);
        const messages = prepareMessages(f, [['main', 'Pending', 50]]);
        if (stop) f.eventSource.emit('generation-stopped');
        else f.switchChat({}, 'chat-b', false);
        f.eventSource.emit('chat-ready', { messages });
    }
    await settleTokens();
    assert.match(promptSection(f).textContent, /Waiting for generation/);
    assert.deepEqual(f.tokenCalls, []);
});

test('hidden outlets suppress all fields even if their content was inserted into the main prompt', async () => {
    const f = promptFixture(undefined, false);
    for (const chatMode of [true, false]) {
        beginPrompt(f);
        f.activate([activeEntry('9Z Private', 1, { content: 'Secret', position: 7 })]);
        if (chatMode) {
            const messages = prepareMessages(f, [['main', 'Contains Secret', 512]]);
            f.eventSource.emit('chat-ready', { messages, type: 'normal' });
        } else {
            f.eventSource.emit('before-combine', { main: 'Contains Secret', storyString: 'Contains Secret' });
            f.eventSource.emit('after-data', { prompt: 'Contains Secret' }, false);
        }
        await settleTokens();
        assert.match(promptSection(f).textContent, /Hidden entries/);
        assert.doesNotMatch(promptSection(f).textContent, /Secret|512|Main Prompt|tokens/);
        assert.deepEqual(f.tokenCalls, []);
    }
    sendText(f, 'Visible');
    await settleTokens();
    assert.match(promptSection(f).textContent, /Main Prompt ≈7 tokens/);
});

test('late chat request edits use fallback text counts and discard stale labels for both streaming modes', async () => {
    const f = promptFixture();
    for (const stream of [false, true]) {
        beginPrompt(f, 'impersonate');
        const messages = prepareMessages(f, [['main', 'Old main', 19], ['scenario', 'Keep', 4]]);
        const edited = Object.freeze([{ role: 'user', content: 'x' }, messages[1]]);
        f.eventSource.emit('chat-ready', { type: 'impersonate', stream, messages: edited });
        f.eventSource.emit('generation-ended');
        await settleTokens();
        assert.match(promptSection(f).textContent, /≈5 tokens.*User Message ≈1 token.*Scenario ≈4 tokens/);
        assert.doesNotMatch(promptSection(f).textContent, /Old main|Main Prompt/);
    }
    assert.deepEqual(f.tokenCalls, [['x'], ['x']]);
});

test('simultaneous depth injections retain both labels and one combined message estimate', async () => {
    const f = promptFixture();
    f.context.extension_prompts = {
        '2_floating_prompt': { value: 'Stay outdoors', position: 1, depth: 2, role: 0 },
        customDepthWI_2_0: { value: 'Snowy day', position: 1, depth: 2, role: 0 },
    };
    beginPrompt(f);
    const messages = prepareMessages(f, [
        ['chatHistory-1', 'Walk', 3, 'user'],
        ['chatHistory-2', 'Stay outdoors\nSnowy day', 9],
        ['chatHistory-3', 'Done', 5, 'assistant'],
    ]);
    f.eventSource.emit('chat-ready', { messages });
    assert.match(promptSection(f).textContent, /≈17 tokens.*2\. Author's Note \+ World Info \(in-chat\) ≈9 tokens/);
    assert.equal(elementsWithClass(promptSection(f), 'stwii--token-row').length, 3);
    assert.deepEqual(f.tokenCalls, []);
});
