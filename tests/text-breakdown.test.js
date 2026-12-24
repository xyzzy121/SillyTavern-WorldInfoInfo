import test from 'node:test';
import assert from 'node:assert/strict';
import { captureTextSources, textBreakdown } from '../text-breakdown.js';

function checkRows(prompt, sources, labels) {
    const rows = textBreakdown(prompt, sources);
    assert.equal(rows.map(row => row.text).join(''), prompt);
    assert.deepEqual(rows.map(row => row.label), labels);
    return rows;
}

test('the rendered story determines source order, including reordered fields and omitted card data', () => {
    const storyString = 'The stage\nI fly.\nWorld A\nBe vivid\nA pilot\nWorld B\n';
    const messages = ['Alice: Omitted trait\n', 'Bob: Hello.'];
    const data = {
        storyString, scenario: 'The stage', persona: 'I fly.', description: 'A pilot',
        main: 'Be vivid', personality: 'Omitted trait', worldInfoBefore: 'World A', worldInfoAfter: 'World B',
        mesExmString: 'Sample\n', mesSendString: 'stale', finalMesSend: messages.map(message => ({ message })),
    };
    const prompt = storyString + data.mesExmString + messages.join('');
    const rows = checkRows(prompt, captureTextSources(data), [
        'Scenario', 'Persona Description', 'World Info (before)', 'Main Prompt',
        'Character Description', 'World Info (after)', 'Chat Examples', 'Chat History',
    ]);
    assert.equal(rows.at(-1).messages, 2);
    assert.deepEqual(rows.filter(x => x.safe).map(x => x.text.trim()), ['The stage', 'I fly.', 'Be vivid', 'A pilot']);
});

test('injected blocks interrupt history and nested story fields retain their order', () => {
    const data = {
        storyString: 'Cautious\nNight', personality: 'Cautious', scenario: 'Night',
        finalMesSend: [
            { message: 'Hi\n' }, { message: 'Again\n' },
            { message: 'Cautious\nNight\n', injected: true }, { message: 'Again\n' },
            { message: 'Reminder\nCity lore\n', injected: true }, { message: 'Again\n' },
        ],
    };
    const prompts = {
        __STORY_STRING__: { value: 'Cautious\nNight', position: 1 },
        '2_floating_prompt': { value: 'Reminder', position: 1 },
        customDepthWI_3_0: { value: 'City lore', position: 1 },
    };
    const prompt = data.finalMesSend.map(x => x.message).join('');
    const rows = checkRows(prompt, captureTextSources(data, prompts), [
        'Chat History', 'Character Personality', 'Scenario', 'Chat History', "Author's Note",
        'World Info (in-chat)', 'Chat History',
    ]);
    assert.deepEqual(rows.filter(x => x.messages).map(x => x.messages), [2, 1, 1]);
});

test('a story occupying an entire injected message is split even without wrappers', () => {
    const data = { storyString: 'Brave', personality: 'Brave', finalMesSend: [{ message: 'Brave', injected: true }] };
    checkRows('Brave', captureTextSources(data, { __STORY_STRING__: { value: 'Brave', position: 1 } }), ['Character Personality']);
});

test('before and after anchors resolve actual injections without evaluating filters or printing keys', () => {
    const prompts = {
        '1_memory': { value: 'Remember', position: 2, filter() { throw new Error('Unexpected filter call'); } },
        '2_floating_prompt': { value: 'My persona\nNote', position: 0 },
        'secret-extension-id': { value: 'Extension text', position: 2 },
    };
    const data = {
        storyString: 'Remember\nExtension text\nMain\nMy persona\nNote\n',
        beforeScenarioAnchor: '\nRemember\nExtension text\n', afterScenarioAnchor: '\nMy persona\nNote\n',
        main: 'Main', persona: 'My persona',
    };
    const rows = checkRows(data.storyString, captureTextSources(data, prompts), [
        'Summary', 'Extension Prompt', 'Main Prompt', 'Persona Description', "Author's Note",
    ]);
    assert.deepEqual(rows.filter(x => x.safe).map(x => x.text.trim()), ['Main', 'My persona']);
});

test('snapshot is independent of later edits and omits private host objects', () => {
    const injected = { value: 'Capable pilot', position: 1, extra: 'private' };
    const data = {
        finalMesSend: [{ message: 'User: hi\n', extensionPrompts: ['Guidance\n'] }, { message: 'Capable pilot', injected: true }],
        user: 'private', char: 'private', unused: 'private',
    };
    const sources = captureTextSources(data, { PERSONA_DESCRIPTION: injected });
    data.finalMesSend[0].message = 'changed';
    data.finalMesSend[0].extensionPrompts.length = 0;
    injected.value = 'changed';
    assert.equal(JSON.stringify(sources).includes('private'), false);
    const rows = checkRows('Guidance\nUser: hi\nCapable pilot', sources, ['Extension Prompt', 'Chat History', 'Persona Description']);
    assert.deepEqual(rows.filter(x => x.safe).map(x => x.text.trim()), ['Capable pilot']);
});

test('NovelAI prefixes, post-history instructions and continuation all count once', () => {
    const sources = captureTextSources({
        api: 'novel', naiPreamble: 'Preamble', generatedPromptCache: 'Bot: partial',
        finalMesSend: [{ message: 'Hi\n' }, { message: 'User: Stay in character\n' }],
        jailbreak: 'Stay in character',
    });
    checkRows('<|startoftext|>Preamble\nHi\nUser: Stay in character\nBot: partial', sources,
        ['Other', 'Preamble', 'Chat History', 'Post-History Instructions', 'Continuation']);
});

test('unresolved text and duplicate or overlapping fields do not claim a source', () => {
    const data = {
        main: 'Same', persona: 'Same', description: 'One two', personality: 'two three', scenario: 'Night',
        storyString: 'Same\nOne two three\nNight\n',
    };
    const rows = checkRows('Begin\n' + data.storyString + 'End', captureTextSources(data), ['Other', 'Scenario', 'Other']);
    assert.deepEqual(rows.filter(x => x.safe).map(x => x.text.trim()), ['Night']);
    checkRows('Replaced story', captureTextSources(data), ['Other']);
    checkRows('Same\nSame', captureTextSources({ storyString: 'Same\nSame', description: 'Same' }), ['Other']);
});

test('collapsed newlines preserve the exact final string, including partial request changes', () => {
    const sources = captureTextSources({
        main: 'abc\r\n\r\ndef', worldInfoBefore: 'xyz', storyString: 'abc\r\n\r\ndef\n\nxyz\n',
        finalMesSend: [{ message: 'replaced' }],
    });
    const rows = checkRows('abc\ndef\nxyz\nnew history', sources, ['Main Prompt', 'World Info (before)', 'Other']);
    assert.equal(rows[0].text, 'abc\ndef\n');
});

test('quoted persona text in history does not hide its actual position in the story', () => {
    const sources = captureTextSources({
        persona: 'I fly.', storyString: 'I fly.\n', finalMesSend: [{ message: 'User: I fly.' }],
    });
    checkRows('I fly.\nUser: I fly.', sources, ['Persona Description', 'Chat History']);
    const omitted = captureTextSources({ persona: 'lot', storyString: 'A pilot' });
    checkRows('A pilot', omitted, ['Other']);
});

test('empty or unknown requests remain safe to inspect', () => {
    assert.deepEqual(textBreakdown('', null), []);
    assert.deepEqual(textBreakdown([], null), []);
    checkRows('text', null, ['Other']);
    checkRows('text', captureTextSources({ finalMesSend: [null, {}, { message: 5 }] }), ['Other']);
});
