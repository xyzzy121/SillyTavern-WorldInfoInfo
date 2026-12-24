import { captureChatSources, chatBreakdown, matchesChatRequest } from './chat-breakdown.js';
import { captureTextSources, textBreakdown } from './text-breakdown.js';

const extensionFolder = new URL('.', import.meta.url).pathname.split('/').at(-2);
const numbers = new Intl.NumberFormat();

// Keep a small number of requests in flight when the selected tokenizer is remote.
async function countSections(jobs, countTokens, isCurrent, refresh) {
    const iterator = jobs.entries();
    async function worker() {
        for (const [text, targets] of iterator) {
            if (!isCurrent()) return;
            let count;
            try {
                count = await countTokens(text);
            } catch {
                // A failed estimate should leave the rest of the breakdown usable.
                count = null;
            }
            if (!isCurrent()) return;
            for (const target of targets) {
                target.count = Number.isSafeInteger(count) && count >= 0 ? count : null;
            }
            refresh(targets);
        }
    }
    await Promise.all(Array.from({ length: Math.min(3, jobs.size) }, worker));
}

/** Observe the current chat's outgoing requests without modifying or awaiting them. */
export function createPromptBreakdown({ document, getContext, getManager, ensureChat, redraw, schedulePlacement }) {
    const { eventSource, eventTypes, getTokenCountAsync, translate, t } = getContext();
    const enabled = () => getContext().extensionSettings.worldInfoInfo?.showPromptBreakdown === true;
    const section = document.createElement('div');
    section.classList.add('stwii--prompt-breakdown');
    let drawer;
    let checkbox;
    let disposed = false;
    let pending = null;
    let revision = 0;

    function reset() {
        pending = null;
        revision++;
        section.textContent = enabled() && !disposed ? t`Waiting for generation` : '';
    }

    function format(count) {
        if (count === undefined) return t`Counting…`;
        if (count === null) return t`Unavailable`;
        if (count === 1) return t`≈1 token`;
        if (count === 0) return t`0 tokens`;
        const value = numbers.format(count);
        return t`≈${value} tokens`;
    }

    function addRow(label, header = false) {
        const row = document.createElement('div');
        row.classList.add(header ? 'stwii--prompt-header' : 'stwii--token-row');
        const name = document.createElement('span');
        name.classList.add('stwii--world-name');
        name.textContent = label;
        const tokens = document.createElement('span');
        tokens.classList.add('stwii--token-count');
        row.append(name, tokens);
        section.append(row);
        return tokens;
    }

    function display(rows, restricted, fullText) {
        const current = ++revision;
        const jobs = new Map();
        section.innerHTML = '';
        const header = addRow(t`Prompt breakdown`, true);
        function estimate({ count, text }) {
            const state = { count };
            if (count === undefined) {
                if (typeof text !== 'string') state.count = null;
                else if (!text) state.count = 0;
                else {
                    if (!jobs.has(text)) jobs.set(text, []);
                    jobs.get(text).push(state);
                }
            }
            return state;
        }
        // Text token boundaries can cross sections. Count the whole input once.
        const total = !restricted && typeof fullText === 'string' ? estimate({ text: fullText }) : null;
        const visible = restricted ? rows.filter(row => row.safe) : rows;
        const sourceName = row => row.custom ? row.label : translate(row.label);
        const states = visible.map((row, index) => {
            let label = row.parts ? row.parts.map(sourceName).join(' + ') : sourceName(row);
            if (row.messages) {
                const n = numbers.format(row.messages);
                label = row.messages === 1 ? t`Chat History (1 message)` : t`Chat History (${n} messages)`;
            }
            const state = estimate(row);
            state.element = addRow(`${index + 1}. ${label}`);
            return state;
        });
        function refresh(changed = states) {
            for (const state of changed) {
                if (state.element) state.element.textContent = format(state.count);
            }
            if (restricted) header.textContent = t`Hidden entries`;
            else if (total) header.textContent = format(total.count);
            else if (states.some(row => row.count === null)) header.textContent = format(null);
            else if (states.some(row => row.count === undefined)) header.textContent = format(undefined);
            else header.textContent = format(states.reduce((sum, row) => sum + row.count, 0));
            schedulePlacement();
        }
        refresh();
        // The host awaits its listeners. Do not return this work to the event emitter.
        const isCurrent = () => !disposed && revision === current && !ensureChat();
        if (jobs.size) {
            void Promise.resolve().then(() => countSections(jobs, getTokenCountAsync, isCurrent, refresh));
        }
    }

    function begin(type, _options, dryRun) {
        if (dryRun || type === 'quiet') {
            pending = null;
            return;
        }
        ensureChat();
        pending = { type, restricted: false };
    }

    function beforeCombine(data) {
        if (!pending || pending.combined) return;
        pending.text = captureTextSources(data, getContext().extensionPrompts);
    }

    function afterCombine(data) {
        // TextGen can emit a second BEFORE event for the negative CFG prompt.
        if (pending && !data.dryRun) pending.combined = true;
    }

    function afterData(data, dryRun) {
        if (!pending || dryRun || ensureChat()) return;
        if (Array.isArray(data?.prompt)) {
            pending.chat = captureChatSources(data.prompt, getManager(), getContext().extensionPrompts, pending.type);
            return;
        }
        const prompt = data?.prompt ?? data?.input;
        const run = pending;
        pending = null;
        if (typeof prompt === 'string') display(run.outlet ? [] : textBreakdown(prompt, run.text), run.restricted, prompt);
    }

    function chatReady(data) {
        if (!pending?.chat || ensureChat() || !Array.isArray(data?.messages)) return;
        // Raw/background calls also fire SETTINGS_READY. Normal requests preserve
        // the message objects, although another listener may replace the array.
        const matchingType = data.type && data.type === pending.type;
        if (data.type === 'quiet' || (!matchingType && !matchesChatRequest(data.messages, pending.chat))) return;
        const run = pending;
        pending = null;
        display(run.outlet ? [] : chatBreakdown(data.messages, run.chat), run.restricted);
    }

    const listeners = [
        [eventTypes.GENERATION_AFTER_COMMANDS, begin],
        [eventTypes.GENERATE_BEFORE_COMBINE_PROMPTS, beforeCombine],
        [eventTypes.GENERATE_AFTER_COMBINE_PROMPTS, afterCombine],
        [eventTypes.GENERATE_AFTER_DATA, afterData],
        [eventTypes.CHAT_COMPLETION_SETTINGS_READY, chatReady],
    ];
    function listen(active) {
        for (const [name, handler] of listeners) {
            if (active) (eventSource.makeLast ?? eventSource.on).call(eventSource, name, handler);
            else eventSource.removeListener(name, handler);
        }
    }

    function change() {
        if (disposed || enabled() === checkbox.checked) return;
        const { extensionSettings, saveSettingsDebounced } = getContext();
        (extensionSettings.worldInfoInfo ??= {}).showPromptBreakdown = checkbox.checked;
        listen(checkbox.checked);
        reset();
        redraw();
        saveSettingsDebounced();
    }

    async function mount() {
        const host = document.getElementById('extensions_settings2') ?? document.getElementById('extensions_settings');
        if (!host) return;
        const html = await getContext().renderExtensionTemplateAsync(`third-party/${extensionFolder}`, 'settings');
        if (disposed || !html) return;
        const template = document.createElement('template');
        template.innerHTML = html;
        drawer = template.content.firstElementChild;
        checkbox = drawer.querySelector('#stwii-show-prompt-breakdown');
        checkbox.checked = enabled();
        checkbox.addEventListener('change', change);
        host.append(drawer);
    }

    if (enabled()) {
        listen(true);
        reset();
    }
    return {
        ready: mount().catch(error => console.warn('[WorldInfo Info] Could not load settings', error)),
        appendTo(panel) { if (enabled()) panel.append(section); },
        markRestricted(hasOutlet) {
            if (!pending) return;
            pending.restricted = true;
            // Outlets can be expanded inside otherwise independent fields.
            pending.outlet ||= hasOutlet;
        },
        end() { pending = null; },
        reset,
        destroy() {
            disposed = true;
            listen(false);
            reset();
            checkbox?.removeEventListener('change', change);
            drawer?.remove();
        },
    };
}
