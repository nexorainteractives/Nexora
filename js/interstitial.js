/**
 * Nexora game interstitial.
 *
 * Shows a full-screen ad (rev.iq slot "interstitial-1") before a game starts.
 *
 * Frequency rule:
 *  - Normally an interstitial shows before every game.
 *  - If the player left the previous game quickly (under MIN_PLAY_MS), the
 *    interstitial is postponed so people hopping between games aren't hit
 *    with an ad every few seconds.
 *  - A postponed interstitial can't wait forever: after MAX_DEFERRED games in
 *    a row were skipped, the next one shows regardless.
 *
 * Play time is measured with a heartbeat that ticks while a game iframe is on
 * screen and the tab is visible, so time spent on other pages doesn't count.
 * State lives in localStorage so a page refresh doesn't reset the count.
 */
(function () {
  if (window.NexoraInterstitial) return;

  var SLOT_NAME      = 'interstitial-1';
  var MIN_PLAY_MS    = 60 * 1000; // a game counts as "played" after 1 minute
  var MAX_DEFERRED   = 5;         // show at most 5 games after an early quit
  var CLOSE_DELAY_S  = 5;         // seconds before the player can close the ad
  var NO_FILL_WAIT_MS = 4000;     // give up on an empty slot after this long
  var BEAT_MS        = 5000;
  var STORE_KEY      = 'nexora_interstitial';

  function load() {
    try { return JSON.parse(localStorage.getItem(STORE_KEY)) || {}; } catch (e) { return {}; }
  }
  function save(s) {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(s)); } catch (e) { /* storage blocked */ }
  }

  // Heartbeat: records the last moment a game was actually on screen.
  setInterval(function () {
    if (document.visibilityState !== 'visible') return;
    if (!document.querySelector('.game-iframe')) return;
    var s = load();
    if (!s.startedAt) return;
    s.lastActiveAt = Date.now();
    save(s);
  }, BEAT_MS);

  // Decide whether this game start should show an interstitial.
  function shouldShow(s) {
    if (!s.startedAt) return true; // first game we know about
    var played = (s.lastActiveAt || s.startedAt) - s.startedAt;
    if (played >= MIN_PLAY_MS) return true;
    return (s.deferred || 0) + 1 >= MAX_DEFERRED;
  }

  function adsAvailable() {
    // rev.iq creates window.reviq; if an ad blocker stopped it, skip quietly.
    return !!window.reviq;
  }

  var CSS = '' +
    '.nx-inter{position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;' +
      'background:rgba(5,5,12,.82);backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px);animation:nxInterIn .25s ease both}' +
    '@keyframes nxInterIn{from{opacity:0}to{opacity:1}}' +
    '.nx-inter-card{position:relative;display:flex;flex-direction:column;align-items:center;gap:12px;max-width:calc(100vw - 32px);' +
      'max-height:calc(100vh - 32px);padding:16px 16px 18px;border-radius:16px;background:var(--g-surface,#14141f);' +
      'border:1px solid var(--glass-border,rgba(255,255,255,.08));box-shadow:0 20px 60px rgba(0,0,0,.5)}' +
    '.nx-inter-top{display:flex;align-items:center;justify-content:space-between;align-self:stretch;gap:16px;' +
      'font:600 12px/1 system-ui,sans-serif;letter-spacing:.06em;text-transform:uppercase;color:var(--g-muted,#9a9ab0)}' +
    '.nx-inter-close{font:600 13px/1 system-ui,sans-serif;text-transform:none;letter-spacing:0;padding:8px 14px;border-radius:999px;' +
      'border:1px solid var(--glass-border,rgba(255,255,255,.12));background:transparent;color:var(--g-text,#e6e6f0);cursor:pointer}' +
    '.nx-inter-close:disabled{opacity:.55;cursor:default}' +
    '.nx-inter-slot{display:flex;align-items:center;justify-content:center;min-width:300px;min-height:250px;max-width:100%;overflow:hidden}' +
    '.nx-inter-slot [data-ad]{display:flex;align-items:center;justify-content:center;max-width:100%}';

  function injectCss() {
    if (document.getElementById('nx-inter-css')) return;
    var st = document.createElement('style');
    st.id = 'nx-inter-css';
    st.textContent = CSS;
    document.head.appendChild(st);
  }

  // Show the popup. Resolves when it closes (by the player, no fill, or error).
  function showPopup() {
    return new Promise(function (resolve) {
      injectCss();
      var root = document.createElement('div');
      root.className = 'nx-inter';
      root.setAttribute('role', 'dialog');
      root.setAttribute('aria-modal', 'true');
      root.setAttribute('aria-label', 'Advertisement');
      root.innerHTML =
        '<div class="nx-inter-card">' +
          '<div class="nx-inter-top"><span>Advertisement</span>' +
            '<button type="button" class="nx-inter-close" disabled>Continue in ' + CLOSE_DELAY_S + '</button></div>' +
          '<div class="nx-inter-slot"><div data-ad="' + SLOT_NAME + '" data-ad-can-shrink></div></div>' +
        '</div>';
      document.body.appendChild(root);

      var btn = root.querySelector('.nx-inter-close');
      var slot = root.querySelector('[data-ad]');
      var left = CLOSE_DELAY_S;
      var done = false;

      function close() {
        if (done) return;
        done = true;
        clearInterval(tick);
        clearTimeout(noFill);
        obs.disconnect();
        document.removeEventListener('keydown', onKey);
        root.remove();
        resolve();
      }
      function onKey(e) { if (e.key === 'Escape' && !btn.disabled) close(); }

      var tick = setInterval(function () {
        left -= 1;
        if (left > 0) { btn.textContent = 'Continue in ' + left; return; }
        clearInterval(tick);
        btn.disabled = false;
        btn.textContent = 'Continue to game ✕';
        btn.focus();
      }, 1000);
      btn.addEventListener('click', close);
      document.addEventListener('keydown', onKey);

      // Don't keep players staring at an empty box: close if nothing fills.
      // rev.iq marks the slot data-ad-status="filled" / "unfilled".
      var obs = new MutationObserver(function () {
        var st = slot.getAttribute('data-ad-status');
        if (st === 'unfilled') close();
        if (st === 'filled') clearTimeout(noFill);
      });
      obs.observe(slot, { attributes: true, attributeFilter: ['data-ad-status'] });
      var noFill = setTimeout(function () {
        if (slot.getAttribute('data-ad-status') !== 'filled') close();
      }, NO_FILL_WAIT_MS);
    });
  }

  window.NexoraInterstitial = {
    /**
     * Call right before a game starts. Resolves once any interstitial is done.
     * Pass { resume: true } when continuing a game, which never shows one.
     */
    beforeGame: function (opts) {
      var s = load();
      var show = !(opts && opts.resume) && shouldShow(s);

      if (opts && opts.resume) {
        // Continuing the same game: keep its timer running.
        if (!s.startedAt) { s.startedAt = Date.now(); s.lastActiveAt = s.startedAt; save(s); }
        return Promise.resolve(false);
      }

      s.deferred = show ? 0 : (s.deferred || 0) + 1;
      save(s);

      // The game's play timer starts once the ad is out of the way.
      function startTimer() {
        var cur = load();
        cur.startedAt = Date.now();
        cur.lastActiveAt = cur.startedAt;
        save(cur);
      }

      if (!show || !adsAvailable()) { startTimer(); return Promise.resolve(false); }
      return showPopup().then(
        function () { startTimer(); return true; },
        function () { startTimer(); return false; }
      );
    }
  };
})();
