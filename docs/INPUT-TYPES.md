# Input types (Design, ROADMAP Phase 2)

**Status: Q1 answered (owner 2026-11-22): input types = press to record, speech to text, saved as text (V1, §3). Pictures deferred (§7).** The owner marked input types HIGH and said on
2026-11-22 to start it now, before R10 (D-142). INBOX `fe9a6102`, `b41e07d2`. Terms per [VOCABULARY.md](VOCABULARY.md).

## 1. What the planner takes today (code, 2026-11-22)

| Input | Limit and shape | Source |
|---|---|---|
| Note (Entry) | Plain text, **multi-line, up to 20,000 characters**, up to 20 tags, optional `occurredAt` | `src/domain/entry.ts:19`, capture box in `src/views/HomeView.vue` |
| Task | Before T1: one line, up to 200 characters. **Since T1 (§3): the owner's text is multi-line, up to 1,000**; the model's stays one line of 200. `due`, `followUpOn` | `TASK_TEXT_MAX_CHARS`, `MODEL_TASK_TEXT_MAX_CHARS` in `src/domain/tasks.ts`; `RULES.task` in `records.ts` |
| Answer to a Journal question | Up to 2,000 characters | `src/domain/harness.ts:10` |
| Free note to the Journal | A note, as above | `src/harness/FreeNote.vue` |
| Voice | No own recording. The phone keyboard's dictation types into any box; `submit.ts` keeps text dictated during a save | `src/capture/submit.ts:18` |
| Pictures, files | None | grep, no attachment code |
| Links | Plain text inside a note; not clickable, no preview | grep |
| Note kinds | One kind of note. Widgets have kinds; notes don't | `records.ts:236` |
| One synced record | At most 64 KB of JSON | `records.ts:48` |

**Correction.** INBOX `fe9a6102` (written earlier today) said "a note can only be short text". That's wrong: notes take
20,000 characters. The 200-character, one-line cap applies to Tasks. So the brief the owner couldn't paste on 11-10 was
pasted as a Task.

## 2. Two readings of "input types"

- **A. Formats:** new kinds of content in what already exists: longer Task text, pictures in a note, clickable links,
  maybe voice memos.
- **B. Note kinds:** typed notes, as in the work journal, where each type (for example a daily log, a meeting, a 1:1)
  has its own template, fields and handling in the Journal. The proposed "Window" item (`cb86a0d7`) is a typed item of
  this sort.

The two don't exclude each other, but they're different projects. Which one the owner means is his to say (§6).

## 3. Reading A, per format

### T1. Longer Task text (`b41e07d2`), size S–M

- **Change:** text the owner writes on a Task goes from one line of 200 to **multi-line, up to 1,000** characters. Text the
  model writes (`taskProposal.text`, `parts`, `basis`) stays one line of 200, so prompts stay tight and a model can't
  write long text into owner fields.
- **Readers to cover** (R5: every member of the class): the validator (`records.ts:250`, shared by the Worker through
  `api/src/records.ts`), `tasks.ts` add and edit, the DailyCard edit field (`<input>` → growing `<textarea>`), the
  harness prompt (`harness2.ts:164` fences the text, so prompt bytes grow), the Summary lens, Send as issue (an issue
  title is ≤ 200, so a long Task becomes title = first line, body = the rest), the export, and the desktop readers
  (`commitments.py`, notes-intake).
- **Older builds:** an older device drops a pulled row its validator refuses, and doesn't pull it again. A 300-character
  Task would vanish there. Fix: the Worker deploys first, the app bumps `REPULL` 2 → 3 (`src/sync/engine.ts:20`), so each
  device fetches the rows again once it updates. The G2 mechanism, reused.
- **Built (2026-12-22), as designed, plus what the design did not name:**
  - **`basis` is a copy of the Task's text, not model text**, and holds 200 characters. It now stores the Task's *gist* (one
    line, first 200 characters). With the whole text, one proposal about a long Task would have refused the whole run.
  - **Edit summary reads one line as one Task**, so a Task of several lines shows there as its first line. Changing that line
    keeps the others.
  - **An older build flattens a short multi-line Task** and would send it back flat with its next Done. The Worker keeps the
    stored lines when the author, the edit time and the words are unchanged (`restoreLines`). Expiry: no device on a build
    before `REPULL` 3.
  - **Lists name a long Task by its first line and "…"** (strip, Summary, undo, plan). On Today it is cut to three lines until
    its row is tapped.
  - **Keys:** the add box adds on Enter, and Shift+Enter breaks the line. The edit box breaks the line on Enter, and saves on
    leaving it or on Ctrl/Cmd+Enter: a phone keyboard has no Shift+Enter.
  - **Send as issue does not exist for a Task.** The issue sheet has its own title and body fields, so there was no reader to change.
  - **Desktop readers, checked, not changed:** `commitments.py` puts the text on one line and cuts it at 170 characters; it
    also reads dates out of notes, never out of a Task's text. Notes-intake writes a one-line paraphrase.
