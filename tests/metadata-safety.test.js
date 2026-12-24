import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { entryKey } from '../wi-log-parser.js';
import { isPersistableWorld, REPORT_LIMITS, sanitizeCapturedEvent, sanitizeReportMetadata } from '../metadata-safety.js';

test('private book identities never enter shareable report events', () => {
    assert.equal(isPersistableWorld('9Z Universal Commands'), true);
    for (const world of ['9Z hidden', ' 9Z secret ', 'Z-alice-notes', 'Z-bob-notes']) {
        assert.equal(isPersistableWorld(world), false);
        assert.equal(sanitizeCapturedEvent({ world, uid: 1, primary: 'secret' }), null);
    }
    const event = sanitizeCapturedEvent({
        world: 'Public book', uid: 1, keys: ['unneeded raw key'], comment: 'Shown',
        primary: 'public keyword', secondary: ['other'], captureVersion: 2,
    });
    assert.equal(event.primary, 'public keyword');
    assert.equal(event.comment, 'Shown');
    assert.ok(!Object.hasOwn(event, 'keys'));
});

test('event fields and total stored report data have hard size limits', () => {
    const large = '🙂'.repeat(2000);
    const event = sanitizeCapturedEvent({
        world: 'Public', uid: 1, comment: large, primary: large,
        secondary: [...Array(100)].map((_, index) => `${index}-${'x'.repeat(400)}`),
    });
    assert.ok(Buffer.byteLength(JSON.stringify(event)) <= REPORT_LIMITS.eventBytes);
    assert.equal(event.comment, '');
    assert.equal(event.primary, null);
    assert.ok(event.secondary.length <= REPORT_LIMITS.secondaryKeys);
    assert.equal(sanitizeCapturedEvent({ world: large, uid: 1 }), null);

    const rawEvent = { world: 'Public', uid: 1, primary: 'x'.repeat(500), comment: 'y'.repeat(500) };
    const metadata = {
        stwiiActivationEvents: Array.from({ length: 3000 }, (_, i) => ({ ...rawEvent, uid: i })),
        stwiiBuilds: Array.from({ length: 30 }, (_, i) => ({ runId: i, added: Array.from({ length: 1000 }, (_, uid) => ({ ...rawEvent, uid })) })),
        stwiiLastLoopEntryIds: [Array.from({ length: 10000 }, (_, i) => entryKey('Public', i))],
        stwiiLastLoopCounts: [10000], stwiiLastAddedCount: 1000,
        unrelated: { keep: true },
    };
    assert.equal(sanitizeReportMetadata(metadata), true);
    const owned = Object.fromEntries(Object.entries(metadata).filter(([key]) => key.startsWith('stwii')));
    assert.ok(Buffer.byteLength(JSON.stringify(owned)) <= REPORT_LIMITS.reportBytes);
    assert.ok(metadata.stwiiActivationEvents.length <= REPORT_LIMITS.events);
    assert.ok(metadata.stwiiBuilds.length <= REPORT_LIMITS.builds);
    assert.ok(metadata.stwiiBuilds.every(build => build.added.length <= REPORT_LIMITS.buildEvents));
    assert.deepEqual(metadata.unrelated, { keep: true });
    assert.equal(sanitizeReportMetadata(metadata), false, 'a scrubbed chat is stable on reopen');

    const sparse = { stwiiActivationEvents: Array(1000000) };
    assert.equal(sanitizeReportMetadata(sparse), true);
    assert.deepEqual(sparse.stwiiActivationEvents, []);
});

test('migration removes private metadata and recovers safe legacy keywords before discarding logs', () => {
    const publicEvent = { world: 'Public book', uid: 1 };
    const privateEvent = { world: 'Z-alice-notes', uid: 2, primary: 'private keyword' };
    const metadata = {
        stwiiActivationEvents: [publicEvent, privateEvent],
        stwiiBuilds: [{ runId: 10, added: [publicEvent, privateEvent], logs: [
            '[WI] --- LOOP #1 START ---',
            "[WI] Entry 1 from 'Public book' processing",
            '[WI] Entry 1 activated by primary key match remembered',
            "[WI] Entry 2 from 'Z-alice-notes' processing",
            '[WI] Entry 2 activated by primary key match private keyword',
        ] }],
        stwiiLastLoopEntryIds: [[entryKey('Public book', 1), entryKey('Z-alice-notes', 2)]],
        stwiiLastLoopCounts: [2], stwiiLastAddedCount: 2,
        timedWorldInfo: { keep: true },
    };
    assert.equal(sanitizeReportMetadata(metadata), true);
    assert.equal(metadata.stwiiBuilds[0].added[0].primary, 'remembered');
    assert.equal(metadata.stwiiBuilds[0].added[0].captureVersion, 2);
    assert.deepEqual(metadata.stwiiBuilds[0].logs, []);
    assert.deepEqual(metadata.stwiiBuilds[0].added.map(event => event.world), ['Public book']);
    assert.deepEqual(metadata.stwiiActivationEvents.map(event => event.world), ['Public book']);
    assert.deepEqual(metadata.stwiiLastLoopEntryIds, [[entryKey('Public book', 1)]]);
    assert.deepEqual(metadata.stwiiLastLoopCounts, [1]);
    assert.equal(metadata.stwiiLastAddedCount, 1);
    assert.deepEqual(metadata.timedWorldInfo, { keep: true });
    assert.doesNotMatch(JSON.stringify(metadata), /Z-alice|private keyword/);
});

test('offline scrub previews changes and backs up original JSONL before writing', t => {
    const root = mkdtempSync(path.join(tmpdir(), 'stwii-scrub-'));
    t.after(() => {
        assert.equal(path.dirname(path.resolve(root)), path.resolve(tmpdir()));
        rmSync(root, { recursive: true, force: true });
    });
    const chatDir = path.join(root, 'character');
    const file = path.join(chatDir, 'chat.jsonl');
    mkdirSync(chatDir);
    const original = `${JSON.stringify({ chat_metadata: {
        stwiiBuilds: [{ added: [{ world: '9Z private', uid: 1, primary: 'secret' }], logs: ['private diagnostic'] }],
        stwiiLastAddedCount: 1,
    }, character_name: 'Character' })}\n${JSON.stringify({ name: 'User', mes: 'Message' })}`;
    writeFileSync(file, original);
    const script = fileURLToPath(new URL('../scripts/scrub-chat-metadata.mjs', import.meta.url));
    const preview = execFileSync(process.execPath, [script, '--root', root], { encoding: 'utf8' });
    assert.match(preview, /Would scrub 1 of 1 JSONL chats/);
    assert.equal(readFileSync(file, 'utf8'), original);
    const result = execFileSync(process.execPath, [script, '--root', root, '--write'], { encoding: 'utf8' });
    assert.match(result, /Scrubbed 1 of 1 JSONL chats/);
    const backupDir = readdirSync(root).find(name => name.startsWith('.stwii-metadata-backup-'));
    assert.ok(backupDir);
    assert.equal(readFileSync(path.join(root, backupDir, 'character', 'chat.jsonl'), 'utf8'), original);
    const rewritten = readFileSync(file, 'utf8');
    assert.doesNotMatch(rewritten, /9Z private|secret|private diagnostic/);
    assert.equal(rewritten.split('\n')[1], original.split('\n')[1]);
});
