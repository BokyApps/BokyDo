<div align="center">
  <img src="apps/web/public/icon-192.png" alt="BokyDo icon" width="76" height="76" />
  <h1>BokyDo</h1>
  <p>
    <strong>A free, open-source, self-hostable Todoist alternative — with a built-in habit tracker, interactive spatial notes canvas, MCP server, and native Android app.</strong>
  </p>
  <p>
    <a href="https://github.com/BokyApps/BokyDo/actions/workflows/ci.yml">
      <img src="https://github.com/BokyApps/BokyDo/actions/workflows/ci.yml/badge.svg" alt="CI" />
    </a>
    <a href="https://github.com/BokyApps/BokyDo/actions/workflows/security.yml">
      <img src="https://github.com/BokyApps/BokyDo/actions/workflows/security.yml/badge.svg" alt="Security" />
    </a>
    <a href="https://github.com/BokyApps/BokyDo/actions/workflows/codeql.yml">
      <img src="https://github.com/BokyApps/BokyDo/actions/workflows/codeql.yml/badge.svg" alt="CodeQL" />
    </a>
    <a href="LICENSE">
      <img src="https://img.shields.io/badge/License-AGPL--3.0-blue.svg" alt="License: AGPL-3.0" />
    </a>
  </p>
</div>

<p align="center">
  <img src="docs/screenshots/today-dark.png" alt="BokyDo Today view with Quick Add NLP parsing and Habits overview in Dark mode" width="100%" />
</p>

---

## Why BokyDo?

BokyDo brings Todoist's fast keyboard-driven task management under your own roof on a single PostgreSQL + Node container — without subscriptions, external telemetry, or splitting your routines and notes across three separate apps.

### Highlights

- **Todoist-Class Task Management**: Projects, nested sub-projects, sections, Kanban boards, upcoming & calendar views, sub-tasks, priority flags (`p1`–`p4`), labels, recurring schedules (`every mon 9am`, `every! 3 days`), deadlines, reminders, shared workspaces, and **1-click Todoist JSON/CSV import**.
- **Natural Language Quick Add & Filter Queries**: Type `Ship v0.1 release notes tomorrow 9am #Product Launch @release p1` with real-time token highlighting across Web and Android, plus boolean filter queries (`(today | overdue) & ##Work`).
- **Built-in Habit Tracker**: Daily and weekly target cadences, timezone-aware check-ins, 14-day history strips, streak tracking, a Today overview strip, and offline queue support.
- **Markdown Notes & 2D Spatial Canvas**: Rich Markdown notes with `#tags`, file attachments, and linked-knowledge graphing (`bokydo:note/...`, `bokydo:task/...`) rendered as an infinite pan/zoom canvas with live SVG connection curves and DOCX/PDF/Markdown export.
- **Native Android App & Offline PWA**: Kotlin + Jetpack Compose mobile app sharing the exact quick-add parser, filter engine, and 28+ contrast-verified palettes via QuickJS, complete with home-screen widgets and offline habit/note/task sync.
- **API, MCP & Automations**: Built-in **Model Context Protocol** server (`/mcp`), resource-oriented **REST v1 API** (`/api/v1/...`), OAuth 2.1 + scoped Personal Access Tokens, HMAC-signed outgoing **webhooks**, and revocable **ICS calendar feeds**.
- **Security-First Self-Hosting**: Zero-config cryptographically random secrets, Passkeys (WebAuthn) + TOTP MFA + recovery codes, encrypted Argon2id/AES-256-GCM instance backups, ready-to-pull **admin self-updates**, and a rootless Debian 13 distroless runtime aligned with **OWASP ASVS Level 2**.

---

## Screenshots

<table>
  <tr>
    <td width="50%">
      <img src="docs/screenshots/board-light.png" alt="Kanban Project Board in Light Theme" />
      <p align="center"><sub><strong>Kanban Project Board</strong> — sections, priorities, sub-tasks, and themes</sub></p>
    </td>
    <td width="50%">
      <img src="docs/screenshots/habits.png" alt="Built-in Habit Tracker with streaks and 14-day check-in grid" />
      <p align="center"><sub><strong>Habit Tracker</strong> — daily/weekly cadences, streaks, and 14-day check-in strip</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="docs/screenshots/notes-canvas.png" alt="Interactive 2D Spatial Notes Canvas connecting notes and live tasks" />
      <p align="center"><sub><strong>Spatial Notes Canvas</strong> — pan/zoom whiteboard linking notes and live tasks</sub></p>
    </td>
    <td width="50%">
      <img src="docs/screenshots/admin-updates.png" alt="Admin Self-Update Settings Page" />
      <p align="center"><sub><strong>Admin Self-Update</strong> — digest-pinned checks, encrypted pre-backups, auto rollback</sub></p>
    </td>
  </tr>
