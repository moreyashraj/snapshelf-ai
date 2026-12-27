import 'dotenv/config';
import express, { Request, Response, NextFunction } from 'express';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { createServer as createViteServer } from 'vite';
import { getApps, initializeApp, applicationDefault, cert, App } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore, Firestore, FieldValue } from 'firebase-admin/firestore';

// ---------------------------------------------------------------------------
// 1. Firebase Project & Admin SDK Initialization
// ---------------------------------------------------------------------------
let firebaseProjectId = process.env.FIREBASE_PROJECT_ID || process.env.GCLOUD_PROJECT || 'snapshelf-ai-da397';
let firestoreDatabaseId = '(default)';

try {
  const configPath = path.join(process.cwd(), 'firebase-applet-config.json');
  if (fs.existsSync(configPath)) {
    const rawConfig = fs.readFileSync(configPath, 'utf-8');
    const parsed = JSON.parse(rawConfig);
    if (parsed.projectId && !process.env.FIREBASE_PROJECT_ID) {
      firebaseProjectId = parsed.projectId;
    }
    if (parsed.firestoreDatabaseId) {
      firestoreDatabaseId = parsed.firestoreDatabaseId;
    }
  }
} catch (e) {
  console.warn('[SnapShelf Server] Could not read firebase-applet-config.json:', (e as Error)?.message);
}

function resolveAdminCredential(): { credential?: ReturnType<typeof cert>; source: string } {
  const inlineJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim();
  if (inlineJson) {
    try {
      const parsed = JSON.parse(inlineJson);
      return { credential: cert(parsed), source: 'FIREBASE_SERVICE_ACCOUNT_JSON' };
    } catch {
      console.error('[SnapShelf Server] FIREBASE_SERVICE_ACCOUNT_JSON is not valid JSON.');
      return { source: 'invalid-inline-json' };
    }
  }

  const credPath = process.env.GOOGLE_APPLICATION_CREDENTIALS?.trim();
  if (credPath) {
    if (fs.existsSync(credPath)) {
      return { credential: applicationDefault(), source: 'GOOGLE_APPLICATION_CREDENTIALS' };
    }
    console.error('[SnapShelf Server] GOOGLE_APPLICATION_CREDENTIALS points to a missing file.');
    return { source: 'missing-cred-file' };
  }

  // Check standard Application Default Credentials file locations
  const defaultAdcPath = process.platform === 'win32'
    ? path.join(process.env.APPDATA || '', 'gcloud', 'application_default_credentials.json')
    : path.join(process.env.HOME || '', '.config', 'gcloud', 'application_default_credentials.json');

  if (fs.existsSync(defaultAdcPath)) {
    return { credential: applicationDefault(), source: 'adc-file' };
  }

  return { source: 'none' };
}

const adminCredInfo = resolveAdminCredential();
const hasAdminCredentials =
  adminCredInfo.source === 'FIREBASE_SERVICE_ACCOUNT_JSON' ||
  adminCredInfo.source === 'GOOGLE_APPLICATION_CREDENTIALS' ||
  adminCredInfo.source === 'adc-file';

let adminApp: App;
if (!getApps().length) {
  adminApp = adminCredInfo.credential
    ? initializeApp({ credential: adminCredInfo.credential, projectId: firebaseProjectId })
    : initializeApp({ projectId: firebaseProjectId });
} else {
  adminApp = getApps()[0];
}

let adminDb: Firestore | null = null;
if (hasAdminCredentials) {
  adminDb = firestoreDatabaseId && firestoreDatabaseId !== '(default)'
    ? getFirestore(adminApp, firestoreDatabaseId)
    : getFirestore(adminApp);
  console.log(`[SnapShelf Server] Firebase Admin Firestore enabled (source: ${adminCredInfo.source}).`);
} else {
  console.warn(
    '[SnapShelf Server] Firebase Admin credentials not configured. ' +
    'Set GOOGLE_APPLICATION_CREDENTIALS or FIREBASE_SERVICE_ACCOUNT_JSON for server-side Firestore credits and history.'
  );
}

// ---------------------------------------------------------------------------
// 2. Constants, Types & Validation Helpers
// ---------------------------------------------------------------------------
const FREE_PLAN_LIMIT = 5;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MB decoded image limit
const MAX_VARIATIONS = 4;
const PROVIDER_TIMEOUT_MS = 45_000;
const USER_LOCK_TIMEOUT_MS = 120_000;

const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

const STYLE_PROMPTS: Record<string, string> = {
  'Amazon White Background':
    'Professional Amazon e-commerce commercial product photograph on a pure seamless clean crisp white studio background (#FFFFFF). Soft diffused ray-traced lighting, sharp product focus, subtle realistic contact shadow beneath the item.',
  'Luxury Studio':
    'High-end luxury commercial studio product photograph set on an elegant marble and dark glass podium. Cinematic studio lighting with soft specular highlights, sharp rim lighting, and premium dark atmospheric backdrop.',
  'Lifestyle Scene':
    'Aesthetic lifestyle commercial product photo in a modern sunlit interior space. Warm morning sunlight filtering through blinds, set on a natural oak wooden tabletop with soft cinematic depth of field.',
  'Minimal Stage':
    'Scandinavian minimalist architectural product stage with pastel geometric pedestals, soft ambient shadow casting, clean lines, and modern art studio aesthetic.',
  'Premium Black':
    'Sleek obsidian premium black product showcase photograph. Dark moody background, sharp edge rim lighting accentuating product contours, ultra high contrast e-commerce catalog.',
  'Outdoor Nature':
    'Organic outdoor commercial product photograph in a lush natural botanical garden with sunlight dappling through tree leaves (soft bokeh effect), resting on natural rustic stone.',
};

const VARIATION_PROFILES = [
  {
    name: 'Front Hero Angle',
    framingPrompt: 'Eye-level straight-on hero angle, centered balanced composition with direct symmetrical studio lighting.',
  },
  {
    name: 'Three-Quarter Angle',
    framingPrompt: 'Dynamic 35-degree three-quarter isometric perspective showcasing both front face and depth with directional key lighting and soft rim fill.',
  },
  {
    name: 'Elevated Top-Down Angle',
    framingPrompt: 'Elevated 45-degree top-angle perspective highlighting top surfaces and product proportions with soft downward ambient studio illumination.',
  },
  {
    name: 'Close-Up Detail Angle',
    framingPrompt: 'Tight macro-styled composition focusing sharply on product craftsmanship, texture contours, and fine details with subtle cinematic depth of field.',
  },
];

