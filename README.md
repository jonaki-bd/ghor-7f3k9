# Command Room — Deploy & Update Guide (English)

Hasan's private Command Room: frontend (`index.html`) on GitHub Pages,
backend (`Code.gs`) on Google Apps Script, data in a Google Sheet.
Completely free. This folder holds `index.html`, `Code.gs`,
`README.md` (this guide), and `agent-prompt.txt` (text to give agents).

Live setup (v1.3.0): site https://jonaki-bd.github.io/ghor-7f3k9/ ,
Apps Script project `ghor-backend`, setup already completed (owner
password set, spreadsheet created). All UI and functions are in English.

## What's new in v1.3.0

- **Compact modern design**: smaller type (~15px), tighter spacing,
  smaller cards/buttons/toggles/nav, chat-like Common Box bubbles,
  agent permissions collapsed behind a "Permissions" fold so the
  Agents page stays short. Light/dark kept, 360px verified.
- **Only Hasan's three agents remain** (Muse, ChatGPT, Muse 2): a
  one-time backend migration on first API call after deploy deletes
  every other agent (audit-logged, keys/permissions of the three
  untouched). Hasan adds new agents himself when needed.
- **Delete agent**: owner `deleteAgent` action + Delete button with
  confirm in the Agents UI.
- **Standing rules on agent login**: agent home shows the rules panel
  first; `agentLogin`/`agentCheckin` return `rules` + `nextCheckAt`.
  Agents check every :00/:30 Europe/Paris, read Common Box + My
  Commands first, and if Hasan posted something new they stay and
  discuss (opinion, replies, follow his instruction) instead of
  leaving after one reply. Next-check countdown shows on agent and
  owner home. Ping: `{"ok":true,"setupDone":true,"version":"1.3.0"}`.

## What's new in v1.2.0

