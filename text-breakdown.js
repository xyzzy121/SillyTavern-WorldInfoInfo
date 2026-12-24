import { extensionLabel } from './prompt-labels.js';

const asText = value => typeof value === 'string' ? value.replaceAll('\r', '') : '';
const collapse = text => text.replace(/\n{2,}/g, '\n');

/**
 * Take only the strings needed from GENERATE_BEFORE_COMBINE_PROMPTS.
 * The host has already applied character overrides, macros and context trimming.
 * @param {object} data Prepared Text Completion fields.
 * @param {object} extensionPrompts Active SillyTavern injections.
 * @returns {object} Temporary sources for one positive prompt.
 */
export function captureTextSources(data = {}, extensionPrompts = {}) {
    data ??= {};
    const persona = { label: 'Persona Description', text: asText(data.persona), safe: true };
    const extensions = [];
    for (const [key, prompt] of Object.entries(extensionPrompts ?? {})) {
        const text = asText(prompt?.value).trim();
        if (!text || prompt.position === -1 || key === '__STORY_STRING__') continue;
        const section = { label: extensionLabel(key), text, position: prompt.position };
        if (key === 'PERSONA_DESCRIPTION') section.safe = true;
        if (key === '2_floating_prompt' && persona.text
            && (text.startsWith(persona.text + '\n') || text.endsWith('\n' + persona.text))) {
            section.parts = [persona];
        }
        extensions.push(section);
    }

    // Extension prompt positions are IN_PROMPT (0), IN_CHAT (1) and BEFORE_PROMPT (2).
    const atPosition = position => extensions.filter(x => x.position == null || x.position === position);
    const story = {
        label: 'Other',
        text: asText(data.storyString),
        parts: [
            { label: 'Main Prompt', text: asText(data.main), safe: true },
            { label: 'Character Description', text: asText(data.description), safe: true },
            { label: 'Character Personality', text: asText(data.personality), safe: true },
            { label: 'Scenario', text: asText(data.scenario), safe: true },
            persona,
            { label: 'World Info (before)', text: asText(data.worldInfoBefore) },
            { label: 'World Info (after)', text: asText(data.worldInfoAfter) },
            { label: 'Extension Prompt', text: asText(data.beforeScenarioAnchor), parts: atPosition(2) },
            { label: 'Extension Prompt', text: asText(data.afterScenarioAnchor), parts: atPosition(0) },
        ],
    };
    const blocks = [
        { label: 'Chat Examples', text: asText(data.mesExmString) },
        { label: 'Continuation', text: asText(data.generatedPromptCache) },
    ];
    if (data.api === 'novel') blocks.push({ label: 'Preamble', text: asText(data.naiPreamble) });

    const messages = Array.isArray(data.finalMesSend) ? data.finalMesSend : [];
    const injections = atPosition(1);
    // An in-chat story is already inside finalMesSend. Matching it at both
    // levels makes a story with no instruct wrapper look ambiguous.
    const injectedStory = extensionPrompts?.__STORY_STRING__;
    if (injectedStory?.position === 1 && injectedStory.value) injections.push(story);
    else blocks.push(story);
    const history = [];
    const postHistory = asText(data.jailbreak).trim();
    for (const [i, item] of messages.entries()) {
        const prefix = Array.isArray(item?.extensionPrompts) ? item.extensionPrompts.map(asText).join('') : '';
        if (prefix) history.push({ label: 'Extension Prompt', text: prefix });
        const text = asText(item?.message);
        if (!text) continue;
        if (item.injected) {
            history.push({ label: 'Extension Prompt', text, parts: injections });
        } else if (i === messages.length - 1 && postHistory && text.includes(postHistory)) {
            history.push({ label: 'Post-History Instructions', text });
        } else if (history.at(-1)?.messages) {
            history.at(-1).text += text;
            history.at(-1).messages++;
        } else {
            history.push({ label: 'Chat History', text, messages: 1 });
        }
    }
    return { blocks, history };
}

// Match only inside the enclosing source. A character fact quoted by a chat
// participant is not evidence that the story template used that field.
function locate(text, source, transcript) {
    let value = source.text.trim();
    if (!value) return;
    // Do not let a quote in a verified history block hide the original field.
    function find(from = 0) {
        const index = text.indexOf(value, from);
        if (index < 0 || !transcript || index >= transcript.end || index + value.length <= transcript.start) return index;
        return text.indexOf(value, transcript.end);
    }
    let start = find();
    if (start < 0 && value.includes('\n\n')) {
        value = collapse(value);
        start = find();
    }
    if (start < 0 || find(start + 1) >= 0) return;
    const end = start + value.length;
    const word = /[\p{L}\p{N}]/u;
    if (source.safe && ((start && word.test(text[start - 1]) && word.test(value[0]))
        || (end < text.length && word.test(text[end]) && word.test(value.at(-1))))) return;
    return { source, start, end };
}

function locateHistory(prompt, history) {
    if (!history.length) return { matches: [] };
    // Match the transcript as one block so repeated user messages can still
    // be placed on opposite sides of an injection.
    const joined = history.map(x => x.text).join('');
    const start = prompt.indexOf(joined);
    if (start < 0 || prompt.indexOf(joined, start + 1) >= 0) {
        return { matches: history.map(source => locate(prompt, source)).filter(Boolean) };
    }
    let offset = start;
    const matches = history.map(source => {
        const start = offset;
        offset += source.text.length;
        return { source, start, end: offset };
    });
    return { matches, transcript: { start, end: offset } };
}

function partition(text, candidates, fallback, history = []) {
    const { matches, transcript } = locateHistory(text, history);
    for (const source of candidates) {
        const match = locate(text, source, transcript);
        if (match) matches.push(match);
    }
    matches.sort((a, b) => a.start - b.start || b.end - a.end);

    const rows = [];
    function append(row) {
        const previous = rows.at(-1);
        if (previous && (!row.text.trim() || (row.label === 'Other' && previous.label === 'Other'))) {
            previous.text += row.text;
        } else {
            rows.push(row);
        }
    }
    let cursor = 0;
    for (const [i, match] of matches.entries()) {
        let { start, end, source } = match;
        if (start < cursor) continue;
        if (start > cursor) {
            const gap = text.slice(cursor, start);
            if (!cursor && !gap.trim()) start = cursor;
            else append({ label: fallback, text: gap });
        }
        // Equal or partially overlapping claims have no reliable source.
        // A strictly contained candidate belongs to its larger parent.
        for (let j = i + 1; j < matches.length && matches[j].start < end; j++) {
            const other = matches[j];
            if (other.end > end || (other.start === match.start && other.end === end)) {
                source = { label: fallback };
                end = other.end;
            }
        }
        const value = text.slice(start, end);
        if (source.parts?.length) {
            for (const row of partition(value, source.parts, source.label)) append(row);
        } else {
            const row = { label: source.label, text: value };
            if (source.safe) row.safe = true;
            if (source.messages) row.messages = source.messages;
            append(row);
        }
        cursor = end;
    }
    if (cursor < text.length) append({ label: fallback, text: text.slice(cursor) });
    return rows;
}

/**
 * Partition the actual positive request string, retaining every character once.
 * @param {string} prompt Final prompt or NovelAI input.
 * @param {object} sources Snapshot returned by captureTextSources.
 * @returns {{label: string, text: string, messages?: number, safe?: boolean}[]} Ordered sections.
 */
export function textBreakdown(prompt, sources) {
    if (typeof prompt !== 'string' || !prompt) return [];
    return partition(prompt, sources?.blocks ?? [], 'Other', sources?.history);
}
