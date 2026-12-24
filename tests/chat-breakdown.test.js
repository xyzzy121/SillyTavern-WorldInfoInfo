import test from 'node:test';
import assert from 'node:assert/strict';
import { captureChatSources, chatBreakdown, matchesChatRequest } from '../chat-breakdown.js';

function leaf(identifier, content, count, role = 'system') {
    return { identifier, content, role, getTokens: () => count };
}

function prepare(leaves, settings = {}, extensions = {}) {
    const manager = { messages: { flatten: () => leaves }, serviceSettings: settings };
    const messages = leaves.filter(m => m.content || m.tool_calls).map(({ identifier, getTokens, ...m }) => m);
    return { messages, sources: captureChatSources(messages, manager, extensions) };
}

test('uses ordered message sources and individual counts, ignoring empty markers and preset order', () => {
    const prompts = [{ identifier: 'custom', name: '<My prompt>' }, { identifier: 'main', name: 'Main Prompt' }];
    const { messages, sources } = prepare([
        leaf('worldInfoBefore', 'lore', 12),
        leaf('summary', 'summary', 5),
        leaf('main', 'instruction', 8),
        leaf('authorsNote', 'note', 4),
        leaf('custom', 'my prompt', 8),
        leaf('nsfw', '', 0),
        leaf('personaDescription', 'persona', 10),
        leaf('charDescription', 'character', 18),
        leaf('charPersonality', 'personality', 7),
        leaf('scenario', 'scene', 14),
        leaf('worldInfoAfter', 'lore', 21),
        leaf('dialogueExamples 0-0', 'example', 6),
        leaf('jailbreak', 'post', 8),
    ], { prompts });
    prompts[0].name = 'A later preset';
    assert.deepEqual(chatBreakdown(messages, sources), [
        { label: 'World Info (before)', count: 12 },
        { label: 'Summary', count: 5 },
        { label: 'Main Prompt', count: 8, safe: true },
        { label: "Author's Note", count: 4 },
        { label: '<My prompt>', count: 8, custom: true },
        { label: 'Persona Description', count: 10, safe: true },
        { label: 'Character Description', count: 18, safe: true },
        { label: 'Character Personality', count: 7, safe: true },
        { label: 'Scenario', count: 14, safe: true },
        { label: 'World Info (after)', count: 21 },
        { label: 'Chat Examples', count: 6 },
        { label: 'Post-History Instructions', count: 8 },
    ]);
});

test('tracks request identity across filtering, reordering, additions and in-place edits', () => {
    const { messages, sources } = prepare([
        leaf('main', 'main', 2),
        leaf('scenario', 'scene', 5),
        leaf('personaDescription', 'persona', 9),
    ]);
    const cloned = structuredClone(messages);
    assert.equal(matchesChatRequest(cloned, sources), false);
    assert.equal(matchesChatRequest([], sources), false);
    const request = [messages[2], { role: 'user', content: 'added' }, messages[0]];
    messages[0].content = 'changed';
    assert.equal(matchesChatRequest(request, sources), true);
    assert.deepEqual(chatBreakdown(request, sources), [
        { label: 'Persona Description', count: 9, safe: true },
        { label: 'User Message', text: 'added' },
        { label: 'System Message', text: 'changed' },
    ]);
});

test('prior edits retain only unambiguous matched sources, without borrowing equal-content labels', () => {
    const leaves = [leaf('main', 'same', 2), leaf('custom', 'unique', 7), leaf('worldInfoAfter', 'same', 6)];
    const messages = ['unique', 'same', 'changed'].map(content => ({ role: 'system', content }));
    const manager = { messages: { flatten: () => leaves }, getPromptById: () => ({ name: 'Custom' }) };
    assert.deepEqual(chatBreakdown(messages, captureChatSources(messages, manager)), [
        { label: 'Custom', count: 7, custom: true },
        { label: 'System Message', text: 'same' },
        { label: 'System Message', text: 'changed' },
    ]);
});

test('squashed system messages use the combined count without leaking the first source', () => {
    const { messages, sources } = prepare([
        leaf('main', 'instruction\ncharacter\nworld info', 49),
        leaf('newMainChat', 'new', 4),
        leaf('chatHistory-1', 'hi', 6, 'user'),
    ], { squash_system_messages: true });
    assert.deepEqual(chatBreakdown(messages, sources), [
        { label: 'Combined System Message', count: 49 },
        { label: 'New Chat', count: 4 },
        { label: 'Chat History', messages: 1, count: 6 },
    ]);
});