interface Enhancements {
  removeBackground: boolean;
  lighting: boolean;
  shadows: boolean;
  textureQuality: boolean;
  hdDetails: boolean;
}

interface UserAccountData {
  uid: string;
  email: string;
  displayName: string;
  freeGenerationsUsed: number;
  freeGenerationsLimit: number;
  plan: string;
}

interface QuotaSnapshot {
  freeGenerationsUsed: number;
  freeGenerationsLimit: number;
  remainingGenerations: number;
  plan: string;
}

interface ReservationResult extends QuotaSnapshot {
  reservationId: string;
}

interface AuthenticatedRequest extends Request {
  user?: {
    uid: string;
    email?: string;
    name?: string;
    [key: string]: unknown;
  };
}

class ProviderError extends Error {
  provider: string;
  status: number;
  code: string;
  retryable: boolean;

  constructor(provider: string, status: number, code: string, message: string, retryable = false) {
    super(message);
    this.name = 'ProviderError';
    this.provider = provider;
    this.status = status;
    this.code = code;
    this.retryable = retryable;
  }
}

class QuotaExhaustedError extends Error {
  constructor(message = 'FREE_GENERATIONS_EXHAUSTED') {
    super(message);
    this.name = 'QuotaExhaustedError';
  }
}

class FirestoreUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FirestoreUnavailableError';
  }
}

function sanitizeEnhancements(raw: unknown): Enhancements {
  const input = (raw && typeof raw === 'object') ? (raw as Record<string, unknown>) : {};
  return {
    removeBackground: typeof input.removeBackground === 'boolean' ? input.removeBackground : true,
    lighting: typeof input.lighting === 'boolean' ? input.lighting : true,
    shadows: typeof input.shadows === 'boolean' ? input.shadows : true,
    textureQuality: typeof input.textureQuality === 'boolean' ? input.textureQuality : true,
    hdDetails: typeof input.hdDetails === 'boolean' ? input.hdDetails : true,
  };
}

/**
 * Detects canonical MIME type from image magic bytes.
 * Returns null if the buffer is not a valid JPEG, PNG, or WEBP image.
 */
function detectImageMimeType(buf: Buffer): 'image/jpeg' | 'image/png' | 'image/webp' | null {
  if (buf.length < 12) return null;

  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    return 'image/png';
  }

  // WEBP: "RIFF" ???? "WEBP"
  if (
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'image/webp';
  }

  return null;
}

function computeRemaining(used: number, limit: number, plan: string): number {
  return plan === 'free' ? Math.max(0, limit - used) : 999999;
}

function requireAdminDb(): Firestore {
  if (!adminDb) {
    throw new FirestoreUnavailableError(
      'Server database credentials are not configured. Set GOOGLE_APPLICATION_CREDENTIALS or FIREBASE_SERVICE_ACCOUNT_JSON on the server.'
    );
  }
  return adminDb;
}

function isFirestoreCredentialError(err: unknown): boolean {
  const msg = String((err as Error)?.message || err || '').toLowerCase();
  return (
    msg.includes('could not load the default credentials') ||
    msg.includes('unable to detect a project id') ||
    (msg.includes('metadata') && msg.includes('failed')) ||
    (msg.includes('unauthenticated') && msg.includes('credential'))
  );
}

function isFirestoreDatabaseMissingError(err: unknown): boolean {
  const e = err as { code?: number | string; message?: string };
  return e?.code === 5 || e?.code === 'not-found' || String(e?.message || '').includes('5 NOT_FOUND');
}

// ---------------------------------------------------------------------------
// 3. Firebase ID Token Verification
// ---------------------------------------------------------------------------
let cachedGoogleCerts: Record<string, string> | null = null;
let googleCertsExpiry = 0;

