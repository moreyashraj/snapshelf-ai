import { 
  createUserWithEmailAndPassword, 
  signInWithEmailAndPassword, 
  signInWithPopup, 
  signOut, 
  onAuthStateChanged,
  updateProfile,
  sendPasswordResetEmail,
  verifyPasswordResetCode,
  confirmPasswordReset
} from 'firebase/auth';
import { auth, googleProvider } from './firebase-config.js';

document.addEventListener('DOMContentLoaded', () => {
  const currentPath = window.location.pathname;

  // Run action code redirect check on auth pages
  if (currentPath.includes('login.html') || currentPath.includes('signup.html')) {
    checkActionCodeRedirect();
  }

  // Only initialize form handlers on relevant auth pages
  if (document.querySelector('.password-toggle')) {
    initPasswordToggles();
  }
  if (document.getElementById('loginForm') || document.getElementById('signupForm') || document.getElementById('forgotPasswordLink')) {
    initAuthForms();
  }
  if (document.getElementById('resetPasswordContainer')) {
    initPasswordResetPage();
  }
  if (document.getElementById('googleLoginBtn') || document.getElementById('googleSignupBtn')) {
    initGoogleButtons();
  }
  if (document.getElementById('logoutBtn')) {
    initLogoutButtons();
  }

  // Initialize deterministic, non-racing authentication state guard
  initAuthStateGuard();
});

/**
 * Checks if the user landed on login.html or signup.html with Firebase Auth action code
 * (e.g. from password reset email with mode=resetPassword), and forwards to reset-password.html.
 */
function checkActionCodeRedirect() {
  const currentPath = window.location.pathname;
  if (currentPath.includes('reset-password.html')) return;

  const urlParams = new URLSearchParams(window.location.search);
  const mode = urlParams.get('mode');
  const oobCode = urlParams.get('oobCode') || urlParams.get('code');

  if (mode === 'resetPassword' && oobCode) {
    console.log('[SnapShelf Auth] Detected password reset action code in URL. Redirecting to reset-password.html...');
    window.location.replace(`/reset-password.html?mode=resetPassword&oobCode=${encodeURIComponent(oobCode)}`);
  }
}

/* Password Visibility Toggle */
function initPasswordToggles() {
  const toggleButtons = document.querySelectorAll('.password-toggle');

  toggleButtons.forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      const input = btn.previousElementSibling;
      if (!input) return;

      const type = input.getAttribute('type') === 'password' ? 'text' : 'password';
      input.setAttribute('type', type);

      const svg = btn.querySelector('svg');
      if (type === 'text') {
        svg.innerHTML = `
          <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
          <line x1="1" y1="1" x2="23" y2="23" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>
        `;
      } else {
        svg.innerHTML = `
          <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
          <circle cx="12" cy="12" r="3" stroke="currentColor" stroke-width="2"/>
        `;
      }
    });
  });
}

