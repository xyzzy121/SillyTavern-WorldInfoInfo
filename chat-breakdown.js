import { extensionLabel } from './prompt-labels.js';

const labels = {
    main: 'Main Prompt',
    nsfw: 'Auxiliary Prompt',
    jailbreak: 'Post-History Instructions',
    enhanceDefinitions: 'Enhance Definitions',
    personaDescription: 'Persona Description',
    charDescription: 'Character Description',
    charPersonality: 'Character Personality',
    scenario: 'Scenario',
    worldInfoBefore: 'World Info (before)',
    worldInfoAfter: 'World Info (after)',
    authorsNote: "Author's Note",
    summary: 'Summary',
    vectorsMemory: 'Chat Vectors',
    vectorsDataBank: 'Data Bank',
    smartContext: 'Smart Context',
    dialogueExamples: 'Chat Examples',
    newChat: 'Chat Examples',
    newMainChat: 'New Chat',
    groupNudge: 'Group Nudge',
    continueNudge: 'Continue Nudge',
    continuePrefill: 'Continue Prefill',
    impersonate: 'Impersonation Prompt',
    quietPrompt: 'Quiet Prompt',
    emptyUserMessageReplacement: 'User Message',
    bias: 'Bias',
};
const independent = new Set(['main', 'personaDescription', 'charDescription', 'charPersonality', 'scenario']);
const squashExclusions = new Set(['newMainChat', 'newChat', 'groupNudge']);

function roleLabel(message) {
    if (message.tool_calls) return 'Tool Calls';
    switch (message.role) {
        case 'tool': return 'Tool Result';
        case 'system': return 'System Message';
        case 'user': return 'User Message';
        case 'assistant': return 'Assistant Message';
        default: return 'Message';
    }
}

// In-chat injections lose their identifiers when SillyTavern builds history.
// Compare entire messages without evaluating macros or extension filters again.
function injectionLabels(extensionPrompts, leaves, manager, type) {
    const byRole = new Map();
    const groups = new Map();
    function add(role, depth, order, text, row) {
        const group = `${role}/${depth}/${order}`;
        if (!groups.has(group)) groups.set(group, { role, parts: [], texts: [] });
        groups.get(group).parts.push(row);
        groups.get(group).texts.push(text);
    }
    // Absolute preset prompts are folded into chatHistory too. Only use an
    // enabled prompt's original content if it survived expansion unchanged.
    const active = manager?.activeCharacter;
    const enabledPrompts = active ? manager.getPromptsForCharacter?.(active, true) : [];
    for (const prompt of enabledPrompts ?? []) {
        if (prompt?.injection_position !== 1 || typeof prompt.content !== 'string' || !prompt.content.trim()) continue;
        if (manager.shouldTrigger?.(prompt, type || 'normal') === false) continue;
        const row = typeof prompt.name === 'string' && prompt.name.trim()
            ? { label: prompt.name, custom: true } : { label: 'In-Chat Prompt' };
        add(prompt.role, prompt.injection_depth, prompt.injection_order ?? 100, prompt.content.trim(), row);
    }
    for (const key of Object.keys(extensionPrompts ?? {}).sort()) {
        const prompt = extensionPrompts[key];
        if (prompt?.position !== 1 || typeof prompt.value !== 'string' || typeof prompt.filter === 'function') continue;
        const text = prompt.value.trim();
        if (!text) continue;
        const role = ['system', 'user', 'assistant'][prompt.role ?? 0];
        const row = { label: extensionLabel(key) };
        if (key === 'PERSONA_DESCRIPTION') row.safe = true;
        add(role, prompt.depth ?? key, 100, text, row);
    }
    for (const { role, parts, texts } of groups.values()) {
        if (!byRole.has(role)) byRole.set(role, new Map());
        const candidates = byRole.get(role);
        const text = texts.join('\n');
        const source = parts.length > 1 ? { label: 'In-Chat Prompt', parts } : parts[0];
        candidates.set(text, candidates.has(text) ? null : source);
    }
    // A quoted injection can appear twice. Without a unique match it stays history.
    const matches = new Map();
    for (const leaf of leaves) {
        if (leaf.name || !/^chatHistory(?:-\d+)?$/.test(leaf.identifier)) continue;
        const row = byRole.get(leaf.role)?.get(leaf.content);
        if (row) matches.set(row, matches.has(row) ? null : leaf);
    }
    return new Map([...matches].map(([row, leaf]) => [leaf, row]));
}