async function getGooglePublicCerts(): Promise<Record<string, string>> {
  const now = Date.now();
  if (cachedGoogleCerts && now < googleCertsExpiry) {
    return cachedGoogleCerts;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetch(
      'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com',
      { signal: controller.signal }
    );
    if (!res.ok) {
      throw new Error(`Google certs fetch failed with HTTP ${res.status}`);
    }
    const certs = (await res.json()) as Record<string, string>;

    let maxAgeSec = 21600;
    const cacheControl = res.headers.get('cache-control');
    if (cacheControl) {
      const match = cacheControl.match(/max-age=(\d+)/);
      if (match) maxAgeSec = parseInt(match[1], 10);
    }

    cachedGoogleCerts = certs;
    googleCertsExpiry = now + maxAgeSec * 1000;
    return certs;
  } catch (err) {
    if (cachedGoogleCerts) return cachedGoogleCerts;
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function verifyFirebaseTokenDirect(idToken: string, projectId: string) {
  if (!idToken || typeof idToken !== 'string') {
    throw new Error('Missing or invalid token string');
  }

  const parts = idToken.split('.');
  if (parts.length !== 3) {
    throw new Error('Malformed JWT structure');
  }

  const [headerB64, payloadB64, sigB64] = parts;
  let header: Record<string, unknown>;
  let payload: Record<string, unknown>;
  try {
    header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8'));
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    throw new Error('Failed to parse JWT header or payload');
  }

  if (header.alg !== 'RS256') {
    throw new Error(`Invalid token algorithm: ${String(header.alg)}`);
  }
  if (typeof header.kid !== 'string' || !header.kid) {
    throw new Error('Token header missing key ID (kid)');
  }

  const certs = await getGooglePublicCerts();
  const certPem = certs[header.kid];
  if (!certPem) {
    throw new Error('No matching public key found for token kid');
  }

  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(`${headerB64}.${payloadB64}`);
  const isValidSignature = verifier.verify(certPem, Buffer.from(sigB64, 'base64url'));
  if (!isValidSignature) {
    throw new Error('Cryptographic signature verification failed');
  }

  if (payload.aud !== projectId) {
    throw new Error('Token audience mismatch');
  }
  if (payload.iss !== `https://securetoken.google.com/${projectId}`) {
    throw new Error('Token issuer mismatch');
  }
  if (typeof payload.sub !== 'string' || payload.sub.length === 0 || payload.sub.length > 128) {
    throw new Error('Invalid or missing subject (sub) claim');
  }
  if (payload.user_id !== undefined && payload.user_id !== payload.sub) {
    throw new Error('Token user_id claim does not match sub');
  }
  if (typeof payload.iat !== 'number' || typeof payload.exp !== 'number') {
    throw new Error('Token missing valid iat/exp timestamps');
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const skewSec = 60;
  if (nowSec > payload.exp + skewSec) {
    throw new Error('Token expired');
  }
  if (nowSec < payload.iat - skewSec) {
    throw new Error('Token issued in the future');
  }
  if (typeof payload.auth_time === 'number' && nowSec < payload.auth_time - skewSec) {
    throw new Error('Token auth_time is in the future');
  }

  const email = typeof payload.email === 'string' ? payload.email : undefined;
  const name = typeof payload.name === 'string'
    ? payload.name
    : (email ? email.split('@')[0] : 'Creator');

  return {
    ...payload,
    uid: payload.sub,
    email,
    name,
  };
}

async function verifyFirebaseIdToken(idToken: string, projectId: string) {
  if (hasAdminCredentials) {
    try {
      const decoded = await getAuth(adminApp).verifyIdToken(idToken, true);
      return {
        ...decoded,
        name: decoded.name || (decoded.email ? decoded.email.split('@')[0] : 'Creator'),
      };
    } catch (adminErr: unknown) {
      // Only fall back for credential/environment issues, NOT real token rejections
      const code = (adminErr as { code?: string })?.code || '';
      if (code.startsWith('auth/') && code !== 'auth/internal-error') {
        throw adminErr;
      }
      if (!isFirestoreCredentialError(adminErr) && code !== 'auth/internal-error') {
        throw adminErr;
      }
    }
  }
  return verifyFirebaseTokenDirect(idToken, projectId);
}

async function requireFirebaseAuth(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  const authHeader = req.headers.authorization;
  if (!authHeader || typeof authHeader !== 'string') {
    return res.status(401).json({
      success: false,
      error: 'Authentication required. Missing Authorization header.',
    });
  }
  if (!authHeader.startsWith('Bearer ')) {
    return res.status(401).json({
      success: false,
      error: 'Authentication required. Malformed Bearer token.',
    });
  }

  const idToken = authHeader.slice(7).trim();
  if (!idToken) {
    return res.status(401).json({
      success: false,
      error: 'Authentication required. Missing token.',
    });
  }

  try {
    const decodedToken = await verifyFirebaseIdToken(idToken, firebaseProjectId);
    req.user = decodedToken;
    next();
  } catch (authErr: unknown) {
    const code = (authErr as { code?: string })?.code || 'auth/invalid-token';
    console.warn(`[Firebase Auth] Token verification failed (${code}).`);
    return res.status(401).json({
      success: false,
      error: 'Authentication required. Invalid or expired session.',
    });
  }
}

// ---------------------------------------------------------------------------
// 4. Authoritative Transactional Credit & History Storage (Firestore Admin)
// ---------------------------------------------------------------------------
async function getOrInitializeUser(
  uid: string,
  email?: string,
  displayName?: string
): Promise<UserAccountData> {
  const db = requireAdminDb();
  const userRef = db.collection('users').doc(uid);

  try {
    return await db.runTransaction(async (tx) => {
      const snap = await tx.get(userRef);
      if (!snap.exists) {
        const safeName = (displayName || (email ? email.split('@')[0] : 'Creator')).slice(0, 100);
        const nowIso = new Date().toISOString();
        const created: UserAccountData = {
          uid,
          email: email || '',
          displayName: safeName,
          freeGenerationsUsed: 0,
          freeGenerationsLimit: FREE_PLAN_LIMIT,
          plan: 'free',
        };
        tx.set(userRef, {
          ...created,
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
          createdAtIso: nowIso,
        });
        return created;
      }

      const data = snap.data() || {};
      const plan = typeof data.plan === 'string' && data.plan ? data.plan : 'free';
      const limit =
        typeof data.freeGenerationsLimit === 'number' && Number.isFinite(data.freeGenerationsLimit) && data.freeGenerationsLimit >= 0
          ? Math.floor(data.freeGenerationsLimit)
          : FREE_PLAN_LIMIT;

      let used: number;
      if (typeof data.freeGenerationsUsed === 'number' && Number.isFinite(data.freeGenerationsUsed) && data.freeGenerationsUsed >= 0) {
        used = Math.floor(data.freeGenerationsUsed);
      } else if (typeof data.credits === 'number' && Number.isFinite(data.credits)) {
        // One-time legacy migration calculation (non-destructive read)
        used = Math.min(limit, Math.max(0, 10 - Math.floor(data.credits)));
      } else {
        used = 0;
      }

      return {
        uid,
        email: typeof data.email === 'string' ? data.email : (email || ''),
        displayName: typeof data.displayName === 'string' && data.displayName
          ? data.displayName
          : (displayName || (email ? email.split('@')[0] : 'Creator')),
        freeGenerationsUsed: used,
        freeGenerationsLimit: limit,
        plan,
      };
    });
  } catch (err) {
    if (isFirestoreCredentialError(err)) {
      throw new FirestoreUnavailableError('Firestore Admin credentials are invalid or missing.');
    }
    throw err;
  }
}

async function reserveGenerationCredits(
  uid: string,
  email: string | undefined,
  displayName: string | undefined,
  requestedCount: number,
  style: string,
  hasInputImage: boolean
): Promise<ReservationResult> {
  const db = requireAdminDb();
  const reservationId = crypto.randomUUID();
  const userRef = db.collection('users').doc(uid);
  const reservationRef = db.collection('generationReservations').doc(reservationId);

  try {
    return await db.runTransaction(async (tx) => {
      const userSnap = await tx.get(userRef);

      let currentUsed = 0;
      let limit = FREE_PLAN_LIMIT;
      let plan = 'free';

      if (userSnap.exists) {
        const data = userSnap.data() || {};
        plan = typeof data.plan === 'string' && data.plan ? data.plan : 'free';
        limit =
          typeof data.freeGenerationsLimit === 'number' && Number.isFinite(data.freeGenerationsLimit) && data.freeGenerationsLimit >= 0
            ? Math.floor(data.freeGenerationsLimit)
            : FREE_PLAN_LIMIT;
        if (typeof data.freeGenerationsUsed === 'number' && Number.isFinite(data.freeGenerationsUsed) && data.freeGenerationsUsed >= 0) {
          currentUsed = Math.floor(data.freeGenerationsUsed);
        } else if (typeof data.credits === 'number' && Number.isFinite(data.credits)) {
          currentUsed = Math.min(limit, Math.max(0, 10 - Math.floor(data.credits)));
        }
      }

      const remainingBefore = computeRemaining(currentUsed, limit, plan);
      if (plan === 'free' && remainingBefore < requestedCount) {
        throw new QuotaExhaustedError(
          `Not enough free generations remaining (${remainingBefore} left) for ${requestedCount} variation${requestedCount > 1 ? 's' : ''}.`
        );
      }

      const nextUsed = plan === 'free' ? currentUsed + requestedCount : currentUsed;

      if (!userSnap.exists) {
        const safeName = (displayName || (email ? email.split('@')[0] : 'Creator')).slice(0, 100);
        tx.set(userRef, {
          uid,
          email: email || '',
          displayName: safeName,
          freeGenerationsUsed: nextUsed,
          freeGenerationsLimit: limit,
          plan,
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        });
      } else {
        tx.update(userRef, {
          freeGenerationsUsed: nextUsed,
          freeGenerationsLimit: limit,
          plan,
          updatedAt: FieldValue.serverTimestamp(),
        });
      }

      tx.set(reservationRef, {
        userId: uid,
        requestedCount,
        successfulCount: 0,
        failedCount: 0,
        refundedCount: 0,
        planAtReservation: plan,
        status: 'reserved',
        style,
        hasInputImage,
        createdAt: FieldValue.serverTimestamp(),
      });

      return {
        reservationId,
        freeGenerationsUsed: nextUsed,
        freeGenerationsLimit: limit,
        remainingGenerations: computeRemaining(nextUsed, limit, plan),
        plan,
      };
    });
  } catch (err) {
    if (err instanceof QuotaExhaustedError) throw err;
    if (isFirestoreCredentialError(err)) {
      throw new FirestoreUnavailableError('Firestore Admin credentials are invalid or missing.');
    }
    throw err;
  }
}

interface SettlementDetails {
  successfulCount: number;
  style: string;
  provider: string;
  model: string;
  hasInputImage: boolean;
  enhancements: Enhancements;
}

/**
 * Idempotently settles a credit reservation:
 * - Refunds strictly (requestedCount - successfulCount), never more than reserved.
 * - Executes at most once per reservationId (prevents duplicate refunds or deductions).
 * - Writes authoritative /generationUsage and /generations records in the same transaction.
 */
async function settleGenerationReservation(
  uid: string,
  reservationId: string,
  details: SettlementDetails
): Promise<QuotaSnapshot | null> {
  const db = requireAdminDb();
  const userRef = db.collection('users').doc(uid);
  const reservationRef = db.collection('generationReservations').doc(reservationId);
  const usageRef = db.collection('generationUsage').doc(reservationId);
  const generationRef = db.collection('generations').doc(reservationId);

  return db.runTransaction(async (tx) => {
    const [resSnap, userSnap] = await Promise.all([
      tx.get(reservationRef),
      tx.get(userRef),
    ]);

    if (!resSnap.exists) {
      return null;
    }

    const resData = resSnap.data() || {};
    const userData = userSnap.data() || {};
    const plan = typeof userData.plan === 'string' && userData.plan ? userData.plan : 'free';
    const limit =
      typeof userData.freeGenerationsLimit === 'number' && Number.isFinite(userData.freeGenerationsLimit)
        ? Math.floor(userData.freeGenerationsLimit)
        : FREE_PLAN_LIMIT;
    const currentUsed =
      typeof userData.freeGenerationsUsed === 'number' && Number.isFinite(userData.freeGenerationsUsed)
        ? Math.max(0, Math.floor(userData.freeGenerationsUsed))
        : 0;

    // Idempotency guard: already finalized
    if (resData.status !== 'reserved' || resData.userId !== uid) {
      return {
        freeGenerationsUsed: currentUsed,
        freeGenerationsLimit: limit,
        remainingGenerations: computeRemaining(currentUsed, limit, plan),
        plan,
      };
    }

    const requestedCount = typeof resData.requestedCount === 'number' ? Math.max(0, Math.floor(resData.requestedCount)) : 0;
    const safeSuccessCount = Math.max(0, Math.min(requestedCount, Math.floor(details.successfulCount)));
    const toRefund = requestedCount - safeSuccessCount;
    const planAtReservation = typeof resData.planAtReservation === 'string' ? resData.planAtReservation : plan;

    const finalUsed = planAtReservation === 'free'
      ? Math.max(0, currentUsed - toRefund)
      : currentUsed;

    if (toRefund > 0 && planAtReservation === 'free') {
      tx.update(userRef, {
        freeGenerationsUsed: finalUsed,
        updatedAt: FieldValue.serverTimestamp(),
      });
    }

    const reservationStatus = safeSuccessCount === 0 ? 'refunded' : 'settled';
    tx.update(reservationRef, {
      status: reservationStatus,
      successfulCount: safeSuccessCount,
      failedCount: toRefund,
      refundedCount: toRefund,
      provider: details.provider || 'none',
      model: details.model || 'none',
      settledAt: FieldValue.serverTimestamp(),
    });

    const genStatus =
      safeSuccessCount === 0 ? 'failed'
        : (toRefund > 0 ? 'partial' : 'completed');

    tx.set(generationRef, {
      userId: uid,
      reservationId,
      selectedStyle: details.style,
      status: genStatus,
      provider: details.provider || 'none',
      model: details.model || 'none',
      variationCount: safeSuccessCount,
      requestedCount,
      hasInputImage: details.hasInputImage,
      enhancements: details.enhancements,
      createdAt: FieldValue.serverTimestamp(),
    });

    if (safeSuccessCount > 0) {
      tx.set(usageRef, {
        userId: uid,
        reservationId,
        generationNumber: finalUsed,
        variationCount: safeSuccessCount,
        style: details.style,
        provider: details.provider,
        model: details.model,
        createdAt: FieldValue.serverTimestamp(),
      });
    }

    return {
      freeGenerationsUsed: finalUsed,
      freeGenerationsLimit: limit,
      remainingGenerations: computeRemaining(finalUsed, limit, plan),
      plan,
    };
  });
}

// ---------------------------------------------------------------------------
// 5. AI Image Generation Providers & Fallback Engine
// ---------------------------------------------------------------------------
async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number, provider: string): Promise<globalThis.Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (err: unknown) {
    const isAbort = (err as Error)?.name === 'AbortError';
    if (isAbort) {
      throw new ProviderError(provider, 504, 'TIMEOUT', `${provider} timed out after ${Math.round(timeoutMs / 1000)}s.`, true);
    }
    throw new ProviderError(provider, 502, 'NETWORK_ERROR', `${provider} network request failed.`, true);
  } finally {
    clearTimeout(timer);
  }
}

function classifyProviderHttpError(provider: string, status: number, detail: string): ProviderError {
  if (status === 401 || status === 403) {
    return new ProviderError(provider, status, 'AUTH_ERROR', `${provider} rejected server credentials (HTTP ${status}).`, false);
  }
  if (status === 402) {
    return new ProviderError(provider, 402, 'PROVIDER_BILLING', `${provider} reported billing/quota exhaustion (HTTP 402).`, false);
  }
  if (status === 429) {
    return new ProviderError(provider, 429, 'RATE_LIMITED', `${provider} rate limit exceeded (HTTP 429).`, true);
  }
  if (status === 504 || status === 408) {
    return new ProviderError(provider, 504, 'TIMEOUT', `${provider} request timed out (HTTP ${status}).`, true);
  }
  const safeDetail = detail ? `: ${detail.slice(0, 200)}` : '';
  return new ProviderError(provider, status, 'HTTP_ERROR', `${provider} returned HTTP ${status}${safeDetail}`, status >= 500);
}

interface GeneratedImageResult {
  imageUrl: string;
  provider: 'cloudflare' | 'gemini' | 'pollinations';
  model: string;
  mode: 'image-to-image' | 'text-to-image';
}

async function runCloudflareFlux(
  promptText: string,
  imageBuffer: Buffer,
  mimeType: string
): Promise<GeneratedImageResult> {
  const accountId = (process.env.CLOUDFLARE_ACCOUNT_ID || process.env.CF_ACCOUNT_ID)?.trim();
  const apiToken = (process.env.CLOUDFLARE_API_TOKEN || process.env.CF_API_TOKEN || process.env.CLOUDFLARE_AUTH_TOKEN)?.trim();

  if (!accountId || !apiToken || accountId.startsWith('YOUR_') || apiToken.startsWith('YOUR_')) {
    throw new ProviderError('cloudflare', 503, 'NOT_CONFIGURED', 'Cloudflare Workers AI credentials are not configured.', false);
  }

  const cfModel = '@cf/black-forest-labs/flux-2-klein-4b';
  const cfUrl = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${cfModel}`;
  const formData = new FormData();
  formData.append('prompt', promptText);

  const hasInputImage = imageBuffer.length > 0;
  if (hasInputImage) {
    const ext = mimeType === 'image/png' ? 'png' : (mimeType === 'image/webp' ? 'webp' : 'jpg');
    const imageBlob = new Blob([imageBuffer], { type: mimeType });
    formData.append('input_image_0', imageBlob, `product_image.${ext}`);
  }

  const cfResponse = await fetchWithTimeout(
    cfUrl,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiToken}` },
      body: formData,
    },
    PROVIDER_TIMEOUT_MS,
    'cloudflare'
  );

  if (!cfResponse.ok) {
    let detail = '';
    try {
      const errJson = (await cfResponse.json()) as { errors?: Array<{ message?: string }> };
      if (Array.isArray(errJson?.errors) && errJson.errors.length > 0) {
        detail = errJson.errors.map((e) => e.message || 'Unknown error').join('; ');
      }
    } catch {
      // ignore non-JSON error body
    }
    throw classifyProviderHttpError('cloudflare', cfResponse.status, detail);
  }

  const contentType = cfResponse.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    const json = (await cfResponse.json()) as { result?: { image?: string } };
    if (json.result?.image) {
      const img = json.result.image.startsWith('data:')
        ? json.result.image
        : `data:image/png;base64,${json.result.image}`;
      return {
        imageUrl: img,
        provider: 'cloudflare',
        model: cfModel,
        mode: hasInputImage ? 'image-to-image' : 'text-to-image',
      };
    }
    throw new ProviderError('cloudflare', 502, 'EMPTY_OUTPUT', 'Cloudflare AI JSON response did not contain image output.', true);
  }

  const arrayBuffer = await cfResponse.arrayBuffer();
  if (!arrayBuffer || arrayBuffer.byteLength === 0) {
    throw new ProviderError('cloudflare', 502, 'EMPTY_OUTPUT', 'Cloudflare AI returned an empty image buffer.', true);
  }

  const outMime = contentType.includes('jpeg') || contentType.includes('jpg')
    ? 'image/jpeg'
    : (contentType.includes('webp') ? 'image/webp' : 'image/png');
  return {
    imageUrl: `data:${outMime};base64,${Buffer.from(arrayBuffer).toString('base64')}`,
    provider: 'cloudflare',
    model: cfModel,
    mode: hasInputImage ? 'image-to-image' : 'text-to-image',
  };
}