/* Auth Forms Submission (Login & Signup) */
function initAuthForms() {
  const loginForm = document.getElementById('loginForm');
  const signupForm = document.getElementById('signupForm');
  const forgotBtn = document.getElementById('forgotPasswordLink');

  // LOGIN FORM
  if (loginForm) {
    loginForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const email = document.getElementById('loginEmail')?.value.trim();
      const password = document.getElementById('loginPassword')?.value;
      const submitBtn = document.getElementById('loginSubmitBtn');

      if (!email || !password) {
        showToast('Please enter both email and password.', true);
        return;
      }

      setButtonLoading(submitBtn, true, 'Signing in...');

      try {
        const userCredential = await signInWithEmailAndPassword(auth, email, password);
        
        // Ensure auth state is completely settled
        if (typeof auth.authStateReady === 'function') {
          await auth.authStateReady();
        }
        if (userCredential.user) {
          await userCredential.user.getIdToken(true);
        }

        showToast('✨ Signed in successfully! Redirecting...');
        window.location.replace('/dashboard.html');
      } catch (error) {
        setButtonLoading(submitBtn, false, 'Sign In');
        showToast(`⚠️ ${getFriendlyErrorMessage(error)}`, true);
      }
    });
  }

  // SIGNUP FORM
  if (signupForm) {
    signupForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = document.getElementById('signupName')?.value.trim();
      const email = document.getElementById('signupEmail')?.value.trim();
      const password = document.getElementById('signupPassword')?.value;
      const confirmPassword = document.getElementById('signupConfirmPassword')?.value;
      const submitBtn = document.getElementById('signupSubmitBtn');

      if (!email || !password) {
        showToast('Please enter both email and password.', true);
        return;
      }

      if (password.length < 8) {
        showToast('Password must be at least 8 characters long.', true);
        return;
      }

      if (password !== confirmPassword) {
        showToast('Passwords do not match. Please verify.', true);
        return;
      }

      setButtonLoading(submitBtn, true, 'Creating Account...');

      try {
        const userCredential = await createUserWithEmailAndPassword(auth, email, password);
        if (name && userCredential.user) {
          await updateProfile(userCredential.user, { displayName: name });
        }

        // Ensure auth state is completely settled
        if (typeof auth.authStateReady === 'function') {
          await auth.authStateReady();
        }

        if (userCredential.user) {
          const idToken = await userCredential.user.getIdToken(true);
          // Pre-initialize user profile document via server endpoint
          try {
            await fetch('/api/user-status', {
              headers: { 'Authorization': `Bearer ${idToken}` }
            });
          } catch (_) {}
        }

        showToast('✨ Account created successfully! Loading studio...');
        window.location.replace('/dashboard.html');
      } catch (error) {
        setButtonLoading(submitBtn, false, 'Create Account');
        showToast(`⚠️ ${getFriendlyErrorMessage(error)}`, true);
      }
    });
  }

  // FORGOT PASSWORD FLOW
  if (forgotBtn) {
    forgotBtn.addEventListener('click', async (e) => {
      e.preventDefault();
      const emailInput = document.getElementById('loginEmail');
      const email = emailInput?.value.trim();

      if (!email) {
        showToast('⚠️ Please enter your email address in the Email field above first.', true);
        if (emailInput) {
          emailInput.focus();
        }
        return;
      }

      showToast('📩 Sending password reset email...');
      try {
        const actionCodeSettings = {
          url: `${window.location.origin}/reset-password.html`,
          handleCodeInApp: true,
        };

        try {
          await sendPasswordResetEmail(auth, email, actionCodeSettings);
        } catch (settingsErr) {
          console.warn('[SnapShelf Auth] Standard reset email fallback:', settingsErr);
          await sendPasswordResetEmail(auth, email);
        }

        showToast(`✨ Password reset link sent to ${email}! Please check your inbox.`);
      } catch (error) {
        showToast(`⚠️ ${getFriendlyErrorMessage(error)}`, true);
      }
    });
  }

  // Terms and Privacy links
  const termsLink = document.getElementById('termsLink');
  const privacyLink = document.getElementById('privacyLink');

  if (termsLink) {
    termsLink.addEventListener('click', (e) => {
      e.preventDefault();
      showToast('📄 Terms of Service documentation is pending legal finalization.');
    });
  }

  if (privacyLink) {
    privacyLink.addEventListener('click', (e) => {
      e.preventDefault();
      showToast('🔒 Privacy Policy documentation is pending legal finalization.');
    });
  }
}

/**
 * Dedicated Password Reset Page Handler (/reset-password.html)
 * Verifies oobCode with Firebase Auth and confirms password changes.
 */
