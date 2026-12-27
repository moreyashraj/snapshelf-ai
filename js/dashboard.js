/**
 * SnapShelf AI — Dashboard UI Logic
 * Interactive controller for image uploading, style selection, AI enhancement toggles,
 * server-authoritative generation quota tracking, and IndexedDB-backed local render history.
 */

import { onAuthStateChanged } from 'firebase/auth';
import { doc, onSnapshot } from 'firebase/firestore';
import { auth, db } from './firebase-config.js';

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MB (matches server MAX_IMAGE_BYTES)
const ALLOWED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const MAX_HISTORY_ITEMS = 24;
const HISTORY_DB_NAME = 'snapshelf_history_db';
const HISTORY_DB_VERSION = 1;
const HISTORY_STORE_NAME = 'renders';

let currentUser = null;
let currentProductImageData = null; // { base64, mimeType, name, size }
let freeGenerationsUsed = 0;
let freeGenerationsLimit = 5;
let userPlan = 'free';
let unsubscribeUserDoc = null;
let isGeneratingProductPhoto = false;
let selectedVariationCount = 1;
let isDashboardInitialized = false;
let lastStatusNotice = 'Ready to generate studio product photos.';
let toastHideTimer = null;

// ---------------------------------------------------------------------------
// 1. Safe Helpers (URL & DOM XSS Protection)
// ---------------------------------------------------------------------------
function isSafeImageSrc(url) {
  if (typeof url !== 'string' || !url) return false;
  if (/^data:image\/(png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=\s]+$/.test(url)) {
    return true;
  }
  try {
    const parsed = new URL(url, window.location.origin);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function formatProviderLabel(provider, model) {
  if (provider === 'cloudflare') return 'Cloudflare FLUX';
  if (provider === 'gemini') return 'Gemini Image';
  if (provider === 'pollinations') return 'Pollinations (Text)';
  if (typeof model === 'string' && model.trim() && model !== 'none') return model.slice(0, 28);
  return 'Studio HD';
}

function slugify(value, fallback) {
  return String(value || fallback)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || fallback;
}

// ---------------------------------------------------------------------------
// 2. IndexedDB + Lightweight Metadata History Store
// ---------------------------------------------------------------------------
function getLegacyStorageKey(uid) {
  return `snapshelf_history_${uid}`;
}

function getMetaStorageKey(uid) {
  return `snapshelf_history_meta_${uid}`;
}

function openHistoryDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(HISTORY_DB_NAME, HISTORY_DB_VERSION);
    req.onupgradeneeded = () => {
      const database = req.result;
      if (!database.objectStoreNames.contains(HISTORY_STORE_NAME)) {
        const store = database.createObjectStore(HISTORY_STORE_NAME, { keyPath: 'id' });
        store.createIndex('userId', 'userId', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Failed to open IndexedDB'));
  });
}

async function idbPutRenders(uid, items) {
  const database = await openHistoryDb();
  return new Promise((resolve, reject) => {
    const tx = database.transaction(HISTORY_STORE_NAME, 'readwrite');
    const store = tx.objectStore(HISTORY_STORE_NAME);
    items.forEach((item) => {
      if (!item || !item.id || !isSafeImageSrc(item.imageUrl)) return;
      store.put({
        id: String(item.id),
        userId: uid,
        reservationId: item.reservationId || null,
        imageUrl: item.imageUrl,
        style: String(item.style || 'Studio Render'),
        variationName: String(item.variationName || 'Front Hero Angle'),
        timestamp: item.timestamp || new Date().toISOString(),
        provider: item.provider || null,
        model: item.model || null,
        mode: item.mode || null,
      });
    });
    tx.oncomplete = () => {
      database.close();
      resolve();
    };
    tx.onerror = () => {
      database.close();
      reject(tx.error || new Error('IndexedDB write failed'));
    };
  });
}

async function idbGetUserRenders(uid) {
  const database = await openHistoryDb();
  return new Promise((resolve, reject) => {
    const tx = database.transaction(HISTORY_STORE_NAME, 'readonly');
    const store = tx.objectStore(HISTORY_STORE_NAME);
    const index = store.index('userId');
    const req = index.getAll(uid);
    req.onsuccess = () => {
      database.close();
      const results = Array.isArray(req.result) ? req.result : [];
      results.sort((a, b) => new Date(b.timestamp || 0).getTime() - new Date(a.timestamp || 0).getTime());
      resolve(results.slice(0, MAX_HISTORY_ITEMS));
    };
    req.onerror = () => {
      database.close();
      reject(req.error || new Error('IndexedDB read failed'));
    };
  });
}

function saveHistoryMetadata(uid, items) {
  try {
    const metadataOnly = items.slice(0, MAX_HISTORY_ITEMS).map((item) => ({
      id: item.id,
      reservationId: item.reservationId || null,
      style: item.style || 'Studio Render',
      variationName: item.variationName || '',
      timestamp: item.timestamp || new Date().toISOString(),
      provider: item.provider || null,
      model: item.model || null,
      mode: item.mode || null,
    }));
    localStorage.setItem(getMetaStorageKey(uid), JSON.stringify(metadataOnly));
  } catch (e) {
    console.warn('[SnapShelf] Could not save history metadata:', e);
  }
}

function readLegacyLocalHistory(uid) {
  try {
    const raw = localStorage.getItem(getLegacyStorageKey(uid));
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function loadUserGenerationHistory(uid) {
  // 1. Migrate any legacy localStorage base64 history items into IndexedDB (non-destructive)
  const legacyItems = readLegacyLocalHistory(uid);
  if (legacyItems.length > 0) {
    const normalizedLegacy = legacyItems.map((item, idx) => ({
      ...item,
      id: item.id || `legacy_${uid}_${idx}_${Date.parse(item.timestamp || '') || idx}`,
      userId: uid,
    }));
    try {
      await idbPutRenders(uid, normalizedLegacy);
      saveHistoryMetadata(uid, normalizedLegacy);
      // Remove legacy base64 blob from localStorage ONLY after IndexedDB succeeds
      localStorage.removeItem(getLegacyStorageKey(uid));
    } catch (migrateErr) {
      console.warn('[SnapShelf] Legacy history migration deferred:', migrateErr);
      renderGenerationHistory(normalizedLegacy.slice(0, MAX_HISTORY_ITEMS));
      return;
    }
  }

  // 2. Load authoritative local renders from IndexedDB
  try {
    const stored = await idbGetUserRenders(uid);
    saveHistoryMetadata(uid, stored);
    renderGenerationHistory(stored);
  } catch (idbErr) {
    console.warn('[SnapShelf] IndexedDB load error, falling back to legacy metadata:', idbErr);
    renderGenerationHistory(legacyItems.slice(0, MAX_HISTORY_ITEMS));
  }
}

async function saveUserGenerationsToHistory(uid, newItems) {
  const itemsToAdd = (Array.isArray(newItems) ? newItems : [newItems]).filter((item) => item && item.id);
  if (itemsToAdd.length === 0) return;

  // Persist full image data URLs in IndexedDB (not localStorage)
  try {
    await idbPutRenders(uid, itemsToAdd);
    const allItems = await idbGetUserRenders(uid);
    saveHistoryMetadata(uid, allItems);
  } catch (err) {
    console.warn('[SnapShelf] Failed to persist generated images in IndexedDB:', err);
    showDashboardToast('Rendered images shown below, but browser storage is full or unavailable.', true);
  }

  // Prepend new cards to DOM without wiping existing cards
  const grid = document.getElementById('generationsGrid');
  const countText = document.getElementById('generationsCountText');
  const emptyState = document.getElementById('emptyStateBox');
  if (emptyState) emptyState.remove();

  if (grid) {
    for (let i = itemsToAdd.length - 1; i >= 0; i--) {
      const card = createGenerationCardElement(itemsToAdd[i]);
      grid.insertBefore(card, grid.firstChild);
    }
  }

  if (countText && grid) {
    const currentCards = grid.querySelectorAll('.generation-card').length;
    countText.textContent = `${currentCards} ${currentCards === 1 ? 'render' : 'renders'} saved`;
  }
}

// ---------------------------------------------------------------------------
// 3. Auth State & Quota Synchronization
// ---------------------------------------------------------------------------
onAuthStateChanged(auth, async (user) => {
  currentUser = user;

  if (unsubscribeUserDoc) {
    unsubscribeUserDoc();
    unsubscribeUserDoc = null;
  }

  if (user) {
    updateUserHeader(user);
    await loadUserGenerationHistory(user.uid);
    await syncUserStatus(user);
  } else {
    freeGenerationsUsed = 0;
    freeGenerationsLimit = 5;
    userPlan = 'free';
    updateGenerationsDisplay(0, 5, 'free', '5 / 5 Free Generations');
    renderGenerationHistory([]);
  }
});

function updateUserHeader(user) {
  if (!user) return;
  const nameLabel = document.querySelector('.user-name-label');
  const emailLabel = document.querySelector('.user-email-label');
  const avatarEl = document.querySelector('.user-avatar');
  const welcomeEl = document.querySelector('.welcome-title');

  const fallbackName = user.email ? user.email.split('@')[0] : 'Creator';
  const displayName = user.displayName?.trim() || fallbackName;
  const initial = displayName.charAt(0).toUpperCase() || 'U';

  if (nameLabel) nameLabel.textContent = displayName;
  if (emailLabel) emailLabel.textContent = user.email || '';
  if (avatarEl) avatarEl.textContent = initial;
  if (welcomeEl) welcomeEl.textContent = `Welcome back, ${displayName.split(' ')[0]}`;
}

function updateGenerationsDisplay(used = 0, limit = 5, plan = 'free', customText = null) {
  freeGenerationsUsed = typeof used === 'number' && Number.isFinite(used) ? Math.max(0, used) : 0;
  freeGenerationsLimit = typeof limit === 'number' && Number.isFinite(limit) && limit > 0 ? limit : 5;
  userPlan = plan || 'free';

  const creditAmountEl = document.getElementById('creditCountAmount');
  const progressFill = document.querySelector('.credit-progress-fill');

  if (userPlan !== 'free') {
    if (creditAmountEl) {
      creditAmountEl.textContent = customText || 'Pro (Unlimited)';
    }
    if (progressFill) {
      progressFill.style.width = '100%';
      progressFill.style.background = '#1D1D1F';
    }
    return;
  }

  const remaining = Math.max(0, freeGenerationsLimit - freeGenerationsUsed);

  if (creditAmountEl) {
    creditAmountEl.textContent = customText || `${remaining} / ${freeGenerationsLimit} Free Generations`;
  }

  if (progressFill) {
    const percentage = Math.min(100, Math.max(0, (remaining / freeGenerationsLimit) * 100));
    progressFill.style.width = `${percentage}%`;
    if (remaining === 0) {
      progressFill.style.background = '#FF3B30';
    } else if (remaining === 1) {
      progressFill.style.background = '#FF9500';
    } else {
      progressFill.style.background = '#1D1D1F';
    }
  }
}

async function fetchServerUserStatus(user) {
  try {
    const idToken = await user.getIdToken();
    const res = await fetch('/api/user-status', {
      headers: { Authorization: `Bearer ${idToken}` },
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.success) {
      updateGenerationsDisplay(data.freeGenerationsUsed, data.freeGenerationsLimit, data.plan);
      return true;
    }
    if (res.status === 503 && data.code === 'FIRESTORE_ADMIN_UNCONFIGURED') {
      lastStatusNotice = 'Server Firestore Admin credentials are not configured yet.';
      updateGenerationsDisplay(0, 5, 'free', 'Quota unavailable');
    }
  } catch (err) {
    console.warn('[SnapShelf] Server user status check failed:', err);
  }
  return false;
}

async function syncUserStatus(user) {
  if (!user) return;

  try {
    const userDocRef = doc(db, 'users', user.uid);
    let initialSnapshotReceived = false;

    unsubscribeUserDoc = onSnapshot(
      userDocRef,
      async (snapshot) => {
        if (snapshot.exists()) {
          initialSnapshotReceived = true;
          const data = snapshot.data();
          const limit = typeof data.freeGenerationsLimit === 'number' ? data.freeGenerationsLimit : 5;
          const used = typeof data.freeGenerationsUsed === 'number'
            ? data.freeGenerationsUsed
            : (typeof data.credits === 'number' ? Math.min(limit, Math.max(0, 10 - data.credits)) : 0);
          const plan = data.plan || 'free';
          updateGenerationsDisplay(used, limit, plan);
        } else if (!initialSnapshotReceived) {
          initialSnapshotReceived = true;
          await fetchServerUserStatus(user);
        }
      },
      async (listenerErr) => {
        console.warn('[SnapShelf] Snapshot listener fallback:', listenerErr);
        await fetchServerUserStatus(user);
      }
    );
  } catch (snapErr) {
    console.warn('[SnapShelf] Could not attach Firestore listener:', snapErr);
    await fetchServerUserStatus(user);
  }
}

// ---------------------------------------------------------------------------
// 4. Safe DOM Rendering for Generation Cards & Empty State
// ---------------------------------------------------------------------------
function createGenerationCardElement(item) {
  const card = document.createElement('div');
  card.className = 'generation-card';

  const media = document.createElement('div');
  media.className = 'generation-media';

  const safeUrl = isSafeImageSrc(item.imageUrl) ? item.imageUrl : '';
  const img = document.createElement('img');
  if (safeUrl) {
    img.src = safeUrl;
  }
  img.alt = `${item.style || 'Product'} Render`;
  img.referrerPolicy = 'no-referrer';
  img.loading = 'lazy';
  img.decoding = 'async';
  media.appendChild(img);

  const badge = document.createElement('span');
  badge.className = 'generation-badge';
  badge.textContent = formatProviderLabel(item.provider, item.model);
  media.appendChild(badge);

  const details = document.createElement('div');
  details.className = 'generation-details';

  const metaWrap = document.createElement('div');
  const titleEl = document.createElement('div');
  titleEl.className = 'generation-meta-title';
  titleEl.textContent = item.variationName
    ? `${item.style || 'Studio'} • ${item.variationName}`
    : (item.style || 'Studio Render');

  const dateEl = document.createElement('div');
  dateEl.className = 'generation-meta-date';
  const timeLabel = item.timestamp
    ? new Date(item.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : 'Recent';
  dateEl.textContent = `${timeLabel} • 1024x1024px`;

  metaWrap.appendChild(titleEl);
  metaWrap.appendChild(dateEl);
  details.appendChild(metaWrap);

  if (safeUrl) {
    const ext = safeUrl.startsWith('data:image/jpeg') ? 'jpg' : (safeUrl.startsWith('data:image/webp') ? 'webp' : 'png');
    const downloadLink = document.createElement('a');
    downloadLink.href = safeUrl;
    downloadLink.download = `snapshelf-${slugify(item.style, 'product')}-${slugify(item.variationName, 'angle')}.${ext}`;
    downloadLink.className = 'btn-download-icon';
    downloadLink.title = 'Download High-Res';
    downloadLink.style.display = 'flex';
    downloadLink.style.alignItems = 'center';
    downloadLink.style.justifyContent = 'center';
    downloadLink.style.textDecoration = 'none';
    downloadLink.appendChild(createDownloadSvg());
    details.appendChild(downloadLink);
  }

  card.appendChild(media);
  card.appendChild(details);
  return card;
}

function createDownloadSvg() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', '18');
  svg.setAttribute('height', '18');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');

  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4');
  const poly = document.createElementNS(ns, 'polyline');
  poly.setAttribute('points', '7 10 12 15 17 10');
  const line = document.createElementNS(ns, 'line');
  line.setAttribute('x1', '12');
  line.setAttribute('y1', '15');
  line.setAttribute('x2', '12');
  line.setAttribute('y2', '3');

  svg.appendChild(path);
  svg.appendChild(poly);
  svg.appendChild(line);
  return svg;
}

function createEmptyStateElement() {
  const box = document.createElement('div');
  box.className = 'empty-state-box';
  box.id = 'emptyStateBox';

  const iconWrap = document.createElement('div');
  iconWrap.className = 'empty-icon';

  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', '24');
  svg.setAttribute('height', '24');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  const rect = document.createElementNS(ns, 'rect');
  rect.setAttribute('x', '3');
  rect.setAttribute('y', '3');
  rect.setAttribute('width', '18');
  rect.setAttribute('height', '18');
  rect.setAttribute('rx', '2');
  rect.setAttribute('ry', '2');
  const circle = document.createElementNS(ns, 'circle');
  circle.setAttribute('cx', '8.5');
  circle.setAttribute('cy', '8.5');
  circle.setAttribute('r', '1.5');
  const poly = document.createElementNS(ns, 'polyline');
  poly.setAttribute('points', '21 15 16 10 5 21');
  svg.appendChild(rect);
  svg.appendChild(circle);
  svg.appendChild(poly);
  iconWrap.appendChild(svg);

  const title = document.createElement('h3');
  title.className = 'empty-title';
  title.textContent = 'No generations yet';

  const subtitle = document.createElement('p');
  subtitle.className = 'empty-subtitle';
  subtitle.textContent = 'Your generated product photos will appear here.';

  box.appendChild(iconWrap);
  box.appendChild(title);
  box.appendChild(subtitle);
  return box;
}

function renderGenerationHistory(items) {
  const grid = document.getElementById('generationsGrid');
  const countText = document.getElementById('generationsCountText');
  if (!grid) return;

  grid.textContent = '';

  if (!items || items.length === 0) {
    if (countText) countText.textContent = '0 renders saved';
    grid.appendChild(createEmptyStateElement());
    return;
  }

  if (countText) {
    countText.textContent = `${items.length} ${items.length === 1 ? 'render' : 'renders'} saved`;
  }

  const fragment = document.createDocumentFragment();
  items.forEach((item) => {
    fragment.appendChild(createGenerationCardElement(item));
  });
  grid.appendChild(fragment);
}

// ---------------------------------------------------------------------------
// 5. App Initialization
// ---------------------------------------------------------------------------
function initDashboardApp() {
  if (isDashboardInitialized) return;
  isDashboardInitialized = true;

  initMobileSidebar();
  initSidebarNavTabs();
  initNotificationButton();
  initDragAndDropUpload();
  initStyleCardSelection();
  initAiOptionToggles();
  initVariationsSelector();
  initGenerateAction();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initDashboardApp);
} else {
  initDashboardApp();
}

function initMobileSidebar() {
  const toggleBtn = document.getElementById('sidebarToggleBtn');
  const sidebar = document.getElementById('dashboardSidebar');
  if (!toggleBtn || !sidebar) return;

  toggleBtn.addEventListener('click', () => {
    sidebar.classList.toggle('mobile-open');
  });

  document.addEventListener('click', (e) => {
    if (window.innerWidth <= 1024) {
      if (!sidebar.contains(e.target) && !toggleBtn.contains(e.target)) {
        sidebar.classList.remove('mobile-open');
      }
    }
  });
}

function initSidebarNavTabs() {
  const navLinks = document.querySelectorAll('.sidebar-menu .sidebar-link, .credit-widget a');
  navLinks.forEach((link) => {
    link.addEventListener('click', (e) => {
      const href = link.getAttribute('href');
      if (href === '#pricing' || href === '/index.html#pricing' || link.id === 'navPricing' || link.id === 'upgradePlanBtn') {
        window.location.href = '/index.html#pricing';
        return;
      }

      if (href && href.startsWith('#')) {
        e.preventDefault();
        navLinks.forEach((l) => l.classList.remove('active'));
        link.classList.add('active');

        if (href === '#generate') {
          const uploadSection = document.getElementById('uploadBox');
          if (uploadSection) uploadSection.scrollIntoView({ behavior: 'smooth', block: 'center' });
        } else if (href === '#history') {
          const historySection = document.getElementById('generationsGrid');
          if (historySection) historySection.scrollIntoView({ behavior: 'smooth', block: 'start' });
        } else if (href === '#dashboard') {
          window.scrollTo({ top: 0, behavior: 'smooth' });
        } else if (href === '#settings') {
          const email = currentUser?.email ? ` (${currentUser.email})` : '';
          showDashboardToast(`Account settings are synced with your Firebase profile${email}.`);
        }
      }
    });
  });
}

function initNotificationButton() {
  const btn = document.getElementById('notificationBtn');
  if (!btn) return;
  btn.addEventListener('click', () => {
    const remaining = userPlan === 'free'
      ? `${Math.max(0, freeGenerationsLimit - freeGenerationsUsed)}/${freeGenerationsLimit} free generations left`
      : 'Pro plan active';
    showDashboardToast(`${lastStatusNotice} • ${remaining}`);
  });
}

function initDragAndDropUpload() {
  const uploadBox = document.getElementById('uploadBox') || document.getElementById('dropZone');
  const fileInput = document.getElementById('productFileInput');
  const previewContainer = document.getElementById('uploadPreviewContainer');
  const previewImage = document.getElementById('previewImg') || document.getElementById('uploadPreviewImg');
  const removeBtn = document.getElementById('removeFileBtn') || document.getElementById('removeUploadBtn');

  if (!uploadBox || !fileInput) return;

  uploadBox.addEventListener('click', (e) => {
    if (removeBtn && removeBtn.contains(e.target)) return;
    fileInput.click();
  });

  ['dragenter', 'dragover'].forEach((eventName) => {
    uploadBox.addEventListener(eventName, (e) => {
      e.preventDefault();
      e.stopPropagation();
      uploadBox.classList.add('dragover');
    }, false);
  });

  ['dragleave', 'drop'].forEach((eventName) => {
    uploadBox.addEventListener(eventName, (e) => {
      e.preventDefault();
      e.stopPropagation();
      uploadBox.classList.remove('dragover');
    }, false);
  });

  uploadBox.addEventListener('drop', (e) => {
    const files = e.dataTransfer?.files;
    if (files && files.length > 0) {
      handleSelectedFile(files[0]);
    }
  });

  fileInput.addEventListener('change', (e) => {
    const files = e.target.files;
    if (files && files.length > 0) {
      handleSelectedFile(files[0]);
    }
  });

  if (removeBtn) {
    removeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      currentProductImageData = null;
      fileInput.value = '';
      if (previewContainer) previewContainer.style.display = 'none';
      if (previewImage) previewImage.src = '';
      uploadBox.classList.remove('has-image');
      showDashboardToast('Image cleared. Select or drag a new product photo.');
    });
  }

  function handleSelectedFile(file) {
    if (!ALLOWED_IMAGE_TYPES.has(file.type)) {
      showDashboardToast('Please upload a valid PNG, JPG, or WEBP image file.', true);
      return;
    }

    if (file.size === 0) {
      showDashboardToast('Selected image file is empty.', true);
      return;
    }

    if (file.size > MAX_UPLOAD_BYTES) {
      showDashboardToast('File is too large. Please select an image under 10 MB.', true);
      return;
    }

    const reader = new FileReader();
    reader.onload = (event) => {
      const base64Data = event.target?.result;
      if (typeof base64Data !== 'string') {
        showDashboardToast('Could not read the selected image file.', true);
        return;
      }
      currentProductImageData = {
        base64: base64Data,
        mimeType: file.type,
        name: file.name,
        size: file.size,
      };

      if (previewImage) previewImage.src = base64Data;
      if (previewContainer) previewContainer.style.display = 'block';
      uploadBox.classList.add('has-image');
    };
    reader.onerror = () => {
      showDashboardToast('Failed to read the selected image file.', true);
    };

    reader.readAsDataURL(file);
  }
}

function initStyleCardSelection() {
  const styleCards = document.querySelectorAll('.style-card');
  styleCards.forEach((card) => {
    card.addEventListener('click', () => {
      styleCards.forEach((c) => c.classList.remove('selected'));
      card.classList.add('selected');
      const styleName = card.getAttribute('data-style-name') || 'Amazon White Background';
      showDashboardToast(`Selected style: ${styleName}`);
    });
  });
}

/* AI Enhancement Toggles — bind ONLY to .option-row to prevent double-toggle bubbling */
function initAiOptionToggles() {
  const toggleRows = document.querySelectorAll('.option-row');
  toggleRows.forEach((row) => {
    const toggle = row.querySelector('.toggle-switch');
    if (!toggle) return;

    const syncAria = () => {
      toggle.setAttribute('aria-checked', String(toggle.classList.contains('active')));
    };

    toggle.setAttribute('role', 'switch');
    toggle.setAttribute('tabindex', '0');
    syncAria();

    const handleToggle = () => {
      toggle.classList.toggle('active');
      syncAria();
    };

    row.addEventListener('click', handleToggle);
    toggle.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        handleToggle();
      }
    });
  });
}