async function runGeminiImage(
  promptText: string,
  imageBuffer: Buffer,
  mimeType: string
): Promise<GeneratedImageResult> {
  const geminiApiKey = (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY)?.trim();
  if (!geminiApiKey || geminiApiKey === 'MY_GEMINI_API_KEY' || geminiApiKey.startsWith('YOUR_')) {
    throw new ProviderError('gemini', 503, 'NOT_CONFIGURED', 'Gemini API key is not configured.', false);
  }

  const geminiModel = 'gemini-3.1-flash-image';
  const hasInputImage = imageBuffer.length > 0;

  const { GoogleGenAI } = await import('@google/genai');
  const ai = new GoogleGenAI({ apiKey: geminiApiKey });

  const inputBlocks: Array<
    | { type: 'text'; text: string }
    | { type: 'image'; data: string; mime_type: 'image/jpeg' | 'image/png' | 'image/webp' }
  > = [{ type: 'text', text: promptText }];

  if (hasInputImage) {
    const normalizedMime = (mimeType === 'image/png' || mimeType === 'image/webp') ? mimeType : 'image/jpeg';
    inputBlocks.push({
      type: 'image',
      data: imageBuffer.toString('base64'),
      mime_type: normalizedMime,
    });
  }

  let timeoutHandle: NodeJS.Timeout | undefined;
  try {
    const interaction = await Promise.race([
      ai.interactions.create({
        model: geminiModel,
        response_modalities: ['image'],
        input: inputBlocks,
      }),
      new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(
          () => reject(new ProviderError('gemini', 504, 'TIMEOUT', `gemini timed out after ${Math.round(PROVIDER_TIMEOUT_MS / 1000)}s.`, true)),
          PROVIDER_TIMEOUT_MS
        );
      }),
    ]);

    // Check top-level output_image first, then inspect model_output steps
    let imageData: string | undefined = interaction.output_image?.data;
    let outMime: string | undefined = interaction.output_image?.mime_type;

    if (!imageData && Array.isArray(interaction.steps)) {
      for (const step of interaction.steps) {
        if (step.type === 'model_output' && Array.isArray(step.content)) {
          for (const content of step.content) {
            if (content.type === 'image' && content.data) {
              imageData = content.data;
              outMime = content.mime_type;
              break;
            }
          }
        }
        if (imageData) break;
      }
    }

    if (!imageData) {
      throw new ProviderError('gemini', 502, 'EMPTY_OUTPUT', 'Gemini response did not contain image output.', false);
    }

    return {
      imageUrl: `data:${outMime || 'image/png'};base64,${imageData}`,
      provider: 'gemini',
      model: geminiModel,
      mode: hasInputImage ? 'image-to-image' : 'text-to-image',
    };
  } catch (err: unknown) {
    if (err instanceof ProviderError) throw err;
    const status = (err as { status?: number })?.status;
    const message = (err as Error)?.message || 'Gemini image generation failed';
    if (typeof status === 'number') {
      throw classifyProviderHttpError('gemini', status, message);
    }
    throw new ProviderError('gemini', 502, 'SDK_ERROR', `gemini error: ${message.slice(0, 200)}`, false);
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle);
  }
}