async function initPasswordResetPage() {
  const container = document.getElementById('resetPasswordContainer');
  if (!container) return;

  const loadingState = document.getElementById('resetLoadingState');
  const invalidState = document.getElementById('resetInvalidState');
  const invalidMsg = document.getElementById('resetInvalidMsg');
  const formState = document.getElementById('resetPasswordForm');
  const successState = document.getElementById('resetSuccessState');
  const emailDisplay = document.getElementById('resetEmailDisplay');
  const headerTitle = document.getElementById('resetHeaderTitle');
  const headerSubtitle = document.getElementById('resetHeaderSubtitle');

  const urlParams = new URLSearchParams(window.location.search);
  const oobCode = urlParams.get('oobCode') || urlParams.get('code');

  // Case 1: No reset code provided in the URL
  if (!oobCode) {
    if (loadingState) loadingState.style.display = 'none';
    if (invalidState) invalidState.style.display = 'flex';
    if (invalidMsg) {
      invalidMsg.textContent = 'No password reset code found in the link. Please request a new password reset link from the login page.';
    }
    if (headerTitle) headerTitle.textContent = 'Invalid Reset Link';
    if (headerSubtitle) headerSubtitle.textContent = 'A valid security token is required to set a new password.';
    return;
  }

  // Case 2: Verify the reset code with Firebase Auth
  let verifiedEmail = '';
  try {
    verifiedEmail = await verifyPasswordResetCode(auth, oobCode);
    console.log(`[SnapShelf Auth] Password reset code verified successfully for: ${verifiedEmail}`);

    if (loadingState) loadingState.style.display = 'none';
    if (formState) formState.style.display = 'flex';
    if (emailDisplay) emailDisplay.textContent = verifiedEmail;
    if (headerTitle) headerTitle.textContent = 'Set New Password';
    if (headerSubtitle) headerSubtitle.textContent = `Enter a new password for ${verifiedEmail}.`;
  } catch (verifyErr) {
    console.error('[SnapShelf Auth] Failed to verify password reset code:', verifyErr);
    if (loadingState) loadingState.style.display = 'none';
    if (invalidState) invalidState.style.display = 'flex';
    if (headerTitle) headerTitle.textContent = 'Link Expired or Invalid';
    if (headerSubtitle) headerSubtitle.textContent = 'This password reset link can no longer be used.';

    if (invalidMsg) {
      if (verifyErr?.code === 'auth/expired-action-code') {
        invalidMsg.textContent = 'This password reset link has expired. Password reset links expire after a short time. Please request a new link.';
      } else {
        invalidMsg.textContent = 'This password reset link is invalid or has already been used. Please request a fresh reset link.';
      }
    }
    return;
  }

  // Case 3: Handle Form Submission and Password Update
  if (formState) {
    formState.addEventListener('submit', async (e) => {
      e.preventDefault();
      const newPassword = document.getElementById('newPassword')?.value;
      const confirmPassword = document.getElementById('confirmNewPassword')?.value;
      const submitBtn = document.getElementById('resetSubmitBtn');

      if (!newPassword || newPassword.length < 6) {
        showToast('⚠️ Password must be at least 6 characters long.', true);
        return;
      }

      if (newPassword !== confirmPassword) {
        showToast('⚠️ Passwords do not match. Please re-enter.', true);
        return;
      }

      setButtonLoading(submitBtn, true, 'Updating Password...');

      try {
        await confirmPasswordReset(auth, oobCode, newPassword);
        console.log(`[SnapShelf Auth] Password successfully reset for: ${verifiedEmail}`);

        if (formState) formState.style.display = 'none';
        if (successState) successState.style.display = 'flex';
        if (headerTitle) headerTitle.textContent = 'Password Updated';
        if (headerSubtitle) headerSubtitle.textContent = 'Your new credentials are active.';

        showToast('✨ Password reset successful! You can now sign in.');
      } catch (confirmErr) {
        console.error('[SnapShelf Auth] Failed to confirm password reset:', confirmErr);
        setButtonLoading(submitBtn, false, 'Save New Password');
        showToast(`⚠️ ${getFriendlyErrorMessage(confirmErr)}`, true);
      }
    });
  }
}

let isGoogleSigningIn = false;