function updateGenerateButtonLabel(btn) {
  if (!btn) return;
  const plural = selectedVariationCount > 1 ? 's' : '';
  btn.textContent = `Generate ${selectedVariationCount} Product Photo${plural} (${selectedVariationCount} Credit${plural})`;
}

function initVariationsSelector() {
  const variationPills = document.querySelectorAll('.variation-pill');
  const creditTag = document.getElementById('variationsCreditTag');
  const generateBtn = document.getElementById('generateBtn');

  variationPills.forEach((pill) => {
    pill.addEventListener('click', () => {
      variationPills.forEach((p) => p.classList.remove('active'));
      pill.classList.add('active');
      const count = parseInt(pill.getAttribute('data-count') || '1', 10);
      selectedVariationCount = Math.min(4, Math.max(1, Number.isNaN(count) ? 1 : count));

      if (creditTag) {
        creditTag.textContent = `${selectedVariationCount} Credit${selectedVariationCount > 1 ? 's' : ''}`;
      }

      if (generateBtn && !isGeneratingProductPhoto) {
        updateGenerateButtonLabel(generateBtn);
      }
    });
  });
}

function setGenerateButtonLoading(btn, count) {
  btn.textContent = '';
  const spinner = document.createElement('span');
  spinner.className = 'spinner';
  spinner.style.cssText = 'display:inline-block;width:16px;height:16px;border:2px solid rgba(255,255,255,0.3);border-top-color:#fff;border-radius:50%;animation:spin 0.8s linear infinite;margin-right:8px;vertical-align:middle;';
  btn.appendChild(spinner);
  const label = document.createTextNode(`Generating ${count} Product Photo${count > 1 ? 's' : ''}...`);
  btn.appendChild(label);
}

