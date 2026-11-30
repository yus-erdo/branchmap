# branchmap

Explore a topic as a mind map. Ask a question and a short, Wikipedia-style answer box appears with a
TL;DR on top. Follow-up questions float around it. Click one, or type your own, to branch off. The
map grows outward from your first question, and every branch remembers the path that led to it.

![Demo: asking "How do black holes form?", branching from a follow-up question, then asking a web-search question](docs/demo.gif)

<sub>44-second demo (waiting is sped up). [Full-quality MP4](docs/demo.mp4)</sub>

It runs on your own machine and uses your existing AI subscription — no API key required:

- **Claude subscription** (default): through the [Claude Agent SDK](https://docs.claude.com/en/docs/agent-sdk/overview) (the logged-in `claude` CLI).
- **Gemini subscription (Google AI Pro / Ultra / personal Google account)**: through the [Antigravity CLI](https://antigravity.google) (`PROVIDER=antigravity`, using the logged-in `agy` CLI).
- **Gemini Code Assist (Standard / Enterprise) or Gemini CLI**: through `@google/gemini-cli` (`PROVIDER=gemini`, using the logged-in `gemini` CLI).

## Features

- **Answer boxes:** each answer streams in as a TL;DR plus a 120–250 word body with short sections.
- **Follow-up chips:** a smaller model suggests 5 follow-up questions around each box. You can drag
  them, dismiss them, or use the "Ask your own…" chip to type your own question.
- **Branch context:** each answer sees only its own branch, meaning the earlier questions and TL;DRs
  plus the box it branched from. Separate branches stay independent.
- **Arrows:** every child box gets an arrow from its parent. Boxes are draggable, and text inside a
  box can be selected and copied.
- **Optional web search:** the 🌐 Web toggle in the top bar lets new questions use web search (and
  only web search). Those boxes get a WEB badge and end with a list of sources. With it off, the model
  answers from what it already knows and has no tools.
- **Saved maps:** maps are stored in SQLite and saved automatically. A ☰ list lets you open, rename
  and delete them, and the open map's ID is in the URL, so you can bookmark it.
- **Model badge:** a pill in the top bar shows the active provider, answer model, and effort level
  (hover for full details, including the follow-up model).
- **Light and dark themes** that follow your system setting.

![A finished map: "How do black holes form?" branching into gravitational waves, with follow-up questions around each box](docs/screenshot.png)

## Requirements

- **Node.js 23.4+:** the app uses the built-in `node:sqlite`.
- **One logged-in CLI for your chosen provider:**
  - `PROVIDER=claude` *(default)*: **Claude Code CLI**, logged in with a Claude subscription (`claude`, then `/login`).
  - `PROVIDER=antigravity`: **Antigravity CLI** (`agy`), logged in with a personal Google / Google AI Pro or Ultra subscription.
  - `PROVIDER=gemini`: **Gemini CLI** (`gemini`), logged in with a Gemini Code Assist Standard/Enterprise account (or `GEMINI_API_KEY`).

## Run it

```bash
npm install
npm run dev                        # Claude (default); API on :5180, Vite on :5173
PROVIDER=antigravity npm run dev   # Gemini subscription via Antigravity CLI (agy)
PROVIDER=gemini npm run dev        # Gemini CLI (Code Assist Enterprise / API key)
```

Production (one process serves the API and the built app on :5180):

```bash
npm run build
npm start          # http://localhost:5180
```

On macOS you can keep it running in the background as a LaunchAgent. There's a template at
`deploy/com.branchmap.plist.example`. Replace `YOU` with your username, copy it to
`~/Library/LaunchAgents/`, then run `launchctl bootstrap gui/$(id -u) <path>`. Run it as a
LaunchAgent rather than over SSH, because over SSH the login keychain is locked and `claude` looks
logged out.

## Configuration

All settings are environment variables:

| Variable | Default | What it does |
|---|---|---|
| `PORT` | `5180` | API / app port |
| `HOST` | `::` | Bind address. `::` listens on IPv4 and IPv6, so `*.local` names that resolve to IPv6 work. |
| `PROVIDER` | `claude` | Backend provider: `claude`, `antigravity` (alias `agy`), or `gemini` |
| `ANSWER_MODEL` | `claude-opus-5-5` / `gemini-4-neon-low` / `pro` | Model for answer boxes (default depends on `PROVIDER`) |
| `ANSWER_EFFORT` | `low` | Effort level for answers (`claude`, or suffix resolution for `antigravity`) |
| `FOLLOWUP_MODEL` | `claude-haiku-5-5` / `gemini-3.8-flash-low` / `flash` | Model for follow-up suggestions (default depends on `PROVIDER`) |
| `CLAUDE_PATH` | *(bundled CLI)* | Path to the `claude` binary (`PROVIDER=claude`) |
| `AGY_PATH` | `agy` | Path to the `agy` binary (`PROVIDER=antigravity`) |
| `GEMINI_PATH` | `gemini` | Path to the `gemini` binary (`PROVIDER=gemini`) |
| `DB_PATH` | `~/.branchmap/branchmap.db` | Where saved maps are stored |

The server has no authentication. Anyone who can reach the port can read your maps and ask questions
on your subscription, so keep it on localhost or a trusted network.

## How it works

- **Frontend** (`src/`): Vite, React 19 and React Flow.
  - `layout.ts` places chips and new boxes radially without overlaps.
  - `App.tsx` holds the map state and autosave.
  - `Sidebar.tsx` is the map list.
- **Backend** (`server/`): Hono on Node.
  - `llm.ts` selects the provider (`server/providers/{claude,antigravity,gemini}.ts`) and shares the
    prompts and follow-up parser.
    - `claude`: calls the Agent SDK with no tools, one turn, no user settings and no saved sessions. Web
      mode adds only `WebSearch`, pre-approved, with up to 6 turns.
    - `antigravity`: keeps a single `agy acp` process running with default customizations disabled and
      opens a fresh session per request. Non-web requests deny all tools; web mode allows only `search_web`.
    - `gemini`: runs `gemini -p` in `stream-json` mode with `GEMINI_SYSTEM_MD` and a policy file that
      denies all tools (or allows only `google_web_search` in web mode).
  - `db.ts` stores maps in two tables, `maps` and `nodes`, with each node's data as JSON. Saving
    replaces a map's nodes, and `updated_at` only changes when the content actually changed.
- **API:**
  - `GET /api/health` returns the active provider, models, and effort level.
  - `POST /api/answer` streams the answer as server-sent events.
  - `POST /api/followups` returns the follow-up questions.
  - `GET`, `PUT`, `PATCH` and `DELETE` on `/api/maps[/:id]` manage saved maps.

## Ideas

- Collapse and expand branches.
- Export a map or branch as Markdown.
- A "meaningful directions" layout: up for the bigger picture, down for detail, left for origins, right for related topics.

## License

[MIT](LICENSE)