/* Google OAuth Sign-in */
function initGoogleButtons() {
  const googleBtns = document.querySelectorAll('.btn-google, #googleLoginBtn, #googleSignupBtn');
  googleBtns.forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.preventDefault();
      if (isGoogleSigningIn) return;
      isGoogleSigningIn = true;
      setButtonLoading(btn, true, 'Opening Google Sign-in...');

      try {
        const userCredential = await signInWithPopup(auth, googleProvider);
        if (typeof auth.authStateReady === 'function') {
          await auth.authStateReady();
        }

        if (userCredential.user) {
          const idToken = await userCredential.user.getIdToken(true);
          try {
            await fetch('/api/user-status', {
              headers: { 'Authorization': `Bearer ${idToken}` }
            });
          } catch (_) {}
        }

        showToast('🌐 Signed in with Google! Redirecting...');
        window.location.replace('/dashboard.html');
      } catch (error) {
        if (error?.code === 'auth/unauthorized-domain') {
          showUnauthorizedDomainModal();
        } else if (error?.code !== 'auth/popup-closed-by-user' && error?.code !== 'auth/cancelled-popup-request') {
          showToast(`⚠️ Google Auth failed: ${getFriendlyErrorMessage(error)}`, true);
        }
      } finally {
        isGoogleSigningIn = false;
        setButtonLoading(btn, false, 'Continue with Google');
      }
    });
  });
}

/**
 * Interactive Modal for Firebase Authorized Domain Configuration
 * Built via DOM APIs (no unsafe innerHTML interpolation).
 */