test('groups adjacent history, preserving the positions of known in-chat injections', () => {
    const { messages, sources } = prepare([
        leaf('chatHistory-1', 'hello', 3, 'assistant'),
        leaf('chatHistory-2', 'reply', 4, 'user'),
        leaf('chatHistory-3', 'the lore', 6),
        leaf('chatHistory-4', 'the lore', 8, 'assistant'),
        leaf('chatHistory-5', 'persona', 7, 'user'),
        leaf('chatHistory-6', 'note', 5),
        leaf('chatHistory-7', 'depth', 3),
        leaf('chatHistory-8', 'reply', 4, 'user'),
    ], {}, {
        customDepthWI_4_0: { value: ' the lore ', position: 1, depth: 4, role: 0 },
        PERSONA_DESCRIPTION: { value: 'persona', position: 1, depth: 1, role: 1 },
        '2_floating_prompt': { value: 'note', position: 1, depth: 1, role: 0 },
        DEPTH_PROMPT_0: { value: 'depth', position: 1, depth: 0, role: 0 },
        ignored: { value: 'reply', position: -1, role: 1 },
    });
    const expected = [
        { label: 'Chat History', messages: 2, count: 7 },
        { label: 'World Info (in-chat)', count: 6 },
        { label: 'Chat History', messages: 1, count: 8 },
        { label: 'Persona Description', count: 7, safe: true },
        { label: "Author's Note", count: 5 },
        { label: 'Depth Prompt', count: 3 },
        { label: 'Chat History', messages: 1, count: 4 },
    ];
    assert.deepEqual(chatBreakdown(messages, sources), expected);
    assert.deepEqual(chatBreakdown(messages, sources), expected);
});

test('mixed injections share one estimate and repeated text is not attributed to an injection', () => {
    const { messages, sources } = prepare([
        leaf('chatHistory-1', 'quote', 5, 'user'),
        leaf('chatHistory-2', 'persona\nlore', 9),
        leaf('chatHistory-3', 'quote', 7, 'user'),
    ], {}, {
        customDepthWI_1_0: { value: 'lore', position: 1, depth: 1, role: 0 },
        PERSONA_DESCRIPTION: { value: 'persona', position: 1, depth: 1, role: 0 },
        '2_floating_prompt': { value: 'quote', position: 1, depth: 2, role: 1 },
    });
    assert.deepEqual(chatBreakdown(messages, sources), [
        { label: 'Chat History', messages: 1, count: 5 },
        { label: 'In-Chat Prompt', count: 9, parts: [{ label: 'Persona Description', safe: true }, { label: 'World Info (in-chat)' }] },
        { label: 'Chat History', messages: 1, count: 7 },
    ]);
});

test('enabled absolute prompts keep their names and interrupt history, while adjacent examples share one row', () => {
    const leaves = [
        leaf('newChat', 'Example', 3), leaf('dialogueExamples 0-0', 'User', 4), leaf('dialogueExamples 0-1', 'Bot', 5),
        leaf('chatHistory-1', 'history', 9, 'user'), leaf('chatHistory-2', 'A custom instruction', 6),
        leaf('chatHistory-3', 'Inactive prompt', 4, 'assistant'),
    ];
    const messages = leaves.map(({ content, role }) => ({ content, role }));
    const manager = {
        activeCharacter: { id: 1 },
        messages: { flatten: () => leaves },
        getPromptsForCharacter(character, enabledOnly) {
            assert.equal(character.id, 1);
            assert.equal(enabledOnly, true);
            return [
                { name: 'Writing style', content: 'A custom instruction', role: 'system', injection_position: 1, injection_depth: 1 },
                { name: 'Skip', content: 'Inactive prompt', role: 'assistant', injection_position: 1, injection_depth: 0 },
            ];
        },
        shouldTrigger: (prompt, type) => prompt.name !== 'Skip' && type === 'swipe',
    };
    assert.deepEqual(chatBreakdown(messages, captureChatSources(messages, manager, {}, 'swipe')), [
        { label: 'Chat Examples', count: 12 },
        { label: 'Chat History', count: 9, messages: 1 },
        { label: 'Writing style', custom: true, count: 6 },
        { label: 'Chat History', count: 4, messages: 1 },
    ]);
});

test('only unresolved plain text is returned for tokenization, excluding tools and media', () => {
    const image = [{ type: 'image_url', image_url: { url: 'data:image/png;base64,abc' } }];
    const { messages, sources } = prepare([
        leaf('main', 'invalid estimate', -1),
        leaf('scenario', 'zero', 0),
        leaf('chatHistory-1', image, 83, 'user'),
        leaf('chatHistory-2', image, NaN, 'user'),
        { ...leaf('toolCall-1', undefined, 10, 'assistant'), tool_calls: [{ function: { arguments: 'private' } }] },
        leaf('tool-id', 'result', 6, 'tool'),
    ]);
    assert.deepEqual(chatBreakdown(messages, sources), [
        { label: 'Main Prompt', text: 'invalid estimate', safe: true },
        { label: 'Scenario', count: 0, safe: true },
        { label: 'Chat History', count: 83, messages: 1 },
        { label: 'Chat History', messages: 1 },
        { label: 'Tool Calls', count: 10 },
        { label: 'Tool Result', count: 6 },
    ]);
});

test('missing Prompt Manager still matches the request and falls back to role labels', () => {
    const messages = [{ role: 'assistant', content: 'text' }, { role: 'assistant', tool_calls: [{}] }];
    const sources = captureChatSources(messages, null);
    assert.equal(matchesChatRequest(messages, sources), true);
    assert.deepEqual(chatBreakdown(messages, sources), [
        { label: 'Assistant Message', text: 'text' },
        { label: 'Tool Calls' },
    ]);
});
