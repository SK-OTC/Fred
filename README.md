# Fred's Skills: scheduling, recording, transcripts and summaries

One Discord bot in two halves that share one bot application:

| Part | Where | What it does |
| --- | --- | --- |
| **Worker** (`src/`, `migrations/`, `wrangler.toml`) | Cloudflare Workers + D1 | Slash commands (meetings, reminders, Google Calendar, recording setups), the scheduler (cron every minute), the recorder's API, and the private web page for each meeting |
| **Recorder** (`recorder/`, `pipeline/`, `.github/workflows/record.yml`) | GitHub Actions | Joins the voice channel, records one track per speaker, transcribes, writes the summary and posts it |

The meeting commands (scheduling, reminders, repeats, presets, guest teams) are described in
[docs/meeting-time-bot.md](docs/meeting-time-bot.md).

## Commands

| Command | What it does |
| --- | --- |
| `/new-meeting`, `/update-meeting`, `/cancel-meeting`, `/upcoming-meetings` | Schedule, change, cancel and list meetings |
| `/add-update-preset`, `/meeting-presets`, `/delete-preset` | Saved meeting settings |
| `/add-team`, `/remove-team-member`, `/show-teams` | Guest teams (email addresses invited through Google Calendar) |
| `/calendar` | Connect or disconnect your Google Calendar |
| `/start-recording [channel]` | Record the voice channel you are in (or the one you pick). The bot joins within about a minute |
| `/stop-recording [channel] [force]` | The bot leaves within about 15 s, then transcribes and posts. Only the starter or someone with Manage Server can stop it; `force:True` clears a stuck recording |
| `/recording setup`, `/recording list`, `/recording delete` | Recording setups: where transcripts and summaries go (Manage Server only) |
| `/set-timezone` | Your time zone for times you type |
| `/help` | What each command does |

## Recording

**Which channels.** There is no allowlist in the bot. It records any voice channel where it has **View Channel** and
**Connect**; deny those where it must not record. One recording per server at a time; while recording the bot renames
itself `[REC] ...` and posts a notice in the voice channel.

**Scheduled meetings record themselves** when their `location` is a Discord voice channel link
(`https://discord.com/channels/<server id>/<voice channel id>`). The `location` option suggests the server's voice channels
as you type, showing only channels the person typing can see. Two minutes before the start the Worker starts the recorder,
so it is in the call when the meeting begins. At the start time the outcome is shown under the "starting now" message
(`🔴 Recording: …` or `⚠️ Not recorded: …`). Each meeting occurrence is recorded at most once. Any other location never records.

**When it stops:** everyone left (after 3 min), 20 min of silence, the time limit (180 min by default), or `/stop-recording`.
It waits up to 15 min for the first person.

**Where results go** is set by a recording setup (`/recording setup name:...`):

* **Default** (used by `/start-recording` and by meetings that pick no setup): nothing is posted in a channel. The transcript
  file, the summary and its link are sent in a private message to the person who started the recording (for a scheduled
  meeting, its creator).
* **A named setup**: the transcript file goes to its `private_channel` (blank = the channel where the recording was started),
  the summary message to its `summary_channel` (blank = the same channel as the transcript). Up to 25 setups per server.
* Server-wide settings live on the Default setup: `post` (off = every recording is delivered privately), `glossary`,
  `language` and `timezone`, for example `/recording setup name:Default glossary:LiteCut, CapCut=Cap Cut language:en`.
* Audio is never posted or sent; it is deleted with the GitHub runner. Every transcript is saved in the database.

**Privacy of the public job log.** The recorder fetches its settings from the Worker with a shared secret, so channel IDs and
the glossary never appear in the GitHub run page. Logs print counts and anonymous labels (`speaker-1`) only. Never add
logging of names, audio, links or tokens.

## Transcription

The main transcriber is **NVIDIA Parakeet TDT 0.6B v2**, run on the runner's CPU (int8 ONNX, through `onnx-asr`), so the
audio stays on the runner. **Groq Whisper** is the fallback.

* ffmpeg and Parakeet install in the background (`scripts/ffmpeg-setup.sh`, `scripts/parakeet-setup.sh`) while the bot
  records, so joining is not delayed. The model (about 660 MB, revision pinned in `pipeline/parakeet-model.json`) is cached
  with `actions/cache`.
* Silence is cut out, speech is batched, and one Python worker (`pipeline/parakeet_worker.py`) loads the model once and
  transcribes batch by batch.
