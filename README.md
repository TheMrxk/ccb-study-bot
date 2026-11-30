# Course Bot · Online Learning Progress Assistant

English · [简体中文](./README.zh.md)

A self-hostable, containerized tool that advances your progress on an online
learning platform by reporting progress at a pace that simulates normal study.
It supports **workshops, courses, micro-lessons, training camps, and online
exams**, with a cover-card UI, batch learning, an AI answer assistant, and real
progress verification.

> ⚠️ **For personal learning and technical research only.** Before downloading
> or using this software, read the [Disclaimer](#disclaimer) and the
> [LICENSE](./LICENSE) in the repository root.

> 🔒 **Proprietary software — not open source.** Viewing the source and pulling
> the official image are permitted, but **secondary development, redistribution,
> mirroring, rebranding, and commercial use are strictly prohibited**. See
> [No Derivative Works](#-no-derivative-works-enforced) below.

---

## ✨ Features

- **Multiple content types**: workshops (with auto-enrollment), courses,
  micro-lessons, and training camps, presented in a unified cover-card UI.
- **Automatic progress**: realistic-paced progress reporting with 1x / 2x modes
  (2x is the safe ceiling accepted by the platform); resumable after restarts.
- **Batch learning**: one-click "learn the next 10", plus "fill all hours" and
  a concurrency-adjustable fast mode.
- **Multi-account isolation**: several platform accounts on one panel, with
  courses/history/quota strictly separated per owner.
- **Training camps**: camp tree parsing, one-click "do all" (videos + passing
  quizzes + blank-document homework), and AI finish.
- **Online exams**:
  - **Question-bank farming** to build a shared bank, then direct answering;
  - **AI whole-paper answering** — works on limited-attempt and
    random-question papers, one session and one submission.
- **Pluggable AI layer** (`aikit`): configure any OpenAI-compatible model in
  Settings; health is verified with a real probe before AI features run.
- **Marketing QR tool**: simulate visits to marketing QR codes, with a
  per-code history ledger.
- **Real progress verification**: the platform's acknowledgement is the
  source of truth; nothing is marked complete until the platform confirms it.
- **Self-hosted**: one-command Docker Compose deployment; data stays on your
  own machine. The public image is gated by an authorization check, while a
  private self-build without the license configuration runs fully unlocked.
- **Credential safety**: username and password are used only in memory for the
  current login — never written to config files or printed in logs.

## 📈 What's New (v5.0)

**Centralized login & membership**
- **CCB login moved to a central authorization service**: the client no longer
  ships a local login worker. You enter credentials on the web login page and the
  authorization service logs in on your behalf; the password is used only in
  memory, never persisted or logged. The client is now a single container.
- **Membership card redemption**: self-service cards in the form
  `CCB-XXXX-XXXX-XXXX`, with validity periods stacked automatically; the sidebar
  shows membership status and expiry.
- **Tiered permissions**: non-members can browse, add courses, and run single
  videos (at most 3 concurrent). Whole-course one-click, whole-class/camp
  learning, exams, AI answering, QR traffic, and hands-on assignments are
  member-only.
- Every action passes three checks (token signature → expiry → feature flag);
  AI actions force a center re-sync every 30 minutes.
- Private/self-hosted builds without an authorization configuration run fully
  unlocked and never contact any external service.

**Earlier releases (v3.36 → v4.18)**

**Learning core**
- Multi-account data isolation; switching accounts no longer mixes histories.
- One-click "fill all online-study hours" (all micro-lessons, shortest-first,
  concurrent) and a "lie-flat" realistic mode; resumable interrupted videos.
- Process locks so currently-playing items are shown as "watching" and batches
  auto-skip them; three plazas unified into cover cards.
- Workshops: fixed auto-enrollment, false-done detection, and child-course
  progress aggregation; training-camp re-join and progress trees.

**Training camps**
- Full camp module: module tree, one-click join/learn, quiz differential &
  enumeration solving, automatic blank-document homework submission,
  clickFinish completion polling, and an "AI answer and finish" entry.

**Exam & AI**
- Exam assistant with three paths: question-bank farming, direct answering,
  and AI whole-paper answering; shared cross-account question bank.
- Limited-attempt preflight (read-only) with human-readable TimeLimited
  messages; "completed once" no longer wrongly blocks papers that still have
  attempts left.
- Streaming AI answers with a thinking-aware client; thinking-model reasoning
  is disabled for fast objective answering (49 real business questions in
  ~15s), with strict chunk/total timeouts so a hung endpoint fails fast.
- Centralized AI settings page, real availability probe, and automatic
  channel failover via the independent open-source `aikit` module.

**Marketing & platform**
- QR visit simulator with image-based decoding in the browser, per-code
  concurrency/cadence controls, and a per-account history ledger.

**Distribution & authorization (v4.18)**
- Public release is gated by a **centralized license server**: the official
  image checks the logged-in account's authorization before any mutating
  action; unauthorized users can still log in and browse read-only.
- The license secret is baked into the compiled engine binary at build time
  (never exposed via image ENV or image layers).
- Private/self builds that don't provide a license configuration run all
  features unrestricted and never contact the license server.

## 🖼️ Screenshots

| Dashboard | Learning Plaza |
|---|---|
| ![Dashboard](./docs/v322-dashboard.jpg) | ![Learning Plaza](./docs/v322-plazas.jpg) |

| Announcement | Auto-fill | Plaza detail |
|---|---|---|
| ![Announcement](./docs/v336-announcement.jpg) | ![Auto-fill](./docs/v336-autofill.jpg) | ![Plaza detail](./docs/v336-square.jpg) |

## 🧱 Tech Stack

- Backend: Python · FastAPI · SQLAlchemy (async) · SQLite
- Login: centralized authorization service (single client container, no local login worker)
- AI: unified OpenAI-compatible client (`aikit`), streaming + failover
- Frontend: server-rendered pages + vanilla JavaScript
- Deployment: Docker · Docker Compose

---

## 🚀 Quick Start (pull the prebuilt image — recommended)

> The **core engine is distributed only as a compiled binary (`.so`) inside the
> image. Engine source is not provided and it cannot be built locally.**
> Building from the public-repository source will **omit the engine and will not
> run**. The official image also performs an authorization check for advanced
> features.

### 1. Requirements

- Docker and Docker Compose installed (x86_64 / amd64).

### 2. Configuration

The bundled `docker-compose.yml` already points to the official image, so it
works out of the box. A `.env` file is optional and only needed to change the
port:

```dotenv
WEB_PORT=8090
```

> Since v5.0 you do **not** put CCB credentials in `.env`. After starting, enter
> them on the web login page; the authorization service logs in on your behalf
> and the password stays in memory only.

### 3. Start

```bash
docker compose up -d
```

Open `http://localhost:8090` and sign in with your CCB learning account. All
data stays in the local `./data` volume. Batch/member features in the official
image require an active membership (contact the author for a redemption card);
read-only browsing, adding courses, and single-video learning always work.

---

## 🔐 Security & Privacy

- Username and password are passed only in memory for the login request —
  **never persisted, never logged** — and vanish on restart.
- Learning data is stored in your own self-hosted database; it never passes
  through the author's or any third-party server.
- The only outbound authorization call (official image only) reports the
  logged-in account name, timestamp, and version to verify entitlement.
- `.env` and `data/` must never be committed to any repository.

---

## 📦 Source Code & Engine

Released as **"visible source + closed-source engine binary"**:

| Part | Form |
|---|---|
| Routes, data models, front-end pages, orchestration, release tooling, `aikit` | plain source, viewable and auditable |
| Core engine — platform API wrappers, progress algorithms, request signing, exams, and the license client | compiled `*.so`, shipped only inside the image |

For the source/engine boundary and image distribution, see [LICENSE](./LICENSE);
build and desensitization tooling lives under [`release/`](./release).

---

## 🚫 No Derivative Works (enforced)

This is **proprietary software under an all-rights-reserved license**, not
MIT/GPL/Apache. Even though the repository is publicly readable, you **may not**:

- copy, fork, re-upload, mirror, or redistribute the source or image;
- make secondary development, modifications for redistribution, or derivative
  works, or merge it into another project;
- republish it under the same or a changed name, or strip attribution;
- reverse-engineer/decompile the compiled engine (except where mandatory local
  law cannot be contracted out);
- sell, rent, SaaS/hosted-service, or otherwise commercially exploit it.

Personal deployment on your own devices for learning/research is the only
granted use. See [LICENSE](./LICENSE) for the full terms.

---

## ⚖️ License

This software is **not open-source**. It is released under a proprietary,
all-rights-reserved license (see [LICENSE](./LICENSE)). You may view the source
and pull the image to self-host, but you **may not copy, redistribute, mirror,
modify-and-redistribute, commercially use, rename, or remove attribution**.

---

## Disclaimer

1. This project is intended **solely for personal learning and technical
   research**, exploring web automation, containerization, and front-end/back-end
   engineering practices.
2. Whether and how to use it is entirely **the user's own decision**. Users are
   responsible for understanding and complying with the rules of their
   organization and of the platform, and bear all risks and consequences
   themselves.
3. The author is not liable for any direct or indirect consequences arising from
   anyone's use of this tool, including but not limited to account anomalies,
   erased learning records, or disciplinary/administrative action.
4. Please use it **reasonably and in moderation**; do not disrupt the normal
   operation of the platform, and do not use this tool for any non-compliant or
   illegal activity.
5. This project is **not affiliated with** any organization or platform, nor
   endorsed or authorized by them; names used herein refer only to the
   corresponding technical services.
6. Downloading, building, or starting to use this software constitutes that you
   have read, understood, and agreed to the full contents of this disclaimer and
   the LICENSE.
