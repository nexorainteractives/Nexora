/* Nexora CMP — first-party consent manager.
 * Records cookie-consent decisions locally (consent receipt) and, when
 * consentApiUrl is configured, sends them to the Nexora Consent API where
 * the server attaches IP + user agent as proof of consent. The receipt is
 * "strictly necessary" data: it persists even when cookies are declined so
 * we can honor and prove the visitor's choice. */
(function () {
  'use strict';

  var RECEIPT_KEY = 'nexora_cmp_receipt';
  // Single source of truth lives in js/nexora-consent.js.
  var POLICY_VERSION = (window.NexoraConsent && window.NexoraConsent.POLICY_VERSION) || '2026-12-16';

  function apiBase() {
    try {
      var url = window._CONFIG && window._CONFIG.consentApiUrl;
      return url ? String(url).replace(/\/+$/, '') : '';
    } catch (e) { return ''; }
  }

  function uuid() {
    try { if (window.crypto && crypto.randomUUID) return crypto.randomUUID(); } catch (e) {}
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      var r = Math.random() * 16 | 0;
      return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
    });
  }

  function getReceipt() {
    try {
      var raw = localStorage.getItem(RECEIPT_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (e) { return null; }
  }

  function saveReceipt(receipt) {
    try { localStorage.setItem(RECEIPT_KEY, JSON.stringify(receipt)); } catch (e) {}
  }

  /* Record a consent decision. accepted: boolean. opts.page: label of where
     the decision was made. Returns a promise resolving to the local receipt;
     network failures are swallowed so the UI flow is never blocked. */
  function record(accepted, opts) {
    opts = opts || {};
    var prior = getReceipt();
    var receipt = {
      consentId: (prior && prior.consentId) || uuid(),
      choice: accepted ? 'accepted' : 'declined',
      policyVersion: POLICY_VERSION,
      ts: Date.now(),
    };
    saveReceipt(receipt);
    try { if (window.NexoraConsent) window.NexoraConsent.apply(accepted); } catch (e) {}

    var base = apiBase();
    if (!base) return Promise.resolve(receipt);

    var payload = {
      consentId: receipt.consentId,
      choice: receipt.choice,
      policyVersion: POLICY_VERSION,
      page: String(opts.page || (location && location.pathname) || '').slice(0, 200),
      domain: (location && location.hostname) || '',
    };

    return fetch(base + '/consent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      keepalive: true,
    }).catch(function () {}).then(function () { return receipt; });
  }

  window.NexoraCMP = {
    POLICY_VERSION: POLICY_VERSION,
    RECEIPT_KEY: RECEIPT_KEY,
    getReceipt: getReceipt,
    hasDecision: function () { var r = getReceipt(); return !!(r && r.policyVersion === POLICY_VERSION); },
    record: record,
  };
})();