async function runPollinationsTextToImage(
  promptText: string,
  variationIndex: number
): Promise<GeneratedImageResult> {
  const allowFallback = process.env.ALLOW_TEXT_TO_IMAGE_FALLBACK !== 'false';
  if (!allowFallback) {
    throw new ProviderError('pollinations', 503, 'DISABLED', 'Text-to-image fallback is disabled.', false);
  }

  const seed = Math.floor(Math.random() * 10_000_000) + variationIndex * 1337;
  const pollUrl = `https://image.pollinations.ai/prompt/${encodeURIComponent(promptText)}?width=1024&height=1024&nologo=true&seed=${seed}&model=flux`;

  const genResponse = await fetchWithTimeout(
    pollUrl,
    {
      headers: {
        'User-Agent': 'SnapShelf-AI-Studio/2.0',
        Accept: 'image/jpeg, image/png, image/webp, image/*',
      },
    },
    PROVIDER_TIMEOUT_MS,
    'pollinations'
  );

  if (!genResponse.ok) {
    throw classifyProviderHttpError('pollinations', genResponse.status, '');
  }

  const arrayBuffer = await genResponse.arrayBuffer();
  if (!arrayBuffer || arrayBuffer.byteLength === 0) {
    throw new ProviderError('pollinations', 502, 'EMPTY_OUTPUT', 'Pollinations returned an empty image buffer.', true);
  }

  const contentType = genResponse.headers.get('content-type') || 'image/jpeg';
  const outMime = contentType.includes('png') ? 'image/png' : (contentType.includes('webp') ? 'image/webp' : 'image/jpeg');
  return {
    imageUrl: `data:${outMime};base64,${Buffer.from(arrayBuffer).toString('base64')}`,
    provider: 'pollinations',
    model: 'flux (pollinations text-to-image)',
    mode: 'text-to-image',
  };
}

