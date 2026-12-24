# SillyTavern - WorldInfo Info

Forked from the amazing LenAnderson. Original at https://github.com/LenAnderson/SillyTavern-WorldInfoInfo; this version adds the following features:


Click the book in the lower left corner of the screen to see the list of active entries. 

![list of entries](https://github.com/aikohanasaki/imagehost/blob/main/wii-list.png)

The floating book icon can be dragged to a different location (right-click to enable dragging). To reset its position, use `/wi-position-reset`.
![drag-to-move](https://github.com/aikohanasaki/imagehost/blob/main/wii-dragtomove.png)

🆕 `/wi-report` shows you what keywords triggered which entry during which round of recursion.

![Popup showing /wi-report](https://github.com/aikohanasaki/imagehost/blob/main/worldinfo.png)

Visibility and privacy
- Entries from hidden lorebooks are omitted from /wi-report for non-admin users.
- All counts in the report (summary and per-loop) reflect only visible entries.
- The floating panel, its badge, token estimates, and `/wi-triggered` also omit hidden entries for non-admin users. The panel shows one generic placeholder when hidden entries activated.

![hidden lorebook](https://github.com/aikohanasaki/imagehost/blob/main/wii-listwithhide.png)

![report omits hidden books](https://github.com/aikohanasaki/imagehost/blob/main/wii-hiddenreport.png)

## Privacy and report capture (1.7.1)

New chat report metadata never stores captures from `9Z` books (except
`9Z Universal Commands`) or `Z-` user-scoped books, including when an admin
generates the chat. Admins can still inspect active entries in the panel and
`/wi-triggered`, but private entries do not appear in saved historical reports.
This protects the extension's metadata in raw JSONL chat exports. SillyTavern
still provides activated entries to browser extensions, so these display and
storage rules are not server-side access control.

New captures store structured report events without raw WI diagnostic logs or
the unused full keyword list. Each stored event is limited to 2 KiB, each build
to 500 events, and all extension report fields together to 2 MiB. Oversized
optional keyword details may be omitted. An older chat is scrubbed when it is
opened with the extension active; recoverable public keywords are copied from
legacy diagnostics into structured events before raw logs are removed. The
extension saves that chat when the host is available to save it.

To scrub **unopened** chat files as well, stop SillyTavern and run the included
script against the relevant chat directory. It previews changes by default;
`--write` makes a backup copy of each changed JSONL file before replacing it:

```powershell
node scripts/scrub-chat-metadata.mjs --root "E:\SillyTavern\SillyTavern\data\default-user\chats"
node scripts/scrub-chat-metadata.mjs --root "E:\SillyTavern\SillyTavern\data\default-user\chats" --write
```

Previously exported chats and other copies need separate scrubbing. The host's
own World Info metadata and lorebook files are outside this script's scope.

## Full prompt breakdown (1.7.0)

In **Extensions → WorldInfo Info**, enable **Show full prompt breakdown**.
Generate a reply, then open the floating book. The numbered list shows the
order of the latest outgoing prompt, with estimated tokens for each section
and a total. This setting is off by default.

The list includes identifiable system and custom prompts, persona and character
information, examples, World Info, Author's Note, and other injections. Adjacent
chat messages share a row. An identifiable injection between messages starts a
new row. The breakdown works even when no World Info entries activate.

**Loaded lore** still counts activated lorebook content separately. World Info
already present in the submitted prompt counts once toward the prompt total.
The two estimates can differ when formatting, context limits, or insertion
rules change what reaches the request.

- **Chat Completion** uses the outgoing messages and SillyTavern's Prompt
  Manager estimates. Merged system messages share a count. Messages whose
  source can no longer be identified use their role as a label.
- **Text Completion** uses the submitted positive prompt. Unidentified text
  appears as **Other**. SillyTavern tokenizes the whole prompt separately,
  so the total can differ from the sum of the rows.
- The `≈` figures describe the input assembled by SillyTavern. Provider-side
  conversions, separate request fields such as tool definitions, and model
  billing rules can affect actual usage. Additional counts use SillyTavern's
  configured tokenizer, which can be remote. The setting shows this disclosure.

Only the checkbox preference is saved. The breakdown adds no chat metadata.
It displays labels and counts, and clears on chat changes, disabling the option,
or **Clean extension data**. Hidden lore suppresses the total and any sections
that may include it. A hidden outlet can appear anywhere, so it suppresses all
sections for that request.

## Activity and report corrections (1.6.14)

Empty scans and latest activation totals of zero now produce an empty report
instead of showing an older run. Historical loop attribution keeps hidden-entry
slots separate until visibility filtering, and literal keywords remain distinct
from synthetic activation reasons.

The activity panel stays within the visible screen when new entries or completed
token estimates change its size. Switching grouping or message-display settings
uses the latest activation's chat snapshot. Alphabetical ties remain stable,
blank titles use their displayed keyword fallback, and message previews preserve
prose between separate code blocks.

Author's Note context uses the host's active base note captured before World Info
is appended, respecting disabled rounds and character-specific overrides. Chat
notes and their World Info anchors use the active depth; notes before or after
the story appear as labeled context rows. These rows describe insertion context,
not the exact order or formatting of the final model prompt. Preview scans do
not replace the displayed actual-generation context.

## Data cleanup (1.6.13)

Requires SillyTavern 1.18.0 or newer. In **Manage Extensions**, use WorldInfo
Info's **Clean extension data** action. SillyTavern shows its standard
confirmation, runs cleanup, saves settings, and reloads the page.

Cleanup removes the extension's preferences and saved icon position, plus its
five report fields from the current chat. It keeps a small cleanup-generation
marker in settings and a `stwiiDataGeneration` marker in chat metadata. When an
older chat is opened with the extension active, its stale report fields are
cleared and its generation marker is updated. New reports captured after cleanup
continue normally and are preserved.

If a chat save is already in progress, cleared history stays hidden and cleanup
is persisted with a subsequent save or retried when the chat is reopened.

Unopened chat files remain unchanged until opened. Uninstalling the extension
before revisiting those chats leaves their deferred cleanup unfinished. Cleanup
preserves chat messages, lorebooks, the host's timed-effect state, and unrelated
settings. Token estimates are held only in memory.

### Stored report metadata

WorldInfo Info stores the following fields in each chat's metadata:

- `stwiiActivationEvents`: activation timestamps (`ts`), public book names and
  entry UIDs, comments, matched primary/secondary keys, logic and reason,
  strategy flags, capture version, and run IDs.
- `stwiiBuilds`: build timestamps (`startedAt`), run IDs, and bounded structured
  activated-event details. New builds do not store raw diagnostic text.
- `stwiiLastAddedCount`, `stwiiLastLoopCounts`, and `stwiiLastLoopEntryIds`: the
  latest activation total and per-loop counts and entry identities.

Default retention is 1,000 activation events and five builds, with up to 500
events per build and a 2 MiB total report budget. The **Clean extension data** action removes
these five fields; minimal generation markers remain to track deferred cleanup.

## Mobile reset position (1.6.12)

Reset position and `/wi-position-reset` now return the book icon to the visible
screen's bottom-left, with an 8-pixel margin plus device safe-area insets. Reset
removes the custom position; the default follows viewport changes without saving
new coordinates. The icon and open panels are kept in view during rotation,
keyboard-related viewport changes, and zoom/panning. Panels shrink and scroll
when necessary to fit the visible area.

## Loaded-token estimates (1.6.11)

The activity panel shows a small token estimate beside each lorebook and a
`Loaded lore` total above the entries. With grouping disabled, the per-book
breakdown appears below the total. The total is the sum of the visible books'
estimates; disabled entries and lorebooks hidden from the current user are
excluded.

Counts use SillyTavern's current tokenizer on each book's activated entry content
after macro substitution, with a newline between entries. The `≈` marker means
these are content estimates: later regex, prompt formatting, message framing, and
whether an outlet is used can change the tokens actually sent to the model.
Titles, keywords, displayed chat messages, and Author's Note text are excluded.

The panel remains usable while estimates show `Counting…`. Tokenizer failures
show `Unavailable` without blocking generation; empty content counts as zero.

## Lorebook-name warnings during generation (1.6.10)

The activity panel now reads sticky countdowns from the host's existing chat
metadata. Previously it called `/wi-get-timed-effect` for every activated entry,
which checked the lorebook's name against the file list and reloaded the book.
That extra lookup could report "Valid World Info file name is required" for an
entry that had already activated successfully, or leave the panel on "Updating..."
if the command failed.

Lorebook names are preserved exactly. Missing or incompatible timed-effect
metadata simply leaves out the sticky indicator. Display updates use copies of
activated entries, preserving the host's configured sticky durations and depths.

## Unusual lorebook names (1.6.8)

Activation capture now uses the host's structured lorebook name and entry UID
whenever available, including current SillyTavern logs that split the entry
header and lorebook name into separate arguments. Names are kept exactly as
provided: apostrophes, quotes, colons, brackets, emoji, combining characters,
spaces, and line breaks do not change entry identity. Long names wrap in the
activity panel and keyword report.

Entry attribution is scoped to the current processing block and cleared at scan,
loop, and chat boundaries. Entries with the same UID in different lorebooks stay
separate. Historical reports still accept the old `World:UID` identifiers and
combined text logs; their keyword fallback stops at the next entry or loop. New
reports use exact structured capture without replacing it with inferred log text.
When older chat metadata is scrubbed, recoverable public keyword matches are
converted to structured events before the raw logs are removed. These changes
do not affect which lorebooks the host loads or who can access their files.

To install this local checkout, copy the repository into
`data/default-user/extensions/SillyTavern-WorldInfoInfo` in your
SillyTavern installation, then reload SillyTavern. Replace an existing copy instead
of loading two copies of the extension. No SillyTavern core patch is required.

The regression suite requires Node.js 20 or newer and has no additional packages:

```sh
npm test
npm run check
```

## License

This project is licensed under the GNU Affero General Public License v3.0. See [LICENSE](./LICENSE).
