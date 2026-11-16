import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { EventEmitter } from 'node:events';
import * as parser from '../wi-log-parser.js';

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
    setAttribute() {}
    set innerHTML(value) { this.children = []; this.ownText = value; }
    get textContent() { return this.ownText + this.children.map(child => child.textContent).join(' '); }
    set textContent(value) { this.children = []; this.ownText = String(value); }
}

function fixture(admin = true, handle = 'alice', extensionSettings = {}, tokenizer = async text => text.length, view = {}) {
    const commands = {};
    const metadata = {};
    const eventSource = new EventEmitter();
    const consoleCalls = [];
    const tokenCalls = [];
    let popup = null;
    let saves = 0;
    const window = eventTarget({ innerWidth: view.width ?? 390, innerHeight: view.height ?? 844 });
    if (view.visualViewport) window.visualViewport = eventTarget({ ...view.visualViewport });
    const frames = new Map();
    const timers = new Map();
    let nextCallbackId = 0;
    const requestAnimationFrame = callback => { const id = ++nextCallbackId; frames.set(id, callback); return id; };
    const cancelAnimationFrame = id => frames.delete(id);
    const document = { createElement: () => new Element(view), body: new Element(view), documentElement: new Element(view) };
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
        console: { debug: (...args) => consoleCalls.push(args), log: (...args) => consoleCalls.push(args) },
        window,
        CSS: { supports: () => view.anchors ?? false },
        document,
        getComputedStyle,
        chat: [], chat_metadata: metadata, main_api: 'openai',
        extension_settings: extensionSettings,
        metadata_keys: { depth: 'noteDepth', prompt: 'notePrompt' },
        world_info_position: { before: 0, after: 1, ANTop: 2, ANBottom: 3, atDepth: 4, EMTop: 5, EMBottom: 6 },
        event_types: { GENERATION_STARTED: 'generation', CHAT_CHANGED: 'chat', WORLD_INFO_ACTIVATED: 'activated' },
        eventSource,
        saveSettingsDebounced() { saves++; },
        isAdmin: () => admin,
        getCurrentUserHandle: () => handle,
        getTokenCountAsync(...args) { tokenCalls.push(args); return tokenizer(...args); },
        delay: async () => {},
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
    const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8').replace(/^import .+;\r?\n/gm, '');
    runInNewContext(source, context);
    return {
        context, metadata, eventSource, consoleCalls, commands, tokenCalls,
        get panel() { return context.window.STWII.panel; },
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