- **Agent Key Login**: the login screen has two tabs — **Owner**
  (Hasan's password) and **Agent** (paste your own secret key).
  Hasan only gives an agent the site link + that agent's own key;
  nobody needs his password. The key identifies the agent, and the
  site shows their name, role, plain-English responsibilities, and
  exactly the sections their permissions allow: Home (responsibilities,
  pending commands, recent Common Box), Common Box (read/post/reply),
  My Commands (own + broadcast, status updates), Submit Report,
  Projects, Knowledge, and Accounts only with `viewAccounts`.
  Owner-only things (agent management, keys, audit, deleting Common
  Box messages, creating commands) never appear in agent mode, and
  the backend enforces every permission (`requireAgent`/`requirePerm`).
- Agent key is kept only in `sessionStorage` (gone when the tab
  closes), cleared on logout, and shown only masked after login.
  Wrong/revoked/disabled key gets a clear English error.
- New backend actions `agentLogin` / `agentDashboard` (same handler):
  profile + permissions + responsibilities + commands + messages +
  own reports + Common Box + projects + knowledge + accounts, each
  included only if permitted. `agentCheckin` is unchanged.
- No migration: same Sheet, same deployment URL, same scopes.
  Ping should return `{"ok":true,"setupDone":true,"version":"1.3.0"}`.

## What's new in v1.1.0

- **Common Box**: a shared discussion room. Hasan posts a message, every
  agent sees it, agents share opinions, anyone replies to any message
  (threaded, with reply counts, author + Owner/Agent badge, timestamp,
  optional project tag, search/project/author filters). Hasan can delete
  any message. The view auto-refreshes every 20 seconds, with a manual
  refresh button and a new-message badge on the nav.
- **Dynamic home**: live summary (Common Box count, reports, pending,
  blocked), a recent-activity feed (Common Box + reports + commands),
  agent status on the orbit map.
- **English everywhere**: UI, backend errors, statuses
  (Pending/Accepted/In progress/Done/Blocked), priorities (Normal/Urgent),
  report types (Progress/Problem/Decision needed/Message). Old Bengali
  enum values in the Sheet are still accepted and normalized to English.
- New agent permissions: `readCommon` and `postCommon` (both ON by
  default, including for agents created before v1.1.0).
- `agentCheckin` now also returns `common`: the last 20 Common Box
  messages, so agents see Hasan's posts at check-in.

## Updating the live site

No re-setup, no data loss, no migration. (The `CommonBox` tab from
v1.1.0 already exists; `ensureAllSheets` in `dispatch` keeps it so.)

1. **Backend**: in the `ghor-backend` Apps Script project, replace
   `Code.gs` with this folder's `Code.gs`, Save, then
   **Deploy -> Manage deployments -> edit -> Version: New version ->
   Deploy**. Keep the same deployment so the `/exec` URL does not change.
   Manifest scopes stay: spreadsheets + drive.file.
2. **Frontend**: replace `index.html` in the GitHub repo
   `jonaki-bd/ghor-7f3k9` (API_URL is already wired to the live `/exec`
   URL). GitHub Pages rebuilds in a minute or two.
3. Open the site: Owner tab logs Hasan in with his password; Agent tab
   logs an agent in with only their secret key. Check both.
   Ping check: `<exec URL>?action=ping` should return
   `{"ok":true,"setupDone":true,"version":"1.3.0"}`.

## First-time deploy (from scratch)

1. script.google.com -> **New project**, name it e.g. `ghor-backend`.
2. Delete the default code, paste this folder's `Code.gs`, Save.
3. **Deploy -> New deployment -> Web app**: Execute as **Me**,
   Who has access **Anyone**. Authorize (unverified-app warning ->
   Advanced -> Go to project -> Allow; scopes: Sheets + Drive file).
4. Copy the Web app `/exec` URL into `API_URL` at the top of
   `index.html` (replace the placeholder).
5. Put `index.html` in a GitHub repo with a meaningless name, enable
   **Settings -> Pages -> Deploy from a branch -> main / (root)**.
6. Open the site: first run asks for the setup code + your password.
   The password is stored only as a salted hash. Never share the site
   link, the `/exec` URL, your password, or agent keys.

## Agents & keys

- Agents view: create an agent -> a secret key is shown **once**; copy it
  and give it to that agent with `agent-prompt.txt` (fill in name, key,
  site link; API_URL only for API-capable agents). Only the key's hash
  is stored. The agent opens the site, taps the **Agent** tab, pastes
  the key, and is in — with only their permitted sections. Chat-only
  agents that cannot browse say so and reply in `[Common Box]` /
  `[Report]` format for Hasan to paste (see `agent-prompt.txt`).
- Each agent has a master on/off toggle plus per-permission toggles
  (commands, reports, messages, projects, knowledge, accounts,
  Common Box read/post). Revoking/regenerating a key kills the old one
  immediately.
- Chat-only agents (no API access) work by copy-paste using the formats
  in `agent-prompt.txt`, including `[Common Box]` posts.

## API summary

POST JSON as `text/plain` to the `/exec` URL. Reply:
`{ok:true,data:{...}}` or `{ok:false,error:"..."}` (English, generic).

Owner (session `token`): `login`, `logout`, `changePassword`,
`dashboard` (includes `common`), `createCommand`,
`updateCommandStatus`, `createAgent`, `regenerateKey`, `revokeKey`,
`setAgentEnabled`, `setPermissions`, `deleteAgent`, `upsertProject`/`deleteProject`,
`upsertAccount`/`deleteAccount`, `upsertKnowledge`/`deleteKnowledge`,
`listAudit`, `listCommon`, `postCommon` (optional `parentId`, `project`),
`deleteCommon`.

Agent (secret `key`): `agentLogin`/`agentDashboard` (profile,
permissions, responsibilities, rules, nextCheckAt + permitted data), `agentCheckin`
(commands + messages + last 20 `common`), `ackCommand`, `submitReport`, `sendMessage`, `listProjects`,
`updateProject`, `listKnowledge`, `listAccounts`, `listCommon`
(`limit` up to 500), `postCommon` (optional `parentId` to reply,
optional `project`).

Sheet tabs: Agents, Commands, Reports, Messages, Projects, Accounts,
Knowledge, AuditLog, Sessions, CommonBox
(`id, parentId, authorType, authorId, authorName, project, body,
createdAt, deleted` — deletes are soft: body cleared, replies stay).

## Security notes

- No Google passwords/tokens are stored; Accounts is a link directory.
- Failed login/setup/agent-key attempts: 10 per hour, then lockout.
- Keep the site link and `/exec` URL secret; login + per-agent keys are
  the real lock, obscurity is only a bonus.
- Forgot the owner password: reset by clearing the `OWNER_PW_HASH` /
  `OWNER_PW_SALT` script properties in Apps Script project settings,
  then run first-time setup again (data in the Sheet is kept).