function initGenerateAction() {
  const generateBtn = document.getElementById('generateBtn');
  if (!generateBtn) return;

  generateBtn.addEventListener('click', async () => {
    if (isGeneratingProductPhoto) return;

    if (!currentProductImageData || !currentProductImageData.base64) {
      showDashboardToast('Please upload or select a product photo first.', true);
      const uploadArea = document.getElementById('uploadBox') || document.getElementById('dropZone');
      if (uploadArea) {
        uploadArea.scrollIntoView({ behavior: 'smooth', block: 'center' });
        uploadArea.style.borderColor = '#1D1D1F';
        setTimeout(() => {
          uploadArea.style.borderColor = '';
        }, 1500);
      }
      return;
    }

    const selectedStyle = document.querySelector('.style-card.selected')?.getAttribute('data-style-name') || 'Amazon White Background';
    const user = auth.currentUser || currentUser;
    if (!user) {
      showDashboardToast('Please sign in to generate product photos.', true);
      setTimeout(() => {
        window.location.href = '/login.html';
      }, 1200);
      return;
    }

    const remainingQuota = userPlan === 'free' ? Math.max(0, freeGenerationsLimit - freeGenerationsUsed) : 999999;
    if (userPlan === 'free' && remainingQuota < selectedVariationCount) {
      const msg = remainingQuota === 0
        ? `You've used all ${freeGenerationsLimit} free image generations.`
        : `You have ${remainingQuota} generation${remainingQuota > 1 ? 's' : ''} remaining, but selected ${selectedVariationCount} variations.`;
      showDashboardToast(msg, true, { text: 'Upgrade Plan →', href: '/index.html#pricing' });
      return;
    }

    isGeneratingProductPhoto = true;
    generateBtn.disabled = true;
    generateBtn.classList.add('generating');
    setGenerateButtonLoading(generateBtn, selectedVariationCount);

    let idToken = '';
    try {
      idToken = await user.getIdToken();
    } catch {
      try {
        idToken = await user.getIdToken(true);
      } catch {
        showDashboardToast('Authentication session error. Please sign in again.', true);
        isGeneratingProductPhoto = false;
        generateBtn.disabled = false;
        generateBtn.classList.remove('generating');
        updateGenerateButtonLabel(generateBtn);
        setTimeout(() => {
          window.location.replace('/login.html');
        }, 1200);
        return;
      }
    }

    const enhancements = {
      removeBackground: document.getElementById('toggleBgRemove')?.classList.contains('active') ?? true,
      lighting: document.getElementById('toggleLighting')?.classList.contains('active') ?? true,
      shadows: document.getElementById('toggleShadows')?.classList.contains('active') ?? true,
      textureQuality: document.getElementById('toggleQuality')?.classList.contains('active') ?? true,
      hdDetails: (document.getElementById('toggleHd') || document.getElementById('toggleUpscale'))?.classList.contains('active') ?? true,
    };

    const requestPayload = JSON.stringify({
      imageBase64: currentProductImageData.base64,
      mimeType: currentProductImageData.mimeType,
      style: selectedStyle,
      enhancements,
      count: selectedVariationCount,
    });

    try {
      let response = await fetch('/api/generate-photo', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: requestPayload,
      });

      if (response.status === 401) {
        try {
          const freshToken = await user.getIdToken(true);
          response = await fetch('/api/generate-photo', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${freshToken}`,
            },
            body: requestPayload,
          });
        } catch (retryErr) {
          console.error('[SnapShelf AI] Token refresh retry failed:', retryErr);
        }
      }

      if (response.status === 401) {
        showDashboardToast('Your login session has expired. Please log in again.', true);
        setTimeout(() => {
          window.location.replace('/login.html');
        }, 1200);
        return;
      }

      const data = await response.json().catch(() => ({}));

      // Sync quota whenever the server includes updated counters (success or refund)
      if (typeof data.freeGenerationsUsed === 'number') {
        updateGenerationsDisplay(data.freeGenerationsUsed, data.freeGenerationsLimit || freeGenerationsLimit, data.plan || userPlan);
      }

      if (response.status === 402) {
        await fetchServerUserStatus(user);
        showDashboardToast(
          data.message || `You've used all ${freeGenerationsLimit} free image generations.`,
          true,
          { text: 'Upgrade Plan →', href: '/index.html#pricing' }
        );
        return;
      }

      if (!response.ok || !data.success) {
        let errorMsg = data.error || 'Server error occurred during image generation.';
        if (errorMsg.toLowerCase().includes('flagged')) {
          errorMsg = 'This product photo combination was flagged by the AI safety filter. Please try a different style or image.';
        }
        lastStatusNotice = errorMsg;
        showDashboardToast(errorMsg, true);
        return;
      }

      const newItems = Array.isArray(data.generations) && data.generations.length > 0
        ? data.generations
        : [{
            id: `${data.reservationId || `gen_${Date.now()}`}_1`,
            reservationId: data.reservationId || null,
            imageUrl: data.imageUrl,
            style: selectedStyle,
            variationName: 'Front Hero Angle',
            timestamp: new Date().toISOString(),
            provider: data.provider || null,
            model: data.model || null,
            mode: null,
          }];

      await saveUserGenerationsToHistory(user.uid, newItems);

      const providerLabel = formatProviderLabel(data.provider, data.model);
      if (data.failedCount && data.failedCount > 0) {
        lastStatusNotice = `Last batch: ${data.successfulCount}/${data.requestedCount} via ${providerLabel} (failed refunded).`;
        showDashboardToast(
          `Rendered ${data.successfulCount} of ${data.requestedCount} variations via ${providerLabel} (${data.failedCount} failed variation${data.failedCount > 1 ? 's' : ''} refunded).`
        );
      } else {
        lastStatusNotice = `Last batch: ${newItems.length} rendered via ${providerLabel}.`;
        showDashboardToast(
          `${newItems.length} studio product variation${newItems.length > 1 ? 's' : ''} rendered via ${providerLabel}!`
        );
      }
    } catch (err) {
      console.error('[SnapShelf AI] Generation error:', err);
      const msg = err instanceof Error ? err.message : 'Network error during image generation.';
      lastStatusNotice = msg;
      showDashboardToast(msg, true);
    } finally {
      isGeneratingProductPhoto = false;
      generateBtn.disabled = false;
      generateBtn.classList.remove('generating');
      updateGenerateButtonLabel(generateBtn);
    }
  });
}

