import { parseDetailsFromLogs, parseEntryKey } from './wi-log-parser.js';

// The limits apply to extension-owned chat metadata, not to the lorebook itself.
export const REPORT_LIMITS = Object.freeze({
    events: 1000,
    builds: 5,
    buildEvents: 500,
    loops: 128,
    loopIds: 2000,
    eventBytes: 2048,
    reportBytes: 2 * 1024 * 1024,
    worldChars: 512,
    fieldChars: 512,
    secondaryKeys: 16,
    legacyLogLines: 2000,
    legacyLogChars: 2048,
    legacyLogBytes: 128 * 1024,
});

const reportKeys = [
    'stwiiActivationEvents', 'stwiiBuilds', 'stwiiLastAddedCount',
    'stwiiLastLoopCounts', 'stwiiLastLoopEntryIds',
];
const encoder = new TextEncoder();
const byteLength = value => encoder.encode(JSON.stringify(value)).byteLength;
const validId = value => (typeof value === 'number' || (typeof value === 'string' && value.length <= 16 && /^\d+$/.test(value)))
    && Number.isSafeInteger(Number(value)) && Number(value) >= 0;
const validCount = value => Number.isSafeInteger(value) && value >= 0;
const boundedText = (value, max = REPORT_LIMITS.fieldChars) => typeof value === 'string' && value.length <= max ? value : null;

/** Names scoped to a user or to 9Z must never be written to a shareable chat. */
export function isPersistableWorld(world) {
    if (typeof world !== 'string' || world.length > REPORT_LIMITS.worldChars) return false;
    const name = world.trim();
    return name === '9Z Universal Commands' || (!name.startsWith('9Z') && !name.startsWith('Z-'));
}

/** Reduce one captured event to the fields the report actually reads. */
export function sanitizeCapturedEvent(event) {
    if (!event || typeof event !== 'object' || Array.isArray(event)
        || !isPersistableWorld(event.world) || !validId(event.uid)) return null;
    const clean = { world: event.world, uid: event.uid };
    if (validCount(event.ts)) clean.ts = event.ts;
    if (typeof event.comment === 'string') clean.comment = boundedText(event.comment) ?? '';
    if (typeof event.constant === 'boolean') clean.constant = event.constant;
    if (typeof event.vectorized === 'boolean') clean.vectorized = event.vectorized;
    if (Object.hasOwn(event, 'primary')) clean.primary = boundedText(event.primary);
    if (Array.isArray(event.secondary)) {
        clean.secondary = event.secondary.slice(0, REPORT_LIMITS.secondaryKeys * 4)
            .filter(value => typeof value === 'string' && value.length > 0
            && value.length <= REPORT_LIMITS.fieldChars).slice(0, REPORT_LIMITS.secondaryKeys);
    }
    if (typeof event.logic === 'string') clean.logic = boundedText(event.logic, 64);
    if (typeof event.reason === 'string') clean.reason = boundedText(event.reason, 64);
    if (validCount(event.captureVersion)) clean.captureVersion = event.captureVersion;
    if (validCount(event.runId) || event.runId === null) clean.runId = event.runId;

    while (byteLength(clean) > REPORT_LIMITS.eventBytes && clean.secondary?.length) clean.secondary.pop();
    if (byteLength(clean) > REPORT_LIMITS.eventBytes) delete clean.comment;
    if (byteLength(clean) > REPORT_LIMITS.eventBytes) clean.primary = null;
    return byteLength(clean) <= REPORT_LIMITS.eventBytes ? clean : null;
}

function sameValue(left, right) {
    if (left === right) return true;
    if (!left || !right || typeof left !== 'object' || typeof right !== 'object'
        || Array.isArray(left) !== Array.isArray(right)) return false;
    if (Array.isArray(left) && left.length !== right.length) return false;
    const a = Object.keys(left);
    const b = Object.keys(right);
    return a.length === b.length && a.every(key => Object.hasOwn(right, key) && sameValue(left[key], right[key]));
}

export function safeLegacyLogs(logs) {
    if (!Array.isArray(logs) || logs.length > REPORT_LIMITS.legacyLogLines) return null;
    let bytes = 0;
    for (const line of logs) {
        if (typeof line !== 'string' || line.length > REPORT_LIMITS.legacyLogChars) return null;
        bytes += encoder.encode(line).byteLength;
        if (bytes > REPORT_LIMITS.legacyLogBytes) return null;
    }
    return logs;
}

function cleanEvents(events, max, logs = null) {
    if (!Array.isArray(events)) return [];
    const recent = events.slice(-max);
    const counts = new Map();
    if (logs) {
        for (const event of recent) {
            if (!isPersistableWorld(event?.world) || !validId(event?.uid)) continue;
            const key = JSON.stringify([event.world, Number(event.uid)]);
            counts.set(key, (counts.get(key) ?? 0) + 1);
        }
    }
    return recent.map(event => {
        let candidate = event;
        if (logs && event?.captureVersion !== 2 && isPersistableWorld(event?.world) && validId(event?.uid)
            && counts.get(JSON.stringify([event.world, Number(event.uid)])) === 1) {
            const details = parseDetailsFromLogs(logs, event.uid, event.world);
            if (details) {
                candidate = {
                    ...event,
                    primary: event.primary || details.primary,
                    secondary: Array.isArray(event.secondary) && event.secondary.length ? event.secondary : details.secondary,
                    logic: event.logic || details.logic,
                    captureVersion: 2,
                };
            }
        }
        return sanitizeCapturedEvent(candidate);
    }).filter(Boolean);
}