function sourceLabel(leaf, manager, names, inChat) {
    const id = leaf.identifier;
    if (leaf.tool_calls || leaf.role === 'tool') return { label: roleLabel(leaf) };
    // Squashing retains the first identifier even when several sources contributed.
    if (manager.serviceSettings?.squash_system_messages && leaf.role === 'system' && !leaf.name && !squashExclusions.has(id)) {
        return { label: 'Combined System Message' };
    }
    if (/^chatHistory(?:-\d+)?$/.test(id)) {
        return inChat.get(leaf) ?? { label: 'Chat History', messages: 1 };
    }
    if (/^dialogueExamples \d+-\d+$/.test(id)) return { label: labels.dialogueExamples };
    if (independent.has(id) && typeof leaf.content === 'string') return { label: labels[id], safe: true };
    if (Object.hasOwn(labels, id)) return { label: labels[id] };
    const name = names ? names.get(id) : manager.getPromptById?.(id)?.name;
    if (typeof name === 'string' && name.trim()) return { label: name, custom: true };
    return { label: roleLabel(leaf) };
}

function unchanged(message, source) {
    return source && message.role === source.role && message.content === source.content
        && (message.name || '') === (source.name || '') && message.tool_calls === source.tool_calls
        && (message.reasoning || '') === (source.reasoning || '');
}

function uniqueSources(messages) {
    const result = new Map();
    for (const message of messages) {
        const key = message.tool_calls || message.content;
        result.set(key, result.has(key) ? null : message);
    }
    return result;
}

/** Keep source labels and token estimates attached to the actual outgoing objects. */
export function captureChatSources(messages, promptManager, extensionPrompts = {}, type = 'normal') {
    const sources = new WeakMap();
    if (!Array.isArray(messages)) return sources;
    const chat = messages.filter(message => message && typeof message === 'object');
    const flattened = promptManager?.messages?.flatten?.();
    const leaves = Array.isArray(flattened) ? flattened.filter(leaf => leaf?.content || leaf?.tool_calls) : [];
    const prompts = promptManager?.serviceSettings?.prompts;
    const names = Array.isArray(prompts) ? new Map(prompts.filter(Boolean).map(p => [p.identifier, p.name])) : null;
    const inChat = injectionLabels(extensionPrompts, leaves, promptManager, type);
    // Other extensions may already have inserted, removed, or edited messages.
    const aligned = leaves.length === chat.length && chat.every((message, i) => unchanged(message, leaves[i]));
    const uniqueLeaves = aligned ? null : uniqueSources(leaves);
    const uniqueChat = aligned ? null : uniqueSources(chat);
    for (const [i, message] of chat.entries()) {
        const key = message.tool_calls || message.content;
        const leaf = aligned ? leaves[i] : uniqueChat.get(key) && uniqueLeaves.get(key);
        if (!unchanged(message, leaf)) {
            sources.set(message, null);
            continue;
        }
        const row = sourceLabel(leaf, promptManager, names, inChat);
        const count = leaf.getTokens?.() ?? leaf.tokens;
        if (Number.isSafeInteger(count) && count >= 0) row.count = count;
        const { role, name, content, tool_calls, reasoning } = message;
        sources.set(message, { role, name, content, tool_calls, reasoning, row });
    }
    return sources;
}

/** SillyTavern filters the array for the request, preserving individual message objects. */
export function matchesChatRequest(messages, sources) {
    return Array.isArray(messages) && messages.some(message => sources?.has(message));
}

/** Return ordered rows. Only plain text without a host estimate needs tokenization. */
export function chatBreakdown(messages, sources) {
    const rows = [];
    if (!Array.isArray(messages)) return rows;
    for (const message of messages) {
        if (!message || typeof message !== 'object') continue;
        const source = sources?.get(message);
        const row = unchanged(message, source) ? { ...source.row } : { label: roleLabel(message) };
        if (row.count === undefined && !message.tool_calls && !message.reasoning && typeof message.content === 'string') {
            row.text = message.content;
        }
        const last = rows.at(-1);
        const examples = row.label === labels.dialogueExamples && last?.label === row.label && !row.custom && !last.custom;
        if ((examples || row.messages && last?.messages) && row.count !== undefined && last.count !== undefined) {
            if (row.messages) last.messages++;
            last.count += row.count;
        } else {
            rows.push(row);
        }
    }
    return rows;
}