- **Known limits:**
  - **A device still on an older build** can put back what it holds. It never received a Task over 200 characters, so its Done
    on that Task sends the previous short text (the long one stays in `record_revisions`). Rewording a multi-line Task there
    flattens it, with no revision. So open the app on every device after the deploy, before writing long Tasks.
  - **Two Tasks with the same first line** look the same in Edit summary, so removing one may carry the other to tomorrow.
  - Confirming a *revise* or a *merge* replaces the owner's long text with the model's 200 characters; the strip says so.
  - The run's prompt grows by up to 60 KB of plain Latin text (60 Tasks), against the 150 KB cap.
- **Owner validates:** paste a multi-line brief as a Task on the phone; it shows whole on the PC; the Morning run reads
  it.

### P. Pictures in a note, size L

- **Storage:** binaries don't fit a 64 KB record or a D1 row. **Cloudflare R2** (free tier 10 GB; enabling R2 is an
  account setting, so the owner does it). Key `user/<id>/<attachmentId>`, served only through the Worker with the
  session check, never a public bucket.
- **Device:** pictures shrunk on the phone before upload (longest side ~1600 px, WebP, ~200–400 KB); kept in IndexedDB
  until uploaded, so capture works offline; uploaded apart from the record sync.
- **Data:** an Entry gets `attachments: [{ id, mime, bytes, width, height }]` (added field, older builds keep working).
  That is a Dexie version bump, so the rule "never roll Pages back past a Dexie version bump" applies, and it needs a D1
  migration.
- **Model:** pictures are **not** sent to the model by default (cost, and a second kind of data leaving). A later
  per-lens opt-in.
- **Export:** the local pull lists attachments; binaries come by a separate read.
- **Notice:** R10 must say where pictures are stored.
- **Owner validates:** shoot a picture into a note on the phone, see it on the PC, delete the note and the picture is
  gone from R2.

### L. Clickable links, size S

URLs in a note render as links (no fetching). Previews are left out: a Worker that fetches arbitrary URLs is an SSRF
surface.

### V1. Press to speak, saved as text (owner's choice 2026-11-22), size S

- **What:** a **Speak** key under the recorder. A tap starts listening, the words appear in the recorder's window as they
  are heard, and listening ends by itself after a pause (or on a second tap). The text then sits in the window like
  typed text; the record key saves it as a note. One utterance per tap; the next tap appends.
- **How:** the browser's own speech service (Web Speech API, `webkitSpeechRecognition`). No key, no Worker change, no
  audio stored by the planner. **On Chrome the audio goes to Google's speech service**, so the R10 notice says so.
  Where the browser has none (Firefox), the key doesn't show.
- **Guards:** while listening the window is read-only (typed and spoken text would race) and the record key stops
  listening instead of saving, so a note is never saved half-heard. A blocked microphone or a lost connection shows a
  one-line message.
- **Code:** `src/capture/dictation.ts` (logic, tested with a fake recognizer), `src/views/HomeView.vue` (the key).
- **Owner validates (Android, installed app):** tap Speak, say a sentence; it appears in the window; tap the record
  key; the note syncs.
- **Later, if the browser's quality falls short:** record audio and transcribe it with a model on the user's own key
  (OpenAI-compatible `/audio/transcriptions`; Anthropic has no speech to text). Not built.

## 4. Reading B, in brief

A `noteKind` per Entry (null = plain), each kind a small template (headings to fill in) and an optional effect on the
Journal (a meeting note asks for actions, a daily log feeds Summary). Window (`cb86a0d7`) would be one kind with an end
date and an end rule. Size M per kind after an L foundation. It needs its own design doc, starting from which kinds the
owner writes in practice.

## 5. Order (reading A)

V1 now (owner). T1 (longer Task text, `b41e07d2`) built 2026-12-22, not merged or deployed yet. P is deferred (§7). L when wanted.

## 6. Answered

**Q1 (owner 2026-11-22):** input types = press to record voice, speech to text, saved as text. Built as V1.

## 7. Pictures: deferred until two questions are answered (owner 2026-11-22)

1. **What a picture is for:** keep the image itself in the note, or have the AI describe it and keep only the text
   (the picture then needn't be stored at all).
2. **Where pictures live:** the user's Google Photos (the planner stores a link; needs a Google Photos permission and
   Google's API limits) or the planner's own storage (Cloudflare R2, §3 P).

Re-entry: the owner answers both. §3 P is the own-storage option, kept as the starting point.