function showUnauthorizedDomainModal() {
  let modal = document.getElementById('unauthorizedDomainModal');
  const currentDomain = window.location.hostname;
  const projectId = 'snapshelf-ai-da397';
  const firebaseSettingsUrl = `https://console.firebase.google.com/project/${projectId}/authentication/settings`;

  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'unauthorizedDomainModal';
    modal.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.82);backdrop-filter:blur(12px);display:flex;align-items:center;justify-content:center;z-index:9999;padding:20px;';

    const card = document.createElement('div');
    card.style.cssText = 'background:linear-gradient(180deg,rgba(22,22,32,0.98) 0%,rgba(12,12,18,0.99) 100%);border:1px solid rgba(255,255,255,0.12);border-radius:20px;max-width:520px;width:100%;padding:32px;box-shadow:0 20px 50px rgba(0,0,0,0.9);color:#fff;font-family:inherit;';

    const header = document.createElement('div');
    header.style.cssText = 'display:flex;align-items:flex-start;justify-content:space-between;margin-bottom:20px;';

    const titleGroup = document.createElement('div');
    const h3 = document.createElement('h3');
    h3.style.cssText = 'margin:0;font-size:1.15rem;font-weight:700;color:#fff;';
    h3.textContent = 'Authorize Domain in Firebase';
    const sub = document.createElement('p');
    sub.style.cssText = 'margin:3px 0 0 0;font-size:0.85rem;color:#94a3b8;';
    sub.textContent = 'Google Sign-In security check';
    titleGroup.appendChild(h3);
    titleGroup.appendChild(sub);

    const closeBtn = document.createElement('button');
    closeBtn.id = 'closeAuthDomainModalBtn';
    closeBtn.type = 'button';
    closeBtn.textContent = '✕';
    closeBtn.style.cssText = 'background:none;border:none;color:#94a3b8;cursor:pointer;padding:4px 8px;font-size:18px;border-radius:8px;';

    header.appendChild(titleGroup);
    header.appendChild(closeBtn);

    const desc = document.createElement('p');
    desc.style.cssText = 'font-size:0.9rem;color:#cbd5e1;line-height:1.5;margin-bottom:18px;';
    desc.textContent = "Firebase requires your app's current domain to be whitelisted under Authorized Domains in your Firebase Console.";

    const domainBox = document.createElement('div');
    domainBox.style.cssText = 'background:rgba(0,0,0,0.4);border:1px solid rgba(255,255,255,0.08);border-radius:12px;padding:14px 16px;margin-bottom:20px;';
    const domainLabel = document.createElement('div');
    domainLabel.style.cssText = 'font-size:0.75rem;text-transform:uppercase;letter-spacing:0.05em;color:#94a3b8;margin-bottom:6px;font-weight:600;';
    domainLabel.textContent = 'Your Current Domain';
    const domainRow = document.createElement('div');
    domainRow.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:10px;';
    const domainCode = document.createElement('code');
    domainCode.id = 'domainCodeText';
    domainCode.style.cssText = 'font-family:monospace;font-size:0.875rem;color:#93c5fd;word-break:break-all;';
    domainCode.textContent = currentDomain;
    const copyBtn = document.createElement('button');
    copyBtn.id = 'copyDomainBtn';
    copyBtn.type = 'button';
    copyBtn.style.cssText = 'background:rgba(255,255,255,0.12);border:1px solid rgba(255,255,255,0.2);color:#fff;font-size:0.8rem;font-weight:600;padding:6px 12px;border-radius:8px;cursor:pointer;white-space:nowrap;';
    copyBtn.textContent = 'Copy';
    domainRow.appendChild(domainCode);
    domainRow.appendChild(copyBtn);
    domainBox.appendChild(domainLabel);
    domainBox.appendChild(domainRow);

    const actions = document.createElement('div');
    actions.style.cssText = 'display:flex;gap:12px;flex-wrap:wrap;';
    const consoleLink = document.createElement('a');
    consoleLink.href = firebaseSettingsUrl;
    consoleLink.target = '_blank';
    consoleLink.rel = 'noopener noreferrer';
    consoleLink.style.cssText = 'flex:1;text-align:center;background:#0071E3;color:#fff;padding:10px 18px;border-radius:10px;font-weight:600;font-size:0.9rem;text-decoration:none;display:flex;align-items:center;justify-content:center;';
    consoleLink.textContent = 'Open Firebase Console';
    const dismissBtn = document.createElement('button');
    dismissBtn.id = 'dismissAuthDomainModalBtn';
    dismissBtn.type = 'button';
    dismissBtn.style.cssText = 'background:rgba(255,255,255,0.08);border:1px solid rgba(255,255,255,0.12);color:#e2e8f0;padding:10px 18px;border-radius:10px;font-weight:600;font-size:0.9rem;cursor:pointer;';
    dismissBtn.textContent = 'Sign In with Email';
    actions.appendChild(consoleLink);
    actions.appendChild(dismissBtn);

    card.appendChild(header);
    card.appendChild(desc);
    card.appendChild(domainBox);
    card.appendChild(actions);
    modal.appendChild(card);
    document.body.appendChild(modal);

    const closeModal = () => {
      modal.style.display = 'none';
    };

    closeBtn.addEventListener('click', closeModal);
    dismissBtn.addEventListener('click', closeModal);
    modal.addEventListener('click', (e) => {
      if (e.target === modal) closeModal();
    });

    copyBtn.addEventListener('click', () => {
      navigator.clipboard.writeText(currentDomain).then(() => {
        copyBtn.textContent = 'Copied!';
        setTimeout(() => {
          copyBtn.textContent = 'Copy';
        }, 2000);
      }).catch(() => {
        showToast(`Domain: ${currentDomain}`);
      });
    });
  } else {
    modal.style.display = 'flex';
  }
}

/* Logout Handling */
function initLogoutButtons() {
  const logoutBtns = document.querySelectorAll('#logoutBtn, .btn-logout');
  logoutBtns.forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.preventDefault();
      try {
        await signOut(auth);
        showToast('Logged out successfully.');
        window.location.replace('/login.html');
      } catch (error) {
        showToast(`Logout failed: ${error.message}`, true);
      }
    });
  });
}

/**
 * Deterministic Authentication State Guard:
 * Eliminates race conditions by waiting for Firebase Auth's initial state resolution (authStateReady).
 * Handles:
 * - Protected pages (/dashboard.html): Redirects unauthenticated users to /login.html
 * - Public auth pages (/login.html, /signup.html): Redirects already-authenticated users to /dashboard.html
 */
