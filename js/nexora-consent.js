/* Nexora consent gate — load synchronously, BEFORE the Google tag.
 *
 * - Basic Google Analytics measurement always runs (analytics_storage granted).
 * - Google advertising features (ad_storage, ad_user_data, ad_personalization,
 *   which also covers Google signals and ads personalization) stay denied
 *   until the visitor accepts cookies for the current policy version.
 * - The rev.iq ad script (/js/nx.js, falling back to js.rev.iq) only loads
 *   after acceptance.
 *
 * The decision itself is recorded by js/nexora-cmp.js, which calls
 * NexoraConsent.apply(accepted) when the visitor chooses. */
(function () {
  'use strict';

  if (window.NexoraConsent) { window.NexoraConsent.loadAds(); return; }

  // Bump this whenever the legal documents change: visitors are asked again
  // and ads stay off until they accept the new version.
  var POLICY_VERSION = '2026-12-16';
  var RECEIPT_KEY = 'nexora_cmp_receipt';
  var AD_SCRIPT = '/js/nx.js';
  var AD_FALLBACK = '//js.rev.iq/thenexoraproject.xyz';

  window.dataLayer = window.dataLayer || [];
  if (typeof window.gtag !== 'function') {
    window.gtag = function () { window.dataLayer.push(arguments); };
  }

  function adsAllowed() {
    try {
      var r = JSON.parse(localStorage.getItem(RECEIPT_KEY) || 'null');
      return !!(r && r.choice === 'accepted' && r.policyVersion === POLICY_VERSION);
    } catch (e) { return false; }
  }

  function adState(granted) {
    var v = granted ? 'granted' : 'denied';
    return { ad_storage: v, ad_user_data: v, ad_personalization: v };
  }

  var allowed = adsAllowed();
  var defaults = adState(allowed);
  defaults.analytics_storage = 'granted';
  defaults.functionality_storage = 'granted';
  defaults.security_storage = 'granted';
  window.gtag('consent', 'default', defaults);
  window.gtag('set', 'ads_data_redaction', !allowed);

  var adsLoaded = false;
  function loadAds() {
    if (adsLoaded || !adsAllowed()) return;
    adsLoaded = true;
    var s = document.createElement('script');
    s.src = AD_SCRIPT;
    s.defer = true;
    s.onerror = function () {
      var f = document.createElement('script');
      f.src = AD_FALLBACK;
      document.head.appendChild(f);
    };
    (document.head || document.documentElement).appendChild(s);
  }

  function apply(accepted) {
    window.gtag('consent', 'update', adState(!!accepted));
    window.gtag('set', 'ads_data_redaction', !accepted);
    if (accepted) loadAds();
  }

  window.NexoraConsent = {
    POLICY_VERSION: POLICY_VERSION,
    adsAllowed: adsAllowed,
    loadAds: loadAds,
    apply: apply,
  };

  loadAds();
})();
