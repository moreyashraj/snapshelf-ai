# SnapShelf AI

AI-powered e-commerce product photography studio built with a multi-page Vite frontend (HTML/CSS/JS), Firebase Authentication & Cloud Firestore, and an Express TypeScript backend (`server.ts`).

## Architecture

- **Frontend:** Multi-page app (`index.html`, `login.html`, `signup.html`, `reset-password.html`, `dashboard.html`) with styles in `css/` and modules in `js/`.
- **Backend:** Express server ([server.ts](server.ts)) that verifies Firebase ID tokens, enforces server-authoritative credit quotas using Firebase Admin Firestore transactions, and orchestrates AI image generation providers.
- **Database & Security:** Cloud Firestore with locked-down rules ([firestore.rules](firestore.rules)). All writes to `users`, `generationReservations`, `generationUsage`, and `generations` are performed server-side via `firebase-admin/firestore`. Clients only have owner-scoped read access.
- **Local Render History:** Generated image data URLs are stored in browser **IndexedDB** (`snapshelf_history_db`) with lightweight metadata mirrored in `localStorage` (`snapshelf_history_meta_<uid>`). Legacy base64 history entries in `localStorage` are migrated automatically on load.

## AI Provider Order

1. **Cloudflare Workers AI** (`@cf/black-forest-labs/flux-2-klein-4b`) — primary image-to-image provider.
2. **Google Gemini** (`gemini-3.1-flash-image` via `@google/genai`) — secondary image-to-image provider.
3. **Pollinations** (`model=flux`) — text-to-image fallback used **only** for text-only prompts (no uploaded product image). Uploaded product photos are never silently sent to a text-to-image provider.

## Setup

### Prerequisites
- Node.js 20+ and npm
- A Firebase project with Authentication (Email/Password and/or Google) and Cloud Firestore enabled
- At least one image-to-image AI provider credential (Cloudflare Workers AI or Google Gemini)

### 1. Install dependencies
```bash
npm install
```

### 2. Configure environment variables
Copy `.env.example` to `.env` and fill in your credentials:

```bash
cp .env.example .env
```

Required / supported variables:

| Variable | Purpose |
|---|---|
| `PORT` | Server port (default `3000`) |
| `NODE_ENV` | `development` (Vite middleware) or `production` (serves `dist/`) |
| `APP_URL` | Public base URL of the app |
| `GOOGLE_APPLICATION_CREDENTIALS` | Path to a Firebase service account JSON key file (required for server-side Firestore transactions) |
| `FIREBASE_SERVICE_ACCOUNT_JSON` | Alternative: inline JSON string of the Firebase service account key |
| `FIREBASE_PROJECT_ID` | Optional override (defaults to `firebase-applet-config.json`) |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare account ID for FLUX.2 Klein 4B (Provider 1) |
| `CLOUDFLARE_API_TOKEN` | Cloudflare API token with Workers AI permission (Provider 1) |
| `GEMINI_API_KEY` | Google Gemini API key (Provider 2) |
| `ALLOW_TEXT_TO_IMAGE_FALLBACK` | Set to `false` to disable Pollinations fallback for text-only prompts |

### 3. Deploy Firestore Security Rules (manual)
Before running in production, review and deploy [firestore.rules](firestore.rules) to your Firebase project using the Firebase CLI:

```bash
firebase deploy --only firestore:rules
```

## Scripts

| Command | Description |
|---|---|
| `npm run dev` | Run Express + Vite middleware dev server (`tsx server.ts`) |
| `npm run lint` | Run TypeScript type check (`tsc --noEmit`) |
| `npm run build` | Build frontend (`vite build`) and bundle backend (`dist/server.cjs`) |
| `npm start` | Start production server (`node dist/server.cjs`) |
| `npm run preview` | Preview built frontend with Vite |
| `npm run clean` | Remove `dist/` |

## API Endpoints

- `GET /api/health` — Public health check
- `GET /api/user-status` (alias: `/api/user-credits`) — Authenticated; returns current quota and plan
- `POST /api/generate-photo` — Authenticated; accepts `{ imageBase64?, style?, customPrompt?, enhancements?, count? }` (max 10 MB decoded JPEG/PNG/WEBP, 1–4 variations). Reserves credits atomically in Firestore and idempotently refunds any failed variations.

## Security Notes

- Never commit `.env` or real API tokens. `.env.example` contains placeholders only.
- Server-side Firestore credit operations require Firebase Admin credentials (`GOOGLE_APPLICATION_CREDENTIALS` or `FIREBASE_SERVICE_ACCOUNT_JSON`). Without them, quota/generation endpoints fail closed with HTTP `503` instead of using non-persistent in-memory counters.
- Add your app domain to **Firebase Console → Authentication → Settings → Authorized domains** for Google Sign-In.