class AllProvidersFailedError extends Error {
  errors: ProviderError[];
  httpStatus: number;

  constructor(message: string, errors: ProviderError[], httpStatus: number) {
    super(message);
    this.name = 'AllProvidersFailedError';
    this.errors = errors;
    this.httpStatus = httpStatus;
  }
}

/**
 * Provider order:
 *   1. Cloudflare Workers AI (FLUX.2 Klein 4B — supports image-to-image)
 *   2. Google Gemini (gemini-3.1-flash-image — supports image-to-image)
 *   3. Pollinations (FLUX — text-to-image ONLY; never used silently when an input image is uploaded)
 */
async function generateAiProductPhoto(
  promptText: string,
  imageBuffer: Buffer,
  mimeType: string,
  variationIndex: number
): Promise<GeneratedImageResult> {
  const hasInputImage = imageBuffer.length > 0;
  const providerErrors: ProviderError[] = [];

  // 1. Cloudflare Workers AI
  try {
    return await runCloudflareFlux(promptText, imageBuffer, mimeType);
  } catch (err: unknown) {
    const pErr = err instanceof ProviderError
      ? err
      : new ProviderError('cloudflare', 502, 'UNKNOWN', (err as Error)?.message || 'Unknown error');
    providerErrors.push(pErr);
    if (pErr.code !== 'NOT_CONFIGURED') {
      console.warn(`[SnapShelf AI] Provider "${pErr.provider}" failed (${pErr.code}, HTTP ${pErr.status}): ${pErr.message}`);
    }
  }

  // 2. Google Gemini
  try {
    return await runGeminiImage(promptText, imageBuffer, mimeType);
  } catch (err: unknown) {
    const pErr = err instanceof ProviderError
      ? err
      : new ProviderError('gemini', 502, 'UNKNOWN', (err as Error)?.message || 'Unknown error');
    providerErrors.push(pErr);
    if (pErr.code !== 'NOT_CONFIGURED') {
      console.warn(`[SnapShelf AI] Provider "${pErr.provider}" failed (${pErr.code}, HTTP ${pErr.status}): ${pErr.message}`);
    }
  }

  // 3. Pollinations (text-to-image ONLY — never replace an uploaded product image)
  if (!hasInputImage) {
    try {
      return await runPollinationsTextToImage(promptText, variationIndex);
    } catch (err: unknown) {
      const pErr = err instanceof ProviderError
        ? err
        : new ProviderError('pollinations', 502, 'UNKNOWN', (err as Error)?.message || 'Unknown error');
      providerErrors.push(pErr);
      if (pErr.code !== 'NOT_CONFIGURED' && pErr.code !== 'DISABLED') {
        console.warn(`[SnapShelf AI] Provider "${pErr.provider}" failed (${pErr.code}, HTTP ${pErr.status}): ${pErr.message}`);
      }
    }
  }

  const allUnconfigured = providerErrors.every((e) => e.code === 'NOT_CONFIGURED' || e.code === 'DISABLED');
  if (allUnconfigured) {
    const message = hasInputImage
      ? 'No image-to-image AI provider is configured on the server. Configure CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_API_TOKEN or GEMINI_API_KEY.'
      : 'No AI image generation provider is configured on the server.';
    throw new AllProvidersFailedError(message, providerErrors, 503);
  }

  const hasTimeout = providerErrors.some((e) => e.code === 'TIMEOUT');
  const hasRateLimit = providerErrors.some((e) => e.code === 'RATE_LIMITED');
  const hasOnlyAuthOrBilling = providerErrors
    .filter((e) => e.code !== 'NOT_CONFIGURED' && e.code !== 'DISABLED')
    .every((e) => e.code === 'AUTH_ERROR' || e.code === 'PROVIDER_BILLING');

  let httpStatus = 502;
  let message = 'All configured AI image providers failed to generate the product photo. Please try again later.';

  if (hasTimeout && !hasRateLimit) {
    httpStatus = 504;
    message = 'AI image generation timed out. Your credits have been refunded — please try again.';
  } else if (hasRateLimit) {
    httpStatus = 429;
    message = 'AI image providers are currently rate-limited. Your credits have been refunded — please try again shortly.';
  } else if (hasOnlyAuthOrBilling) {
    httpStatus = 503;
    message = 'AI image provider credentials or billing quota need attention on the server. Your credits have been refunded.';
  } else if (hasInputImage) {
    message = 'Image-to-image AI providers failed to process your uploaded product photo. Your credits have been refunded (text-to-image fallback is disabled for uploaded images to preserve your product).';
  }

  throw new AllProvidersFailedError(message, providerErrors, httpStatus);
}

