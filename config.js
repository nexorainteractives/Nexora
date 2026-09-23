/* ───────────────────────────────────────────────────────────
 * Nexora storage shim — must run BEFORE anything below uses
 * localStorage/sessionStorage. Some browsers (Edge tracking-prevention,
 * sandboxed iframes, private mode) make the very ACT of accessing
 * `window.localStorage` throw a SecurityError. We swap in an in-memory
 * Storage implementation in that case so the rest of the site keeps
 * working without try/catch around every call site.
 * ─────────────────────────────────────────────────────────── */
(function () {
  function probe(kind) {
    try {
      var s = window[kind];
      if (!s) return false;
      var k = '__nx_storage_probe__';
      s.setItem(k, '1');
      s.removeItem(k);
      return true;
    } catch (_) { return false; }
  }
  function makeMem() {
    var data = Object.create(null);
    return {
      get length() { return Object.keys(data).length; },
      key: function (i) { var k = Object.keys(data); return i >= 0 && i < k.length ? k[i] : null; },
      getItem: function (k) { k = String(k); return Object.prototype.hasOwnProperty.call(data, k) ? data[k] : null; },
      setItem: function (k, v) { data[String(k)] = String(v); },
      removeItem: function (k) { delete data[String(k)]; },
      clear: function () { data = Object.create(null); },
    };
  }
  function install(kind) {
    if (probe(kind)) return false;
    var shim = makeMem();
    try { Object.defineProperty(window, kind, { value: shim, configurable: true, writable: false }); }
    catch (_) { try { window[kind] = shim; } catch (__) {} }
    return true;
  }
  var fL = install('localStorage');
  var fS = install('sessionStorage');
  if (fL || fS) {
    try {
      console.warn('[NexoraStorageShim] Native ' +
        (fL && fS ? 'localStorage + sessionStorage' : fL ? 'localStorage' : 'sessionStorage') +
        ' blocked by browser. Using in-memory fallback.');
    } catch (_) {}
  }
})();

var _CONFIG = {
  // Views API Configuration - Replace with your AWS API Gateway URL
  viewsApiUrl: "https://8hxm0uu86k.execute-api.us-east-2.amazonaws.com",
  // Auth API Configuration - User authentication and data sync
  authApiUrl: "https://8hxm0uu86k.execute-api.us-east-2.amazonaws.com",
  // Admin API Configuration
  adminApiUrl: "https://8hxm0uu86k.execute-api.us-east-2.amazonaws.com",
  // Consent API (Nexora CMP) — records cookie-consent receipts
  consentApiUrl: "https://8gh6xn42gj.execute-api.us-east-2.amazonaws.com",
  // Link Finder AI API Configuration — Replace with your deployed API Gateway URL
  linkFinderApiUrl: "https://8tz5t8akcd.execute-api.us-east-2.amazonaws.com",
  // Nexora Pro checkout API (Stripe). Set after deploying aws/pro-checkout.
  proApiUrl: "https://zzbwtz3lme.execute-api.us-east-2.amazonaws.com",
  // Stripe publishable key. SAFE to expose in client code — this is the pk_test_ / pk_live_ key,
  // never the secret sk_ key. Live mode as of 2026-09-23; roll back to pk_test_ if testing again.
  stripePublishableKey: "pk_live_51Tyk4JCItob7as1gdOldXOdZXQK8dshd8dKYJhgZPS5AGr8ji0mdUbJ6LuetqW7dkUVe9OWMz1MH8NiieEqCnX8R003eIUsJt6"
};