</table>

---

## 30-Second Quickstart (Docker Compose)

No `.env` setup or manual key generation required — PostgreSQL credentials and server signing secrets are generated and stored automatically in Docker volumes on first boot.

```bash
mkdir bokydo && cd bokydo
curl -fsSLO https://raw.githubusercontent.com/BokyApps/BokyDo/main/compose.yml
docker compose up -d
```

Open **[http://localhost:8080](http://localhost:8080)** to claim your initial admin account and set your Public URL.

### Going Production (HTTPS & Self-Updates)

- **HTTPS / Reverse Proxy**: Passkeys (WebAuthn), Web Push, and installable PWA features require HTTPS outside `localhost`. See **[docs/reverse-proxy.md](docs/reverse-proxy.md)** for copy-paste **Caddy**, **Traefik**, and **Nginx** configs (including `/api/v1/sync/events` SSE streaming).
- **In-App Server Updates**: Check **Settings → Administration → Updates** to be notified only once a signed release & matching `amd64`/`arm64` GHCR digest are ready to pull. To enable one-click pull-and-restart from the UI, attach the optional updater sidecar described in **[docs/self-update.md](docs/self-update.md)**.

---

## Android App

Configure your instance in **Settings → Personal → Mobile app**, or grab builds directly from:

- **[GitHub Releases](https://github.com/BokyApps/BokyDo/releases/latest)** — direct signed APK downloads (or track automatically with **Obtainium** using `https://github.com/BokyApps/BokyDo`).
- **Self-Hosted Manifest**: Serve signed APKs from `/downloads/android.json` on your host — see [docs/android-release.md](docs/android-release.md).

---

## Documentation

| Topic                                         | Document                                                                                      |
| --------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Reverse Proxy & HTTPS (Caddy, Traefik, Nginx) | [docs/reverse-proxy.md](docs/reverse-proxy.md)                                                |
| Admin Self-Update & Rollback Sidecar          | [docs/self-update.md](docs/self-update.md)                                                    |
| Quick Add Natural Language Syntax             | [docs/quick-add.md](docs/quick-add.md)                                                        |
| Saved Filter Query Language                   | [docs/filters.md](docs/filters.md)                                                            |
| REST v1 API & MCP Connector (`/mcp`)          | [docs/api.md](docs/api.md)                                                                    |
| Outgoing Webhooks                             | [docs/webhooks.md](docs/webhooks.md)                                                          |
| Note Export & Spatial Canvas Architecture     | [docs/note-export.md](docs/note-export.md) · [ADR 0025](docs/adr/0025-notes.md)               |
| Recovery & Break-Glass CLI Commands           | [docs/recovery.md](docs/recovery.md)                                                          |
| Threat Model & OWASP ASVS L2 Tracker          | [docs/threat-model.md](docs/threat-model.md) · [docs/security/asvs.md](docs/security/asvs.md) |
| Security Policy & Responsible Disclosure      | [SECURITY.md](SECURITY.md)                                                                    |
| Contributing Guide                            | [CONTRIBUTING.md](CONTRIBUTING.md)                                                            |

---

## Local Development

Requires **Node.js ≥ 22.12**, **pnpm 12**, and **Docker**.

```bash
git clone https://github.com/BokyApps/BokyDo.git
cd BokyDo

# Build & run the full production container locally
docker compose -f compose.yml -f compose.dev.yml up -d --build

# Or run the TypeScript monorepo toolchain locally
pnpm install
pnpm dev      # server + Vite web dev servers
pnpm check    # prettier, eslint, typecheck, and vitest suites
pnpm build    # build all shared packages, server, and web UI
```

Read [CONTRIBUTING.md](CONTRIBUTING.md) for workspace conventions, authorization-matrix rules (`apps/server/src/authz-matrix.test.ts`), and testing against PostgreSQL.

---

## License

Licensed under the **[GNU Affero General Public License v3.0 (AGPL-3.0)](LICENSE)**.
