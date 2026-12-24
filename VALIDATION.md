# Validation

## Version 1.7.1 — privacy and capture limits

Validated on December 24, 2026. All 140 Node tests and the JavaScript syntax
check pass.

- Security regression tests cover grouped and ungrouped panels, the badge,
  `/wi-triggered`, hidden-only activations, structured capture, legacy metadata
  migration, and oversized event and report fields.
- The migration removes private book identities and raw diagnostic text from
  opened chats. A previewable offline script backs up original JSONL files before
  scrubbing unopened chats.
- The existing prompt breakdown setting now discloses that SillyTavern may use
  a remote tokenizer. Hidden lore remains excluded from token requests.

## Version 1.7.0 — optional full prompt breakdown

Validated on December 23, 2026.

- All 131 Node tests pass, including 29 new tests for the settings lifecycle,
  source attribution, final ordering, grouped messages, depth injections,
  prompt privacy, token counting, and stale or cancelled requests.
- Six Chromium layout checks passed at widths of 320, 390, and 1280 pixels
  with native anchors and fallback placement. The drawer matched the native
  Image Captioning drawer across theme changes. Keyboard and touch controls,
  saved preferences, long labels, panel growth, and cleanup passed.
- Six generation checks used a fresh local SillyTavern 1.20.1 instance with
  synthetic chats, provider replies, and tokenizer responses. Both Chat
  Completion and Kobold Text Completion passed with a temporary assistant,
  a character card, and a character with two active lorebooks.
- With lore active, the order of the two World Info sections, persona,
  character description, personality, scenario, and history matched the
  intercepted request in each mode. The presets placed the persona in
  different positions. Both books retained their individual counts.
- No live provider, account data, or existing chat was used. The generation
  checks cover request assembly and rendering. Provider billing accuracy
  was outside these checks.

## Version 1.6.14 — report and activity-state corrections

Validated on November 16, 2026.

- All 102 tests pass, including 22 new regressions for badge timing, silent chat
  switches, display-toggle snapshots, swipe handling, active Author's Note
  context, stable sorting, message excerpts, empty scans, malformed report data,
  historical loop attribution, and literal keyword/diagnostic collisions.
- The latest empty completed scan, explicit zero count, and no-source early
  return all produce an empty report. Dry runs preserve the last actual report.
  Historical loop slices retain hidden/invalid source slots until filtering;
  saved report data was normalized on read; version 1.7.1 now scrubs and saves
  privacy-sensitive extension metadata when an older chat is opened.
- Runtime context checks are independent of cleanup generation. Delayed badge
  animations cannot overwrite a newer count, and captured message text remains
  stable through settings redraws. Prepared base-note snapshots survive the WI
  completion log without re-evaluating macros or duplicating WI additions.
- Isolated Chromium checks passed all six combinations of 320, 390, and 1280
  pixel widths with native anchors and forced JavaScript placement. An open panel
  grew from one entry to 50 while staying in view; delayed token labels also
  resized without overflowing. Snapshot toggles, note placement, disabled and
  non-chat notes, dry scans, code-fence excerpts, and stable ties passed with no
  browser errors. A narrow-layout screenshot was visually inspected.
- Syntax and whitespace checks pass. Validation used synthetic host data and
  isolated browser pages; existing user chat data was not changed.

## Version 1.6.13 — extension data cleanup

Validated on November 15, 2026.

- All 80 tests pass, including 13 new cleanup regressions for manifest exports,
  inactive imports, repeated cleanup, missing chats, generation rotation,
  deferred cleanup, fresh-history preservation, and legacy upgrades.
- Tests verify that cleanup removes only owned preferences and the five report
  fields, preserving messages, lorebook/timed-effect state, and unrelated data.
  Unopened chat fixtures remain unchanged until opened with the extension active.
- Pending token, capture, and placement work cannot restore cleared data. Chat
  switches, deferred or failed saves, busy-save retries, superseded generations,
  and repeated activation are covered without duplicating runtime listeners/UI.
- Syntax and whitespace checks pass. Independent review found no remaining
  correctness issues in cleanup, lifecycle, or generation handling.
- Isolated Chromium checks at 390 and 1280 pixels loaded the actual ES module
  with its exports intact and resolved hooks through the manifest. Inactive
  imports, disabled/active cleanup, reactivation, report rendering, and deferred
  chat cleanup passed with no browser errors.

Cleanup was exercised only against isolated fixtures, never existing user chats.
The host metadata save API uses the current chat; cleanup skips already-busy
host saves and retries old on-disk generations when those chats are reopened.

## Version 1.6.12 — mobile reset positioning

Validated on November 15, 2026.

- All 67 tests pass, including nine new geometry-aware regressions for the reset
  row, slash command, exposed reset function, dragging, default and saved
  positions, safe-area insets, viewport resize/scroll, containing-block offsets,
  oversized panels, anchor fallbacks, and listener/frame cleanup.
- Default placement stays 8 pixels from the visible bottom-left, plus device
  safe-area insets. Reset removes `triggerPos`; later viewport corrections do not
  recreate saved custom coordinates. Saved positions retain their existing
  format and are saved again only when clamping changes them.