/* Safe Toast Notification (zero innerHTML interpolation) */
function showDashboardToast(message, isError = false, actionLink = null) {
  let toast = document.getElementById('dashboardToast');
  if (!toast) {
    toast = document.createElement('div');
    toast.id = 'dashboardToast';
    toast.className = 'toast-notification';
    document.body.appendChild(toast);
  }

  toast.textContent = '';
  toast.appendChild(document.createTextNode(String(message || '')));

  if (actionLink && typeof actionLink.href === 'string' && actionLink.href.startsWith('/')) {
    toast.appendChild(document.createTextNode(' '));
    const link = document.createElement('a');
    link.href = actionLink.href;
    link.textContent = actionLink.text || 'Learn more';
    link.style.cssText = 'color:#fff;text-decoration:underline;font-weight:700;margin-left:4px;';
    toast.appendChild(link);
  }

  if (isError) {
    toast.style.borderColor = '#FF3B30';
    toast.style.boxShadow = '0 10px 30px rgba(0, 0, 0, 0.25)';
  } else {
    toast.style.borderColor = 'rgba(0, 0, 0, 0.14)';
    toast.style.boxShadow = '0 10px 30px rgba(0, 0, 0, 0.16)';
  }

  toast.classList.add('show');
  if (toastHideTimer) clearTimeout(toastHideTimer);
  toastHideTimer = setTimeout(() => {
    toast.classList.remove('show');
  }, 4000);
}
