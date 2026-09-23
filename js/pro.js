/* Nexora Pro — tier state and gated-feature limits.
 *
 * SECURITY NOTE: This module is a UX helper only. Client-side `isPro`
 * is trivially bypassable via localStorage/devtools, so no paid feature
 * may rely on `NexoraPro.isActive()` alone. Real enforcement lives in
 * the backend Lambdas that own the feature:
 *   - Chatbot Lambda (c1dzon32al) — checks token + daily counter
 *   - nexora-link-finder Lambda   — checks token + cooldownUntil
 *   - Chatroom WebSocket Lambda   — checks token + roomUsers count
 * `authHeaders()` returns the Authorization + username headers those
 * Lambdas will read once they are updated to look up `isPro` on
 * NexoraUsers. Until then, this module returns free-tier limits for
 * everyone (safe default: no paid feature is unlocked without server
 * confirmation).
 *
 * The one exception is the custom-disguise UI: it is a pure-frontend
 * cosmetic feature (localStorage only, no backend cost) so its unlock
 * check is client-side by necessity.
 */
(function () {
  'use strict';

  if (window.NexoraPro && window.NexoraPro._initialized) return;

  var PRICE_USD = '$8.99';

  // When the user dismisses a nag we suppress the next scheduled nag for
  // 5 minutes so we don't dogpile them with the same modal.
  var _proNagSuppressedUntil = 0;
  var _proNagTimer = null;
  var NAG_INTERVAL_MS = 5 * 60 * 1000;

  var LIMITS = {
    free: Object.freeze({
      chatbotPerDay: 30,
      chatbotPerHour: 10,
      chatbotCooldownMs: 5000,
      linkFinderCooldownMs: 24 * 60 * 60 * 1000,  // 24 hours
      linkFinderPerSession: 5,
      chatroomMaxUsers: 10,
      customDisguise: false,
      adFree: false,
    }),
    pro: Object.freeze({
      chatbotPerDay: 250,
      chatbotPerHour: Infinity,
      chatbotCooldownMs: 0,
      linkFinderCooldownMs: 6 * 60 * 60 * 1000,   // 6 hours
      linkFinderPerSession: 10,
      chatroomMaxUsers: Infinity,
      customDisguise: true,
      adFree: true,
    }),
  };

  function getSession() {
    try {
      return (window.NexoraAuth && typeof window.NexoraAuth.getSession === 'function')
        ? window.NexoraAuth.getSession()
        : null;
    } catch (_) { return null; }
  }

  function isActive() {
    var s = getSession();
    if (!s || s.isPro !== true) return false;
    // If server sends an expiry, honor it (0 or missing = no expiry / lifetime).
    var exp = Number(s.proExpiresAt || 0);
    if (exp > 0 && exp < Date.now()) return false;
    return true;
  }

  function getTier() { return isActive() ? 'pro' : 'free'; }
  function getLimits() { return LIMITS[getTier()]; }

  var listeners = new Set();
  function onChange(cb) {
    if (typeof cb !== 'function') return function () {};
    listeners.add(cb);
    return function () { listeners.delete(cb); };
  }

  var lastTier = getTier();
  function emit() {
    var t = getTier();
    var changed = t !== lastTier;
    lastTier = t;
    listeners.forEach(function (fn) { try { fn(t, getLimits()); } catch (_) {} });
    if (changed) {
      try {
        document.dispatchEvent(new CustomEvent('nexora:pro-changed', { detail: { tier: t } }));
      } catch (_) {}
    }
  }

  // Subscribe to auth changes once auth.js is available.
  function wireAuth() {
    if (!window.NexoraAuth || typeof window.NexoraAuth.onAuthChange !== 'function') return false;
    window.NexoraAuth.onAuthChange(function () { emit(); });
    return true;
  }
  if (!wireAuth()) {
    var pollId = setInterval(function () {
      if (wireAuth()) clearInterval(pollId);
    }, 200);
    setTimeout(function () { clearInterval(pollId); }, 15000);
  }

  /**
   * Returns Authorization + X-Nexora-Username headers when the user is
   * logged in. Backend Lambdas should look up NexoraUsers[username] and
   * verify sessionToken match before honoring an isPro claim from the
   * client. Never grant Pro access based on client-side data alone.
   */
  function authHeaders() {
    var s = getSession();
    if (!s || !s.token) return {};
    return {
      'Authorization': 'Bearer ' + s.token,
      'X-Nexora-Username': String(s.username || ''),
    };
  }

  // ── Upgrade modal ────────────────────────────────────────────────────────
  var STYLE_ID = 'nexora-pro-styles';
  function ensureStyles() {
    if (document.getElementById(STYLE_ID)) return;
    var s = document.createElement('style');
    s.id = STYLE_ID;
    s.textContent = [
      '.nx-pro-modal-overlay{position:fixed;inset:0;z-index:5000;display:flex;',
      'align-items:center;justify-content:center;padding:24px;background:rgba(0,0,0,0.65);',
      'backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);opacity:0;',
      'visibility:hidden;transition:opacity .2s ease,visibility .2s ease;',
      'font-family:"Poppins",Arial,sans-serif;}',
      '.nx-pro-modal-overlay.open{opacity:1;visibility:visible;}',
      '.nx-pro-modal{position:relative;width:min(460px,100%);background:var(--surface,#14141c);',
      'border:1px solid rgba(255,255,255,0.08);border-radius:18px;padding:32px 28px 24px;',
      'box-shadow:0 24px 60px rgba(0,0,0,.45);transform:translateY(10px) scale(.98);',
      'transition:transform .2s ease;color:var(--text,#fff);}',
      '.nx-pro-modal-overlay.open .nx-pro-modal{transform:translateY(0) scale(1);}',
      '.nx-pro-close{position:absolute;top:14px;right:16px;width:32px;height:32px;',
      'border-radius:50%;background:transparent;color:var(--muted,#aaa);border:none;',
      'font-size:22px;line-height:1;cursor:pointer;transition:background .15s;}',
      '.nx-pro-close:hover{background:rgba(255,255,255,.08);color:var(--text,#fff);}',
      '.nx-pro-badge{display:inline-block;padding:4px 12px;border-radius:20px;',
      'background:var(--accent-gradient,linear-gradient(90deg,#ff4d00,#ff6a00));',
      'color:#fff;font-size:11px;font-weight:800;letter-spacing:1.5px;margin-bottom:12px;}',
      '.nx-pro-title{margin:0 0 8px;font-size:1.7rem;font-weight:800;',
      'background:var(--accent-gradient,linear-gradient(90deg,#ff4d00,#ff6a00));',
      '-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent;}',
      '.nx-pro-price{font-size:1.25rem;font-weight:700;color:var(--text,#fff);margin-bottom:18px;}',
      '.nx-pro-price span{font-size:.85rem;color:var(--muted,#999);font-weight:500;}',
      '.nx-pro-benefits{list-style:none;padding:0;margin:0 0 22px;display:flex;',
      'flex-direction:column;gap:10px;}',
      '.nx-pro-benefits li{position:relative;padding-left:28px;font-size:.95rem;',
      'color:var(--text,#fff);line-height:1.45;}',
      '.nx-pro-benefits li::before{content:"";position:absolute;left:0;top:2px;',
      'width:18px;height:18px;border-radius:50%;',
      'background:var(--accent-gradient,linear-gradient(135deg,#ff4d00,#ff6a00));',
      'box-shadow:0 0 12px rgba(255,77,0,.35);}',
      '.nx-pro-benefits li::after{content:"\\2713";position:absolute;left:4px;top:1px;',
      'color:#fff;font-size:12px;font-weight:800;}',
      '.nx-pro-cta{width:100%;padding:14px 20px;border-radius:12px;border:none;',
      'font-size:1rem;font-weight:700;cursor:pointer;color:#fff;',
      'background:var(--accent-gradient,linear-gradient(90deg,#ff4d00,#ff6a00));',
      'box-shadow:0 6px 20px var(--primary-shadow,rgba(212,85,10,0.5));',
      'transition:transform .15s,filter .15s;}',
      '.nx-pro-cta:hover:not(:disabled){transform:translateY(-1px);filter:brightness(1.05);}',
      '.nx-pro-cta:disabled{opacity:.55;cursor:not-allowed;}',
      '.nx-pro-cta-row{display:flex;gap:10px;align-items:stretch;}',
      '.nx-pro-cta-row .nx-pro-cta{flex:1;}',
      '.nx-pro-cta-secondary{padding:14px 18px;border-radius:12px;border:1px solid rgba(255,255,255,0.15);',
      'background:transparent;color:var(--muted,#aaa);font-weight:600;cursor:pointer;font-size:.95rem;',
      'transition:background .15s,color .15s;}',
      '.nx-pro-cta-secondary:hover{background:rgba(255,255,255,.05);color:var(--text,#fff);}',
      '.nx-pro-footnote{margin:14px 0 0;font-size:.78rem;color:var(--muted,#999);',
      'text-align:center;line-height:1.4;}',
      // Sidebar upgrade button matches the sidebar-bottom link layout so it
      // aligns with existing icons and collapses gracefully on narrow rails.
      '.nx-sidebar-tier{display:flex;align-items:center;gap:14px;padding:10px 14px;',
      'margin:4px 8px;border-radius:10px;color:var(--text,#fff);text-decoration:none;',
      'font-family:inherit;font-size:14px;font-weight:600;cursor:pointer;',
      'background:linear-gradient(90deg,color-mix(in srgb,var(--primary,#ff4d00) 18%,transparent),transparent 90%);',
      'border:1px solid color-mix(in srgb,var(--primary,#ff4d00) 25%,transparent);',
      'transition:background .15s,border-color .15s,transform .12s;}',
      '.nx-sidebar-tier:hover{background:linear-gradient(90deg,color-mix(in srgb,var(--primary,#ff4d00) 30%,transparent),color-mix(in srgb,var(--primary,#ff4d00) 5%,transparent) 90%);',
      'border-color:color-mix(in srgb,var(--primary,#ff4d00) 45%,transparent);}',
      '.nx-sidebar-tier i{color:var(--primary,#ff4d00);font-size:16px;flex-shrink:0;width:20px;text-align:center;',
      'filter:drop-shadow(0 0 6px color-mix(in srgb,var(--primary,#ff4d00) 55%,transparent));}',
      '.nx-sidebar-tier span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}',
    ].join('');
    document.head.appendChild(s);
  }

  function showUpgradeModal(opts) {
    opts = opts || {};
    ensureStyles();
    // Don't stack the buy-pro modal on top of the checkout modal.
    if (document.getElementById('nexora-pro-checkout')) return;
    // If a nag was recently dismissed and this call didn't override, skip.
    if (opts.respectDismiss && Date.now() < _proNagSuppressedUntil) return;
    var existing = document.getElementById('nexora-pro-modal');
    if (existing) { existing.classList.add('open'); return; }
    var overlay = document.createElement('div');
    overlay.id = 'nexora-pro-modal';
    overlay.className = 'nx-pro-modal-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'nx-pro-title');
    var reason = opts.reason ? '<p class="nx-pro-footnote" style="margin-bottom:14px;font-size:.9rem;color:var(--text,#fff);">' + escapeText(opts.reason) + '</p>' : '';
    overlay.innerHTML = [
      '<div class="nx-pro-modal" role="document">',
      '  <button class="nx-pro-close" aria-label="Close">&times;</button>',
      '  <div class="nx-pro-badge">PRO</div>',
      '  <h2 class="nx-pro-title" id="nx-pro-title">Nexora Pro</h2>',
      '  <div class="nx-pro-price">' + PRICE_USD + '<span> / month</span></div>',
      '  ' + reason,
      '  <ul class="nx-pro-benefits">',
      '    <li><b>250</b> AI messages per day &mdash; no cooldown</li>',
      '    <li>Link Finder: <b>10 links</b> per cycle, <b>6h</b> cooldown</li>',
      '    <li><b>Unlimited</b> Circle room size when you\u2019re the host</li>',
      '    <li><b>Custom tab disguise</b> &mdash; your own title + favicon</li>',
      '    <li><b>Ad-free</b> across the entire site</li>',
      '  </ul>',
      '  <div class="nx-pro-cta-row">',
      '    <button class="nx-pro-cta-secondary" id="nxProNoThanks">No thanks</button>',
      '    <button class="nx-pro-cta" id="nxProPurchase">Purchase</button>',
      '  </div>',
      '  <p class="nx-pro-footnote">Secure checkout by Stripe. Cancel anytime from the Billing Portal.</p>',
      '</div>',
    ].join('');
    document.body.appendChild(overlay);
    requestAnimationFrame(function () { overlay.classList.add('open'); });

    function close() {
      overlay.classList.remove('open');
      setTimeout(function () { if (overlay.parentNode) overlay.parentNode.removeChild(overlay); }, 220);
      document.removeEventListener('keydown', onEsc);
    }
    function dismiss() {
      // Dismissed nags suppress the periodic timer for 5 minutes so the
      // user isn't badgered every render.
      _proNagSuppressedUntil = Date.now() + 5 * 60 * 1000;
      close();
    }
    function onEsc(e) { if (e.key === 'Escape') dismiss(); }
    overlay.addEventListener('click', function (e) { if (e.target === overlay) dismiss(); });
    overlay.querySelector('.nx-pro-close').addEventListener('click', dismiss);
    overlay.querySelector('#nxProNoThanks').addEventListener('click', dismiss);
    overlay.querySelector('#nxProPurchase').addEventListener('click', function () {
      close();
      showCheckoutModal();
    });
    document.addEventListener('keydown', onEsc);
  }

  function escapeText(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }

  // ── Stripe Checkout (embedded, popup modal) ─────────────────────────────
  var _stripeSingleton = null;
  var _stripeJsPromise = null;
  var _activeElements = null; // Stripe Elements instance, for teardown
  var _activePaymentElement = null; // mounted Payment Element, for teardown

  function proApiBase() {
    try {
      var url = (window._CONFIG && window._CONFIG.proApiUrl) || '';
      return url ? String(url).replace(/\/+$/, '') : '';
    } catch (_) { return ''; }
  }
  function publishableKey() {
    try { return String((window._CONFIG && window._CONFIG.stripePublishableKey) || ''); }
    catch (_) { return ''; }
  }

  function loadStripeJs() {
    if (window.Stripe) return Promise.resolve(window.Stripe);
    if (_stripeJsPromise) return _stripeJsPromise;
    _stripeJsPromise = new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = 'https://js.stripe.com/v3/';
      s.async = true;
      s.onload = function () { window.Stripe ? resolve(window.Stripe) : reject(new Error('Stripe.js loaded but window.Stripe missing.')); };
      s.onerror = function () { reject(new Error('Failed to load Stripe.js.')); };
      document.head.appendChild(s);
    });
    return _stripeJsPromise;
  }

  function getStripe() {
    if (_stripeSingleton) return Promise.resolve(_stripeSingleton);
    var pk = publishableKey();
    if (!pk) return Promise.reject(new Error('Stripe publishable key is not configured. Set _CONFIG.stripePublishableKey in config.js.'));
    return loadStripeJs().then(function (Stripe) {
      _stripeSingleton = Stripe(pk);
      return _stripeSingleton;
    });
  }

  function isLoggedIn() {
    try {
      return !!(window.NexoraAuth && typeof window.NexoraAuth.isLoggedIn === 'function' && window.NexoraAuth.isLoggedIn());
    } catch (_) { return false; }
  }

  function ensureCheckoutStyles() {
    if (document.getElementById('nexora-pro-checkout-styles')) return;
    var s = document.createElement('style');
    s.id = 'nexora-pro-checkout-styles';
    s.textContent = [
      '@keyframes nx-co-pop-in{0%{opacity:0;transform:translateY(26px) scale(.92);}',
      '60%{opacity:1;transform:translateY(-4px) scale(1.015);}',
      '100%{opacity:1;transform:translateY(0) scale(1);}}',
      '@keyframes nx-co-slide-left-in{from{opacity:0;transform:translateX(-22px);}to{opacity:1;transform:translateX(0);}}',
      '@keyframes nx-co-slide-right-in{from{opacity:0;transform:translateX(22px);}to{opacity:1;transform:translateX(0);}}',
      '@keyframes nx-co-spin{to{transform:rotate(360deg);}}',
      '.nx-co-overlay{position:fixed;inset:0;z-index:5100;display:flex;align-items:center;',
      'justify-content:center;padding:24px;background:rgba(0,0,0,0.45);',
      'backdrop-filter:blur(26px) saturate(140%);-webkit-backdrop-filter:blur(26px) saturate(140%);',
      'opacity:0;visibility:hidden;transition:opacity .3s ease,visibility .3s ease;',
      'font-family:"Poppins",Arial,sans-serif;}',
      '.nx-co-overlay.open{opacity:1;visibility:visible;}',
      '.nx-co-modal{position:relative;width:min(920px,100%);max-height:92vh;overflow:hidden;',
      'background:color-mix(in srgb, var(--surface,#1a100d) 88%, transparent);',
      'backdrop-filter:blur(30px) saturate(160%);-webkit-backdrop-filter:blur(30px) saturate(160%);',
      'border:1px solid color-mix(in srgb, var(--text,#fff) 12%, transparent);',
      'border-radius:var(--radius,10px);box-shadow:0 30px 80px rgba(0,0,0,.5);',
      'transform:translateY(18px) scale(.94);opacity:0;',
      'transition:transform .22s cubic-bezier(.4,0,1,1),opacity .18s ease;color:var(--text,#fff);',
      'display:flex;flex-direction:column;}',
      '.nx-co-overlay.open .nx-co-modal{animation:nx-co-pop-in .5s cubic-bezier(.34,1.56,.64,1) both;}',
      '.nx-co-header{display:flex;align-items:center;gap:12px;padding:18px 22px;',
      'border-bottom:1px solid color-mix(in srgb, var(--text,#fff) 10%, transparent);flex-shrink:0;}',
      '.nx-co-back{background:transparent;border:none;color:var(--muted,#bdbdbd);cursor:pointer;',
      'display:inline-flex;align-items:center;gap:6px;font-size:14px;padding:6px 10px;border-radius:var(--radius,10px);',
      'transition:background .15s,color .15s;}',
      '.nx-co-back:hover{background:color-mix(in srgb, var(--text,#fff) 8%, transparent);color:var(--text,#fff);}',
      '.nx-co-title{margin:0 auto 0 8px;font-size:1.25rem;font-weight:800;color:var(--text,#fff);}',
      '.nx-co-close{width:34px;height:34px;border-radius:50%;background:transparent;color:var(--muted,#bdbdbd);',
      'border:none;font-size:22px;line-height:1;cursor:pointer;transition:background .15s;}',
      '.nx-co-close:hover{background:color-mix(in srgb, var(--text,#fff) 12%, transparent);color:var(--text,#fff);}',
      '.nx-co-body{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,300px);gap:0;',
      'overflow-y:auto;}',
      '@media (max-width:760px){.nx-co-body{grid-template-columns:1fr;}}',
      '.nx-co-payment{padding:22px 24px;min-height:520px;position:relative;opacity:0;}',
      '.nx-co-overlay.open .nx-co-payment{animation:nx-co-slide-left-in .45s ease .08s both;}',
      '.nx-co-plan{padding:22px 24px;border-left:1px solid color-mix(in srgb, var(--text,#fff) 10%, transparent);',
      'background:color-mix(in srgb, var(--surface-2,#1f1410) 55%, transparent);opacity:0;}',
      '.nx-co-overlay.open .nx-co-plan{animation:nx-co-slide-right-in .45s ease .14s both;}',
      '@media (max-width:760px){.nx-co-plan{border-left:none;border-top:1px solid color-mix(in srgb, var(--text,#fff) 10%, transparent);}}',
      '.nx-co-plan-label{font-size:11px;font-weight:800;letter-spacing:2px;color:var(--muted,#bdbdbd);}',
      '.nx-co-plan-name{margin:4px 0 10px;font-size:1.5rem;font-weight:800;color:var(--text,#fff);}',
      '.nx-co-plan-price{font-size:2.2rem;font-weight:800;color:var(--text,#fff);}',
      '.nx-co-plan-price span{font-size:.85rem;font-weight:500;color:var(--muted,#bdbdbd);}',
      '.nx-co-plan-cancel{font-size:12px;color:var(--muted,#bdbdbd);margin-top:4px;}',
      '.nx-co-plan-benefits{list-style:none;padding:0;margin:18px 0 0;display:flex;',
      'flex-direction:column;gap:10px;}',
      '.nx-co-plan-benefits li{position:relative;padding-left:26px;font-size:.9rem;line-height:1.4;',
      'color:var(--text,#fff);}',
      '.nx-co-plan-benefits li::before{content:"";position:absolute;left:0;top:2px;width:18px;height:18px;',
      'border-radius:50%;background:var(--accent-gradient,var(--primary,#d4550a));',
      'box-shadow:0 0 12px var(--primary-shadow,rgba(212,85,10,.35));}',
      '.nx-co-plan-benefits li::after{content:"\\2713";position:absolute;left:4px;top:1px;color:var(--on-primary,#fff);',
      'font-size:12px;font-weight:800;}',
      '.nx-co-plan-badges{margin-top:22px;padding-top:16px;border-top:1px solid color-mix(in srgb, var(--text,#fff) 10%, transparent);',
      'display:flex;flex-direction:column;gap:8px;font-size:12px;color:var(--muted,#bdbdbd);}',
      '.nx-co-plan-badges div{display:flex;align-items:center;gap:8px;}',
      '.nx-co-plan-badges .dot{width:6px;height:6px;border-radius:50%;background:var(--primary,#d4550a);',
      'box-shadow:0 0 6px var(--primary,#d4550a);}',
      '.nx-co-stripe-mount{width:100%;margin-bottom:18px;}',
      '.nx-co-pay-error{padding:10px 12px;border-radius:var(--radius,10px);font-size:13px;line-height:1.4;',
      'margin-bottom:14px;background:rgba(239,68,68,.12);color:#fecaca;border:1px solid rgba(239,68,68,.3);',
      'display:none;}',
      '.nx-co-pay-btn{width:100%;padding:14px 20px;border-radius:var(--radius,10px);border:none;font-size:1rem;',
      'font-weight:700;cursor:pointer;color:var(--on-primary,#fff);',
      'background:var(--accent-gradient,linear-gradient(90deg,#992f05,#d4550a));',
      'box-shadow:0 6px 20px var(--primary-shadow,rgba(212,85,10,.5));',
      'transition:transform .15s,filter .15s;}',
      '.nx-co-pay-btn:hover:not(:disabled){transform:translateY(-1px);filter:brightness(1.05);}',
      '.nx-co-pay-btn:disabled{opacity:.55;cursor:not-allowed;}',
      '.nx-co-msg{padding:14px 16px;border-radius:var(--radius,10px);font-size:14px;line-height:1.5;margin-bottom:12px;}',
      '.nx-co-msg.err{background:rgba(239,68,68,.12);color:#fecaca;border:1px solid rgba(239,68,68,.3);}',
      '.nx-co-msg.info{background:color-mix(in srgb, var(--text,#fff) 8%, transparent);color:var(--text,#fff);',
      'border:1px solid color-mix(in srgb, var(--text,#fff) 15%, transparent);}',
      '.nx-co-msg.ok{background:rgba(34,197,94,.12);color:#bbf7d0;border:1px solid rgba(34,197,94,.3);}',
      '.nx-co-signin-btn,.nx-co-retry-btn{margin-top:10px;padding:10px 18px;border-radius:var(--radius,10px);border:none;',
      'background:var(--accent-gradient,linear-gradient(90deg,#992f05,#d4550a));color:var(--on-primary,#fff);font-weight:700;',
      'cursor:pointer;font-size:14px;}',
      '.nx-co-spinner{width:28px;height:28px;border-radius:50%;border:3px solid color-mix(in srgb, var(--text,#fff) 20%, transparent);',
      'border-top-color:var(--primary,#d4550a);animation:nx-co-spin 1s linear infinite;',
      'display:inline-block;vertical-align:middle;margin-right:10px;}',
    ].join('');
    document.head.appendChild(s);
  }

  function closeCheckoutModal() {
    var overlay = document.getElementById('nexora-pro-checkout');
    if (!overlay) return;
    overlay.classList.remove('open');
    // Best-effort teardown of the mounted Payment Element so it doesn't keep
    // API connections alive after the modal closes.
    try {
      if (_activePaymentElement && typeof _activePaymentElement.unmount === 'function') {
        _activePaymentElement.unmount();
      }
    } catch (_) {}
    _activePaymentElement = null;
    _activeElements = null;
    setTimeout(function () { if (overlay.parentNode) overlay.parentNode.removeChild(overlay); }, 260);
  }

  function buildCheckoutShell() {
    ensureCheckoutStyles();
    var existing = document.getElementById('nexora-pro-checkout');
    if (existing) { existing.classList.add('open'); return existing; }

    var overlay = document.createElement('div');
    overlay.id = 'nexora-pro-checkout';
    overlay.className = 'nx-co-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'nx-co-title');
    overlay.innerHTML = [
      '<div class="nx-co-modal" role="document">',
      '  <div class="nx-co-header">',
      '    <button type="button" class="nx-co-back" data-action="back">',
      '      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"/></svg>',
      '      Back to plans',
      '    </button>',
      '    <h2 class="nx-co-title" id="nx-co-title">Checkout</h2>',
      '    <button type="button" class="nx-co-close" data-action="close" aria-label="Close">&times;</button>',
      '  </div>',
      '  <div class="nx-co-body">',
      '    <section class="nx-co-payment" id="nx-co-payment">',
      '      <div class="nx-co-msg info"><span class="nx-co-spinner"></span>Preparing checkout&hellip;</div>',
      '      <form id="nx-co-pay-form" style="display:none;">',
      '        <div class="nx-co-stripe-mount" id="nx-co-stripe-mount"></div>',
      '        <div class="nx-co-pay-error" id="nx-co-pay-error"></div>',
      '        <button type="submit" class="nx-co-pay-btn" id="nx-co-pay-btn">Subscribe &mdash; ' + PRICE_USD + '/mo</button>',
      '      </form>',
      '    </section>',
      '    <aside class="nx-co-plan">',
      '      <div class="nx-co-plan-label">YOUR PLAN</div>',
      '      <div class="nx-co-plan-name">Nexora Pro</div>',
      '      <div class="nx-co-plan-price">' + PRICE_USD + '<span> / month</span></div>',
      '      <div class="nx-co-plan-cancel">Cancel anytime · billed monthly</div>',
      '      <ul class="nx-co-plan-benefits">',
      '        <li><b>250</b> AI messages / day &mdash; no cooldown</li>',
      '        <li>Link Finder: <b>10 links</b> per cycle, <b>6h</b> cooldown</li>',
      '        <li><b>Unlimited</b> Circle room size when hosting</li>',
      '        <li>Custom tab <b>title + favicon</b></li>',
      '        <li><b>Ad-free</b> across the entire site</li>',
      '      </ul>',
      '      <div class="nx-co-plan-badges">',
      '        <div><span class="dot"></span> Secure payments by Stripe</div>',
      '        <div><span class="dot"></span> Encrypted end-to-end</div>',
      '        <div><span class="dot"></span> Cancel from Billing Portal</div>',
      '      </div>',
      '    </aside>',
      '  </div>',
      '</div>',
    ].join('');
    document.body.appendChild(overlay);
    requestAnimationFrame(function () { overlay.classList.add('open'); });

    overlay.addEventListener('click', function (e) {
      if (e.target === overlay) closeCheckoutModal();
      var act = e.target && e.target.closest ? e.target.closest('[data-action]') : null;
      if (act && (act.getAttribute('data-action') === 'close' || act.getAttribute('data-action') === 'back')) {
        closeCheckoutModal();
      }
    });
    function onEsc(e) {
      if (e.key === 'Escape') { closeCheckoutModal(); document.removeEventListener('keydown', onEsc); }
    }
    document.addEventListener('keydown', onEsc);
    return overlay;
  }

  function paymentPanel() { return document.getElementById('nx-co-payment'); }
  function setPaymentMessage(text, level) {
    var panel = paymentPanel();
    if (!panel) return;
    var form = panel.querySelector('#nx-co-pay-form');
    var existing = panel.querySelector('.nx-co-msg');
    if (existing) existing.remove();
    if (form) form.style.display = 'none';
    var el = document.createElement('div');
    el.className = 'nx-co-msg ' + (level || 'info');
    el.innerHTML = text;
    panel.insertBefore(el, form);
  }
  function clearMessagesShowForm() {
    var panel = paymentPanel();
    if (!panel) return;
    Array.prototype.slice.call(panel.querySelectorAll('.nx-co-msg')).forEach(function (n) { n.remove(); });
    var form = panel.querySelector('#nx-co-pay-form');
    if (form) form.style.display = '';
  }

  /**
   * Poll /auth/refresh until the session flips to isPro=true or timeout.
   * Stripe fires the webhook asynchronously so this may lag a checkout
   * completion by a couple of seconds. If we never see isPro flip we tell
   * the user to log out and back in and stop — better than looping forever.
   */
  function waitForProActivation(timeoutMs) {
    timeoutMs = timeoutMs || 20000;
    var start = Date.now();
    return new Promise(function (resolve) {
      function tick() {
        if (isActive()) return resolve(true);
        if (Date.now() - start >= timeoutMs) return resolve(false);
        // NexoraAuth.refreshSession() is the only safe way to hit
        // /auth/refresh: that endpoint rotates the session token
        // unconditionally on every call, and refreshSession() always
        // persists the new token (win or lose) before returning. A
        // hand-rolled fetch here previously only saved the token when the
        // response happened to report isPro=true, which left the client
        // holding a token the server had already invalidated — the next
        // request (e.g. reopening checkout) then failed with "Invalid
        // session". Never reimplement this refresh logic outside auth.js.
        var refresh = window.NexoraAuth && window.NexoraAuth.refreshSession;
        var doRefresh = typeof refresh === 'function' ? refresh() : null;
        Promise.resolve(doRefresh).then(function () {
          emit();
          if (isActive()) return resolve(true);
          setTimeout(tick, 2000);
        });
      }
      tick();
    });
  }

  async function createCheckoutSession() {
    var base = proApiBase();
    if (!base) throw new Error('Checkout is not configured yet (missing _CONFIG.proApiUrl).');
    var resp = await fetch(base + '/pro/checkout', {
      method: 'POST',
      headers: Object.assign({ 'Content-Type': 'application/json' }, authHeaders()),
      body: JSON.stringify({}),
    });
    var data = await resp.json().catch(function () { return {}; });
    if (!resp.ok) throw new Error(data && data.error ? data.error : ('Checkout API returned HTTP ' + resp.status));
    if (!data || !data.clientSecret) throw new Error('Checkout API response missing clientSecret.');
    return data.clientSecret;
  }

  // Reads a CSS custom property's resolved value so the Stripe Payment
  // Element (which needs literal color strings, not var()) always matches
  // whatever theme/light-dark scheme is active in css/_tokens.css.
  function cssVar(name, fallback) {
    try {
      var v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
      return v || fallback;
    } catch (_) { return fallback; }
  }
  function isLightScheme() {
    try { return document.documentElement.classList.contains('light-scheme') || document.body.classList.contains('light-scheme'); }
    catch (_) { return false; }
  }

  async function mountPaymentElement(clientSecret) {
    var stripe = await getStripe();
    var radius = cssVar('--radius', '10px');
    var primary = cssVar('--primary', '#d4550a');
    var pageBg = cssVar('--page-bg', '#0a0605');
    var text = cssVar('--text', '#f8e7e0');
    var muted = cssVar('--muted', '#c9a08a');
    var surface2 = cssVar('--surface-2', '#1f1410');
    // Full custom-styled Payment Element instead of Stripe's hosted/embedded
    // Checkout UI — follows the site's own theme tokens (css/_tokens.css)
    // and is laid out inside our own modal chrome, not Stripe's.
    var appearance = {
      theme: isLightScheme() ? 'stripe' : 'night',
      variables: {
        colorPrimary: primary,
        colorBackground: pageBg,
        colorText: text,
        colorTextSecondary: muted,
        colorDanger: '#ff6b6b',
        fontFamily: '"Poppins", Arial, sans-serif',
        borderRadius: radius,
      },
      rules: {
        // Accordion layout renders each payment method as its own button
        // that expands in place to reveal its fields.
        '.AccordionItem': { border: '1px solid ' + surface2, backgroundColor: surface2, borderRadius: radius },
        '.AccordionItem:hover': { color: primary },
        '.AccordionItem--selected': { borderColor: primary, backgroundColor: surface2 },
        '.Input': { backgroundColor: pageBg, border: '1px solid ' + surface2, color: text, borderRadius: radius },
        '.Input:focus': { border: '1px solid ' + primary, boxShadow: '0 0 0 1px ' + primary },
        '.Label': { color: text },
      },
    };
    var elements = stripe.elements({ clientSecret: clientSecret, appearance: appearance });
    var paymentElement = elements.create('payment', {
      // "Extending" expandable buttons for Card / Cash App Pay instead of a
      // row of tabs.
      layout: { type: 'accordion', defaultCollapsed: false, radios: false },
      // Overrides the mandate/consent text business name shown under the
      // card fields — otherwise Stripe falls back to the account's legal
      // name (with a "sandbox" suffix in test mode).
      business: { name: 'Su Ventures LLC (DBA "Nexora Interactives")' },
    });
    paymentElement.mount('#nx-co-stripe-mount');
    _activeElements = elements;
    _activePaymentElement = paymentElement;

    var form = document.getElementById('nx-co-pay-form');
    var errorBox = document.getElementById('nx-co-pay-error');
    var payBtn = document.getElementById('nx-co-pay-btn');
    if (form) {
      form.onsubmit = function (e) {
        e.preventDefault();
        submitPayment(stripe, elements, errorBox, payBtn);
      };
    }
    clearMessagesShowForm();
  }

  async function submitPayment(stripe, elements, errorBox, payBtn) {
    if (payBtn) { payBtn.disabled = true; payBtn.textContent = 'Processing\u2026'; }
    if (errorBox) { errorBox.style.display = 'none'; errorBox.textContent = ''; }

    var submitResult = await elements.submit();
    if (submitResult.error) {
      if (errorBox) { errorBox.textContent = submitResult.error.message || 'Please check your payment details.'; errorBox.style.display = ''; }
      if (payBtn) { payBtn.disabled = false; payBtn.textContent = 'Subscribe \u2014 ' + PRICE_USD + '/mo'; }
      return;
    }

    // redirect: 'if_required' keeps card payments on this page; Cash App Pay
    // still redirects (mobile) or shows its QR modal (desktop) because it
    // requires customer authentication regardless of this setting.
    var result = await stripe.confirmPayment({
      elements: elements,
      confirmParams: { return_url: window.location.href.split('?')[0].split('#')[0] },
      redirect: 'if_required',
    });

    if (result.error) {
      if (errorBox) { errorBox.textContent = result.error.message || 'Payment failed. Please try again.'; errorBox.style.display = ''; }
      if (payBtn) { payBtn.disabled = false; payBtn.textContent = 'Subscribe \u2014 ' + PRICE_USD + '/mo'; }
      return;
    }

    // No error doesn't mean paid — e.g. closing the Cash App Pay QR modal
    // without completing it resolves here with the PaymentIntent still in
    // requires_payment_method/requires_action, not succeeded/processing.
    // Only treat succeeded/processing as a real payment; anything else lets
    // the customer retry instead of falsely telling them Pro is activating.
    var status = result.paymentIntent && result.paymentIntent.status;
    if (status === 'succeeded' || status === 'processing') {
      await onPaymentConfirmed();
      return;
    }
    if (errorBox) { errorBox.textContent = 'Payment wasn\u2019t completed. You can try again.'; errorBox.style.display = ''; }
    if (payBtn) { payBtn.disabled = false; payBtn.textContent = 'Subscribe \u2014 ' + PRICE_USD + '/mo'; }
  }

  /** Shared success/pending messaging after a PaymentIntent confirms,
   *  whether that happened inline (card) or after a redirect back (Cash App). */
  async function onPaymentConfirmed() {
    setPaymentMessage(
      '<span class="nx-co-spinner"></span>Payment received. Activating Pro on your account&hellip;',
      'info'
    );
    var activated = await waitForProActivation(20000);
    if (activated) {
      setPaymentMessage(
        '<b>Pro is active on your account.</b><br>Enjoy 250 AI messages/day, 6h Link Finder cooldown, unlimited Circles, and custom disguise.<br><button type="button" class="nx-co-retry-btn" data-action="close">Close</button>',
        'ok'
      );
    } else {
      setPaymentMessage(
        'Payment confirmed. Your Pro benefits will activate within a minute. If they don\u2019t appear, log out and back in.<br><button type="button" class="nx-co-retry-btn" data-action="close">Close</button>',
        'info'
      );
    }
  }

  /** Runs on page load when returning from a redirect-based payment method
   *  (Cash App Pay on mobile navigates away and back via return_url). */
  function handleRedirectReturn() {
    var params = new URLSearchParams(window.location.search);
    var clientSecret = params.get('payment_intent_client_secret');
    if (!clientSecret) return;
    var cleanUrl = new URL(window.location.href);
    ['payment_intent', 'payment_intent_client_secret', 'redirect_status'].forEach(function (p) { cleanUrl.searchParams.delete(p); });
    window.history.replaceState({}, document.title, cleanUrl.toString());

    getStripe().then(function (stripe) {
      return stripe.retrievePaymentIntent(clientSecret);
    }).then(function (result) {
      var pi = result && result.paymentIntent;
      if (!pi) return;
      buildCheckoutShell();
      if (pi.status === 'succeeded' || pi.status === 'processing') {
        onPaymentConfirmed();
      } else if (pi.status === 'requires_payment_method') {
        setPaymentMessage(
          'Payment wasn\u2019t completed. You can try again below.<br><button type="button" class="nx-co-retry-btn" id="nx-co-retry-return">Try again</button>',
          'err'
        );
        var retry = document.getElementById('nx-co-retry-return');
        if (retry) retry.addEventListener('click', function () { showCheckoutModal(); });
      }
    }).catch(function () {});
  }
  if (/[?&]payment_intent_client_secret=/.test(window.location.search)) {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', handleRedirectReturn);
    } else {
      handleRedirectReturn();
    }
  }

  async function showCheckoutModal() {
    buildCheckoutShell();

    if (!isLoggedIn()) {
      setPaymentMessage(
        'Sign in or create a free Nexora account first so we can link Pro to it.<br>' +
        '<a class="nx-co-signin-btn" href="/account.html" style="display:inline-block;text-decoration:none;margin-top:10px;">Go to sign in / sign up</a>',
        'info'
      );
      return;
    }
    if (isActive()) {
      setPaymentMessage(
        '<b>Nexora Pro is already active on this account.</b><br>Manage or cancel from the Billing Portal in Settings &rarr; Nexora Pro.<br>' +
        '<button type="button" class="nx-co-retry-btn" data-action="close">Close</button>',
        'ok'
      );
      return;
    }
    if (!publishableKey() || !proApiBase()) {
      setPaymentMessage(
        'Checkout isn\u2019t configured yet.<br>' +
        'Owner: set <code>stripePublishableKey</code> and <code>proApiUrl</code> in <code>config.js</code>, then deploy <code>aws/pro-checkout</code>.',
        'err'
      );
      return;
    }

    try {
      var clientSecret = await createCheckoutSession();
      await mountPaymentElement(clientSecret);
    } catch (err) {
      var msg = err && err.message ? err.message : 'Something went wrong opening checkout.';
      setPaymentMessage(
        escapeText(msg) + '<br><button type="button" class="nx-co-retry-btn" id="nx-co-retry">Try again</button>',
        'err'
      );
      var retry = document.getElementById('nx-co-retry');
      if (retry) retry.addEventListener('click', function () { showCheckoutModal(); });
    }
  }

  // Open the Stripe Billing Portal so users can update payment method or cancel.
  async function openBillingPortal() {
    var base = proApiBase();
    if (!base) { alert('Billing portal not configured yet.'); return; }
    if (!isLoggedIn()) { alert('Sign in first to manage your subscription.'); return; }
    try {
      var resp = await fetch(base + '/pro/portal', {
        method: 'POST',
        headers: Object.assign({ 'Content-Type': 'application/json' }, authHeaders()),
        body: JSON.stringify({ returnUrl: location.origin + '/settings' })
      });
      var data = await resp.json().catch(function () { return {}; });
      if (!resp.ok || !data.url) throw new Error(data.error || ('Portal API returned HTTP ' + resp.status));
      window.open(data.url, '_blank', 'noopener,noreferrer');
    } catch (err) {
      alert('Could not open billing portal: ' + (err && err.message ? err.message : String(err)));
    }
  }

  // ── Sidebar tier button + periodic nag ──────────────────────────────────
  function ensureSidebarTierButton() {
    ensureStyles();
    var sidebar = document.querySelector('.sidebar-bottom');
    if (!sidebar) return;
    var btn = document.getElementById('nxSidebarTier');
    if (!btn) {
      btn = document.createElement('a');
      btn.id = 'nxSidebarTier';
      btn.href = '#';
      btn.className = 'nx-sidebar-tier';
      btn.setAttribute('role', 'button');
      btn.setAttribute('aria-label', 'Upgrade to Nexora Pro');
      // Font-Awesome up arrow (fa-arrow-up) — matches the fa icons already
      // used by the other sidebar-bottom links so it renders identically
      // when the rail collapses to icon-only mode.
      btn.innerHTML = '<i class="fas fa-arrow-up" aria-hidden="true"></i><span>Upgrade to Pro</span>';
      btn.addEventListener('click', function (e) {
        e.preventDefault();
        showCheckoutModal();
      });
      sidebar.appendChild(btn);
    }
    updateSidebarTierButton();
  }
  function updateSidebarTierButton() {
    var btn = document.getElementById('nxSidebarTier');
    if (!btn) return;
    // Pro users don't see the upgrade button at all — it's dead weight
    // for them and clutters the sidebar. Manage-billing lives in Settings.
    btn.style.display = isActive() ? 'none' : '';
  }
  function startNagTimer() {
    if (_proNagTimer) return;
    _proNagTimer = setInterval(function () {
      if (isActive()) return;
      if (Date.now() < _proNagSuppressedUntil) return;
      if (document.getElementById('nexora-pro-modal')) return;
      if (document.getElementById('nexora-pro-checkout')) return;
      // Skip while user is signing in / setting up
      if (document.getElementById('authModal') && document.getElementById('authModal').classList.contains('open')) return;
      if (document.getElementById('nexora-setup')) return;
      showUpgradeModal({ respectDismiss: true, reason: 'Unlock the full Nexora experience with Pro.' });
    }, NAG_INTERVAL_MS);
  }

  function bootstrapUI() {
    // Sidebar lives only on the SPA shell (index.html). Skip on standalone
    // pages (they'll redirect into the shell anyway).
    if (document.querySelector('.sidebar-bottom')) {
      ensureSidebarTierButton();
    }
    startNagTimer();
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootstrapUI, { once: true });
  } else {
    bootstrapUI();
  }
  document.addEventListener('nexora:pro-changed', updateSidebarTierButton);

  window.NexoraPro = {
    _initialized: true,
    PRICE_USD: PRICE_USD,
    LIMITS: LIMITS,
    isActive: isActive,
    getTier: getTier,
    getLimits: getLimits,
    onChange: onChange,
    authHeaders: authHeaders,
    showUpgradeModal: showUpgradeModal,
    showCheckoutModal: showCheckoutModal,
    closeCheckoutModal: closeCheckoutModal,
    openBillingPortal: openBillingPortal,
  };
})();