// ---------------------------------------------------------------------------
// 6. Per-User In-Flight Concurrency Lock
// ---------------------------------------------------------------------------
const activeUserGenerations = new Map<string, { lockId: string; timestamp: number }>();

async function startServer() {
  const app = express();
  const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;

  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  app.use(express.json({ limit: '20mb' }));

  // Handle body parser errors cleanly (e.g. malformed JSON or oversized payload)
  app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
    const parseErr = err as { type?: string; status?: number };
    if (parseErr?.type === 'entity.too.large' || parseErr?.status === 413) {
      return res.status(413).json({ success: false, error: 'Request payload exceeds maximum allowed size.' });
    }
    if (err instanceof SyntaxError && 'body' in (err as object)) {
      return res.status(400).json({ success: false, error: 'Invalid JSON request body.' });
    }
    next(err);
  });

  // Disable caching on all API routes
  app.use('/api', (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    next();
  });

  app.get('/api/health', (req, res) => {
    res.json({ status: 'ok', service: 'SnapShelf AI Backend' });
  });

  app.get(['/api/user-status', '/api/user-credits'], requireFirebaseAuth, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const authUser = req.user!;
      const userData = await getOrInitializeUser(authUser.uid, authUser.email, authUser.name);

      return res.json({
        success: true,
        freeGenerationsUsed: userData.freeGenerationsUsed,
        freeGenerationsLimit: userData.freeGenerationsLimit,
        remainingGenerations: computeRemaining(userData.freeGenerationsUsed, userData.freeGenerationsLimit, userData.plan),
        plan: userData.plan,
      });
    } catch (err: unknown) {
      if (err instanceof FirestoreUnavailableError) {
        return res.status(503).json({
          success: false,
          code: 'FIRESTORE_ADMIN_UNCONFIGURED',
          error: err.message,
        });
      }
      if (isFirestoreDatabaseMissingError(err)) {
        return res.status(503).json({
          success: false,
          code: 'FIRESTORE_DATABASE_MISSING',
          error: `Cloud Firestore database "${firestoreDatabaseId}" has not been created yet in Firebase project "${firebaseProjectId}". Create it in Firebase Console → Firestore Database.`,
        });
      }
      console.error('[SnapShelf User Status] Error fetching user status:', (err as Error)?.message);
      return res.status(500).json({
        success: false,
        error: 'Failed to retrieve user status.',
      });
    }
  });

  app.post('/api/generate-photo', requireFirebaseAuth, async (req: AuthenticatedRequest, res: Response) => {
    const authenticatedUser = req.user!;
    const uid = authenticatedUser.uid;
    const lockId = crypto.randomUUID();

    // Prevent concurrent in-flight generations for the same user on this process
    const existingLock = activeUserGenerations.get(uid);
    if (existingLock && Date.now() - existingLock.timestamp < USER_LOCK_TIMEOUT_MS) {
      return res.status(429).json({
        success: false,
        error: 'A product photo generation is already in progress for your account. Please wait for it to complete.',
      });
    }
    activeUserGenerations.set(uid, { lockId, timestamp: Date.now() });

    let reservation: ReservationResult | null = null;
    let settled = false;
    let requestedCount = 1;
    let selectedStyle = 'Amazon White Background';
    let hasInputImage = false;
    let enhancements = sanitizeEnhancements({});

    try {
      const body = (req.body && typeof req.body === 'object') ? req.body as Record<string, unknown> : {};
      const rawImageBase64 = typeof body.imageBase64 === 'string' ? body.imageBase64 : '';
      const rawCustomPrompt = typeof body.customPrompt === 'string' ? body.customPrompt.trim() : '';
      const rawStyle = typeof body.style === 'string' ? body.style : 'Amazon White Background';
      selectedStyle = Object.prototype.hasOwnProperty.call(STYLE_PROMPTS, rawStyle)
        ? rawStyle
        : 'Amazon White Background';
      enhancements = sanitizeEnhancements(body.enhancements);

      if (rawCustomPrompt.length > 1000) {
        return res.status(400).json({
          success: false,
          error: 'Custom prompt must be 1000 characters or fewer.',
        });
      }

      requestedCount = Number(body.count ?? 1);
      if (!Number.isInteger(requestedCount) || requestedCount < 1 || requestedCount > MAX_VARIATIONS) {
        return res.status(400).json({
          success: false,
          error: `Invalid variation count. Must be an integer between 1 and ${MAX_VARIATIONS}.`,
        });
      }

      if (!rawImageBase64 && !rawCustomPrompt) {
        return res.status(400).json({
          success: false,
          error: 'No product image or prompt provided. Please upload a product image or provide a prompt.',
        });
      }

      let imageBuffer: Buffer = Buffer.alloc(0);
      let canonicalMimeType: 'image/jpeg' | 'image/png' | 'image/webp' = 'image/jpeg';

      if (rawImageBase64) {
        const declaredMimeMatch = rawImageBase64.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,/);
        if (declaredMimeMatch && !ALLOWED_MIME_TYPES.has(declaredMimeMatch[1].toLowerCase())) {
          return res.status(400).json({
            success: false,
            error: 'Unsupported image format. Please upload a PNG, JPG, or WEBP image.',
          });
        }
        const cleanBase64 = rawImageBase64.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, '');
        if (!/^[A-Za-z0-9+/=\s]+$/.test(cleanBase64)) {
          return res.status(400).json({
            success: false,
            error: 'Invalid product image encoding.',
          });
        }

        imageBuffer = Buffer.from(cleanBase64, 'base64');
        if (imageBuffer.length === 0) {
          return res.status(400).json({
            success: false,
            error: 'Uploaded product image is empty.',
          });
        }

        if (imageBuffer.length > MAX_IMAGE_BYTES) {
          return res.status(413).json({
            success: false,
            error: 'Product image exceeds maximum allowed size of 10 MB.',
          });
        }

        const detectedMime = detectImageMimeType(imageBuffer);
        if (!detectedMime) {
          return res.status(400).json({
            success: false,
            error: 'Invalid or corrupted image file. Only valid JPEG, PNG, and WEBP images are supported.',
          });
        }
        canonicalMimeType = detectedMime;
        hasInputImage = true;
      }

      // Atomic, transactional credit reservation in Firestore
      reservation = await reserveGenerationCredits(
        uid,
        authenticatedUser.email,
        authenticatedUser.name,
        requestedCount,
        selectedStyle,
        hasInputImage
      );

      const styleDescription = rawCustomPrompt || STYLE_PROMPTS[selectedStyle];

      const modifiers: string[] = [];
      if (enhancements.removeBackground) {
        modifiers.push('Pristine product isolation with seamless background separation.');
      }
      if (enhancements.lighting) {
        modifiers.push('Precision ray-traced lighting with soft ambient fill and specular contour highlights.');
      }
      if (enhancements.shadows) {
        modifiers.push('Physically-accurate contact ground shadow anchored naturally to the surface.');
      }
      if (enhancements.textureQuality) {
        modifiers.push('Ultra-sharp tactile surface texture detail and crisp product branding.');
      }
      if (enhancements.hdDetails) {
        modifiers.push('High-definition studio clarity, 1024x1024 master catalog quality.');
      }
      const enhancementPrompt = modifiers.length > 0 ? ` Enhancements: ${modifiers.join(' ')}` : '';

      const variationTasks = Array.from({ length: requestedCount }, async (_, index) => {
        const profile = VARIATION_PROFILES[index] || VARIATION_PROFILES[0];
        const variationPrompt = rawCustomPrompt
          ? `${rawCustomPrompt}, ${profile.framingPrompt}, high resolution studio photography`
          : `Professional e-commerce product photograph. Preserve the exact uploaded product, label, shape, and colors. Scene: ${styleDescription}.${enhancementPrompt} Composition & Angle: ${profile.framingPrompt}`;

        const aiResult = await generateAiProductPhoto(variationPrompt, imageBuffer, canonicalMimeType, index + 1);

        return {
          id: `${reservation!.reservationId}_${index + 1}`,
          reservationId: reservation!.reservationId,
          imageUrl: aiResult.imageUrl,
          style: selectedStyle,
          variationName: profile.name,
          variationIndex: index + 1,
          timestamp: new Date().toISOString(),
          provider: aiResult.provider,
          model: aiResult.model,
          mode: aiResult.mode,
        };
      });

      const settledResults = await Promise.allSettled(variationTasks);
      const successfulGenerations: Array<{
        id: string;
        reservationId: string;
        imageUrl: string;
        style: string;
        variationName: string;
        variationIndex: number;
        timestamp: string;
        provider: string;
        model: string;
        mode: string;
      }> = [];

      let failedCount = 0;
      let firstFailure: unknown = null;

      settledResults.forEach((resItem) => {
        if (resItem.status === 'fulfilled') {
          successfulGenerations.push(resItem.value);
        } else {
          failedCount++;
          if (!firstFailure) firstFailure = resItem.reason;
        }
      });

      const activeProvider = successfulGenerations[0]?.provider || 'none';
      const activeModel = successfulGenerations[0]?.model || 'none';

      const finalQuota = await settleGenerationReservation(uid, reservation.reservationId, {
        successfulCount: successfulGenerations.length,
        style: selectedStyle,
        provider: activeProvider,
        model: activeModel,
        hasInputImage,
        enhancements,
      });
      settled = true;

      if (successfulGenerations.length === 0) {
        const failureStatus = firstFailure instanceof AllProvidersFailedError
          ? firstFailure.httpStatus
          : 502;
        const failureMessage = firstFailure instanceof Error
          ? firstFailure.message
          : 'All variation generations failed. Your credits have been fully refunded.';

        return res.status(failureStatus).json({
          success: false,
          error: failureMessage,
          requestedCount,
          successfulCount: 0,
          failedCount,
          freeGenerationsUsed: finalQuota?.freeGenerationsUsed,
          freeGenerationsLimit: finalQuota?.freeGenerationsLimit,
          remainingGenerations: finalQuota?.remainingGenerations,
          plan: finalQuota?.plan,
        });
      }

      return res.json({
        success: true,
        reservationId: reservation.reservationId,
        imageUrl: successfulGenerations[0].imageUrl,
        requestedCount,
        successfulCount: successfulGenerations.length,
        failedCount,
        generations: successfulGenerations,
        freeGenerationsUsed: finalQuota?.freeGenerationsUsed ?? reservation.freeGenerationsUsed,
        freeGenerationsLimit: finalQuota?.freeGenerationsLimit ?? reservation.freeGenerationsLimit,
        remainingGenerations: finalQuota?.remainingGenerations ?? reservation.remainingGenerations,
        plan: finalQuota?.plan ?? reservation.plan,
        style: selectedStyle,
        provider: activeProvider,
        model: activeModel,
      });
    } catch (err: unknown) {
      if (reservation && !settled) {
        try {
          await settleGenerationReservation(uid, reservation.reservationId, {
            successfulCount: 0,
            style: selectedStyle,
            provider: 'none',
            model: 'none',
            hasInputImage,
            enhancements,
          });
          settled = true;
        } catch (refundErr) {
          console.error('[SnapShelf AI] Failed to settle/refund reservation:', (refundErr as Error)?.message);
        }
      }

      if (err instanceof QuotaExhaustedError) {
        return res.status(402).json({
          success: false,
          error: 'FREE_GENERATIONS_EXHAUSTED',
          message: err.message,
        });
      }

      if (err instanceof FirestoreUnavailableError) {
        return res.status(503).json({
          success: false,
          code: 'FIRESTORE_ADMIN_UNCONFIGURED',
          error: err.message,
        });
      }

      if (isFirestoreDatabaseMissingError(err)) {
        return res.status(503).json({
          success: false,
          code: 'FIRESTORE_DATABASE_MISSING',
          error: `Cloud Firestore database "${firestoreDatabaseId}" has not been created yet in Firebase project "${firebaseProjectId}". Create it in Firebase Console → Firestore Database.`,
        });
      }

      console.error('[SnapShelf AI] Generation endpoint error:', (err as Error)?.message);
      return res.status(500).json({
        success: false,
        error: 'An internal error occurred during image generation. Any reserved credits were refunded.',
      });
    } finally {
      const current = activeUserGenerations.get(uid);
      if (current && current.lockId === lockId) {
        activeUserGenerations.delete(uid);
      }
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        watch: {
          ignored: ['**/*.crdownload', '**/*.tmp', '**/.*', '**/*.log', '**/node_modules/**'],
        },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`SnapShelf AI Express server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