* If the projected time exceeds `PARAKEET_BUDGET_MIN` (120 min), or a batch fails twice, the rest goes to Groq. If Parakeet
  cannot start, Groq does it all. The transcript header says which engine did what.
* **Glossary** (up to 500 characters, comma-separated, known mishearings after `=` separated by `|`): listed mishearings are
  always replaced; other near misses of a one-word term of 5+ letters are fixed by edit distance, but never an ordinary English word
  (`pipeline/english-words.txt`). The summary and Q&A prompts also get the spellings.

## Summaries

The recorder writes the notes with Cloudflare Workers AI (REST API), trying in order (`SUMMARY_MODEL_ORDER`):

| Name | Model | How |
| --- | --- | --- |
| `cloudflare-gemma` | Gemma 4 26B-A4B | whole meeting, two drafts, then merged |
| `cloudflare-gpt-oss` | gpt-oss-120b | whole meeting, one request |
| `groq-gpt-oss` | gpt-oss-120b on Groq | in parts if long |
| `cloudflare-llama` | Llama 3.3 70B | only if named |

The notes are a title line naming the subject, 2 to 5 topic sections, then one **Next steps** list (`Owner: task, detail,
due date`). Code then fixes weekday/date mismatches, drops "attend the meeting" steps, merges duplicate steps, and marks a
step `(unverified)` when nothing near its timestamp in the transcript matches it. Rules are in `pipeline/prompts.mjs` and
pinned by `test/prompts.test.js`.

**Neuron budget.** Cloudflare's free allowance is 10,000 Neurons a day for the whole account, shared by summaries, answers
and embeddings (reset 00:00 UTC). The Worker keeps a daily meter. At `SUMMARY_SOFT_CAP` (9,500) summaries skip Cloudflare
and go to Groq; at `QA_SOFT_CAP` (7,000) questions pause until midnight UTC.

## The meeting page

Each saved transcript gets a private page, `https://<worker>/t/<token>`, posted in one short message with the meeting's
title, date and the link.

* **Summary and questions.** The page shows the summary and a box to ask about the meeting. Answers come from Gemma 4 on
  Workers AI (Groq as the fallback; `QA_MODEL_ORDER`), using only that meeting's transcript (keyword plus Vectorize meaning
  search, merged), with a timestamp for every claim. Limits: 20 questions an hour and 100 a day per link. Questions and
  answers are not stored or logged.
* **Editing: `/t/<token>/admin`.** Edit the summary in place (autosaves; a save from an older version is refused). **Edit
  with AI** proposes a change that is applied only when you press Accept. The generated summary is kept and can be restored;
  the transcript cannot be edited.
* **Anyone with the link can read and edit**, so treat links like passwords. Links hold 256 random bits, only their hash
  is stored, they expire after `SHARE_LINK_DAYS` (30) and cannot be revoked earlier. Pages are not indexed or cached, run
  one hash-pinned script under a strict CSP, and escape everything.
* `/` is a status page (which features are set up, never values). `/privacy` is the privacy policy (`src/privacy-page.js`);
  its contact address is the secret `PRIVACY_CONTACT_EMAIL`.

## Google Calendar

Each organiser connects their own Google account with `/calendar` > **Connect**. New, changed and cancelled meetings then
create, move and delete the Google event (with a Meet link unless `calendar` says otherwise), and guest teams get Google's
invites. Scopes: `openid`, `email`, `calendar.events.owned`. Refresh tokens are stored encrypted (AES-256-GCM); a sign-in only
works in the server it was made in. A weekly cron (`0 6 * * 1`) refreshes each token; if Google rejects one, the organiser gets
a DM with a new sign-in link and the channel gets an "Add to Google Calendar" link. **Disconnect Google** revokes the token
at Google and deletes it.

The older Apps Script bridge (`Code.gs`, `BRIDGE_SECRET`, `/calendar url:...`) still works for those who use it.

## Setup

**Secrets.** Worker: `npx wrangler secret put NAME`. GitHub: Settings > Secrets and variables > Actions.

