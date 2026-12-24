import { entryKey, normalizeEntryKey, parseEntryKey, parseDetailsFromLogs, WiLogTracker } from './wi-log-parser.js';
import { createPromptBreakdown } from './prompt-breakdown.js';
import { isPersistableWorld, REPORT_LIMITS, safeLegacyLogs, sanitizeCapturedEvent, sanitizeReportMetadata } from './metadata-safety.js';
import { chat, chat_metadata, event_types, eventSource, extension_prompts, extension_prompt_types, getCurrentChatId, isChatSaving, saveMetadata, saveSettingsDebounced } from '../../../../script.js';
import { metadata_keys, NOTE_MODULE_NAME } from '../../../authors-note.js';
import { extension_settings } from '../../../extensions.js';
import { promptManager } from '../../../openai.js';
import { SlashCommand } from '../../../slash-commands/SlashCommand.js';
import { SlashCommandParser } from '../../../slash-commands/SlashCommandParser.js';
import { delay, uuidv4 } from '../../../utils.js';
import { getTokenCountAsync } from '../../../tokenizers.js';
import { world_info_position } from '../../../world-info.js';
import { isAdmin, getCurrentUserHandle } from '../../../user.js';
import { Popup, POPUP_TYPE } from '../../../popup.js';

const STWII = (window.STWII ||= {});
let reconcileActiveChat = null;
STWII.MAX_ACTIVATION_EVENTS = REPORT_LIMITS.events;
STWII.MAX_BUILDS = REPORT_LIMITS.builds;
const checkedMetadata = new WeakSet();

const CHAT_REPORT_KEYS = [
    'stwiiActivationEvents',
    'stwiiBuilds',
    'stwiiLastAddedCount',
    'stwiiLastLoopCounts',
    'stwiiLastLoopEntryIds',
];

function prepareChatCleanup() {
    const generation = extension_settings.worldInfoInfo?.cleanupGeneration;
    const chatId = getCurrentChatId();
    if (chatId == null || chatId === '') return null;
    const metadata = chat_metadata;
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
    let changed = false;
    if (typeof generation === 'string' && generation.length && metadata.stwiiDataGeneration !== generation) {
        for (const key of CHAT_REPORT_KEYS) delete metadata[key];
        metadata.stwiiDataGeneration = generation;
        changed = true;
    }
    if (!checkedMetadata.has(metadata)) {
        changed = sanitizeReportMetadata(metadata) || changed;
        checkedMetadata.add(metadata);
    }
    if (!changed) return null;
    return { metadata, chatId, generation };
}

function persistChatCleanup(cleanup) {
    if (!cleanup) return Promise.resolve();
    return Promise.resolve().then(() => {
        if (chat_metadata !== cleanup.metadata || getCurrentChatId() !== cleanup.chatId
            || extension_settings.worldInfoInfo?.cleanupGeneration !== cleanup.generation) return;
        // The host save helper waits for other saves, then selects the global
        // chat. Avoid entering that wait with a migration for a particular chat.
        // If busy, normal chat saving or a later reopen will persist/retry it.
        if (isChatSaving) return;
        return saveMetadata();
    });
}

function pushBounded(arr, item, max) {
    try {
        arr.push(item);
        if (arr.length > max) arr.splice(0, arr.length - max);
    } catch {}
}
function trimBuilds() {
    try {
        const builds = chat_metadata.stwiiBuilds;
        if (!Array.isArray(builds)) return;
        while (builds.length > STWII.MAX_BUILDS) {
            const removed = builds.shift();
            if (removed && removed.runId != null && Array.isArray(chat_metadata.stwiiActivationEvents)) {
                chat_metadata.stwiiActivationEvents = chat_metadata.stwiiActivationEvents.filter(e => e?.runId !== removed.runId);
            }
        }
    } catch {}
}

function getRemainingSticky(entry, messageCount) {
    // Use the host's timed-effect key, which differs from our report IDs.
    // Activation has already loaded the entry and populated this metadata.
    const end = chat_metadata.timedWorldInfo?.sticky?.[`${entry.world}.${entry.uid}`]?.end;
    return Number.isFinite(end) ? Math.max(0, Math.trunc(end - messageCount)) : 0;
}

function getWorldVisibilityFilter() {
    if (isAdmin()) return () => true;
    const handle = (typeof getCurrentUserHandle === 'function' ? getCurrentUserHandle() : '').trim();
    return world => {
        const name = (typeof world === 'string' ? world : '').trim();
        if (name === '9Z Universal Commands') return true;
        const owner = name.match(/^Z-([^-\s]+)(?:-|$)/)?.[1];
        return owner ? owner === handle : !name.startsWith('9Z');
    };
}

const strategy = {
    constant: '🔵',
    normal: '🟢',
    vectorized: '🔗',
};
const getStrategy = (entry)=>{
    if (entry.constant === true) {
        return 'constant';
    } else if (entry.vectorized === true) {
        return 'vectorized';
    } else {
        return 'normal';
    }
};

