# Daybook

A personal planner: tasks, schedule and projects in one list, synced between your phone and computer, with reminders that arrive even when the app is closed.

- **One line to add a task:** `Call Moja #moja !! fri @10:00 ^1h ~Moja` gives an urgent task in the Moja project, Friday at 10:00, a reminder an hour before, and marks it as waiting on Moja.
- **Today, Week, Month, Projects, Waiting and Review views** of the same list. Repeating tasks move themselves forward.
- **Works offline.** Changes made with no signal wait on the device and sync when you're back online.
- **Live sync.** A change on one device shows on the others within a second.
- **Push reminders** on iPhone (from the Home Screen), Android and desktop browsers, plus a daily briefing.
- **Tap to add details:** the + button opens a sheet where you set date, time, project, priority, repeat and reminder by tapping; typing shortcuts still work.
- **Checklists inside tasks**, with progress shown on the task.
- **Notes:** journal (one entry per day), ideas and notes, with #tags, pinning, search and voice dictation (French or English). An idea becomes a project in one tap; lines starting with “- ” become tasks.
- **French or English:** one switch in Settings changes every screen, dates, reminders and the daily briefing. In French, quick-add understands *demain*, *dans 3 jours*, *la semaine prochaine*, *chaque lundi*, *vendredi*. In a note, the FR/EN button beside Dictate switches the dictation language.
- **Team:** start a team and invite people with a link (7 days, up to 20 joins). Channels, direct and group messages, files (10 MB) and 30-second voice notes, live on every device, with push notifications for direct messages and @mentions. Shared projects with their own channel, tasks assigned to people (they land in that person's Today and reminders), shared docs. Any message becomes a team task or a personal task in one tap; the AI catches you up on a conversation (summary, decisions, tasks with owners). Your own tasks and notes stay private.
- **Signing in as a team:** every teammate signs in at the same address with their own email and password, on as many devices as they like. Wrong passwords are counted per person, so one person's typos never lock out a whole office or mobile network. Forgot a password? The owner makes a one-time reset link (Settings → Team → Reset link, valid 24 hours); using it signs out that person's other devices. Everyone can change their password in Settings.
- **Roadmaps:** each project has dated milestones (what will be true, target date, notes, reached), tasks linked to a milestone and grouped under it with progress, and a meeting cadence (weekly sync, monthly review…: frequency, day, time, length, attendees, standing agenda) that lands in the calendar and reminders. Milestones show in the Calendar, and Projects → Roadmap shows every project on a 6-month timeline (a month-by-month list on phones). “Build the roadmap with AI” drafts milestones, cadence and tasks from your goal and deadline. On a shared project, the project's channel gets a post when a milestone is reached or the AI updates the roadmap, and sharing an existing project invites the whole team to its meetings.
- **Ask AI** (on Today and Calendar, typed or spoken): “plan my week”, “meeting with Ama Thursday 3pm”. It reads your agenda, avoids clashes, and proposes new tasks, meetings, moves and completions that you approve.
- **Journal, Ideas and Notes are separate spaces:** three columns on a computer, three tabs on a phone. The editor has three slots (Journal · Idea · Note), so all three can be open at once; switching keeps each draft and where your cursor was, and each saves itself.
- **Sharing documents:** any note can be shared with the team, sent into a conversation as a card the others open and edit, or shared outside Daybook (share sheet or a downloaded file). In a conversation the paperclip offers a file from the device or a Daybook doc.
- **AI (Claude), optional:** tidy dictated text, pull a summary and tasks out of a note, turn an idea into a project plan, ask questions across your notes, sort pasted notes into tasks, and an **AI project manager** on each project that checks progress and proposes next steps and meetings for the calendar. Nothing is added until you tick it.

## How it's built

| Part | What it is |
|---|---|
| `public/` | The app: one HTML page, a sync layer (`store.js`), a service worker for offline use and push (`sw.js`), icons and self-hosted fonts |
| `server.js` | Node server with two dependencies (`pg`, `web-push`): serves the app, accounts, sync API, live updates and the reminder sender |
| `reminders.js` | Which reminders are due, in each person's own time zone, in French or English |
| `ai.js` | The AI actions, calling the Claude API with `ANTHROPIC_API_KEY` |
| `team.js` | Teams, invites, channels, messages, files and voice notes (stored in Postgres), shared projects/tasks/docs |
| `render.yaml` | Render Blueprint: one web service and one Postgres database |

The server creates its own tables and push keys on first start. Nothing secret lives in this repository.

## Deploy on Render

Daybook runs as two Render pieces on one Postgres instance named **Daybook**:

| Piece | Plan | Job |
|---|---|---|
| `daybook` web service | Starter (about $7 a month) | The app, accounts, sync, team messages. Always on, so it never shows Render's wake-up screen. |
| `daybook-reminders` cron job | Pay per minute ($1/month minimum) | Every 5 minutes: sends due reminders and the daily briefing. |
| `Daybook` Postgres | Basic | Your data. Created separately in the dashboard; `render.yaml` links to it by name. |

1. Create the Postgres instance in Render and name it `Daybook` (Frankfurt).
2. **New → Blueprint**, pick this repository. Render reads `render.yaml` and creates the web service and the cron job.
3. Open the service URL. The first visit asks you to **create the owner account**. After that, nobody else can sign up (set `OPEN_SIGNUP=true` on the service only if you want more accounts).

### Turn on the AI

1. Create an API key at console.anthropic.com (Settings → API keys) and add some credit.
2. In Render, open the `daybook` web service → **Environment** → add `ANTHROPIC_API_KEY` with the key. Save; the service restarts.
3. Reopen Daybook. Settings → AI assistant says “On”, and the AI buttons appear.

Light personal use costs a few dollars a month. `AI_MODEL` (default `claude-sonnet-5-5`, for plans, the project manager and questions) and `AI_MODEL_FAST` (default `claude-haiku-5-5`, for tidying and task lists) can be changed there too. Each account can make at most 120 AI requests an hour. Without a key, the AI buttons stay hidden.

Pushes to `main` redeploy automatically. To keep Daybook inside a Postgres instance that already holds other databases, set `DATABASE_NAME=daybook` on both pieces: Daybook then creates and uses its own database there.

## Put it on your iPhone

1. Open the Daybook URL in **Safari** and sign in.
2. Tap **Share → Add to Home Screen**, then open Daybook from its new icon.
3. In Daybook, tap the settings button → **Turn on notifications** → Allow. Then **Send a test**.

iPhone only allows web notifications for apps opened from the Home Screen (iOS 16.4 or later).

On a computer, open the URL in Chrome, Edge or Safari, sign in, and turn on notifications the same way. Chrome and Edge also offer **Install** in the address bar.

## Move your data

Settings → **Download a backup** saves everything as a JSON file. **Import a backup** loads one (used to move from the Claude version).

## Run locally

```bash
npm install
createdb daybook
DATABASE_URL=postgres://localhost/daybook npm start   # http://localhost:3000
```

## Tests

| Suite | Command | What it checks |
|---|---|---|
| Reminder timing | `npm test` | 14 checks: time zones, daylight saving, snooze, no duplicates, daily briefing, French |
| Server | `TEST_DATABASE_URL=postgres://... node tests/server.test.js` | 25 checks: first-account-only sign-up, password lockout, cross-site protection, sync, isolation between accounts, live updates, encrypted push delivery, dead-device cleanup, static file safety, AI actions against a fake Claude API, team invites, private messages, file safety, voice-note limits, shared items, removing a member, per-person lockout, owner reset links, password change |
| App | `python3 -m http.server 8765 -d public` then `python3 tests/ui.py` | 81 checks on the page itself (capture, planning, repeats, follow-ups, reminders, notes and dictation, AI with a fake service, French, phone layout, accessibility) |
| End to end | start the server, then `python3 tests/e2e.py http://127.0.0.1:3000` | 27 checks with a laptop and phone-sized browsers: sign-up, live sync both ways, offline queue, offline start, backup import, notes sync, notification setup, team start and join by link, live channel and direct messages, voice note phone → laptop, shared file, message → assigned task, shared project channel, phone chat layout, sign-out |

## Security

- Passwords hashed with scrypt; sessions are random tokens stored hashed, in an HttpOnly, SameSite cookie.
- Only the first account can be created unless `OPEN_SIGNUP=true`.
- 10 failed sign-ins from one address lock that address for 15 minutes.
- Every write needs a custom header, which other sites can't send; strict Content-Security-Policy; no framing.
- Each account reads and writes only its own rows.
- Team members only reach their team's channels; direct and group messages only their members. Files are served with `Content-Disposition: attachment` unless they are images, audio, video or PDF, and always with a sandboxing Content-Security-Policy. Removing someone cuts their access at once.
- The AI key lives only in Render's environment, never in the code or the browser. “Ask your notes” sends only your own notes.

## Several teams (v13)

- Only the first account on this Daybook (the owner) can create teams, from the switcher at the top of the Team tab ("New team…").
- Each team has its own members, invitations, channels, shared projects, docs and roadmaps. People see only the teams they belong to.
- One account can belong to several teams. The switcher shows unread messages in the other teams.
- Today and the calendar gather the tasks and meetings assigned to you in every team.
- Each team's owner invites and removes its people (Settings → Team, for the team that is open).
- When sharing a project, choose which team it goes to.
- API: `/api/teams` lists your teams; team routes take `/api/t/<team id>/…` (the old `/api/team/…` and `/api/chat/…` paths use your first team).

## Comments on tasks and milestones (v15)

- Every task and milestone has a Comments section (in the task editor and the milestone window) for status updates, questions and roadblocks.
- Tick **Roadblock** to flag a blocker: the task or milestone shows **Blocked** until someone taps **Mark resolved**. Task rows show the number of comments.
- On team items, the assignee, the creator, meeting attendees and anyone @mentioned get a phone notification; tapping it opens the task or milestone. Comments update live on every device.
- Comments on personal items are private notes. Only the author can delete a comment.
- API: `GET /api/comments?target=task:<id>|mile:<project>:<milestone>&team=<id>`, `POST /api/comments`, `POST /api/comments/delete`, `GET /api/comments/counts`.

