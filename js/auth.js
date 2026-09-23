/**
 * Nexora Authentication Service
 * Handles user authentication, session management, and cloud data sync
 */
(function() {
  'use strict';

  // Prevent double initialization
  if (window.NexoraAuth && window.NexoraAuth._initialized) {
    console.log('[NexoraAuth] Already initialized, skipping');
    return;
  }

  const AUTH_API_URL = (typeof _CONFIG !== 'undefined' && _CONFIG.authApiUrl) 
    || 'https://8hxm0uu86k.execute-api.us-east-2.amazonaws.com';

  const SESSION_KEY = 'nexora.auth.session';

  // Session state
  let currentSession = null;
  let syncTimer = null;
  let authListeners = [];
  let authResolved = false; // true once initial auto-login attempt has settled

  const CREDENTIALS_KEY = 'nexora.auth.credentials';

  /**
   * Initialize auth service
   */
  function init() {
    console.log('[NexoraAuth] Initializing...');
    
    // Try to auto-login with saved credentials
    const savedCreds = getSavedCredentials();
    if (savedCreds) {
      console.log('[NexoraAuth] Found saved session for:', savedCreds.username);
      autoRefresh(savedCreds.username, savedCreds.token).finally(() => {
        authResolved = true;
        notifyListeners();
      });
    } else {
      console.log('[NexoraAuth] No saved credentials found');
      authResolved = true;
      notifyListeners();
    }
    
    window.addEventListener('storage', handleStorageChange);
  }

  /**
   * Get saved session token from localStorage
   */
  function getSavedCredentials() {
    try {
      const stored = localStorage.getItem(CREDENTIALS_KEY);
      if (stored) {
        return JSON.parse(stored);
      }
    } catch (e) {
      console.error('[NexoraAuth] Failed to load credentials:', e);
    }
    return null;
  }

  /**
   * Save session token to localStorage (no password stored)
   */
  function saveCredentials(username, token) {
    try {
      localStorage.setItem(CREDENTIALS_KEY, JSON.stringify({ username, token }));
    } catch (e) {
      console.error('[NexoraAuth] Failed to save credentials:', e);
    }
  }

  /**
   * Clear saved credentials
   */
  function clearCredentials() {
    localStorage.removeItem(CREDENTIALS_KEY);
  }

  /**
   * Auto-refresh session using stored token (no password needed)
   */
  async function autoRefresh(username, token) {
    if (!token) {
      // Old localStorage format had {username, password} — migrate by logging in with the password.
      const creds = getSavedCredentials();
      if (creds && creds.password) {
        console.log('[NexoraAuth] Migrating old credential format for:', username);
        try {
          const result = await apiRequest('/auth/login', 'POST', { username: creds.username, password: creds.password });
          if (result.success) {
            saveCredentials(result.username, result.token);
            currentSession = {
              username: result.username,
              displayName: result.displayName,
              token: result.token,
              isAdmin: result.isAdmin || false,
              email: result.email || null,
              emailVerified: !!result.emailVerified,
              twoFAEnabled: !!result.twoFAEnabled,
              isPro: result.isPro === true,
              proExpiresAt: Number(result.proExpiresAt) || 0
            };
            console.log('[NexoraAuth] Migrated to token-only session for:', result.username);
            startAutoSync();
          } else {
            clearCredentials();
            currentSession = null;
          }
        } catch (e) {
          console.error('[NexoraAuth] Migration login failed:', e);
          clearCredentials();
          currentSession = null;
        }
      } else {
        clearCredentials();
        currentSession = null;
      }
      return;
    }
    try {
      const result = await apiRequest('/auth/refresh', 'POST', { username, token });
      if (result.success) {
        // Check ban status silently
        try {
          const banCheck = await checkBanStatus(username);
          if (banCheck && banCheck.banned && banCheck.type !== 'mute') {
            console.warn('[NexoraAuth] User is banned, clearing session');
            clearCredentials();
            currentSession = null;
            return;
          }
        } catch (_) { /* proceed if ban check fails */ }

        // Store the new token (old one is invalidated)
        saveCredentials(result.username, result.token);
        currentSession = {
          username: result.username,
          displayName: result.displayName,
          token: result.token,
          isAdmin: result.isAdmin || false,
          email: result.email || null,
          emailVerified: !!result.emailVerified,
          twoFAEnabled: !!result.twoFAEnabled,
          isPro: result.isPro === true,
          proExpiresAt: Number(result.proExpiresAt) || 0
        };
        console.log('[NexoraAuth] Session refreshed for:', username);
        startAutoSync();
      } else {
        // Token rejected (expired or invalid)
        clearCredentials();
        currentSession = null;
      }
    } catch (e) {
      console.error('[NexoraAuth] Auto-refresh failed:', e);
      clearCredentials();
      currentSession = null;
    }
  }

  /**
   * Clear session and saved credentials
   */
  function clearSession() {
    currentSession = null;
    localStorage.removeItem(SESSION_KEY);
    clearCredentials(); // Also clear saved username/password
    stopAutoSync();
    notifyListeners();
  }

  /**
   * Publicly re-run autoRefresh for the current session. /auth/refresh
   * rotates the session token unconditionally server-side, so this must be
   * the only code path callers use to hit that endpoint — it always
   * persists the new token via autoRefresh's own saveCredentials call and
   * notifies listeners, unlike a hand-rolled fetch that only reacts to part
   * of the response (a mismatch there is what caused stale tokens to 401
   * with "Invalid session" on the next request).
   */
  async function refreshSession() {
    if (!currentSession) return false;
    await autoRefresh(currentSession.username, currentSession.token);
    notifyListeners();
    return currentSession !== null;
  }

  /**
   * Handle storage changes from other tabs.
   *
   * IMPORTANT: When another tab rotates the session token via /auth/refresh,
   * it writes the new token to CREDENTIALS_KEY. We must NOT call /auth/refresh
   * again here — that would rotate the token a second time and invalidate the
   * one the other tab is holding. Just adopt the freshly-stored token in
   * memory so any in-flight requests in this tab use the latest token too.
   */
  function handleStorageChange(e) {
    if (e.key !== CREDENTIALS_KEY) return;
    const creds = getSavedCredentials();
    if (creds && creds.token) {
      if (currentSession && currentSession.username === creds.username) {
        currentSession.token = creds.token;
      } else {
        // First time we're seeing this user in this tab — adopt minimal session
        // and verify lazily via the existing auto-sync interval (no refresh).
        // isPro is left false here on purpose: cross-tab adoption should never
        // grant Pro until the next refresh call confirms it with the server.
        currentSession = {
          username: creds.username,
          displayName: creds.username,
          token: creds.token,
          isAdmin: false,
          isPro: false,
          proExpiresAt: 0
        };
        notifyListeners();
        startAutoSync();
      }
    } else {
      currentSession = null;
      stopAutoSync();
      notifyListeners();
    }
  }

  /**
   * Register auth state listener
   */
  function onAuthChange(callback) {
    authListeners.push(callback);
    // Only call immediately if auth has already resolved
    if (authResolved) callback(currentSession);
    return () => {
      authListeners = authListeners.filter(cb => cb !== callback);
    };
  }

  /**
   * Notify all auth listeners
   */
  function notifyListeners() {
    authListeners.forEach(cb => {
      try { cb(currentSession); } catch (e) { console.error(e); }
    });
  }

  /**
   * API request helper
   */
  async function apiRequest(endpoint, method, body = null) {
    const url = `${AUTH_API_URL}${endpoint}`;
    const options = {
      method,
      headers: { 'Content-Type': 'application/json' }
    };
    if (body) {
      options.body = JSON.stringify(body);
    }

    const response = await fetch(url, options);
    const data = await response.json();

    if (!response.ok) {
      throw new Error(data.error || 'Request failed');
    }

    return data;
  }

  /**
   * Register new user
   * @param {boolean} reloadAfterRegister - Whether to reload after registration
   */
  async function register(username, password, reloadAfterRegister = false) {
    const result = await apiRequest('/auth/register', 'POST', { username, password });
    if (result.success) {
      // Save token for auto-refresh (no password stored)
      saveCredentials(result.username, result.token);
      
      currentSession = {
        username: result.username,
        displayName: result.displayName,
        token: result.token,
        isAdmin: result.isAdmin || false,
        email: null,
        emailVerified: false,
        twoFAEnabled: false,
        isPro: result.isPro === true,
        proExpiresAt: Number(result.proExpiresAt) || 0
      };
      notifyListeners();
      
      // Save current local data to cloud immediately
      await saveCloudData();
      startAutoSync();
      
      if (reloadAfterRegister) {
        setTimeout(() => {
          const currentRoute = window.location.pathname;
          window.location.replace('/?route=' + encodeURIComponent(currentRoute));
        }, 500);
      }
    }
    return result;
  }

  /**
   * Login user. Accepts either a username or an email address as the
   * identifier. If the account has 2FA enabled, this resolves with
   * { requires2FA: true, username, pendingToken } instead of completing
   * the login — call verifyTwoFactor() with the emailed code to finish.
   * @param {boolean} reloadAfterLogin - Whether to reload the page after applying cloud data
   */
  async function login(username, password, reloadAfterLogin = true) {
    const result = await apiRequest('/auth/login', 'POST', { username, password });

    if (result.requires2FA) {
      return result;
    }

    if (result.success) {
      // Check if user is banned before completing login
      try {
        const banCheck = await checkBanStatus(result.username);
        if (banCheck && banCheck.banned) {
          const reason = banCheck.reason || 'No reason given';
          const expires = banCheck.expiresAt
            ? 'Expires: ' + new Date(banCheck.expiresAt).toLocaleString()
            : 'Permanent';
          throw new Error(`Your account is ${banCheck.type === 'mute' ? 'muted' : 'banned'}. Reason: ${reason} (${expires})`);
        }
      } catch (banErr) {
        if (banErr.message.includes('banned') || banErr.message.includes('muted')) throw banErr;
        // If ban check fails (network issue), allow login to proceed
        console.warn('[NexoraAuth] Ban check failed, proceeding:', banErr.message);
      }

      // Save token for auto-refresh (no password stored)
      saveCredentials(result.username, result.token);
      
      currentSession = {
        username: result.username,
        displayName: result.displayName,
        token: result.token,
        isAdmin: result.isAdmin || false,
        email: result.email || null,
        emailVerified: !!result.emailVerified,
        twoFAEnabled: !!result.twoFAEnabled,
        isPro: result.isPro === true,
        proExpiresAt: Number(result.proExpiresAt) || 0
      };
      notifyListeners();
      
      // Load cloud data after login
      const cloudData = await loadCloudData();
      
      // Reload page to apply all settings (theme, cloaking, etc.)
      if (reloadAfterLogin && cloudData && Object.keys(cloudData).length > 0) {
        // Small delay to show success message before reload
        // Use SPA-aware redirect instead of reload to avoid server resolving
        // standalone HTML files (e.g. settings.html) instead of the SPA shell
        setTimeout(() => {
          const currentRoute = window.location.pathname;
          window.location.replace('/?route=' + encodeURIComponent(currentRoute));
        }, 500);
      } else {
        startAutoSync();
      }
    }
    return result;
  }

  /**
   * Complete a login that required a 2FA code.
   * @param {boolean} reloadAfterLogin - Whether to reload the page after applying cloud data
   */
  async function verifyTwoFactor(username, pendingToken, code, reloadAfterLogin = true) {
    const result = await apiRequest('/auth/2fa/verify', 'POST', { username, pendingToken, code });

    if (result.success) {
      try {
        const banCheck = await checkBanStatus(result.username);
        if (banCheck && banCheck.banned) {
          const reason = banCheck.reason || 'No reason given';
          const expires = banCheck.expiresAt
            ? 'Expires: ' + new Date(banCheck.expiresAt).toLocaleString()
            : 'Permanent';
          throw new Error(`Your account is ${banCheck.type === 'mute' ? 'muted' : 'banned'}. Reason: ${reason} (${expires})`);
        }
      } catch (banErr) {
        if (banErr.message.includes('banned') || banErr.message.includes('muted')) throw banErr;
        console.warn('[NexoraAuth] Ban check failed, proceeding:', banErr.message);
      }

      saveCredentials(result.username, result.token);

      currentSession = {
        username: result.username,
        displayName: result.displayName,
        token: result.token,
        isAdmin: result.isAdmin || false,
        email: result.email || null,
        emailVerified: !!result.emailVerified,
        twoFAEnabled: !!result.twoFAEnabled,
        isPro: result.isPro === true,
        proExpiresAt: Number(result.proExpiresAt) || 0
      };
      notifyListeners();

      const cloudData = await loadCloudData();

      if (reloadAfterLogin && cloudData && Object.keys(cloudData).length > 0) {
        setTimeout(() => {
          const currentRoute = window.location.pathname;
          window.location.replace('/?route=' + encodeURIComponent(currentRoute));
        }, 500);
      } else {
        startAutoSync();
      }
    }
    return result;
  }

  /**
   * Resend the pending 2FA sign-in code.
   */
  async function resendTwoFactorCode(username, pendingToken) {
    return apiRequest('/auth/2fa/resend', 'POST', { username, pendingToken });
  }

  /**
   * Enable or disable two-factor authentication (requires a verified email).
   */
  async function toggleTwoFactor(enabled) {
    if (!currentSession) throw new Error('Not logged in');
    const result = await apiRequest('/auth/2fa/toggle', 'POST', {
      username: currentSession.username,
      token: currentSession.token,
      enabled
    });
    if (result.success) {
      currentSession = { ...currentSession, twoFAEnabled: result.twoFAEnabled };
      notifyListeners();
    }
    return result;
  }

  /**
   * Send a verification code to a new email address.
   */
  async function startEmailVerification(email) {
    if (!currentSession) throw new Error('Not logged in');
    return apiRequest('/auth/email/start', 'POST', {
      username: currentSession.username,
      token: currentSession.token,
      email
    });
  }

  /**
   * Confirm an email address using the emailed code.
   */
  async function confirmEmailVerification(code) {
    if (!currentSession) throw new Error('Not logged in');
    const result = await apiRequest('/auth/email/confirm', 'POST', {
      username: currentSession.username,
      token: currentSession.token,
      code
    });
    if (result.success) {
      currentSession = { ...currentSession, email: result.email, emailVerified: true };
      notifyListeners();
    }
    return result;
  }

  /**
   * Remove the verified email from the account (also disables 2FA).
   */
  async function removeEmail() {
    if (!currentSession) throw new Error('Not logged in');
    const result = await apiRequest('/auth/email/remove', 'POST', {
      username: currentSession.username,
      token: currentSession.token
    });
    if (result.success) {
      currentSession = { ...currentSession, email: null, emailVerified: false, twoFAEnabled: false };
      notifyListeners();
    }
    return result;
  }

  /**
   * Check if a user is banned via admin API
   */
  async function checkBanStatus(username) {
    const adminApi = (typeof _CONFIG !== 'undefined' && _CONFIG.adminApiUrl) || '';
    if (!adminApi) return null;
    const resp = await fetch(`${adminApi}/bans/check?username=${encodeURIComponent(username)}`);
    if (!resp.ok) return null;
    return resp.json();
  }

  /**
   * Verify current session
   */
  async function verifySession() {
    if (!currentSession) return false;
    try {
      const url = `${AUTH_API_URL}/auth/verify`;
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: currentSession.username,
          token: currentSession.token
        })
      });
      
      const result = await response.json();
      console.log('[NexoraAuth] Verify response:', result);
      
      // Check for valid: true (server returns 200 for both valid and invalid)
      return result.valid === true;
    } catch (e) {
      // Network error - don't clear session, might be temporary
      console.log('[NexoraAuth] Network error during verification, keeping session');
      return true; // Keep session on network errors
    }
  }

  /**
   * Logout user
   */
  async function logout() {
    if (currentSession) {
      try {
        await apiRequest('/auth/logout', 'POST', {
          username: currentSession.username,
          token: currentSession.token
        });
      } catch (e) {
        console.error('Logout request failed:', e);
      }
    }
    clearSession();
  }

  /**
   * Change password
   */
  async function changePassword(currentPassword, newPassword) {
    if (!currentSession) throw new Error('Not logged in');
    
    const result = await apiRequest('/auth/password', 'PUT', {
      username: currentSession.username,
      token: currentSession.token,
      currentPassword,
      newPassword
    });

    if (result.success) {
      // Update stored token
      saveCredentials(currentSession.username, result.token);
      
      currentSession = {
        ...currentSession,
        token: result.token
      };
      notifyListeners();
    }
    return result;
  }

  /**
   * Change username
   */
  async function changeUsername(newUsername) {
    if (!currentSession) throw new Error('Not logged in');
    
    const result = await apiRequest('/auth/username', 'PUT', {
      username: currentSession.username,
      token: currentSession.token,
      newUsername
    });

    if (result.success) {
      // Update stored credentials with new username + new token
      saveCredentials(result.username, result.token);
      
      currentSession = {
        username: result.username,
        displayName: result.displayName,
        token: result.token,
        isAdmin: currentSession.isAdmin,
        email: currentSession.email || null,
        emailVerified: !!currentSession.emailVerified,
        twoFAEnabled: !!currentSession.twoFAEnabled,
        isPro: currentSession.isPro === true,
        proExpiresAt: Number(currentSession.proExpiresAt) || 0
      };
      notifyListeners();
    }
    return result;
  }

  /**
   * Get current session
   */
  function getSession() {
    return currentSession;
  }

  /**
   * Check if user is logged in
   */
  function isLoggedIn() {
    return currentSession !== null;
  }

  /**
   * Get all local data to sync
   */
  function getLocalData() {
    const data = {};
    const keysToSync = [
      'settings.theme',
      'settings.colorScheme',
      'settings.aboutBlank',
      'settings.disguise',
      'settings.faviconData',
      'settings.customTitle',
      'settings.panicKey',
      'settings.panicUrl',
      'settings.particles',
      'settings.performancePreset',
      'settings.mouseTracking',
      'settings.animations',
      'settings.glow',
      'settings.blur',
      'settings.transforms',
      'proxServer',
      'firstVisit',
      'nexora_disguise',
      'nexora_favicon'
    ];

    keysToSync.forEach(key => {
      const value = localStorage.getItem(key);
      if (value !== null) {
        data[key] = value;
      }
    });

    // Also get any game-related data
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      // Exclude session/credentials keys from cloud sync to prevent overwriting new session with old one
      if (key && key !== SESSION_KEY && key !== CREDENTIALS_KEY && (key.startsWith('game.') || key.startsWith('nexora.'))) {
        data[key] = localStorage.getItem(key);
      }
    }

    return data;
  }

  /**
   * Apply cloud data to local storage
   */
  function applyCloudData(data) {
    if (!data || typeof data !== 'object') return;
    
    Object.keys(data).forEach(key => {
      // Never overwrite the session or credentials from cloud data
      if (key === SESSION_KEY || key === CREDENTIALS_KEY) return;
      localStorage.setItem(key, data[key]);
    });

    // Dispatch event to notify other components of data change
    window.dispatchEvent(new CustomEvent('nexora:datasynced', { detail: data }));
  }

  /**
   * Save data to cloud
   */
  let dataDirty = false;
  async function saveCloudData() {
    if (!currentSession) return;

    const data = getLocalData();
    
    try {
      await apiRequest('/data/save', 'POST', {
        username: currentSession.username,
        token: currentSession.token,
        data
      });
      dataDirty = false;
      console.log('Data synced to cloud');
    } catch (e) {
      console.error('Failed to sync data:', e);
    }
  }

  /**
   * Load data from cloud
   */
  async function loadCloudData() {
    if (!currentSession) return null;

    try {
      const result = await apiRequest('/data/load', 'POST', {
        username: currentSession.username,
        token: currentSession.token
      });
      
      if (result.success && result.data) {
        applyCloudData(result.data);
        return result.data;
      }
    } catch (e) {
      console.error('Failed to load cloud data:', e);
    }
    return null;
  }

  /**
   * Start auto-sync.
   * Sync is fully event-driven: localStorage writes trigger a debounced push
   * and beforeunload flushes anything unsent. The old 60s polling interval
   * posted the entire localStorage every minute per logged-in tab — that was
   * the single largest source of API Gateway requests. Do NOT reintroduce it.
   */
  function startAutoSync() {
    stopAutoSync();
    // One initial push so pre-login local changes reach the cloud
    saveCloudData();
  }

  /**
   * Stop auto-sync timer
   */
  function stopAutoSync() {
    if (syncTimer) {
      clearInterval(syncTimer);
      syncTimer = null;
    }
  }

  /**
   * Manually trigger sync
   */
  async function sync() {
    await saveCloudData();
  }

  // Debounced sync for settings changes - triggers on every localStorage change
  let debouncedSyncTimer = null;
  function debouncedSync() {
    if (!currentSession) return;
    dataDirty = true;
    if (debouncedSyncTimer) clearTimeout(debouncedSyncTimer);
    debouncedSyncTimer = setTimeout(() => {
      saveCloudData();
    }, 2000); // Batch rapid changes into one request
  }

  // Listen for localStorage changes to auto-sync
  // Using a safer approach that doesn't break localStorage.setItem
  const originalSetItem = localStorage.setItem.bind(localStorage);
  localStorage.setItem = function(key, value) {
    originalSetItem(key, value);
    // Trigger debounced sync for settings changes (but not the session/credentials keys)
    if (key !== SESSION_KEY && key !== CREDENTIALS_KEY && 
        (key.startsWith('settings.') || key.startsWith('nexora') || key.startsWith('game.') || key === 'proxServer' || key === 'firstVisit')) {
      debouncedSync();
    }
  };

  // Also track removals
  const originalRemoveItem = localStorage.removeItem.bind(localStorage);
  localStorage.removeItem = function(key) {
    originalRemoveItem(key);
    if (key !== SESSION_KEY && key !== CREDENTIALS_KEY && 
        (key.startsWith('settings.') || key.startsWith('nexora') || key.startsWith('game.') || key === 'proxServer')) {
      debouncedSync();
    }
  };

  // Initialize on load
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  // Save before unload — only when there are unsent changes
  window.addEventListener('beforeunload', () => {
    if (currentSession && dataDirty) {
      // Use sendBeacon for reliable last-moment sync
      const data = {
        username: currentSession.username,
        token: currentSession.token,
        data: getLocalData()
      };
      navigator.sendBeacon(`${AUTH_API_URL}/data/save`, JSON.stringify(data));
      dataDirty = false;
    }
  });

  /**
   * Check if current user is an admin
   */
  function isAdmin() {
    return currentSession?.isAdmin === true;
  }

  // Export to window
  window.NexoraAuth = {
    _initialized: true,
    get authResolved() { return authResolved; },
    register,
    login,
    verifyTwoFactor,
    resendTwoFactorCode,
    toggleTwoFactor,
    startEmailVerification,
    confirmEmailVerification,
    removeEmail,
    logout,
    changePassword,
    changeUsername,
    getSession,
    isLoggedIn,
    isAdmin,
    onAuthChange,
    refreshSession,
    saveCloudData,
    loadCloudData,
    sync,
    verifySession
  };

})();