const init = ()=>{
    if (window.STWII?.initialized) return;
    STWII.initialized = true;
    let generationType;
    let generationRevision = 0;
    let pendingAuthorNote = null;
    let currentAuthorNote = null;
    let boundMetadata = chat_metadata;
    let boundChatId = getCurrentChatId();
    const onGenerationStarted = genType => {
        ensureCurrentChatData();
        generationType = genType;
        generationRevision++;
        pendingAuthorNote = null;
    };
    const onGenerationEnded = () => {
        breakdown.end();
        pendingAuthorNote = null;
        generationType = undefined;
        generationRevision++;
    };
    const generationEndEvents = [...new Set([event_types.GENERATION_ENDED, event_types.GENERATION_STOPPED].filter(Boolean))];
    eventSource.on(event_types.GENERATION_STARTED, onGenerationStarted);
    for (const name of generationEndEvents) eventSource.on(name, onGenerationEnded);
    // One-time retention trimming on init
    try {
        if (Array.isArray(chat_metadata.stwiiActivationEvents) && chat_metadata.stwiiActivationEvents.length > STWII.MAX_ACTIVATION_EVENTS) {
            chat_metadata.stwiiActivationEvents.splice(0, chat_metadata.stwiiActivationEvents.length - STWII.MAX_ACTIVATION_EVENTS);
        }
        if (Array.isArray(chat_metadata.stwiiBuilds)) {
            trimBuilds();
        }
    } catch {}
    const trigger = document.createElement('div'); {
        trigger.classList.add('stwii--trigger');
        trigger.classList.add('fa-solid', 'fa-fw', 'fa-book-atlas');
        trigger.title = 'Active WI\n---\nright click for options';
        trigger.addEventListener('click', ()=>{
            panel.classList.toggle('stwii--isActive');
            requestAnimationFrame(ensurePanelsVisible);
        });
        trigger.addEventListener('contextmenu', (evt)=>{
            evt.preventDefault();
            configPanel.classList.toggle('stwii--isActive');
            requestAnimationFrame(ensurePanelsVisible);
        });
        document.body.append(trigger);
    }
    const panel = document.createElement('div'); {
        panel.classList.add('stwii--panel');
        panel.innerHTML = '?';
        document.body.append(panel);
    }
    const configPanel = document.createElement('div'); {
        configPanel.classList.add('stwii--panel');
        const rowGroup = document.createElement('label'); {
            rowGroup.classList.add('stwii--configRow');
            rowGroup.title = 'Group entries by World Info book';
            const cb = document.createElement('input'); {
                cb.type = 'checkbox';
                cb.checked = extension_settings.worldInfoInfo?.group ?? true;
                cb.addEventListener('click', ()=>{
                    if (!extension_settings.worldInfoInfo) {
                        extension_settings.worldInfoInfo = {};
                    }
                    extension_settings.worldInfoInfo.group = cb.checked;
                    updatePanel(currentEntryList);
                    saveSettingsDebounced();
                });
                rowGroup.append(cb);
            }
            const lbl = document.createElement('div'); {
                lbl.textContent = 'Group by book';
                rowGroup.append(lbl);
            }
            configPanel.append(rowGroup);
        }
        const orderRow = document.createElement('label'); {
            orderRow.classList.add('stwii--configRow');
            orderRow.title = 'Show in insertion depth / order instead of alphabetically';
            const cb = document.createElement('input'); {
                cb.type = 'checkbox';
                cb.checked = extension_settings.worldInfoInfo?.order ?? true;
                cb.addEventListener('click', ()=>{
                    if (!extension_settings.worldInfoInfo) {
                        extension_settings.worldInfoInfo = {};
                    }
                    extension_settings.worldInfoInfo.order = cb.checked;
                    updatePanel(currentEntryList);
                    saveSettingsDebounced();
                });
                orderRow.append(cb);
            }
            const lbl = document.createElement('div'); {
                lbl.textContent = 'Show in order';
                orderRow.append(lbl);
            }
            configPanel.append(orderRow);
        }
        const mesRow = document.createElement('label'); {
            mesRow.classList.add('stwii--configRow');
            mesRow.title = 'Indicate message history (only when ungrouped and shown in order)';
            const cb = document.createElement('input'); {
                cb.type = 'checkbox';
                cb.checked = extension_settings.worldInfoInfo?.mes ?? true;
                cb.addEventListener('click', ()=>{
                    if (!extension_settings.worldInfoInfo) {
                        extension_settings.worldInfoInfo = {};
                    }
                    extension_settings.worldInfoInfo.mes = cb.checked;
                    updatePanel(currentEntryList);
                    saveSettingsDebounced();
                });
                mesRow.append(cb);
            }
            const lbl = document.createElement('div'); {
                lbl.textContent = 'Show messages';
                mesRow.append(lbl);
            }
            configPanel.append(mesRow);
        }
        // Drag-to-move toggle
        const dragRow = document.createElement('label'); {
            dragRow.classList.add('stwii--configRow');
            dragRow.title = 'Allow dragging the book icon to reposition it';
            const cb = document.createElement('input'); {
                cb.type = 'checkbox';
                cb.checked = extension_settings.worldInfoInfo?.drag ?? false;
                cb.addEventListener('click', ()=>{
                    if (!extension_settings.worldInfoInfo) extension_settings.worldInfoInfo = {};
                    const wasEnabled = !!extension_settings.worldInfoInfo.drag;
                    extension_settings.worldInfoInfo.drag = cb.checked;

                    // If enabling for the first time and no saved position, convert current visual spot
                    const hasSaved = !!extension_settings.worldInfoInfo.triggerPos;
                    if (cb.checked && !wasEnabled && !hasSaved) {
                        materializeDefaultPosition();
                    }
                    saveSettingsDebounced();
                });
                dragRow.append(cb);
            }
            const lbl = document.createElement('div'); {
                lbl.textContent = 'Enable drag to move';
                dragRow.append(lbl);
            }
            configPanel.append(dragRow);
        }
        // Reset position row
        const resetRow = document.createElement('div'); {
            resetRow.classList.add('stwii--configRow');
            resetRow.title = 'Reset the book icon position to default';
            resetRow.style.userSelect = 'none';
            const resetLbl = document.createElement('div'); {
                resetLbl.textContent = 'Reset position';
                resetRow.append(resetLbl);
            }
            resetRow.addEventListener('click', ()=>{
                resetWiTriggerPosition(trigger);
            });
            configPanel.append(resetRow);
        }
        document.body.append(configPanel);
        STWII.trigger = trigger; STWII.panel = panel; STWII.configPanel = configPanel;
    }

    let placementFrame = null;
    let disposed = false;
    // Default positions need the same viewport protection as saved positions.
    reconcileTriggerPosition();
    schedulePlacement();

    // Drag-to-move handlers and helpers
    function clamp(val, min, max) {
        return Math.max(min, Math.min(max, val));
    }

    function getVisibleViewport() {
        const viewport = window.visualViewport;
        const valid = viewport && Number.isFinite(viewport.width) && viewport.width > 0
            && Number.isFinite(viewport.height) && viewport.height > 0;
        const left = valid && Number.isFinite(viewport.offsetLeft) ? viewport.offsetLeft : 0;
        const top = valid && Number.isFinite(viewport.offsetTop) ? viewport.offsetTop : 0;
        const width = valid ? viewport.width : window.innerWidth;
        const height = valid ? viewport.height : window.innerHeight;
        return { left, top, width, height, right: left + width, bottom: top + height };
    }

    function setFixedPosition(element, left, top) {
        element.style.position = 'fixed';
        element.style.left = left + 'px';
        element.style.top = top + 'px';
        element.style.right = 'auto';
        element.style.bottom = 'auto';
        // A transformed root or theme can change the fixed containing block.
        // Saved positions and viewport bounds are measured client coordinates.
        const rect = element.getBoundingClientRect();
        element.style.left = (left + left - rect.left) + 'px';
        element.style.top = (top + top - rect.top) + 'px';
    }

    function reconcileTriggerPosition(triggerEl = trigger) {
        const bounds = getVisibleViewport();
        const pos = extension_settings.worldInfoInfo?.triggerPos;
        const hasSaved = pos && Number.isFinite(pos.left) && Number.isFinite(pos.top);
        const rect = triggerEl.getBoundingClientRect();
        const width = rect.width || triggerEl.offsetWidth;
        const height = rect.height || triggerEl.offsetHeight;
        const styles = getComputedStyle(triggerEl);
        const safeInset = name => {
            const value = Number.parseFloat(styles.getPropertyValue(name));
            return Number.isFinite(value) ? Math.max(0, value) : 0;
        };
        const desiredLeft = hasSaved ? pos.left : bounds.left + 8 + safeInset('--stwii-safe-left');
        const desiredTop = hasSaved ? pos.top : bounds.bottom - height - 8 - safeInset('--stwii-safe-bottom');
        const left = clamp(desiredLeft, bounds.left, Math.max(bounds.left, bounds.right - width));
        const top = clamp(desiredTop, bounds.top, Math.max(bounds.top, bounds.bottom - height));
        setFixedPosition(triggerEl, left, top);
        if (hasSaved && (left !== pos.left || top !== pos.top)) {
            pos.left = left;
            pos.top = top;
            saveSettingsDebounced();
        }
    }

    function reconcilePlacement() {
        if (disposed) return;
        reconcileTriggerPosition();
        ensurePanelsVisible();
    }

    function schedulePlacement() {
        if (disposed || placementFrame !== null) return;
        placementFrame = requestAnimationFrame(() => {
            placementFrame = null;
            reconcilePlacement();
        });
    }

    function resetWiTriggerPosition(triggerEl = trigger) {
        if (disposed) return;
        if (!extension_settings.worldInfoInfo) extension_settings.worldInfoInfo = {};
        delete extension_settings.worldInfoInfo.triggerPos;
        dragging = false;
        trigger.style.touchAction = '';
        reconcileTriggerPosition(triggerEl);
        ensurePanelsVisible();
        schedulePlacement();
        saveSettingsDebounced();
    }
    STWII.resetWiTriggerPosition = resetWiTriggerPosition;

    // Feature-detect CSS Anchor Positioning
    function supportsAnchors() {
        return CSS.supports?.('position-anchor: --x') && CSS.supports?.('anchor-name: --x');
    }

    // Measure and place a panel near the trigger, clamped to viewport
    function placePanelNearTrigger(panelEl, triggerEl, gap = 0) {
        if (!panelEl || !triggerEl) return;
        const bounds = getVisibleViewport();

        // Temporarily show to measure when hidden
        const wasHidden = getComputedStyle(panelEl).display === 'none';
        if (wasHidden) {
            panelEl.style.visibility = 'hidden';
            panelEl.style.display = 'flex';
        }

        // Use fixed positioning for robust viewport math
        panelEl.style.position = 'fixed';

        const tr = triggerEl.getBoundingClientRect();
        const pw = panelEl.offsetWidth || 300;
        const ph = panelEl.offsetHeight || 200;

        // Prefer right side, flip to left if overflowing
        let left = tr.right + gap;
        if (left + pw > bounds.right - 4) {
            left = tr.left - pw - gap;
        }
        left = clamp(left, bounds.left + 4, Math.max(bounds.left + 4, bounds.right - pw - 4));

        // Align top with trigger, clamp vertically
        const top = clamp(tr.top, bounds.top + 4, Math.max(bounds.top + 4, bounds.bottom - ph - 4));

        // Apply placement
        setFixedPosition(panelEl, left, top);

        if (wasHidden) {
            panelEl.style.visibility = '';
            panelEl.style.display = ''; // back to CSS control (.stwii--isActive)
        }
    }

    // Ensure visible placement for panels when toggled/dragged/resized
    function ensurePanelsVisible() {
        const bounds = getVisibleViewport();
        const isActive = (el) => !!el && el.classList.contains('stwii--isActive');
        const isOffscreen = (r) => (r.left < bounds.left) || (r.right > bounds.right) || (r.top < bounds.top) || (r.bottom > bounds.bottom);
        const rectDistancePx = (a, b) => {
            const dx = Math.max(0, Math.max(a.left - b.right, b.left - a.right));
            const dy = Math.max(0, Math.max(a.top - b.bottom, b.top - a.bottom));
            return Math.hypot(dx, dy);
        };

        // Some browsers may pass CSS.supports() but still fail to anchor; treat "far from trigger" as failure.
        const anchorSupported = supportsAnchors();
        const tr = trigger.getBoundingClientRect();
        const maxAnchorDistancePx = 96;

        const ensure = (el) => {
            el.style.setProperty('--stwii-visible-width', Math.max(0, bounds.width - 8) + 'px');
            el.style.setProperty('--stwii-visible-height', Math.max(0, bounds.height - 8) + 'px');
            if (!isActive(el)) return;
            const r = el.getBoundingClientRect();
            const farFromTrigger = rectDistancePx(r, tr) > maxAnchorDistancePx;
            if (isOffscreen(r) || (!anchorSupported) || farFromTrigger) {
                // If we need JS placement, disable any anchor positioning that might be partially applied.
                el.style.setProperty('position-anchor', 'none');
                el.style.setProperty('position-area', 'auto');
                el.style.setProperty('position-try-fallbacks', 'none');
                placePanelNearTrigger(el, trigger);
            }
        };

        ensure(panel);
        ensure(configPanel);
    }

    function materializeDefaultPosition() {
        reconcileTriggerPosition();
        const rect = trigger.getBoundingClientRect();
        const left = rect.left;
        const top = rect.top;
        if (!extension_settings.worldInfoInfo) extension_settings.worldInfoInfo = {};
        extension_settings.worldInfoInfo.triggerPos = { left, top };
    }

    let dragging = false;
    let dragStartX = 0, dragStartY = 0;
    let baseLeft = 0, baseTop = 0;
    let movedEnough = false;
    let suppressNextClick = false;

    function onPointerDown(e) {
        if (!(extension_settings.worldInfoInfo?.drag)) return; // dragging disabled
        if (e.button !== 0 && e.pointerType !== 'touch') return; // left mouse or touch
        dragging = true;
        movedEnough = false;
        dragStartX = e.clientX;
        dragStartY = e.clientY;

        // compute current position
        const rect = trigger.getBoundingClientRect();
        baseLeft = rect.left;
        baseTop = rect.top;

        trigger.style.touchAction = 'none';
        trigger.setPointerCapture?.(e.pointerId);
        e.preventDefault();
    }

    function onPointerMove(e) {
        if (!dragging) return;
        const dx = e.clientX - dragStartX;
        const dy = e.clientY - dragStartY;
        if (!movedEnough && (Math.abs(dx) > 4 || Math.abs(dy) > 4)) movedEnough = true;

        const bounds = getVisibleViewport();
        const rect = trigger.getBoundingClientRect();
        const newLeft = clamp(baseLeft + dx, bounds.left, Math.max(bounds.left, bounds.right - rect.width));
        const newTop = clamp(baseTop + dy, bounds.top, Math.max(bounds.top, bounds.bottom - rect.height));

        // switch to top/left based positioning
        setFixedPosition(trigger, newLeft, newTop);
    }

    function endDrag(e) {
        if (!dragging) return;
        dragging = false;
        trigger.releasePointerCapture?.(e.pointerId);
        trigger.style.touchAction = '';

        // persist if moved
        if (movedEnough) {
            const rect = trigger.getBoundingClientRect();
            if (!extension_settings.worldInfoInfo) extension_settings.worldInfoInfo = {};
            extension_settings.worldInfoInfo.triggerPos = { left: rect.left, top: rect.top };
            saveSettingsDebounced();
            suppressNextClick = true;
            setTimeout(() => suppressNextClick = false, 250);
        }

        // Re-place open panels after drag
        schedulePlacement();
    }

    trigger.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', endDrag);
    window.addEventListener('pointercancel', endDrag);

    // Prevent click toggle if a drag just occurred (capture phase)
    trigger.addEventListener('click', (e) => {
        if (suppressNextClick) {
            e.stopImmediatePropagation();
            e.preventDefault();
        }
    }, true);

    const onViewportChange = () => {
        reconcilePlacement();
        schedulePlacement();
    };
    const visualViewport = window.visualViewport;
    window.addEventListener('resize', onViewportChange);
    visualViewport?.addEventListener('resize', onViewportChange);
    visualViewport?.addEventListener('scroll', onViewportChange);

    let entries = [];

    let count = -1;
    let badgeRevision = 0;
    const updateBadge = async(newEntries)=>{
        if (disposed) return;
        const revision = ++badgeRevision;
        const previousCount = count;
        const previousEntries = new Set(entries);
        const changed = count !== newEntries.length || newEntries.some(key => !previousEntries.has(key));
        count = newEntries.length;
        entries = [...newEntries];
        trigger.setAttribute('data-stwii--badge-count', String(count));
        trigger.classList.remove('stwii--badge-out', 'stwii--badge-in', 'stwii--badge-bounce');
        if (!changed) return;
        const animation = count === 0 ? 'stwii--badge-out' : previousCount === 0 ? 'stwii--badge-in' : 'stwii--badge-bounce';
        trigger.classList.add(animation);
        await delay(animation === 'stwii--badge-bounce' ? 1010 : 510);
        if (disposed || revision !== badgeRevision) return;
        trigger.classList.remove(animation);
    };
    let currentEntryList = [];
    let hiddenEntriesActive = false;
    let currentChat = [];
    let tokenRevision = 0;
    let tokenCounts = new Map();
    let tokenTotalLabel;
    let tokenBookLabels = [];
    const tokenTooltip = 'Estimate of activated lorebook content using the current model tokenizer, which may be remote. The total sums per-book estimates. Later regex, prompt formatting, and insertion rules can change the final model input.';
    const tokenNumberFormat = new Intl.NumberFormat();

    function formatTokenCount(state) {
        if (!state || state.status === 'counting') return 'Counting…';
        if (state.status === 'unavailable') return 'Unavailable';
        return state.count === 0 ? '0 tokens' : `≈${tokenNumberFormat.format(state.count)} tokens`;
    }

    function updateTokenLabels() {
        const isVisibleWorld = getWorldVisibilityFilter();
        const states = [...tokenCounts].filter(([world]) => isVisibleWorld(world)).map(([, state]) => state);
        const total = states.some(state => state.status === 'unavailable') ? { status: 'unavailable' }
            : states.some(state => state.status === 'counting') ? { status: 'counting' }
                : { status: 'ready', count: states.reduce((sum, state) => sum + state.count, 0) };
        if (tokenTotalLabel) tokenTotalLabel.textContent = `Loaded lore: ${formatTokenCount(total)}`;
        for (const { world, element } of tokenBookLabels) {
            element.textContent = isVisibleWorld(world) ? formatTokenCount(tokenCounts.get(world)) : '';
        }
        schedulePlacement();
    }

    function createTokenLabel(world) {
        const element = document.createElement('span');
        element.classList.add('stwii--token-count');
        element.dataset.world = world;
        element.title = tokenTooltip;
        element.textContent = formatTokenCount(tokenCounts.get(world));
        tokenBookLabels.push({ world, element });
        return element;
    }

    function prepareTokenCounts(entryList) {
        const revision = ++tokenRevision;
        const isVisibleWorld = getWorldVisibilityFilter();
        const contents = new Map();
        for (const entry of entryList) {
            if (!isVisibleWorld(entry.world)) continue;
            if (!contents.has(entry.world)) contents.set(entry.world, []);
            if (typeof entry.content === 'string' && entry.content.length) contents.get(entry.world).push(entry.content);
        }
        tokenCounts = new Map([...contents].map(([world, texts]) => [world,
            { status: texts.length ? 'counting' : 'ready', count: 0 },
        ]));
        for (const [world, texts] of contents) {
            if (!texts.length) continue;
            // Defer work so activation rendering and generation never await tokenization.
            Promise.resolve().then(() => {
                if (revision !== tokenRevision) return;
                return getTokenCountAsync(texts.join('\n'));
            }).then(count => {
                if (revision !== tokenRevision) return;
                if (!Number.isFinite(count) || count < 0) throw new Error('Invalid token count');
                tokenCounts.set(world, { status: 'ready', count: Math.trunc(count) });
                updateTokenLabels();
            }).catch(() => {
                if (revision !== tokenRevision) return;
                tokenCounts.set(world, { status: 'unavailable', count: 0 });
                updateTokenLabels();
            });
        }
    }

    function clearActiveEntries() {
        tokenRevision++;
        tokenCounts = new Map();
        hiddenEntriesActive = false;
        currentEntryList = [];
        currentChat = [];
        currentAuthorNote = null;
        pendingAuthorNote = null;
        updateBadge([]);
        updatePanel([], true);
    }

    const onWorldInfoActivated = (entryList)=>{
        if (disposed) return;
        ensureCurrentChatData();
        const isVisibleWorld = getWorldVisibilityFilter();
        hiddenEntriesActive = entryList.some(entry => entry?.disable !== true && !isVisibleWorld(entry?.world));
        if (extension_settings.worldInfoInfo?.showPromptBreakdown === true) {
            const hidden = entryList.filter(entry => entry?.disable !== true && !isVisibleWorld(entry?.world));
            if (hidden.length) breakdown.markRestricted(hidden.some(entry => entry.position === world_info_position.outlet));
        }
        currentChat = chat.map(message => ({ ...message }));
        if (generationType === 'swipe') currentChat.pop();
        currentAuthorNote = pendingAuthorNote?.metadata === chat_metadata
            && pendingAuthorNote.chatId === getCurrentChatId()
            && pendingAuthorNote.revision === generationRevision ? pendingAuthorNote.note : null;
        pendingAuthorNote = null;
        const messageCount = chat.filter(message => !message.is_system).length;
        // Keep display fields separate from entries shared with the host.
        const filtered = entryList.filter(e => e?.disable !== true && isVisibleWorld(e?.world)).map(entry => ({
            ...entry,
            type: 'wi',
            sticky: getRemainingSticky(entry, messageCount),
        }));

        updateBadge(filtered.map(it=>entryKey(it.world, it.uid)));
        currentEntryList = [...filtered];
        prepareTokenCounts(filtered);
        updatePanel(filtered, true);
    };
    eventSource.on(event_types.WORLD_INFO_ACTIVATED, onWorldInfoActivated);


    const updatePanel = (entryList, newChat = false)=>{
        schedulePlacement();
        const isGrouped = extension_settings.worldInfoInfo?.group ?? true;
        const isOrdered = extension_settings.worldInfoInfo?.order ?? true;
        const isMes = extension_settings.worldInfoInfo?.mes ?? true;
        const isVisibleWorld = getWorldVisibilityFilter();
        const visibleEntries = entryList.filter(entry => entry.type !== 'wi' || isVisibleWorld(entry.world));
        const showHidden = hiddenEntriesActive || visibleEntries.length !== entryList.length;
        const appendHiddenPlaceholder = () => {
            const placeholder = document.createElement('div');
            placeholder.classList.add('stwii--entry');
            const title = document.createElement('div');
            title.classList.add('stwii--title');
            title.textContent = '(hidden entries)';
            placeholder.append(title);
            panel.append(placeholder);
        };
        panel.innerHTML = '';
        breakdown.appendTo(panel);
        tokenBookLabels = [];
        tokenTotalLabel = document.createElement('div');
        tokenTotalLabel.classList.add('stwii--token-total');
        tokenTotalLabel.title = tokenTooltip;
        panel.append(tokenTotalLabel);
        updateTokenLabels();
        if (visibleEntries.length === 0) {
            if (showHidden) {
                appendHiddenPlaceholder();
                return;
            }
            const empty = document.createElement('div');
            empty.textContent = 'No active entries';
            panel.append(empty);
            return;
        }
        if (!isGrouped) {
            const breakdown = document.createElement('div');
            breakdown.classList.add('stwii--token-breakdown');
            for (const world of tokenCounts.keys()) {
                if (!isVisibleWorld(world)) continue;
                const row = document.createElement('div');
                row.classList.add('stwii--token-row');
                const name = document.createElement('span');
                name.classList.add('stwii--world-name');
                name.textContent = world;
                row.append(name, createTokenLabel(world));
                breakdown.append(row);
            }
            panel.append(breakdown);
        }
        let grouped;
        if (isGrouped) {
            grouped = Object.groupBy(visibleEntries, it => it.world);
        } else {
            grouped = {
                'WI Entries': [...visibleEntries],
            };
        }
        const getEntryTitle = entry => typeof entry.comment === 'string' && entry.comment.length
            ? entry.comment : (Array.isArray(entry.key) ? entry.key.join(', ') : '');
        const compareTitles = (a, b) => getEntryTitle(a).toLowerCase().localeCompare(getEntryTitle(b).toLowerCase());
        const authorNoteText = typeof currentAuthorNote?.value === 'string' ? currentAuthorNote.value : '';
        const authorNoteInChat = currentAuthorNote?.position === extension_prompt_types.IN_CHAT
            && Number.isFinite(currentAuthorNote.depth);
        const isAuthorNoteEntry = entry => entry.position === world_info_position.ANTop || entry.position === world_info_position.ANBottom;
        const isDepthEntry = entry => entry.position === world_info_position.atDepth || (authorNoteInChat && isAuthorNoteEntry(entry));
        if (!isGrouped && isOrdered && isMes && authorNoteText.length
            && [extension_prompt_types.IN_PROMPT, extension_prompt_types.BEFORE_PROMPT].includes(currentAuthorNote?.position)) {
            const location = currentAuthorNote.position === extension_prompt_types.BEFORE_PROMPT ? 'before story' : 'after story';
            const note = document.createElement('div');
            note.classList.add('stwii--entry', 'stwii--note', 'stwii--note-context');
            note.title = `Author's Note — ${location}\n---\n${authorNoteText}`;
            const icon = document.createElement('div');
            icon.classList.add('stwii--strategy', 'fa-solid', 'fa-fw', 'fa-note-sticky');
            const title = document.createElement('div');
            title.classList.add('stwii--title');
            title.textContent = `Author's Note — ${location}`;
            note.append(icon, title);
            panel.append(note);
        }
        for (const [world, entries] of Object.entries(grouped)) {
            for (const e of entries) {
                if (authorNoteInChat && isAuthorNoteEntry(e)) {
                    e.depth = currentAuthorNote.depth + (e.position === world_info_position.ANTop ? 0.1 : 0);
                }
            }
            const w = document.createElement('div'); {
                w.classList.add('stwii--world');
                const name = document.createElement('span');
                name.classList.add('stwii--world-name');
                name.textContent = world;
                w.append(name);
                if (isGrouped) w.append(createTokenLabel(world));
                panel.append(w);
                entries.sort((a,b)=>{
                    if (isOrdered) {
                        // order by strategy / depth / order
                        const aDepthPos = isDepthEntry(a);
                        const bDepthPos = isDepthEntry(b);
                        if (!aDepthPos && !bDepthPos && a.position !== b.position) return a.position - b.position;
                        if (aDepthPos && !bDepthPos) return 1;
                        if (!aDepthPos && bDepthPos) return -1;
                        if (aDepthPos && bDepthPos && (a.depth ?? Number.MAX_SAFE_INTEGER) < (b.depth ?? Number.MAX_SAFE_INTEGER)) return 1;
                        if (aDepthPos && bDepthPos && (a.depth ?? Number.MAX_SAFE_INTEGER) > (b.depth ?? Number.MAX_SAFE_INTEGER)) return -1;
                        if ((a.order ?? Number.MAX_SAFE_INTEGER) > (b.order ?? Number.MAX_SAFE_INTEGER)) return 1;
                        if ((a.order ?? Number.MAX_SAFE_INTEGER) < (b.order ?? Number.MAX_SAFE_INTEGER)) return -1;
                        return compareTitles(a, b);
                    } else {
                        // order alphabetically
                        return compareTitles(a, b);
                    }
                });
                if (!isGrouped && isOrdered && isMes) {
                    if (authorNoteInChat && authorNoteText.length) {
                        const ad = currentAuthorNote.depth;
                        const idx = entries.findIndex(e=>isDepthEntry(e) && e.depth <= ad);
                        entries.splice(idx < 0 ? entries.length : idx, 0, {
                            type: 'note',
                            position: world_info_position.ANBottom,
                            depth: ad,
                            text: authorNoteText,
                        });
                    }
                    const segmenter = new Intl.Segmenter('en', { granularity:'sentence' });
                    const summarizeMessages = messages => {
                        const text = messages
                            .map(message => typeof message?.mes === 'string' ? message.mes : '')
                            .map(text => text.replace(/```[\s\S]*?```/g, '').replace(/<[^>]+?>/g, '').trim())
                            .filter(text => text.length)
                            .join('\n');
                        const sentences = [...segmenter.segment(text)].map(sentence => sentence.segment.trim());
                        return { first: sentences.at(0) ?? '', last: sentences.length > 1 ? sentences.at(-1) : null };
                    };
                    let currentDepth = currentChat.length - 1;
                    let isDumped = false;
                    for (let i = entries.length - 1; i >= -1; i--) {
                        if (i < 0 && currentDepth < 0) continue;
                        if (isDumped) continue;
                        if ((i < 0 && currentDepth >= 0) || !isDepthEntry(entries[i])) {
                            // anything not @D is considered as "before chat"
                            isDumped = true;
                            const depth = -1;
                            const mesList = currentChat.slice(depth + 1, currentDepth + 1);
                            const excerpt = summarizeMessages(mesList);
                            entries.splice(i + 1, 0, {
                                type: 'mes',
                                count: mesList.length,
                                from: depth + 1,
                                to: currentDepth,
                                first: excerpt.first,
                                last: excerpt.last,
                            });
                            currentDepth = -1;
                            continue;
                        }
                        let depth = Math.max(-1, currentChat.length - entries[i].depth - 1);
                        if (depth >= currentDepth) continue;
                        depth = Math.ceil(depth);
                        if (depth == currentDepth) continue;
                        const mesList = currentChat.slice(depth + 1, currentDepth + 1);
                        const excerpt = summarizeMessages(mesList);
                        entries.splice(i + 1, 0, {
                            type: 'mes',
                            count: mesList.length,
                            from: depth + 1,
                            to: currentDepth,
                            first: excerpt.first,
                            last: excerpt.last,
                        });
                        currentDepth = depth;
                    }
                }
                for (const entry of entries) {
                    const e = document.createElement('div'); {
                        e.classList.add('stwii--entry');
                        const wipChar = [world_info_position.before, world_info_position.after];
                        const wipEx = [world_info_position.EMTop, world_info_position.EMBottom];
                        e.title = '';
                        if (entry.type == 'mes') e.classList.add('stwii--messages');
                        if (entry.type == 'note') e.classList.add('stwii--note');
                        const strat = document.createElement('div'); {
                            strat.classList.add('stwii--strategy');
                            if (entry.type == 'wi') {
                                strat.textContent = strategy[getStrategy(entry)];
                            } else if (entry.type == 'mes') {
                                strat.classList.add('fa-solid', 'fa-fw', 'fa-comments');
                                strat.setAttribute('data-stwii--count', entry.count.toString());
                            } else if (entry.type == 'note') {
                                strat.classList.add('fa-solid', 'fa-fw', 'fa-note-sticky');
                            }
                            e.append(strat);
                        }
                        const title = document.createElement('div'); {
                            title.classList.add('stwii--title');
                            if (entry.type == 'wi') {
                                title.textContent = getEntryTitle(entry);
                                e.title += `[${entry.world}] ${getEntryTitle(entry)}\n---\n${entry.content}`;
                            } else if (entry.type == 'mes') {
                                const first = document.createElement('div'); {
                                    first.classList.add('stwii--first');
                                    first.textContent = entry.first;
                                    title.append(first);
                                }
                                if (entry.last) {
                                    e.title = `Messages #${entry.from}-${entry.to}\n---\n${entry.first}\n...\n${entry.last}`;
                                    const sep = document.createElement('div'); {
                                        sep.classList.add('stwii--sep');
                                        sep.textContent = '...';
                                        title.append(sep);
                                    }
                                    const last = document.createElement('div'); {
                                        last.classList.add('stwii--last');
                                        last.textContent = entry.last;
                                        title.append(last);
                                    }
                                } else {
                                    e.title = `Message #${entry.from}\n---\n${entry.first}`;
                                }
                            } else if (entry.type == 'note') {
                                title.textContent = 'Author\'s Note';
                                e.title = `Author's Note\n---\n${entry.text}`;
                            }
                            e.append(title);
                        }
                        const sticky = document.createElement('div'); {
                            sticky.classList.add('stwii--sticky');
                            sticky.textContent = entry.sticky ? `📌 ${entry.sticky}` : '';
                            sticky.title = `Sticky for ${entry.sticky} more rounds`;
                            e.append(sticky);
                        }
                        panel.append(e);
                    }
                }
            }
        }
        if (showHidden) appendHiddenPlaceholder();
    };

    const breakdown = createPromptBreakdown({
        document,
        getContext: () => SillyTavern.getContext(),
        getManager: () => promptManager,
        ensureChat: ensureCurrentChatData,
        redraw: () => updatePanel(currentEntryList),
        schedulePlacement,
    });
    if (extension_settings.worldInfoInfo?.showPromptBreakdown === true) updatePanel(currentEntryList);

    // Build session tracking based on engine markers
    let stwiiCurrentBuild = null;
    // Per-run loop counts (for latest non-dry run), and dry-run flag
    let stwiiCurrentLoopCounts = null;
    // Per-run loop entry IDs (exact order for each loop, from engine array dumps)
    let stwiiCurrentLoopEntryIds = null;
    // Per-run loop entry IDs captured incrementally during LOOP START/RESULT using activation commits
    let stwiiCurrentLoopEventIds = null;
    // Currently active loop index (-1 when not within a loop)
    let stwiiActiveLoopIndex = -1;
    let stwiiDryRunActive = false;
function startBuildSession() {
        STWII.currentRunId = Math.max(Date.now(), (STWII.currentRunId ?? 0) + 1);
        stwiiCurrentBuild = { runId: STWII.currentRunId, startedAt: Date.now(), added: [] };
    }
function endBuildSession() {
        if (!stwiiCurrentBuild) return;
        if (stwiiDryRunActive) { stwiiCurrentBuild = null; return; }
        if (!Array.isArray(chat_metadata.stwiiBuilds)) chat_metadata.stwiiBuilds = [];
        chat_metadata.stwiiBuilds.push(stwiiCurrentBuild);
        // Enforce retention: last 5 builds; purge global events for dropped builds
        trimBuilds();
        sanitizeReportMetadata(chat_metadata);
        stwiiCurrentBuild = null;
    }

    // Follow-up messages belong only to the current processing entry. Structured
    // commits resolve exact world/UID drafts, including duplicate UIDs across books.
    const logTracker = new WiLogTracker();
    function ensureEventArray() {
        if (!Array.isArray(chat_metadata.stwiiActivationEvents)) chat_metadata.stwiiActivationEvents = [];
    }
    function handleWiDebugArgs(args) {
        const activation = logTracker.observe(args);
        if (!activation || stwiiDryRunActive) return;
        const { entry: entryObj, draft: d } = activation;
        if (!isPersistableWorld(entryObj.world)) return;
        // Fallback: if AND_ALL but no captured secondaries, include all entry secondaries
        const sec = (d.logic === 'AND_ALL' && (!d.secondary || d.secondary.length === 0) && Array.isArray(entryObj.keysecondary))
            ? entryObj.keysecondary.slice(0, REPORT_LIMITS.secondaryKeys * 4)
            : [...(d.secondary || []).slice(0, REPORT_LIMITS.secondaryKeys),
                ...(d.secondaryNon || []).slice(0, REPORT_LIMITS.secondaryKeys)];

        const captured = {
            ts: Date.now(),
            world: entryObj.world,
            uid: entryObj.uid,
            comment: entryObj.comment ?? '',
            constant: entryObj.constant === true,
            vectorized: entryObj.vectorized === true,
            captureVersion: 2,
            primary: d.primary,
            secondary: sec,
            logic: d.logic,
            reason: (() => {
                if (entryObj.constant === true) return 'constant';
                if (d.logic === 'FORCE_ACTIVATE') return 'force_activate';
                if (typeof d.primary === 'string' && d.primary.length) return 'primary';
                if (['AND_ANY','AND_ALL','NOT_ANY','NOT_ALL'].includes(d.logic)) return 'secondary';
                if (entryObj.vectorized === true) return 'vector';
                if (d.logic === 'PRIO_WINNER') return 'prio_winner';
                return 'other';
            })(),
        };

        captured.runId = (stwiiCurrentBuild && stwiiCurrentBuild.runId) ? stwiiCurrentBuild.runId : (window.STWII?.currentRunId ?? null);
        const ev = sanitizeCapturedEvent(captured);
        if (!ev) return;
        ensureEventArray();
        pushBounded(chat_metadata.stwiiActivationEvents, ev, STWII.MAX_ACTIVATION_EVENTS);

        // Track per-loop event IDs if inside a loop
        if (Array.isArray(stwiiCurrentLoopEventIds) && stwiiActiveLoopIndex >= 0
            && stwiiActiveLoopIndex < REPORT_LIMITS.loops) {
            while (stwiiCurrentLoopEventIds.length <= stwiiActiveLoopIndex) stwiiCurrentLoopEventIds.push([]);
            pushBounded(stwiiCurrentLoopEventIds[stwiiActiveLoopIndex], entryKey(entryObj.world, entryObj.uid), REPORT_LIMITS.buildEvents);
        }

        // Track in current build session if present
        if (stwiiCurrentBuild) pushBounded(stwiiCurrentBuild.added, ev, REPORT_LIMITS.buildEvents);

    }

    const resetCapture = () => {
        breakdown.reset();
        logTracker.reset();
        stwiiCurrentBuild = null;
        stwiiCurrentLoopCounts = null;
        stwiiCurrentLoopEntryIds = null;
        stwiiCurrentLoopEventIds = null;
        stwiiActiveLoopIndex = -1;
        stwiiDryRunActive = false;
        generationType = undefined;
        generationRevision++;
        STWII.currentRunId = null;
        clearActiveEntries();
    };
    function ensureCurrentChatData() {
        if (disposed) return false;
        const contextChanged = boundMetadata !== chat_metadata || boundChatId !== getCurrentChatId();
        const cleanup = prepareChatCleanup();
        if (!contextChanged && !cleanup) return false;
        boundMetadata = chat_metadata;
        boundChatId = getCurrentChatId();
        resetCapture();
        void persistChatCleanup(cleanup).catch(error => console.warn('[WorldInfo Info] Could not save chat cleanup', error));
        return true;
    }
    const onChatChanged = () => {
        if (disposed) return;
        if (!ensureCurrentChatData()) resetCapture();
    };
    reconcileActiveChat = ensureCurrentChatData;
    eventSource.on(event_types.CHAT_CHANGED, onChatChanged);

    // The host has no entry-keyword event, so observe its WI diagnostics while
    // forwarding every original console call unchanged.
    function captureWiLog(args) {
        if (disposed) return;
        const first = typeof args[0] === 'string' ? args[0] : '';
        if (!/^\[WI\]/.test(first)) return;
        ensureCurrentChatData();
        const isStart = /^\[WI\]\s+--- START WI SCAN/.test(first);
        const isBuilding = /^\[WI\]\s+--- BUILDING PROMPT ---/.test(first);
        const isDone = /^\[WI\]\s+--- DONE(?: \(DRY RUN\))? ---/.test(first);
        if (isStart) {
            stwiiDryRunActive = first.includes('(DRY RUN)');
            if (!stwiiDryRunActive) {
                const note = extension_prompts[NOTE_MODULE_NAME];
                pendingAuthorNote = {
                    metadata: chat_metadata, chatId: getCurrentChatId(), revision: generationRevision,
                    note: note ? { value: note.value, position: note.position, depth: note.depth, role: note.role } : null,
                };
            }
            stwiiCurrentLoopCounts = [];
            stwiiCurrentLoopEntryIds = [];
            stwiiCurrentLoopEventIds = [];
            stwiiActiveLoopIndex = -1;
            startBuildSession();
        }
        if (isBuilding && !stwiiCurrentBuild) startBuildSession();

        const loopStart = first.match(/^\[WI\]\s+---\s+LOOP\s+#(\d+)\s+START\s+---/i);
        if (loopStart && Array.isArray(stwiiCurrentLoopEventIds)) {
            const index = Number(loopStart[1]) - 1;
            if (Number.isSafeInteger(index) && index >= 0 && index < REPORT_LIMITS.loops) {
                while (stwiiCurrentLoopEventIds.length <= index) stwiiCurrentLoopEventIds.push([]);
                while (stwiiCurrentLoopCounts.length <= index) stwiiCurrentLoopCounts.push(0);
                while (stwiiCurrentLoopEntryIds.length <= index) stwiiCurrentLoopEntryIds.push(null);
                stwiiActiveLoopIndex = index;
            }
        }
        // Large diagnostic payloads are still forwarded to the original console,
        // but never copied into the tracker or chat metadata.
        if (args.length <= 16 && !args.some(arg => typeof arg === 'string' && arg.length > REPORT_LIMITS.legacyLogChars)) handleWiDebugArgs(args);
        if (/^\[WI\]\s+---\s+LOOP\s+#\d+\s+RESULT\s+---/i.test(first)) stwiiActiveLoopIndex = -1;

        const loopResult = first.match(/^\[WI\]\s+Successfully\s+activated\s+(\d+)\s+new\s+entries\s+to\s+prompt/i);
        if (loopResult && !stwiiDryRunActive && Array.isArray(stwiiCurrentLoopCounts)) {
            const count = Number(loopResult[1]);
            const entries = count <= REPORT_LIMITS.events ? args.find(arg => Array.isArray(arg) && arg.length === count
                && arg.every(entry => entry && typeof entry.world === 'string' && Number.isSafeInteger(entry.uid))) : null;
            const ids = entries ? entries.filter(entry => isPersistableWorld(entry.world))
                .slice(0, REPORT_LIMITS.buildEvents).map(entry => entryKey(entry.world, entry.uid)) : null;
            const index = stwiiCurrentLoopCounts.length - 1;
            if (index < 0 && stwiiCurrentLoopCounts.length < REPORT_LIMITS.loops) {
                stwiiCurrentLoopCounts.push(ids?.length ?? 0);
                stwiiCurrentLoopEntryIds.push(ids);
            } else if (index >= 0) {
                stwiiCurrentLoopCounts[index] = ids?.length ?? 0;
                stwiiCurrentLoopEntryIds[index] = ids;
            }
        }
        if (isBuilding && !stwiiDryRunActive && Array.isArray(stwiiCurrentLoopCounts)) {
            // The engine's result array can include budget-excluded entries. Prefer
            // actual commit IDs whenever present, preserving array fallback for old hosts.
            let remaining = REPORT_LIMITS.loopIds;
            chat_metadata.stwiiLastLoopEntryIds = stwiiCurrentLoopCounts.map((_, index) => {
                const committed = stwiiCurrentLoopEventIds?.[index];
                const ids = Array.isArray(committed) ? committed : stwiiCurrentLoopEntryIds?.[index];
                if (!Array.isArray(ids)) return null;
                const safe = ids.filter(id => {
                    const identity = parseEntryKey(id);
                    return identity && isPersistableWorld(identity.world);
                }).slice(0, remaining);
                remaining -= safe.length;
                return safe;
            });
            chat_metadata.stwiiLastLoopCounts = chat_metadata.stwiiLastLoopEntryIds.map(ids => ids?.length ?? 0);
        }
        const added = first.match(/^\[WI\]\s+Adding\s+(\d+)\s+entries\s+to\s+prompt\b/i);
        if (added && !stwiiDryRunActive) chat_metadata.stwiiLastAddedCount = Number(added[1]) === 0 ? 0 : stwiiCurrentBuild?.added.length ?? 0;
        if (isDone) {
            endBuildSession();
            stwiiDryRunActive = false;
        }
        if (!stwiiDryRunActive && /^\[WI\] Found 0 world lore entries\. Sorted by strategy/.test(first)) {
            // The host returns here without BUILDING PROMPT or DONE.
            if (!stwiiCurrentBuild) startBuildSession();
            stwiiCurrentBuild.added = [];
            stwiiCurrentLoopCounts = [];
            stwiiCurrentLoopEntryIds = [];
            stwiiCurrentLoopEventIds = [];
            stwiiActiveLoopIndex = -1;
            chat_metadata.stwiiLastAddedCount = 0;
            chat_metadata.stwiiLastLoopCounts = [];
            chat_metadata.stwiiLastLoopEntryIds = [];
            logTracker.reset();
            endBuildSession();
            clearActiveEntries();
        } else if (!stwiiDryRunActive && /^\[WI\] Adding 0 entries to prompt/.test(first)) {
            clearActiveEntries();
        }
    }
    (function patchConsole() {
        if (STWII.consolePatched) return;
        STWII.origDebug = console.debug;
        STWII.origLog = console.log;
        const wrap = original => function(...args) {
            try { captureWiLog(args); } catch { /* Diagnostics must never interrupt generation. */ }
            return Reflect.apply(original, console, args);
        };
        const debugWrapper = wrap(STWII.origDebug);
        const logWrapper = wrap(STWII.origLog);
        console.debug = debugWrapper;
        console.log = logWrapper;
        STWII.unpatchConsole = () => {
            if (console.debug === debugWrapper) console.debug = STWII.origDebug;
            if (console.log === logWrapper) console.log = STWII.origLog;
            STWII.consolePatched = false;
        };
        STWII.consolePatched = true;
    })();

// Optional teardown to remove UI and unpatch console
window.STWII.destroy = function() {
    if (disposed) return;
    disposed = true;
    breakdown.destroy();
    if (placementFrame !== null) cancelAnimationFrame(placementFrame);
    window.removeEventListener('resize', onViewportChange);
    window.removeEventListener('pointermove', onPointerMove);
    window.removeEventListener('pointerup', endDrag);
    window.removeEventListener('pointercancel', endDrag);
    visualViewport?.removeEventListener('resize', onViewportChange);
    visualViewport?.removeEventListener('scroll', onViewportChange);
    eventSource.removeListener(event_types.GENERATION_STARTED, onGenerationStarted);
    for (const name of generationEndEvents) eventSource.removeListener(name, onGenerationEnded);
    eventSource.removeListener(event_types.CHAT_CHANGED, onChatChanged);
    eventSource.removeListener(event_types.WORLD_INFO_ACTIVATED, onWorldInfoActivated);
    resetCapture();
    if (reconcileActiveChat === ensureCurrentChatData) reconcileActiveChat = null;
    try { window.STWII.unpatchConsole?.(); } catch {}
    try {
        const t = window.STWII.trigger;
        if (t && t.parentNode) t.parentNode.removeChild(t);
        const p = window.STWII.panel;
        if (p && p.parentNode) p.parentNode.removeChild(p);
        const c = window.STWII.configPanel;
        if (c && c.parentNode) c.parentNode.removeChild(c);
    } catch {}
    window.STWII.initialized = false;
};

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({ name: 'wi-triggered',
        callback: (args, value)=>{
            if (disposed) return '[]';
            ensureCurrentChatData();
            const isVisibleWorld = getWorldVisibilityFilter();
            return JSON.stringify(currentEntryList.filter(entry => isVisibleWorld(entry.world)));
        },
        returns: 'list of triggered WI entries',
        helpString: 'Get the list of World Info entries triggered on the last generation.',
    }));

    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'wi-position-reset',
        callback: () => {
            resetWiTriggerPosition();
            return 'Reset WI icon position.';
        },
        returns: 'resets WI icon position',
        helpString: 'Reset the World Info Info book icon position (same as clicking "Reset position"). Usage: /wi-position-reset',
    }));

    // Generate a keyword frequency report from captured activation events (popup with declared options)
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'wi-report',
        returns: 'opens popup',
        helpString: 'Show keywords that triggered WI entries (most frequent first) in a scrollable popup. Usage: /wi-report',
        callback: async () => {
            if (disposed) return 'WorldInfo Info is inactive.';
            ensureCurrentChatData();
            const readCount = value => {
                if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+$/.test(value))) return null;
                const number = Number(value);
                return Number.isSafeInteger(number) && number >= 0 ? number : null;
            };
            const lastBuild = Array.isArray(chat_metadata.stwiiBuilds) ? chat_metadata.stwiiBuilds.at(-1) : null;
            // A completed empty build and an explicit latest count of zero are
            // authoritative. Neither should resurrect an older scan's events.
            let rawEvents;
            const latestCount = readCount(chat_metadata.stwiiLastAddedCount);
            if (latestCount === 0) {
                rawEvents = [];
            } else if (Array.isArray(lastBuild?.added)) {
                rawEvents = lastBuild.added;
            } else {
                const all = Array.isArray(chat_metadata.stwiiActivationEvents) ? chat_metadata.stwiiActivationEvents : [];
                const n = latestCount;
                rawEvents = n === 0 ? [] : n !== null && all.length >= n ? all.slice(-n) : all;
            }

            const isVisibleWorld = getWorldVisibilityFilter();
            const isKeyword = value => typeof value === 'string' && value.length > 0;
            // Preserve every raw slot until historical loop slices are made.
            // Invalid or hidden records must not shift later entries into an
            // earlier loop. Normalized copies also leave saved metadata intact.
            const eventSlots = rawEvents.map(event => {
                if (!event || typeof event !== 'object' || Array.isArray(event)
                    || typeof event.world !== 'string' || readCount(event.uid) === null) return null;
                return {
                    ...event,
                    comment: typeof event.comment === 'string' ? event.comment : '',
                    primary: isKeyword(event.primary) ? event.primary : null,
                    secondary: Array.isArray(event.secondary) ? event.secondary.filter(isKeyword) : [],
                    logic: typeof event.logic === 'string' ? event.logic : null,
                };
            });
            const isVisibleEvent = event => event !== null && isVisibleWorld(event.world);
            const events = eventSlots.filter(isVisibleEvent);
            const loops = Array.isArray(chat_metadata.stwiiLastLoopCounts)
                ? chat_metadata.stwiiLastLoopCounts.map(value => readCount(value) ?? 0) : [];
            const idsByLoop = Array.isArray(chat_metadata.stwiiLastLoopEntryIds) ? chat_metadata.stwiiLastLoopEntryIds : null;
            const eventsById = new Map(events.map(event => [entryKey(event.world, event.uid), event]));
            let offset = 0;
            const loopEvents = loops.map((count, index) => {
                const start = offset;
                offset = Math.min(eventSlots.length, offset + count);
                if (Array.isArray(idsByLoop?.[index])) {
                    const ids = new Set(idsByLoop[index].map(normalizeEntryKey).filter(Boolean));
                    return [...ids].map(id => eventsById.get(id)).filter(Boolean);
                }
                return eventSlots.slice(start, offset).filter(isVisibleEvent);
            });

            // Build keyword overrides from build logs (diagnostic parsing per loop)
            const logLines = safeLegacyLogs(lastBuild?.logs) ?? [];
            const loopRanges = [];
            if (logLines.length) {
                for (let i = 0; i < logLines.length; i++) {
                    const mStart = (logLines[i] || '').match(/^\[WI\]\s+---\s+LOOP\s+#(\d+)\s+START\s+---/i);
                    if (mStart) {
                        const n = Number(mStart[1]);
                        let j = i + 1;
                        for (; j < logLines.length; j++) {
                            const mEnd = (logLines[j] || '').match(/^\[WI\]\s+---\s+LOOP\s+#(\d+)\s+(?:START|RESULT)\s+---/i);
                            if (mEnd) break;
                        }
                        loopRanges[n - 1] = [i, j];
                    }
                }
            }
            const idsByLoopDiag = idsByLoop;
            const overrideById = new Map();
            for (let i = 0; i < (idsByLoopDiag?.length ?? 0); i++) {
                if (!Array.isArray(idsByLoopDiag[i])) continue;
                const [start, end] = loopRanges[i] ?? [0, logLines.length - 1];
                for (const id of idsByLoopDiag[i]) {
                    const identity = parseEntryKey(id);
                    if (!identity) continue;
                    const details = parseDetailsFromLogs(logLines, identity.uid, identity.world, start, end);
                    if (details) overrideById.set(entryKey(identity.world, identity.uid), details);
                }
            }
            function historicalDetails(ev) {
                // Current structured captures are authoritative. Logs only repair older reports.
                if (ev.captureVersion === 2) return null;
                return overrideById.get(entryKey(ev.world, ev.uid))
                    ?? parseDetailsFromLogs(logLines, ev.uid, ev.world);
            }

            // Build frequency map: keyword -> { count, entries: Set<string> }
            const freq = new Map();
            const sanitizeComment = (s) => typeof s === 'string'
                ? s.replace(/\s*-\s*S[0-9][0-9A-Za-z.\-]*\s*$/, '').trim()
                : '';
            const fmtEntry = (e) => {
                const c = sanitizeComment(e.comment ?? '');
                return `${e.world}:${e.uid}${c ? ` - ${c}` : ''}`;
            };
            const FORCE_ACTIVATED_KEYWORD = '(force activated)';
            const NO_KEYWORD_LABEL = 'No keyword captured';
            const NO_KEYWORD = Symbol('missing keyword');
            const FORCE_ACTIVATED = Symbol('force activation');
            const keywordLabel = keyword => keyword === NO_KEYWORD ? NO_KEYWORD_LABEL
                : keyword === FORCE_ACTIVATED ? FORCE_ACTIVATED_KEYWORD : keyword;
            const isForceActivatedEvent = (ev, primaryKw = null, secondaryKws = []) => {
                if (!ev || ev.constant === true) return false;
                if (ev.logic === 'FORCE_ACTIVATE' || ev.reason === 'force_activate') return true;
                const hasPrimary = typeof primaryKw === 'string' && primaryKw.length > 0;
                const hasSecondary = Array.isArray(secondaryKws) && secondaryKws.filter(Boolean).length > 0;
                return ev.reason === 'vector' && !hasPrimary && !hasSecondary;
            };

            // Synthetic reasons have separate identities from literal keyword
            // text, even if a lorebook uses the same displayed phrase as a key.
            const entriesWithKeywords = new Set();

            if (events.length) {
                for (const ev of events) {
                    const entryIdent = fmtEntry(ev);
                    const ov = historicalDetails(ev);
                    const primaryUse = ov && ov.primary ? ov.primary : (ev.primary || null);
                    const secondaryUse = ov && Array.isArray(ov.secondary) ? ov.secondary : (Array.isArray(ev.secondary) ? ev.secondary : []);
                    const kws = isForceActivatedEvent(ev, primaryUse, secondaryUse)
                        ? [FORCE_ACTIVATED]
                        : []
                            .concat(primaryUse ? [primaryUse] : [])
                            .concat(secondaryUse);

                    if (kws.length > 0) {
                        entriesWithKeywords.add(entryIdent);
                    } else if (ev.constant !== true) {
                        // Ensure at least placeholder contributes if somehow missing and not a constant activation
                        kws.push(NO_KEYWORD);
                    }

                    for (const kw of kws) {
                        if (!freq.has(kw)) freq.set(kw, { label: keywordLabel(kw), count: 0, entries: new Set() });
                        const rec = freq.get(kw);
                        rec.count += 1;
                        rec.entries.add(entryIdent);
                    }
                }
            }

            // Remove only synthetic missing-keyword placeholders when the same
            // entry also has an explicitly captured keyword in older history.
            if (freq.has(NO_KEYWORD)) {
                const p = freq.get(NO_KEYWORD);
                const filtered = new Set([...p.entries].filter(e => !entriesWithKeywords.has(e)));
                p.entries = filtered;
                p.count = filtered.size;
                if (p.count === 0) freq.delete(NO_KEYWORD);
            }

            const sorted = [...freq.entries()].sort((a, b) => b[1].count - a[1].count || a[1].label.localeCompare(b[1].label));

            // Build popup content with classes (no inline styles)
            const container = document.createElement('div');
            container.classList.add('stwii-report-container');

            const title = document.createElement('div');
            title.classList.add('stwii-report-title');
            title.textContent = 'World Info Keyword Report';
            container.append(title);

            const summary = document.createElement('div');
            summary.classList.add('stwii-report-summary');
            const addedCount = events.length;
            summary.textContent = `Entries added to WI: ${addedCount} • Unique keywords: ${sorted.length}`;
            container.append(summary);

            // Loop breakdown (from latest non-dry run)
            // Show counts after applying hidden-book filtering
            if (loops.length > 0) {
                const loopDiv = document.createElement('div');
                loopDiv.classList.add('stwii-report-summary');

                const pieces = loopEvents.map((list, i) => `Loop ${i + 1}: ${list.length} entries`);

                loopDiv.textContent = pieces.join(' • ');
                container.append(loopDiv);
            }

            if (events.length && sorted.length) {
                const freqHeader = document.createElement('div');
                freqHeader.classList.add('stwii-report-subtitle');
                freqHeader.textContent = 'Keyword Frequency';
                container.append(freqHeader);

                const table = document.createElement('table');
                table.classList.add('stwii-report-table');

                const thead = document.createElement('thead');
                const headRow = document.createElement('tr');
                for (const label of ['Keyword', 'Hits', 'Entries']) {
                    const th = document.createElement('th');
                    if (label === 'Hits') th.classList.add('stwii-report-table-count');
                    th.textContent = label;
                    headRow.append(th);
                }
                thead.append(headRow);
                table.append(thead);

                const tbody = document.createElement('tbody');
                for (const [, rec] of sorted) {
                    const row = document.createElement('tr');

                    const keywordCell = document.createElement('td');
                    keywordCell.textContent = rec.label;
                    row.append(keywordCell);

                    const hitsCell = document.createElement('td');
                    hitsCell.classList.add('stwii-report-table-count');
                    hitsCell.textContent = String(rec.count);
                    row.append(hitsCell);

                    const entriesCell = document.createElement('td');
                    const entries = [...rec.entries].sort((a, b) => a.localeCompare(b));
                    const details = document.createElement('details');
                    details.classList.add('stwii-report-drawer');

                    const detailsSummary = document.createElement('summary');
                    detailsSummary.textContent = `${entries.length} ${entries.length === 1 ? 'entry' : 'entries'}`;
                    details.append(detailsSummary);

                    const entryList = document.createElement('ul');
                    for (const entry of entries) {
                        const li = document.createElement('li');
                        li.textContent = entry;
                        entryList.append(li);
                    }
                    details.append(entryList);
                    entriesCell.append(details);
                    row.append(entriesCell);

                    tbody.append(row);
                }
                table.append(tbody);
                container.append(table);
            }

            // Per-loop sections (list entries by loop using last non-dry-run loop counts)
            (function renderLoops() {
                for (let i = 0; i < loopEvents.length; i++) {
                    const list = loopEvents[i];
                    if (list.length === 0) continue;

                    const header = document.createElement('div');
                    header.classList.add('stwii-report-subtitle');
                    header.textContent = `Loop ${i + 1}`;
                    container.append(header);

                    const ul = document.createElement('ul');
                    for (const ev of list) {
                        const li = document.createElement('li');
                        li.textContent = fmtEntry(ev);

                        // Highlight constants
                        if (ev && ev.constant === true) {
                            li.style.color = 'var(--SmartThemeEmColor)';
                        }

                        // Append matched keywords inline with operation between primary and secondary
                        // Skip keyword suffix for constant entries
                        if (!(ev && ev.constant === true)) {
                            // Examples:
                            //  - "king AND ANY rainbow"
                            //  - "running NOT ANY circle"
                        const ov2 = historicalDetails(ev);
                        const primaryKw = ov2 && ov2.primary ? ov2.primary : (ev && ev.primary ? ev.primary : null);
                        const secRaw = ov2 && Array.isArray(ov2.secondary) ? ov2.secondary.filter(Boolean) : (ev && Array.isArray(ev.secondary) ? ev.secondary.filter(Boolean) : []);
                        const uniqSec = Array.from(new Set(secRaw));
                        const logicMap = {
                            AND_ANY: 'AND ANY',
                            AND_ALL: 'AND ALL',
                            NOT_ANY: 'NOT ANY',
                            NOT_ALL: 'NOT ALL',
                        };
                        const logic = ov2?.logic ?? ev.logic;
                        const op = Object.hasOwn(logicMap, logic) ? logicMap[logic] : null;

                        const prim = primaryKw;
                        // Deduplicate if primary also appears among secondaries (case-insensitive)
                        const uniqSecFiltered = prim ? uniqSec.filter(s => String(s).toLowerCase() !== String(prim).toLowerCase()) : uniqSec;

                        let kwText = '';
                        if (isForceActivatedEvent(ev, primaryKw, secRaw)) {
                            kwText = ` ${FORCE_ACTIVATED_KEYWORD}`;
                        } else if (prim && uniqSecFiltered.length) {
                            // Have primary and secondaries; include op if present, otherwise comma-separate
                            if (op) {
                                kwText = ` (${prim} ${op} ${uniqSecFiltered.join(', ')})`;
                            } else {
                                kwText = ` (${prim}, ${uniqSecFiltered.join(', ')})`;
                            }
                        } else if (prim) {
                            // Primary only
                            kwText = ` (${prim})`;
                        } else if (uniqSecFiltered.length) {
                            // Secondary-only; include op if present
                            if (op) {
                                kwText = ` (${op} ${uniqSecFiltered.join(', ')})`;
                            } else {
                                kwText = ` (${uniqSecFiltered.join(', ')})`;
                            }
                        } else {
                            // No captured primary or secondary keywords
                            kwText = ` (${NO_KEYWORD_LABEL})`;
                        }

                            if (kwText) {
                                const span = document.createElement('span');
                                span.style.color = 'var(--SmartThemeQuoteColor)';
                                span.textContent = kwText;
                                li.append(span);
                            }
                        }

                        ul.append(li);
                    }
                    container.append(ul);

                    // paragraph break between loops
                    const spacer = document.createElement('div');
                    spacer.classList.add('stwii-report-summary');
                    spacer.textContent = '';
                    container.append(spacer);
                }
            })();

            // Use Popup API with allowVerticalScrolling
            const popup = new Popup(container, POPUP_TYPE.TEXT, '', {
                allowVerticalScrolling: true,
                okButton: 'Close',
                wide: true,
                large: true,
                leftAlign: true,
                animation: 'fast',
            });
            await popup.show();
            return 'Opened WI Report popup.';
        },
    }));
    return breakdown.ready;
};

export function onActivate() {
    const cleanup = prepareChatCleanup();
    if (cleanup && STWII.initialized) STWII.destroy?.();
    if (STWII.initialized) reconcileActiveChat?.();
    const ready = init();
    const saved = persistChatCleanup(cleanup).catch(error => console.warn('[WorldInfo Info] Could not save chat cleanup', error));
    return Promise.all([ready, saved]);
}

export async function onClean() {
    if (STWII.initialized) STWII.destroy?.();
    extension_settings.worldInfoInfo = { cleanupGeneration: uuidv4() };
    for (const key of CHAT_REPORT_KEYS) delete chat_metadata[key];
    delete chat_metadata.stwiiDataGeneration;
    saveSettingsDebounced();
    await persistChatCleanup(prepareChatCleanup());
}