- Isolated Chromium checks passed all 90 observations at initial viewport widths
  of 320, 390, and 1280 pixels, with native, disabled, and deliberately broken
  anchor support. The harness used the actual extension JavaScript and CSS with
  the host's transformed root and fixed `100dvh` body layout.
- Settings/slash resets, reduced and offset visual viewports, resize/scroll,
  real viewport rotation, and real pointer dragging kept the icon and both open
  panels inside visible bounds. Large panels fit and scroll. Narrow and desktop
  screenshots were visually inspected.
- Syntax and whitespace checks pass. Independent code review found no remaining
  correctness issues.

Visual-viewport changes were simulated. These checks do not claim physical-device
keyboard or Safari validation.

## Version 1.6.11 — loaded-token estimates

Validated on November 7, 2026.

- All 58 tests pass, including nine new token-display regressions covering
  joined per-book content, totals, exact names, duplicate UIDs, visibility rules,
  grouped and ungrouped layouts, empty content, tokenizer failures, and cached
  redraws while counts are pending or settled.
- Deferred results cannot overwrite a newer activation, chat reset, zero-entry
  scan, or teardown. Activation remains synchronous; frozen host data and the
  existing `/wi-triggered` output are preserved.
- Tokenizer adapters verify one argument per call, matching the host's WI use
  of `getTokenCountAsync(text)` without explicit padding.
- `npm run check` and `git diff --check` pass. Independent code review found no
  remaining correctness issues in the counting or visibility logic.
- Isolated Chromium checks passed in grouped and ungrouped modes at 320, 390,
  and 1280 pixel viewport widths using the actual entry point, parser, and CSS
  with synthetic host/tokenizer adapters. Counts were correct; long and unusual
  names wrapped without horizontal overflow, and no browser errors occurred.
  Screenshots were visually inspected at narrow and desktop widths.

The displayed values estimate activated entry content, and the overall value is
the sum of the visible per-book estimates. Later regex and prompt assembly can
change actual model-input usage.

## Version 1.6.10 — activation lookup correction

Validated on November 6, 2026.

- Added seven activation-handler regression tests. All seven failed against the
  previous implementation; all 49 tests pass with the correction.
- Activated entries render without calling `/wi-get-timed-effect`, including
  books absent from the host's file list and hosts without that command.
- Exact names and identical UIDs in different books retain separate countdowns.
  Non-system message counting, integer durations, missing/malformed/expired
  effects, frozen host data, chat changes, disabled entries, and empty lists are
  covered through the actual event handler and panel renderer.
- The metadata key and countdown calculation were checked against both local
  SillyTavern host sources. The host populates timed effects before emitting the
  activation event; no file lookup is needed to display them.
- `npm run check` passes for the entry point and shared parser.
- `git diff --check` reports no whitespace errors.

These checks use the host/DOM test adapters, not a running browser session. The
requested extension checkout was updated; installation and verification in a
running SillyTavern instance remain separate steps.

## Version 1.6.9 — mobile position correction

Updated September 23, 2026. A saved icon position from a larger screen is now
clamped to the visible screen when the extension first loads and when it resizes.
The default bottom-left placement remains unchanged when no position was saved.
Two additional regression tests cover initial phone loading, rotation, unchanged
positions, negative coordinates, and default placement. All 42 tests and syntax
checks passed; `git diff --check` found no whitespace errors.

The isolated SillyTavern 1.18.0 host passed Chromium touch-emulation checks at
320 × 568, 360 × 800, 390 × 844, 430 × 932, 844 × 390, 390 × 420, and 768 × 1024.
A real world-info scan populated the active panel and report with duplicate UIDs
and unusual names, including an unbroken 150-character name. Text wrapped within
the available width, and screenshots were visually inspected. A desktop-saved icon
position was visible on the initial 390-pixel-wide load and remained visible after
rotation from 390 × 844 to 844 × 390. No browser page errors were reported.

These are browser-emulation results, not physical-device or Safari tests. The
390 × 420 case checks reduced available height; it does not reproduce a native
mobile keyboard or browser-toolbar behavior.

## Version 1.6.8

Validated on September 12, 2026.

- `npm test`: 40 passing tests covering exact-name parsing, current and legacy
  logs, duplicate UIDs, processing/loop/scan/chat boundaries, historical report
  identifiers, hidden-lorebook filtering, dry runs, and zero-activation loops.
- `npm run check`: extension entry point and shared parser pass syntax checks.
- `git diff --check`: no whitespace errors.
- Browser integration on an isolated SillyTavern 1.18.0 profile: a real non-dry
  world-info scan activated three books sharing UID 0, including an apostrophe
  and brackets, Unicode and emoji, and a long name. Each retained its own matched
  keyword in the generated report; recursion counts were three entries in the
  first loop and zero in the second.
- Desktop and mobile report screenshots were visually inspected. Long names
  wrapped without horizontal overflow; no browser page errors were observed.

The extension still observes the host's world-info console diagnostics because
the host does not expose matched-keyword details through an entry activation
event. Older combined text logs remain supported; structured entry data takes
precedence when available.