function cleanBuilds(builds) {
    if (!Array.isArray(builds)) return [];
    return builds.slice(-REPORT_LIMITS.builds).filter(build => build && typeof build === 'object' && !Array.isArray(build)).map(build => {
        const clean = {};
        if (validCount(build.runId)) clean.runId = build.runId;
        if (validCount(build.startedAt)) clean.startedAt = build.startedAt;
        const logs = safeLegacyLogs(build.logs);
        clean.added = cleanEvents(build.added, REPORT_LIMITS.buildEvents, logs);
        // New captures already have structured fields. Raw diagnostics can carry
        // names and keywords from private books even when they never activate.
        if (Object.hasOwn(build, 'logs')) clean.logs = [];
        return clean;
    });
}

function cleanLoopIds(loops) {
    if (!Array.isArray(loops)) return [];
    let remaining = REPORT_LIMITS.loopIds;
    return loops.slice(0, REPORT_LIMITS.loops).map(ids => {
        if (!Array.isArray(ids)) return null;
        const clean = [];
        for (const id of ids.slice(0, REPORT_LIMITS.loopIds)) {
            if (remaining === 0) break;
            if (typeof id !== 'string' || id.length > REPORT_LIMITS.worldChars + 32) continue;
            const parsed = parseEntryKey(id);
            if (!parsed || !isPersistableWorld(parsed.world)) continue;
            clean.push(id);
            remaining--;
        }
        return clean;
    });
}

function reportBytes(fields) {
    return byteLength(fields);
}

/** Scrub existing captures in place. Return true only when a chat save is needed. */
export function sanitizeReportMetadata(metadata) {
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)
        || !reportKeys.some(key => Object.hasOwn(metadata, key))) return false;

    const fields = {};
    if (Object.hasOwn(metadata, 'stwiiActivationEvents')) {
        fields.stwiiActivationEvents = cleanEvents(metadata.stwiiActivationEvents, REPORT_LIMITS.events);
    }
    if (Object.hasOwn(metadata, 'stwiiBuilds')) fields.stwiiBuilds = cleanBuilds(metadata.stwiiBuilds);
    if (Object.hasOwn(metadata, 'stwiiLastLoopEntryIds')) {
        fields.stwiiLastLoopEntryIds = cleanLoopIds(metadata.stwiiLastLoopEntryIds);
    }
    if (Object.hasOwn(metadata, 'stwiiLastLoopCounts')) {
        const old = Array.isArray(metadata.stwiiLastLoopCounts) ? metadata.stwiiLastLoopCounts : [];
        fields.stwiiLastLoopCounts = old.slice(0, REPORT_LIMITS.loops).map((count, index) => {
            const ids = fields.stwiiLastLoopEntryIds?.[index];
            return Array.isArray(ids) ? ids.length : 0;
        });
    }
    if (Object.hasOwn(metadata, 'stwiiLastAddedCount')) {
        const old = metadata.stwiiLastAddedCount;
        if (old === 0) fields.stwiiLastAddedCount = 0;
        else if (fields.stwiiBuilds?.length) fields.stwiiLastAddedCount = fields.stwiiBuilds.at(-1).added.length;
        else if (Array.isArray(metadata.stwiiActivationEvents)) {
            const slots = validCount(old) ? metadata.stwiiActivationEvents.slice(-old) : metadata.stwiiActivationEvents;
            fields.stwiiLastAddedCount = cleanEvents(slots, REPORT_LIMITS.events).length;
        } else fields.stwiiLastAddedCount = 0;
    }

    // Preserve ordinary reports. For exceptional captures, discard optional
    // loop detail first, then oldest history, before touching the latest build.
    if (reportBytes(fields) > REPORT_LIMITS.reportBytes) {
        if (fields.stwiiLastLoopEntryIds) fields.stwiiLastLoopEntryIds = [];
        if (fields.stwiiLastLoopCounts) fields.stwiiLastLoopCounts = [];
        while (reportBytes(fields) > REPORT_LIMITS.reportBytes && fields.stwiiBuilds?.length > 1) {
            const removed = fields.stwiiBuilds.shift();
            if (removed.runId != null && fields.stwiiActivationEvents) {
                fields.stwiiActivationEvents = fields.stwiiActivationEvents.filter(event => event.runId !== removed.runId);
            }
        }
        while (reportBytes(fields) > REPORT_LIMITS.reportBytes && fields.stwiiActivationEvents?.length) {
            fields.stwiiActivationEvents.splice(0, Math.max(1, Math.ceil(fields.stwiiActivationEvents.length / 4)));
        }
        while (reportBytes(fields) > REPORT_LIMITS.reportBytes && fields.stwiiBuilds?.at(-1)?.added.length) {
            const added = fields.stwiiBuilds.at(-1).added;
            added.splice(0, Math.max(1, Math.ceil(added.length / 4)));
            if (Object.hasOwn(fields, 'stwiiLastAddedCount')) fields.stwiiLastAddedCount = added.length;
        }
    }

    let changed = false;
    for (const [key, value] of Object.entries(fields)) {
        if (!sameValue(metadata[key], value)) {
            metadata[key] = value;
            changed = true;
        }
    }
    return changed;
}
