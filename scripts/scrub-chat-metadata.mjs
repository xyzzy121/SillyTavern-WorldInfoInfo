#!/usr/bin/env node

import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, mkdir, open, readdir, readFile, realpath, rename, stat } from 'node:fs/promises';
import path from 'node:path';
import { sanitizeReportMetadata } from '../metadata-safety.js';

const args = process.argv.slice(2);
const rootArg = args.indexOf('--root');
const write = args.includes('--write');
if (args.includes('--help') || rootArg < 0 || !args[rootArg + 1]) {
    console.log('Usage: node scripts/scrub-chat-metadata.mjs --root <SillyTavern chat directory> [--write]');
    console.log('Without --write, this only counts chat files that need scrubbing.');
    process.exitCode = args.includes('--help') ? 0 : 2;
} else {
    await main();
}

async function collectChats(directory, files = []) {
    for (const item of await readdir(directory, { withFileTypes: true })) {
        if (item.isSymbolicLink() || item.name.startsWith('.stwii-metadata-backup-')) continue;
        const target = path.join(directory, item.name);
        if (item.isDirectory()) await collectChats(target, files);
        else if (item.isFile() && item.name.toLowerCase().endsWith('.jsonl')) files.push(target);
    }
    return files;
}

async function main() {
    const root = await realpath(args[rootArg + 1]);
    const files = await collectChats(root);
    const backupRoot = path.join(root, `.stwii-metadata-backup-${new Date().toISOString().replace(/[:.]/g, '-')}-${process.pid}`);
    let changed = 0;
    let backedUp = 0;
    let failed = 0;
    for (const file of files) {
        try {
            const before = await stat(file);
            const original = await readFile(file);
            const lineEnd = original.indexOf(10);
            const headerEnd = lineEnd < 0 ? original.length : lineEnd;
            const header = JSON.parse(original.subarray(0, headerEnd).toString('utf8'));
            if (!sanitizeReportMetadata(header?.chat_metadata)) continue;
            changed++;
            if (!write) continue;

            const relative = path.relative(root, file);
            if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Chat path left the selected directory');
            const backup = path.join(backupRoot, relative);
            await mkdir(path.dirname(backup), { recursive: true });
            await copyFile(file, backup, constants.COPYFILE_EXCL);
            if (!(await readFile(backup)).equals(original)) throw new Error('Backup differs from the original; chat was not replaced');
            backedUp++;
            // Do not replace a chat that SillyTavern changed while we inspected it.
            const currentStat = await stat(file);
            const current = await readFile(file);
            if (currentStat.size !== before.size || currentStat.mtimeMs !== before.mtimeMs || !current.equals(original)) {
                throw new Error('Chat changed during the scan; original was backed up but not replaced');
            }
            const cr = headerEnd > 0 && original[headerEnd - 1] === 13 ? '\r' : '';
            const rewritten = Buffer.concat([
                Buffer.from(JSON.stringify(header) + cr, 'utf8'),
                original.subarray(headerEnd),
            ]);
            const temporary = `${file}.stwii-${randomUUID()}.tmp`;
            const handle = await open(temporary, 'wx');
            try { await handle.writeFile(rewritten); } finally { await handle.close(); }
            await rename(temporary, file);
        } catch (error) {
            failed++;
            console.error(`Could not scrub ${file}: ${error.message}`);
        }
    }
    console.log(`${write ? 'Scrubbed' : 'Would scrub'} ${changed} of ${files.length} JSONL chats.`);
    if (write && backedUp) console.log(`${backedUp} original files were copied to ${backupRoot}`);
    if (failed) process.exitCode = 1;
}