async function initAuthStateGuard() {
  const currentPath = window.location.pathname;
  const isDashboardPage = currentPath.includes('dashboard.html');
  const isAuthPage = currentPath.includes('login.html') || currentPath.includes('signup.html');

  // Wait for Firebase to finish reading persisted credentials from storage
  if (typeof auth.authStateReady === 'function') {
    await auth.authStateReady();
  }

  const initialUser = auth.currentUser;

  // Case 1: Protected page access by unauthenticated user
  if (isDashboardPage && !initialUser) {
    console.log('[SnapShelf Auth Guard] Unauthenticated session on dashboard. Redirecting to login...');
    window.location.replace('/login.html');
    return;
  }

  // Case 2: Public auth page access by already-authenticated user
  if (isAuthPage && initialUser) {
    const urlParams = new URLSearchParams(window.location.search);
    const mode = urlParams.get('mode');
    if (mode !== 'resetPassword') {
      console.log('[SnapShelf Auth Guard] Authenticated session on login/signup page. Redirecting to dashboard...');
      window.location.replace('/dashboard.html');
      return;
    }
  }

  // Ongoing real-time subscription for live sign-out events (e.g. from sidebar or other tabs)
  onAuthStateChanged(auth, (user) => {
    const activePath = window.location.pathname;
    if (activePath.includes('dashboard.html') && !user) {
      console.log('[SnapShelf Auth Guard] User signed out while on dashboard. Redirecting to login...');
      window.location.replace('/login.html');
    }
  });
}

function setButtonLoading(btn, isLoading, text) {
  if (!btn) return;
  if (isLoading) {
    btn.disabled = true;
    btn.dataset.originalHtml = btn.innerHTML;
    btn.textContent = '';
    const spinner = document.createElement('span');
    spinner.className = 'spinner';
    spinner.style.cssText = 'width:16px;height:16px;border-width:2px;margin-right:8px;display:inline-block;';
    btn.appendChild(spinner);
    btn.appendChild(document.createTextNode(text));
  } else {
    btn.disabled = false;
    btn.innerHTML = btn.dataset.originalHtml || text;
  }
}

/* User-friendly Firebase Error Messages */
function getFriendlyErrorMessage(error) {
  const code = error?.code || '';
  const message = error?.message || String(error || '');

  if (message.includes('Pending promise was never set') || message.includes('INTERNAL ASSERTION FAILED')) {
    return 'Sign-in window was closed. Please click to try again.';
  }
  if (code === 'auth/cancelled-popup-request') {
    return 'Sign-in request was cancelled.';
  }

  switch (code) {
    case 'auth/user-not-found':
      return 'No account found with this email.';
    case 'auth/wrong-password':
      return 'Incorrect password. Please try again.';
    case 'auth/invalid-credential':
      return 'Invalid email or password.';
    case 'auth/email-already-in-use':
      return 'An account with this email address already exists.';
    case 'auth/weak-password':
      return 'Password should be at least 6 characters.';
    case 'auth/invalid-email':
      return 'Please enter a valid email address.';
    case 'auth/popup-closed-by-user':
      return 'Sign-in popup was closed.';
    case 'auth/expired-action-code':
      return 'This password reset link has expired. Please request a new one.';
    case 'auth/invalid-action-code':
      return 'This password reset link is invalid or has already been used.';
    case 'auth/unauthorized-domain':
      return `Domain not authorized for Google Sign-in. Add "${window.location.hostname}" to Authorized Domains in Firebase Console.`;
    case 'auth/operation-not-allowed':
      return 'Email/Password sign-in is disabled in Firebase Console. Enable "Email/Password" under Firebase Authentication > Sign-in method, or continue with Google.';
    default:
      return error?.message || 'Authentication failed. Please try again.';
  }
}

/* Helper Toast Notification */
function showToast(message, isError = false) {
  let toast = document.getElementById('authToast');

  if (!toast) {
    toast = document.createElement('div');
    toast.id = 'authToast';
    toast.className = 'toast-notification';
    document.body.appendChild(toast);
  }

  toast.textContent = message;
  toast.classList.add('show');

  setTimeout(() => {
    toast.classList.remove('show');
  }, 4000);
}

export { auth, googleProvider, showToast };
