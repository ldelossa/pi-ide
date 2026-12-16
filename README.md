# pi-ide

Connect Pi to your editor to review changes, walk through code, and ask questions about unsaved work.
Pi runs in your terminal and talks to the editor over a local WebSocket.

## What Pi adds to the Claude Code IDE protocol

The baseline uses Claude Code's IDE conventions for selections, diagnostics and diff review.
An editor that implements the original `openDiff` call can still show a proposal and return your decision when you save or close it.
Pi keeps the conversation open while it waits.

The [Neovim plugin](https://github.com/ldelossa/pi-ide.nvim) also advertises optional extensions through `tools/list`.
Here are a few ways to use them:

| Ask Pi | What happens in the editor |
| --- | --- |
| “Keep my changes in the draft, but simplify the last function.” | Pi reads the live proposal and revises the same diff tab, checking the draft revision first. |
| “Show me where this error originates.” | Pi can reveal a file, line and column after your approval. |
| “Walk me through the request path, one step at a time.” | You control the pace from Pi or Neovim. Each visited stop stays in the session log. |
| “Why does my unsaved change fail?” | Pi can read the loaded buffer without saving it or confusing it with the file on disk. |
| “Find the callers of this function, then propose a rename.” | Pi queries your editor's language server and presents supported single-file edits for review. |

Use current versions of both components for the full feature set.
Pi uses its own discovery directory and authorization header, so you do not need Claude Code or its compatibility setting to use Pi.
The optional extensions do not change the original `openDiff` protocol.

## Install

Use Pi 1.2.0 or later so walkthrough notes never interrupt an active response.

```bash
pi install npm:@ldelossa/pi-ide
```

That writes to `~/.pi/agent/settings.json` and loads pi-ide on every pi
session. To scope it to one project instead of globally, add `-l`:

```bash
pi install -l npm:@ldelossa/pi-ide
```

Project installs land in `./.pi/settings.json` and can be checked in so
teammates pick the extension up automatically.

To try it without installing permanently:

```bash
pi -e npm:@ldelossa/pi-ide
```

To remove:

```bash
pi remove npm:@ldelossa/pi-ide
```

Git installs also work if you prefer pinning to a tag:

```bash
pi install git:github.com/ldelossa/pi-ide@v0.1.0
```

You also need an editor that speaks the protocol. The reference Neovim
implementation is at <https://github.com/ldelossa/pi-ide.nvim>.

Once both are running, use `/ide` inside pi to connect to the editor.

## Reviewing changes without pausing Pi

While a proposed change is open in the editor, keep talking to Pi in the same session.
With current `pi-ide.nvim`, Pi reads your unsaved draft when you chat; it does not stream keystrokes.
Pi can revise the same tab, and `read_ide_draft` can fetch exact excerpts of longer drafts.
If the draft changed after Pi read it, Pi asks whether to leave it alone, revise the newer draft, or replace it.
Approval to replace applies only to the version that prompted the question.

In Neovim, `:w` in the proposal pane accepts the current contents and closing the diff rejects them.
Nothing is written until acceptance, and Pi refuses to overwrite a file that changed on disk after the review opened.

If Neovim says the original buffer has unsaved changes, the review stays open.
If you discard those buffer changes and the file on disk is unchanged, you can accept the same review again.
If you save changes to the original and then accept the review, Pi leaves the saved file alone and retains the accepted draft in the current session.
Ask Pi to retry against the current file; it can recover the accepted text with `read_ide_draft` and stage a new diff for approval.

After discarding, an optional prompt invites feedback without starting a new model turn.
Accepting, discarding, or disconnecting ends the review; late revisions cannot reopen it.

Staged editors without `getReviewDraft` only show Pi's cached proposal, and cannot confirm an overwrite of manual edits.
Older editors using `openDiff` still allow conversation, but cannot revise an existing tab in place.

## Architecture

1. Editor starts a loopback MCP server on a free TCP port. Writes a lockfile to
   `$PI_IDE_LOCK_DIR` (default `~/.pi/ide/<port>.lock`). Removes it on exit.
2. On startup, if `pi-ide.autoconnect` is not `false` and exactly one valid
   lockfile matches `cwd`, the extension connects automatically. A sticky
   reconnect target is remembered across `/new` sessions, keeping the same
   IDE when multiple editors are open. Use `/ide` to manually connect,
   switch IDEs, or disconnect.
3. Extension opens `ws://127.0.0.1:<port>/` with header
   `x-pi-ide-authorization: <authToken>` and runs MCP `initialize`.
4. While connected:
   - Editor pushes `selection_changed` notifications. Extension caches
     `filePath`, cursor, selection. Renders a status widget.
   - Before each model request, the extension adds the editor state, pending
     reviews, and LSP diagnostics to the conversation context.
   - `write` and `edit` stage changes, then return a pending-review result.
     Editors that advertise `openReview` and `updateDiff` use the staged
     protocol; others use the original `openDiff` RPC in the background.
   - Pi commits the editor's accepted contents only if the original on-disk
     contents still match the review snapshot. Rejection never writes the file.
5. Session shutdown cancels pending reviews and closes the socket.

### Tool availability

The extension checks `tools/list` when connecting or switching editors.
Pi hides optional navigation, live-buffer and LSP tools when disconnected or unsupported.
Both walkthrough operations must be available to start a tour.
LSP tools that stage proposals also require staged review support.
The tool list stays stable as the cursor moves because queries can target any loaded file.

The extension respects Pi's tool allowlist and does not toggle unrelated tools, `edit`, `write` or `read_ide_draft`.
A disconnected session can still read recovered drafts.

## Navigation and live buffers

Pi tells the model which IDE features are connected and enabled, even with no file selected.
When an interactive tour or other editor presentation would help, Pi prompts the model to offer an IDE or chat choice once per task.
Say “walk me through this in Neovim” or “explain this in chat” to choose directly.
Ordinary questions and background lookups should not interrupt you with a choice.
Choosing the IDE does not authorize file navigation or edits.
While the model prepares a walkthrough, the tool row shows the title and the stop being drafted.
Pi waits for the complete list before asking for approval so you can see every location.
Starting a walkthrough opens the first stop and begins its explanation immediately.
With prefetch enabled and the editor note visible, a spinner replaces the panel’s left rail while Pi generates the explanation.
When the answer is ready, the rail returns and the explanation appears above the prompt without repeating it in chat.
Otherwise, Pi explains the first stop in chat.
Ask Pi to go next, back, or directly to a numbered stop.
Only Pi can create or replace a tour.
Neovim owns the committed stop and peek visibility.
The IDE status line in Pi shows progress, visibility when available and the number of cached answers.

| Action | Neovim | Pi command |
|---|---|---|
| Move | `:PiWalkNext`, `:PiWalkPrev` | `/ide-walk next`, `/ide-walk prev` |
| Jump | `:PiWalkJump 4` | `/ide-walk jump 4` |
| Hide | `q` or `:PiWalkDismiss` | `/ide-walk dismiss` |
| Reopen | `:PiWalkPeek` | `/ide-walk peek` |
| End | `Q` or `:PiWalkEnd` | `/ide-walk end` |
| Inspect | Peek header | `/ide-walk status` |

These Pi commands send editor requests without starting an agent turn.
You can also request the same actions in chat.
Hiding the peek preserves the stop, permission, cache and background work.
Ending the tour releases all four without disconnecting the IDE or erasing chat history.

An unavailable stop does not advance the tour. Ask for a specific stop to skip it.
Questions and standalone reveals do not advance the tour.
A reveal dismisses the peek until you reopen it or move to another stop.
Editor jumps update the source and note immediately.
Pi logs every visit in order, including revisits.
When the editor shows the note, Pi records it as a session entry instead of repeating it in chat.
When the editor cannot show it, Pi displays the note in chat.

After you stay on a new stop for 750 ms, Pi explains it.
Moving away cancels a running automatic explanation if Pi can verify its identity and no user work is queued.
Pi may show “Operation aborted” and leave any already streamed text visible.
Questions and explicit explanation requests are not interrupted.
Pi keeps only the latest pending destination, and sending a question cancels that pending explanation.

Returning to a stop in the editor shows its completed answer above the Pi prompt without another model call.
The panel uses the available rows, leaving room for chat and the prompt.
Use `/ide-answer` in Pi to read the full cached answer (`j`/`k` to scroll, `q` to close).
Ask a question in chat to follow up, or run `:PiWalkExplain` in Neovim to request a fresh answer.
The cache belongs to the active walkthrough and clears when it ends, is replaced or disconnects.

If the provider reports an exhausted usage quota, Pi pauses automatic explanations for the current walkthrough.
You can still navigate and read the original notes.
Automatic explanations resume after your next successful prompt or when you start a new walkthrough.

Configure these preferences in **user** Pi settings (`~/.pi/agent/settings.json`):

```json
{
  "pi-ide": {
    "revealFile": "ask",
    "walkthroughNotes": "chat",
    "walkthroughPrefetch": 0
  }
}
```

- `revealFile`: `ask` prompts before a standalone reveal or once when starting a walkthrough.
  Approving a tour covers any line in the listed files while that tour is active.
  Looking at another line does not move the tour, and files outside the list still require approval.
  Ending or replacing the tour or disconnecting the editor clears that approval.
  `auto` allows navigation without asking.
  A repo cannot opt its users into auto.
- `walkthroughNotes`: `chat` displays the notes in Pi. `editor` opens a
  peek overlay in Neovim: a stop list on the right and the current note on the
  left, pushing the code down.
  Move with `j`/`k` or the arrow keys in the list to jump immediately.
  Use `Ctrl-u` and `Ctrl-d` to scroll the note from the list, `<leader>l` to switch panes and `q` to dismiss.
  Use `Ctrl-w k` to explore the source and `Ctrl-w p` to return without dismissing.
  Scrolling the anchor out of view hides the peek, not the walkthrough.
  `:PiWalkPeek` reopens the current stop.
  If the editor lacks room, the note remains in Pi.
- `walkthroughPrefetch` (experimental): set to `2` with `walkthroughNotes: "editor"` to prepare explanations for the entire tour, two at a time.
  The default `0` generates explanations only on demand.
  Prefetch always asks for confirmation, even with automatic reveals.
  It spends model quota on unvisited stops and can restart cancelled requests.
  Starting with stop 1, background requests use the selected model, the tour title, nearby notes and, if approved and the read tool is enabled, up to 25 lines of saved source from the listed workspace file.
  They do not run tools or receive your conversation or unsaved changes.
  A settled jump takes priority over the normal order.
  Chat pauses background work, and ending the tour, changing models or disconnecting stops it.
  A provider failure stops prefetch for the tour without removing completed answers.

`read_editor_buffer` reads an already-loaded ordinary Neovim buffer, including
unsaved text, on demand.
While a peek has focus, the ambient file and unsaved-change flag refer to its source.
Long lines can be read in chunks using the returned `continuation` token.
Ordinary `read` and shell commands still see the saved file; nothing is auto-saved.

## Local commit review (prototype)

With both development extensions loaded, start Pi and Neovim in the same clean Git checkout.
Try this in a disposable clone of a trusted project first.
Use `/ide-review BASE HEAD`, for example `/ide-review main topic`, or ask Pi to review that local range with `start_code_review`.
The base is excluded and must be an ancestor of the head.
Pi pins the commits and compares each one with its own parent, without fetching or publishing anything.

**This changes your current checkout, including other tabs and terminals using it.**
After one confirmation, the overview opens in a new tab without switching HEAD.
Selecting a hunk at a different revision switches to that commit in detached HEAD mode.
Use this as a read-only session: do not edit, run builds or change branches during review.
Dirty files, untracked files, modified ordinary buffers, pending edit reviews or an unexpected HEAD can block a transition.
The prototype never force-switches, stashes or discards changes.

| In the review tree | Action |
| --- | --- |
| `j` / `k`, then `Enter` | Browse rows, then open a commit, file or hunk. In overview, commit rows preview only. In the diff, selecting a commit resumes its last hunk. |
| `]h` / `[h` | Next / previous hunk, including across commits |
| `m` | Toggle reviewed for the active hunk. Visits alone do not mark it. |
| `O` | Show the overview or return to the selected hunk |
| `Ctrl-w l` / `Ctrl-w h` | Explore the real source buffer / return to the tree |
| `Q` | End and restore the original branch or detached commit |

From a source window use `:PiReview next`, `:PiReview back`, `:PiReview jump 3`, `:PiReview mark`, `:PiReview overview` or `:PiReview end`.
Pi supports the same actions via `/ide-review`, plus `status` and `explain`.
`navigate_code_review` exposes navigation to Pi for explicit requests.
Changes are highlighted only for the active hunk. Removed lines are virtual, and deleted files use a read-only parent patch.

After a short pause, Pi sends the selected hunk, path and commit subject to the selected model for an inline note and a longer explanation above the Pi prompt.
This uses quota. Returning to an explained hunk reuses its session cache.
Use `/ide-answer` to read the full answer or `/ide-review explain` to regenerate it.
Navigation still works without successful model responses.

End with `Q` before closing the editor.
Disconnect attempts a safe restore; if blocked, resolve the changes yourself and use `:PiReview end` again.
If the editor exits unexpectedly, inspect `git status` and restore the original branch or commit manually.
Marks and answers are not persisted.

This first pass supports local linear ranges of up to 30 nonempty commits and 512 KiB of UTF-8 text patches.
Merges, binary files, submodules, symlink changes, and files without text hunks are unsupported. Renames appear as deletion and addition.
Use a recent Git that supports `--no-lazy-fetch` and `switch --no-overwrite-ignore`.
There are no remote PR actions or background requests for unvisited hunks.

## Language server tools

Pi can use language servers already attached to open Neovim files. It does not start its own server.
Use `lsp_servers` to discover operations, check readiness, or disambiguate servers with `server_id`.
A server can be `initializing`, `indexing`, `ready`, or `unknown`.
An empty result flagged `retryable` may be incomplete.
A timeout is a separate failure, not evidence of indexing.

Pi can do other work first or call `lsp_wait_ready` once with the same `path` and `server_id`.
This cancellable tool checks only editor status, reports progress, and never repeats a semantic request.
It waits up to `timeout_ms` (default 10000, maximum 30000) and returns `ready`, `unknown`, or `timeout`.
`unknown` means the editor cannot establish readiness, not that indexing is complete.
If a single retry is inconclusive, use text search or describe the limitation.

| Family | Model tools |
| --- | --- |
| Navigation | `lsp_definition`, `lsp_declaration`, `lsp_type_definition`, `lsp_implementation`, `lsp_references`, `lsp_document_highlights` |
| Discovery | `lsp_hover`, `lsp_document_symbols`, `lsp_workspace_symbols`, `lsp_incoming_calls`, `lsp_outgoing_calls`, `lsp_supertypes`, `lsp_subtypes`, `lsp_completion`, `lsp_signature_help` |
| Editing | `lsp_prepare_rename`, `lsp_rename`, `lsp_code_actions`, `lsp_stage_code_action`, `lsp_format`, `lsp_range_format` |

LSP queries do not move the editor.
For local results, supporting editors return `navigationTargets` that Pi can pass directly to `reveal_file` or use as walkthrough stops.
Each target has a path, a 1-based line and, when verified, a 1-based UTF-8 byte column.
For example, in `🚀 target`, the UTF-16 server offset for `target` is 3, but the editor column is 6.
If the column cannot be verified, Pi can reveal just the line.
Raw ranges stay zero-based in the server's encoding, including all edit ranges.

Edits to the saved source file go through the existing diff review. A dirty
source buffer must be saved explicitly before it can serve as an edit base.
Multi-file edits and resource changes are returned for inspection only. The bridge
never executes server commands, including commands embedded in code actions.

## Autoconnect

Autoconnect saves a manual `/ide` step by connecting to the IDE automatically.
It is enabled by default.

Connections are made on two occasions:

**On start**
1. `pi-ide.autoconnect` is not `false`
2. Exactly one valid IDE lockfile exists for the current working directory

**On session replacement** (`/new`, `/resume`, `/reload`)
If the previous session was connected to an IDE, pi-ide tries to reconnect
to that same IDE. This sticky reconnect bypasses the single-candidate rule,
which means it can reconnect even when a second IDE has since started in the
same directory. If the sticky IDE is no longer valid (closed, stopped,
connection fails, or its project changed), autoconnect falls back to the
cold-start rule.

### Disabling

Add to any Pi settings file:

```json
{
  "pi-ide": {
    "autoconnect": false
  }
}
```

| Scope | File |
|-------|------|
| Global | `~/.pi/agent/settings.json` |
| Project | `.pi/settings.json` |

Project settings override global settings. A missing setting is treated as
enabled.

## Lockfile

Path: `$PI_IDE_LOCK_DIR/<port>.lock` (default `~/.pi/ide/<port>.lock`).

```
{
  "pid": <int>,
  "workspaceFolders": ["<abs path>", ...],
  "ideName": "<display name>",
  "transport": "ws",
  "authToken": "<uuid>"
}
```

## Transport

- WebSocket on `127.0.0.1:<port>`, path `/`.
- Required header: `x-pi-ide-authorization: <authToken>`. Mismatches
  must be rejected before upgrade.
- Framing: JSON-RPC 2.0 in text frames. One message per frame.
- Protocol: MCP `2024-11-05`. Subset only. `resources/*`, `prompts/*`,
  `logging/*`, and sampling are not used. Server-reported capabilities are
  ignored by the client, which uses `tools/list` to discover optional editor features.
  The protocol uses `initialize`, `notifications/initialized`, `tools/list`,
  and `tools/call`, plus the editor notifications below.

## Editor-side contract

The editor must:

1. Serve MCP on loopback. Write the lockfile on start, remove on shutdown.
2. Authenticate the upgrade header against the lockfile's `authToken`.
3. Implement `initialize`, `tools/list`, `tools/call`.
4. Support `openDiff` and `close_tab` for baseline review.
5. Send `selection_changed` for cursor and selection context and provide `getDiagnostics` for diagnostics.

Advertise only the optional tools you support.
Pi discovers capabilities by tool name, not by editor name or version.

### Tool: `openDiff`

Input:

| field               | type   | description                                |
| ------------------- | ------ | ------------------------------------------ |
| `old_file_path`     | string | absolute path of the existing file         |
| `new_file_path`     | string | destination path (typically same as old)   |
| `new_file_contents` | string | proposed contents                          |
| `tab_name`          | string | stable id for this diff invocation         |

Behavior: open a two-pane diff between on-disk content and proposed content.
Block (suspend the JSON-RPC response) until the user accepts or rejects.

Response on accept:

```
{ "content": [
  { "type": "text", "text": "FILE_SAVED" },
  { "type": "text", "text": "<final contents>" }
]}
```

Final contents may differ from `new_file_contents` if the user edited the diff
before saving.

Response on reject:

```
{ "content": [
  { "type": "text", "text": "DIFF_REJECTED" },
  { "type": "text", "text": "<tab_name>" }
]}
```

### Optional staged review tools

An editor can advertise `openReview` and `updateDiff` together in `tools/list`.

- `openReview` takes the same arguments as `openDiff`, plus `old_file_contents`
  (the original snapshot, or an empty string for a new file). It returns a
  text content item with `DIFF_OPENED` once the diff is displayed. The editor
  must not write to disk itself.
- An editor can also advertise `getReviewDraft`. It takes `tab_name` and
  returns three text items: `DIFF_DRAFT`, an opaque revision, and the exact
  current proposal (including unsaved user edits). A versioned editor also
  returns the initial revision as the second item after `DIFF_OPENED`.
- `updateDiff` takes `tab_name` and `new_file_contents`, plus
  `expected_revision` for versioned reviews. The editor compares the revision
  and updates the existing buffer in one step. It returns `DIFF_UPDATED` and
  the new revision on success, or `DIFF_STALE` and the current revision without
  making any change. Retry against a newer revision only with user consent or
  after reworking the proposal from that draft. Requests without a revision
  keep the older behavior of refusing to replace manual edits.
- `review_resolved` is sent only to the client that opened the review. Its
  params are `{ tab_name, status, text? }`; `status` is `FILE_SAVED` or
  `DIFF_REJECTED`. `text` is required on acceptance and contains the exact
  accepted buffer contents, including any user edits.
- When the editor advertises `refreshReview`, Pi sets `refresh_after_save: true` on `openReview`.
  After the disk write succeeds, Pi calls `refreshReview` with the same `tab_name`.
  The editor checks that the saved file matches the accepted text and the original buffer is still clean and unchanged.
  Return `REVIEW_REFRESHED`, `REVIEW_UNLOADED` or `REVIEW_REFRESH_SKIPPED`.
  A refresh warning does not mean the save failed.

The editor should close a staged review if its owning client disconnects.

### Tool: `close_tab`

Input: `tab_name` (string). Close the named diff if open. No-op otherwise.

Response:

```
{ "content": [ { "type": "text", "text": "TAB_CLOSED" } ] }
```

### Notification: `selection_changed`

JSON-RPC notification (no `id`). Sent on cursor move, mode change, buffer
enter, and text change. Debounce locally (~100ms recommended).

```
{
  "text": "<selected text, empty when no selection>",
  "filePath": "<abs path>",
  "fileUrl": "file://<abs path>",
  "selection": {
    "start": { "line": <0-based>, "character": <0-based> },
    "end":   { "line": <0-based>, "character": <0-based> },
    "isEmpty": <bool>
  }
}
```

Lines and characters are zero-based. The extension renders line numbers as
1-based.

### Optional navigation, live-buffer, and LSP tools

Current editors advertise each supported tool in `tools/list`. Paths are absolute;
input positions use 1-based lines and UTF-8 byte columns.

- `revealFile`: `path`, `line`, optional `column`. Returns `FILE_REVEALED`.
- `startWalkthrough`: caller-owned `id`, `title`, 1–100 `stops` (reveal fields
  and `note`), and `show_notes`. Opens stop one and returns `WALKTHROUGH_STARTED`.
- `navigateWalkthrough`: `action` of `next`, `back`, or `end`.
  Editors advertising the `index` input also support `jump` with an explicit 1-based stop number.
  Returns `WALKTHROUGH_MOVED` or `WALKTHROUGH_BOUNDARY`.
  Editors supporting revision checks also offer `peek`, `dismiss` and read-only `status`.
- `readEditorBuffer`: `path`, optional 1-based `offset` and `limit`. Returns
  a JSON text item with `path`, `modified`, `revision`, `offset`, `totalLines`,
  `text`, and optional `nextOffset` and `clippedLine`. Only reads loaded normal buffers.
  Complete pages include their terminating LF when present and can be concatenated if the revision is unchanged.
  A clipped line is incomplete; `nextOffset` points to the following line.
  If the reply includes `continuation`, send it with the same path instead of `offset` to finish that line.
  Follow successive tokens before using the final page's `nextOffset`.
  Restart if the token is stale or the revision changes.
- `lspRequest`: typed `operation`, source `path`, optional `server_id`, and
  method-specific point, range, or query fields. Returns a JSON text item with
  `result` and, for a selected server, `server` and optionally `positionEncoding`.
  Optional `navigationTargets` maps JSON Pointers to ranges in the reply to ready-to-use `{path, line, column?}` locations.
  For example, `/result/0/targetSelectionRange` identifies the symbol in the first definition link, not its enclosing declaration.
  `navigationTargetsTruncated: true` indicates that some targets did not fit; `truncated` refers to the raw results instead.
  The `servers` operation returns entries with `id`, `name`, `operations`, optional `readiness` and optional `progress` (task title).
  Pi implements `lsp_wait_ready` by checking these entries, so editors need no separate wait RPC.
  Replies marked `retryable: true` may be incomplete and are never staged.
  Language-server timeouts carry JSON-RPC error data with `reason: "timeout"`, `retryable: true` and `server`.
  Edit operations return `no_edit`, `inspect_only`, or `stage` with the source
  path, SHA-256 of its verified saved text, and LSP text edits. Editors do not
  apply the returned edits.

`walkthrough_changed` goes only to the connection that started the walkthrough.
It reports `id`, `title`, 1-based `index`, `total`, the stop's location and note,
and whether the note was actually shown (`noteShown`).
Editors can include `origin` (`pi` for a tool request or `editor` for local movement) to distinguish a delayed acknowledgement from a jump that needs a new explanation.
For earlier editors Pi uses the timing of the navigation request.
An editor can send `walkthrough_explain` with `{ id, index, revision? }` to request a fresh explanation without recording another visit.
Pi checks the supplied fields against the active stop and supplies the prompt itself.
Ending sends `{ id, ended: true }`.
A disconnect clears the tour.

#### Synchronized walkthroughs

When both walkthrough tools advertise `expectedRevision`, Pi opts in by sending the current connection revision on start (initially zero).
Subsequent mutations include the tour ID and expected revision.
Model actions use the revision in the model's context; slash commands use the live revision.
Neovim increments this counter on each committed visit, visibility transition and end, including across replacements.
It returns the same snapshot in `walkthrough_changed` and as a JSON-encoded second text item after the RPC marker.
The snapshot adds `revision`, `change` (`visit`, `visibility` or `end`) and `peekVisible`.
A visibility change does not create another visit, repeat a note or trigger a model turn.
Focus changes remain local to Neovim.

Pi ignores duplicate or older snapshots and never accepts an editor-created tour.
A stale request returns `WALKTHROUGH_STALE` with the latest owner snapshot, without applying the action.
A read-only `status` request returns `WALKTHROUGH_STATUS` and the latest snapshot if one exists.
On timeout Pi requests status once rather than replaying the mutation.
`WALKTHROUGH_NO_ROOM` leaves the tour active.
Older integrations keep their original marker-only replies and local peek controls.

The `selection_changed` notification may additionally carry `modified` for an
ordinary buffer or send `{ cleared: true }` when no file is active.

## Reference editor implementation

Neovim: `pi-ide.nvim`. Implements the editor-side contract, including diffs,
diagnostics, and selection notifications.

## Protocol contracts

[Tool inputs](protocol/inputs.schema.json) and [payloads](protocol/payloads.schema.json) are JSON Schema draft-07 definition libraries.
Select a definition by editor tool or notification name, for example `#/definitions/startWalkthrough`.
For responses, validate `content` first and then validate the ordered text strings as an array for marker-based methods.
For `getDiagnostics`, `getOpenEditorTabs`, `readEditorBuffer` and `lspRequest`, decode the single JSON text item instead.
Validate a proposed LSP edit's `result` against `editResult` and a timeout's error data against `timeout`.
These schemas are tested against the reference editor, not loaded at runtime.
Keep semantic checks such as source hashes, revisions, byte limits and permissions in the implementations.

## Development

```bash
npm run check
PI_IDE_NVIM_DIR=/path/to/pi-ide.nvim npm test
# Run one suite:
PI_IDE_NVIM_DIR=/path/to/pi-ide.nvim node --test test/protocol.test.mjs
```

Run `npm test` without editor paths for the standalone checks.
The suites cover protocol contracts, tool visibility, reviews, navigation, buffers, LSP operations, readiness and installed language servers.
Missing optional language servers are reported as skipped subtests.

The integration suite runs Pi-Bolt and headless Neovim with local model and language-server fixtures.
Set `PI_IDE_LEGACY_NVIM_DIR` to a checkout predating staged reviews to also test the legacy fallback.
