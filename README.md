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

An approval blocks stale writes from the model response already in flight. Once the save succeeds, a fresh model request in the same user turn may propose another change against the saved file. It opens a new review; acceptance never authorizes an automatic overwrite. Discards and failed saves still require a user follow-up.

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
With prefetch enabled and the editor note visible, the Pi footer shows the stop with “· preparing” while Pi generates the explanation.
When it is ready, an explanation card appears in the chat without a model turn (see [Explanation cards](#explanation-cards)).
Otherwise, Pi explains the first stop in chat.
Ask Pi to go next, back, or directly to a numbered stop.
Only Pi can create or replace a tour.
Neovim owns the committed stop and peek visibility.
The IDE status line in Pi shows progress, visibility when available and the number of cached answers.

| Action | Neovim | Pi command |
|---|---|---|
| Move | `:PiWalk next`, `:PiWalk prev` | ask in chat |
| Jump | `:PiWalk jump 4` | ask in chat |
| Hide or reopen | `q`, or `:PiWalk peek` (toggles) | |
| Regenerate | `R` in the peek, or `:PiWalk explain` | `/ide-walk explain` |
| Expand the latest card | `Ctrl-o` in the peek, `Alt-o`, or `:PiWalk more` | `Ctrl+O` |
| End | `Q` or `:PiWalk end` | `/ide-walk end` |

Navigation lives in the editor; `/ide-walk` keeps `explain` and `end` (with tab completion).
You can also request moves in chat.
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

Returning to a stop in the editor places its card again, from the cache and without another model call, unless the latest card already is that stop.
Expand the card (Ctrl+O in Pi, `Ctrl-o`/`Alt-o` in Neovim) to read the full cached answer.
Ask a question in chat to follow up, or press `R` in the peek (`:PiWalk explain`, `/ide-walk explain`) to request a fresh answer.
The cache belongs to the active walkthrough and clears when it ends, is replaced or disconnects.

### Explanation cards

Code reviews and editor-note walkthroughs show their prose as cards in the Pi chat, not as a panel.
Arriving at a hunk or stop whose content is ready places a card after you stay for about a second; skimming past places nothing.
A card's title is the position, for example `Hunk 4/7 · search.js:16` or `Stop 3/5 · search.js:16`.
Collapsed, it shows the same short note as the editor: the hunk hint or the stop note.
The commit overview and All changes have no editor note, so their cards preview the first paragraph.
Only the latest card expands with `Ctrl+O`, showing the full commit, branch or stop explanation; older cards stay at their note.
Re-arriving where the latest card already is places nothing; coming back after other cards places a fresh card at the bottom.
Typing a question places a pending card first, so a card always sits above the question about it.
Cards are display-only: the model sees the latest card through Pi's hidden editor context and is told to build on it instead of restating it.
While content is pending, the footer shows the position with “· preparing”.

If the provider reports an exhausted usage quota, Pi pauses automatic explanations for the current walkthrough.
You can still navigate and read the original notes.
Automatic explanations resume after your next successful prompt or when you start a new walkthrough.

Configure these preferences in **user** Pi settings (`~/.pi/agent/settings.json`):

```json
{
  "pi-ide": {
    "revealFile": "ask",
    "walkthroughNotes": "chat",
    "walkthroughPrefetch": 2,
    "reviewPrefetch": true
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
  `:PiWalk peek` reopens the current stop.
  If the editor lacks room, the note remains in Pi.
- `walkthroughPrefetch`: on by default with `walkthroughNotes: "editor"`. Pi prepares explanations for the whole tour in the background, two at a time, the stop you are on first.
  Set `0` to generate explanations only on demand.
  Prefetch always asks for confirmation, even with automatic reveals, and spends model quota on unvisited stops.
  A failed stop does not stop the tour's prefetch: it is skipped and retried when you visit it, and only an exhausted quota stops the queue.
  While a stop waits, Pi's status line shows "preparing explanation · Ns" (and the failure reason if it fails); after 1.5 s the peek note header shows the same.
  `Ctrl-o` in the peek, `Alt-o` anywhere during a tour, or `:PiWalk more` expands or collapses the latest explanation card in Pi.
- `reviewPrefetch`: on by default. After you confirm a code review, Pi generates every commit explanation and every commit hunk's hint in the background, at most two model calls at once: first the commit you are on and the hints for its two hunks nearest you, then the other commits' explanations, then the remaining hints nearest first.
  What you are waiting for always goes first, moving never cancels background work, and a failed item is retried only when you visit it.
  Ranges needing more than 60 calls prefetch every commit explanation but only the hints of the 20 commit hunks nearest to you, a window that moves as you do; the confirmation says which applies.
  All changes is still explained only when opened.
  Background work never adds cards or chat messages; you see it only in the token and cost counters.
  Set `false` to generate only what you visit.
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

## Local commit review

With both development extensions loaded, start Pi and Neovim in the same clean Git checkout.
Try this in a disposable clone of a trusted project first.
Use `/ide-review BASE HEAD`, for example `/ide-review main topic`, or ask Pi to review that local range with `start_code_review`.

To review a pull or merge request, pass the forge, repository and number, or just paste its link:

```
/ide-review github://cilium/cilium/50745
/ide-review codeberg://owner/repo/12
/ide-review https://github.com/cilium/cilium/pull/50745
```

The extension does not talk to any forge itself.
It hands the request to the model, which uses the forge's own CLI (`gh`, `glab`, `tea` or `berg`, or the web API) to list the commits.
The model fetches the head into `refs/pi-ide/review/...` without checking anything out, uses the parent of the first commit as the base, and starts the ordinary review, so the usual confirmation still applies.
It only reads: it never comments, approves, pushes or changes remotes.
The current repository must share history with the forge repository, and the bash tool must be enabled.
A link to one commit inside the request tells you which review commit it is.
The base is excluded and must be an ancestor of the head.
Pi pins the commits and compares each one with its own parent, without fetching or publishing anything.

**This changes your current checkout, including other tabs and terminals using it.**
After one confirmation, the overview opens in a new tab without switching HEAD.
Selecting a hunk at a different revision switches to that commit in detached HEAD mode.
Use this as a read-only session: do not edit, run builds or change branches during review.
Modified tracked files, modified ordinary buffers, pending edit reviews or an unexpected HEAD can block a transition.
The review starts only from a fully clean checkout, untracked files included.
After that, untracked files do not block switching commits: Git refuses to overwrite them (and ignored files), so a switch that would touch one fails without changing anything.
Moving between hunks of the checked-out commit skips the worktree scan entirely, so large repositories stay responsive.
The review never force-switches, stashes or discards changes.

| In the review tree | Action |
| --- | --- |
| `j` / `k`, then `Enter` | Browse rows, then open a commit's overview, a file or a hunk. Enter on a commit row always opens that commit's overview, also from a hunk; overviews do not switch the checkout. |
| `]h` / `[h` | Next / previous hunk, including across commits |
| `]u` / `[u` | Next / previous unreviewed hunk in the current scope |
| `m` | Toggle reviewed for the active hunk. Visits alone do not mark it. |
| `L` / `1`–`3` | Cycle layouts / select inline, stacked or split |
| `N` | Toggle the navigator independently of the explanation |
| `E` | Hide or reopen the cached explanation peek |
| `Ctrl-u` / `Ctrl-d` | Scroll the hint from the navigator (`Alt-u` / `Alt-d` in the source; `Alt-e` toggles it there) |
| `Ctrl-o` | Expand or collapse the latest explanation card in Pi, like Pi's Ctrl+O (`Alt-o` in the source) |
| `O` | Show the overview or return to the selected hunk |
| `?` | Show the keys for this pane |
| `Ctrl-w l` / `Ctrl-w h` | Explore the real source buffer / return to the tree |
| `Q` | End and restore the original branch or detached commit |

Layouts cycle `inline → stacked → split → inline`.
`1` selects annotated source with a left sidebar tree, `2` selects parent-above/current-below comparison, and `3` selects parent-left/current-right comparison.
Stacked and split use docked commit/file/hunk selectors below the comparison.
Hide the inline sidebar with `N` for a source-only view; hint visibility remains independent in every layout.

The review tree, commit/file/hunk selectors, overview chooser and walkthrough stop list use full-row `CursorLine` selection with no cell cursor.
`j`/`k`, arrows and mouse placement select rows rather than text columns; headings and separators in the tree/overview are skipped.
Existing `h`/`l` drawer pane switching and Enter actions are preserved.
Normal cursor behavior and user cursor settings return in source, diffs, explanations and command input.

Navigation emphasizes commit subjects and filenames, with revision/range details in subdued metadata rather than hash-prefixed choices.
The inline tree is dense and hierarchical: numbered commits (`▸ 1` collapsed, `▾ 2` open), dim tree guides from the open commit to its files and hunks, and hunk states `○` new, `·` seen, `✓` reviewed and `●` current.
The checked-out commit is marked with `*` (for example `▾*2`).
Press `d` on any commit, file or hunk row (in the tree or a drawer) for a details popup about that commit beside it, with its hash and whether it is checked out: author with email, author date with relative age, committer when different, Git trailers as fields (Co-author, Signed-off, Reviewed, Acked, Tested, Reported, Suggested, Helped, Cc, and any other key such as `Fixes`), and the message without its trailer block.
Trailers are parsed by Git itself; prompts still receive the complete message.
On All changes it summarizes the range, commit count, authors, date span and every subject.
A second `d` focuses the popup to scroll or yank; moving the selector cursor, or `q`/`Esc`/`Ctrl-[` inside, dismisses it.
Details come from local Git and never change the review position.

**All changes** is a root entry above the commits, like a pull request's file view.
It coalesces the whole range: the checkout moves to the branch tip and paired layouts compare against the range base.
Each combined hunk carries dim provenance, the numbers of the commits that contributed, computed locally with `git blame` (reverse blame for deletions) and no model calls.
All changes has its own hunk numbering and reviewed marks, and `next`/`back` stay within it or within the per-commit itinerary.
Pi explains the whole branch once when All changes is first visited, and each combined hunk gets its own terse hint; both are cached separately from commit content.
Single-commit ranges, combined diffs over 512 KiB and changes that cancel out omit the view.
Long file paths preserve the basename, hunk line fields align, and Git counts keep fixed columns with zero totals muted.
Metadata and compact shortcut/footer rows are not selectable actions.
Consistent pane-local headers identify the review, source and parent revision without replacing your global tabline or statusline.
The active colorscheme supplies review surfaces, selection, metadata and Git colors; the compact hint keeps shared walkthrough chrome with a review-only contrasting text surface.

From a source window use `:PiReview next`, `:PiReview back`, `:PiReview jump 3`, `:PiReview mark`, `:PiReview overview` or `:PiReview end`.
In Pi, `/ide-review` starts a review and keeps `explain`, `prune` and `end`, with tab completion; navigation lives in Neovim (`:PiReview`).
`navigate_code_review` exposes navigation to Pi for explicit requests.
Use `:PiReview layout next` or a layout name to change presentation, `:PiReview nav` to toggle navigation and `:PiReview note` to toggle the explanation.
Source-buffer shortcuts use `<LocalLeader>rn` for navigation, `<LocalLeader>rl` for cycling, `<LocalLeader>r1` through `r3` for a preset and `<LocalLeader>re` for the explanation.
They are installed only when the mapping is free and are removed on leaving that source.

Changes are highlighted only for the active hunk.
The gutter distinguishes additions, replacements and deletion boundaries using theme highlights, including GitSigns groups when available without requiring Gitsigns.
Removed lines are virtual, and deleted files use a read-only parent patch.
Commit, file and hunk rows show Git insertion/deletion totals against that commit's immediate parent.
Icons and numeric columns stay fixed while labels truncate to fit, including Unicode paths.

With `reviewPrefetch` (the default), explanations and hints are usually ready before you arrive.
Otherwise, after a short pause on a commit overview or hunk, Pi generates larger prose about the complete commit: its goal or algorithm, how the files and hunks fit together, and supported concerns.
That explanation is cached once per commit; it is the expanded body of each hunk's card (Ctrl+O in Pi, `Ctrl-o`/`Alt-o` in Neovim) as you move between its hunks.
Each opened hunk receives a separately generated, terse hint explaining how its changed lines contribute to the surrounding algorithm or goal.
Hints use the commit explanation, pinned file context and selected patch, rather than repeating the commit summary or extracting its first paragraph.

Each request includes at most 64 KiB of serialized pinned context: commit messages, a compact series overview, patches and file excerpts where space permits, including unvisited hunks.
File evidence comes from immutable Git objects at the selected commit, or its parent for deleted files, never from mutable working-tree content.
Commit explanations consider at most eight files, with reads capped at 1 MiB per file and excerpts capped at 24 KiB before serialization; the selected hunk can request its own file context on demand.
Truncated and omitted evidence is identified explicitly.
There is no remote PR description, and unsupported motivation must not be presented as author intent.

The hunk-specific hint appears immediately before the first edited row, leaving preceding context above it, using the walkthrough note-pane renderer without a surrounding frame or a second navigation list.
Removed virtual rows count as edited rows; EOF-only deletions place the note after the final real context line.
Changed code below it stays uninterrupted; real source bytes, line numbers and cursor position do not change.
The hint body (`PiIdeReviewHintNormal`) uses the theme’s `NormalFloat` or `Pmenu` when it stands clearly apart from the code without mimicking cursor, selection or diff line colors, otherwise a neutral tint of the theme’s own background.
The header and footer rows share a stronger band (`PiIdeReviewHintChrome`) marking where the hint starts and ends, with `PiIdeReviewHintTitle`, `PiIdeReviewHintKey` and `PiIdeReviewHintMuted` taken from `Title`, `Special` and `Comment` and kept readable on it.
It preserves existing preview typography and all global/walkthrough groups.
Defaults refresh on colorscheme changes, while explicit user highlight overrides are preserved.
The entire hint pane starts at the code text column, after the native number/sign/fold/status gutter, leaving that gutter outside the annotation.
Its inset and wrapping follow gutter changes and window resizing without replacing your gutter configuration.
Its compact header shows the hunk position and source location, with shortcuts in a bottom strip.
Height follows the wrapped content, capped at ten total display rows including the header and footer; longer notes remain scrollable.
It reserves display rows instead of covering code.
Commit prose and hunk hints have separate requests and caches; an uncached hunk may briefly wait, while commit prose already in progress is reused across adjacent-hunk navigation.
`E` and `:PiReview note` hide or reopen it without another model request or a navigation change.
`q` in the peek hides only the explanation, and `Esc` returns focus to source.
The note remains cached across layout changes and navigator toggles, with matching space reserved at the parent-side edit boundary in paired diffs.
Source exploration and asynchronously arriving hints do not pull the viewport back.
While you scroll, the hint moves with its hunk; it hides while partly out of view and returns with the hunk, and its reserved rows stay in place so code never jumps.
In paired layouts the parent keeps matching rows, including when the view's top line is the hunk anchor.
`E` in review panes, `<LocalLeader>re` in the source or `:PiReview note` brings a scrolled-away hint back into view.
Explicit navigation, layout changes or cached-hint reopening may reveal a nearby hunk boundary without moving the real cursor.
Very small views can defer the hint; hiding the navigator can make more room.
Walkthrough peeks keep their existing below-stop placement.
Very small windows or an offscreen anchor can leave the answer in Pi instead.
The compact explanation peek remains available in all three layouts.
Navigators are docked and use themed separators rather than floating frames.
If a layout cannot be attached, the review falls back to inline with navigation hidden; use `N` or `:PiReview nav` to reopen it when there is room.

Generation uses quota.
Returning to a visited commit or explained hunk reuses its session cache.
Expand the latest card to read the full cached commit explanation.
In the overview, `R` (`:PiReview explain`, `/ide-review explain`) regenerates commit prose and invalidates that commit's dependent hints.
On an open hunk, it regenerates only that hunk's hint using the cached commit explanation.
Navigation still works without successful model responses.

End with `Q` before closing the editor.
Disconnect attempts a safe restore; if blocked, resolve the changes yourself and use `:PiReview end` again.
If the editor exits unexpectedly, the next start suggests `:PiReview recover`, which restores the original branch or commit with the same safety checks.
Reviewed marks persist across sessions for unchanged hunks; answers are not persisted.
Forge reviews fetch into one ref per request (`refs/pi-ide/review/FORGE/OWNER/REPO/N`); `/ide-review prune` lists and deletes them after confirmation, keeping the active review's ref.
Opening another file from the review source (`:edit`, `gd`, pickers) uses a separate exploration tab, so the review layout is never replaced.
Keys are configurable in the Neovim plugin's `setup()`.

Ranges have no commit limit, up to 4 MiB of UTF-8 text patches; above 30 commits the confirmation warns and the large-range prefetch window applies.
The range follows the head's first-parent history from the base: a merge commit is reviewed as its diff against its first parent, and the commits it brought in are listed in its overview and details popup, not stepped through.
A base off that first-parent line is refused.
Renamed files are one entry (`R old → new`) whose hunks are only their real changes; the parent pane reads the old path.
Binary files, submodules, symlinks, mode-only and empty-file changes, and unchanged renames, are listed but not reviewable; a range needs at least one text hunk.
Use a recent Git that supports `--no-lazy-fetch` and `switch --no-overwrite-ignore`.
There are no remote PR actions or background requests for unvisited hunks.

## Plugin-owned buffers

Neovim views use explicit `pi-ide://` identities rather than anonymous `[Scratch]` labels or fake source-file suffixes.
Examples include `pi-ide://review/<id>/commits`, `pi-ide://review/<id>/parent/<sha>/search.js`, `pi-ide://walkthrough/<id>/note` and `pi-ide://edit/<id>/proposed/<path>`.
These are virtual buffer identities, not filesystem paths.
Pane titles and role metadata distinguish overview, changes, parent, hint, original snapshot and proposed content.

Private buffers are unlisted and have swap/undo-file persistence disabled.
Review-only views are created lazily; used panes can remain hidden for layout reuse and are released with their session.
Notes and status views clean up when closed.
Parent/deleted snapshots remain non-file, non-modifiable views with appropriate syntax highlighting.
Edit proposals remain `acwrite` drafts: saving still signals acceptance, while Pi owns the subsequent disk write.

Real source buffers keep their actual paths and preexisting state.
Private buffers do not appear in ordinary-file APIs or leak their URIs into ambient source context, even if manually listed.
Notes and menus resolve to their real source, and proposal drafts retain their explicit logical source-path metadata.
Only explicitly owned resources are cleaned up; unrelated user buffers and buffers intentionally repurposed as ordinary files are not bulk-deleted.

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