| Name | Where | Needed for |
| --- | --- | --- |
| `DISCORD_PUBLIC_KEY`, `DISCORD_BOT_TOKEN` | Worker | Commands and messages |
| `DISCORD_TOKEN` | GitHub | The recorder (same bot's token) |
| `WORKER_SHARED_SECRET` | Worker and GitHub | Recorder ↔ Worker API (one long random string, same in both) |
| `WORKER_URL` | GitHub | The Worker's address |
| `GITHUB_DISPATCH_TOKEN` | Worker | Starting recordings (fine-grained token, this repo only, Actions: Read and write). `GITHUB_REPO`/`GITHUB_REF` are in `wrangler.toml` |
| `GROQ_API_KEY` | GitHub (and optionally Worker) | Whisper fallback and Groq summaries; on the Worker, the Q&A fallback |
| `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` | GitHub | Summaries on Workers AI (token with Workers AI permission only) |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `TOKEN_ENC_KEY`, `GOOGLE_REDIRECT_URI` | Worker | Google sign-in. `TOKEN_ENC_KEY` is 32 random bytes in base64; changing it later forces everyone to reconnect. Redirect URI: `https://<worker>/oauth/google/callback` |
| `BRIDGE_SECRET` | Worker | Apps Script bridge only |
| `PRIVACY_CONTACT_EMAIL` | Worker | Contact address on `/privacy` |

Optional GitHub repository **variables** (public, so names and numbers only): `ENGINE_ORDER` (default `parakeet,groq`),
`PARAKEET_BUDGET_MIN` (120), `SUMMARY_MODEL_ORDER`. Worker settings (`SHARE_LINK_DAYS`, `PUBLIC_URL`, the soft caps,
`QA_MODEL_ORDER`, per-link question limits) are in `wrangler.toml`. For local `wrangler dev`, copy `.dev.vars.example` to
`.dev.vars` (never commit it).

**Keep the two Cloudflare tokens apart.** The Workers AI-only `CLOUDFLARE_API_TOKEN` belongs in GitHub only. If it is in a
local `.env`, Wrangler uses it instead of your login and D1 commands fail with *Authentication error [code: 10000]*.

**Google Cloud Console** (for Google sign-in): enable the Google Calendar API; create an OAuth client of type Web
application with the redirect URI above; consent screen External, In production, with the three scopes and
`https://<worker>/privacy` as the privacy policy.

**Vectorize index** (meaning search for questions; the Worker works without it):
`npx wrangler vectorize create vc-bot-chunks --dimensions=768 --metric=cosine`.

**Adding the bot to a server:** invite it, give it View Channel and Connect on the voice channels it may record, and
View Channel, Send Messages, Attach Files and Read Message History where it posts, plus Change Nickname. Register commands
globally (no `DISCORD_GUILD_ID`) so they show in every server.

## Development

```sh
npm test                        # offline tests: Worker, recorder, pipeline, scripts (no network, no keys)
npm run smoke                   # the Worker on the real runtime with a local database and a mock Discord
npm run dev                     # wrangler dev
npm run db:migrate:local        # apply migrations to a local database
npm run db:migrate:remote       # apply new migrations to the real database
npm run deploy                  # publish the Worker
npm run register                # register the 16 slash commands (re-run after any command text changes)
npm run transcribe -- <folder>  # transcribe a folder of speaker-N-001.ogg files (--dry-run, --summary, --out <file>)
npm run record-meeting          # what the GitHub job runs
```

`.github/workflows/test.yml` runs `npm test` and the Python worker tests (`pipeline/test_parakeet_worker.py`) on every push
to `main` and every pull request. Tests that need ffmpeg are skipped when it is not installed.

`npm run transcribe` needs ffmpeg. With `ENGINE_ORDER=parakeet` it also needs Python with `onnx-asr[cpu,hub]==0.12.0`
(`PARAKEET_PYTHON` points at it; the model downloads to `PARAKEET_MODEL_DIR`, default `~/.cache/vc-bot/parakeet-v2-int8`).
With `ENGINE_ORDER=groq`, or `--summary`, it needs `GROQ_API_KEY`.

## Licence notice

This project uses **NVIDIA Parakeet TDT 0.6B v2** (`nvidia/parakeet-tdt-0.6b-v2`), (c) NVIDIA, licensed under
**CC-BY-4.0** (<https://creativecommons.org/licenses/by/4.0/>; model card: <https://huggingface.co/nvidia/parakeet-tdt-0.6b-v2>).
The weights were converted: they are loaded as an int8-quantised ONNX export published by `istupakov` at
<https://huggingface.co/istupakov/parakeet-tdt-0.6b-v2-onnx> (revision pinned in `pipeline/parakeet-model.json`) and run with
`onnx-asr`. The conversion may change output slightly compared with NVIDIA's original. Changes are not endorsed by NVIDIA.

The rest of the code is MIT licensed (see `LICENSE`).
