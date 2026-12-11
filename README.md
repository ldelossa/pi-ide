# pi-ide

Connects a Pi coding-agent session to a running editor over a local
WebSocket MCP server. It provides ambient editor context and stages
`write`/`edit` changes for interactive review without blocking conversation.
The legacy wire format remains compatible with Claude Code's editor integration.

## Install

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
  ignored by the client, which uses `tools/list` to detect staged review support.
  The protocol uses `initialize`, `notifications/initialized`, `tools/list`,
  and `tools/call`, plus the editor notifications below.

## Editor-side contract

The editor must:

1. Serve MCP on loopback. Write the lockfile on start, remove on shutdown.
2. Authenticate the upgrade header against the lockfile's `authToken`.
3. Implement `initialize`, `tools/list`, `tools/call`.
4. Implement the tools below.
5. Emit the notifications below.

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

## Reference editor implementation

Neovim: `pi-ide.nvim`. Implements the editor-side contract, including diffs,
diagnostics, and selection notifications.

## Development

```bash
npm run check
PI_IDE_NVIM_DIR=/path/to/pi-ide.nvim node --test test/review.test.mjs
```

The integration test runs Pi-Bolt and headless Neovim against a local model fixture.
Set `PI_IDE_LEGACY_NVIM_DIR` to a checkout predating staged reviews to also test the legacy fallback.
