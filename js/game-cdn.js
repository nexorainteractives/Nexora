// Shared by views/gameloader.html (window) and /game-sw.js (service worker).
(function (root) {
  // GitHub accounts that jsDelivr now blocks ("User X is blocked. Please refer to
  // https://www.jsdelivr.com/terms"). Files from them are loaded from rawcdn.githack.com,
  // which serves the same GitHub files with correct content types and CORS.
  var BANNED_GH_USERS = ['genizy', 'co6cohad', 'AndreajnRcm4', 'oz-53-b', 'comt7xc6',
    '6xgungmaster', 'tty67hlt6jf6', 'gn-math', 'r3tq6l1'];
  var banned = {};
  BANNED_GH_USERS.forEach(function (u) { banned[u.toLowerCase()] = true; });

  var JSDELIVR = 'https://cdn.jsdelivr.net/';
  var PLAY_PREFIX = '/__play/';
  var GH_URL = /^(?:https?:)?\/\/cdn\.jsdelivr\.net\/gh\/([^\/@?#]+)\/([^\/@?#]+)(?:@([^\/?#]+))?\/(.*)$/i;
  var GH_IN_TEXT = /(?:https?:)?\/\/cdn\.jsdelivr\.net\/gh\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(?:@([^\/\s"'<>()\\]+))?\//g;

  function mirrorBase(user, repo, ref) {
    // githack needs an explicit ref; HEAD is the repo's default branch.
    var r = ref && !/^latest$/i.test(ref) ? ref : 'HEAD';
    return 'https://rawcdn.githack.com/' + user + '/' + repo + '/' + r + '/';
  }

  // Returns the mirror URL for a banned-account jsDelivr URL, or null.
  function mirrorUrl(url) {
    var m = GH_URL.exec(url);
    if (!m || !banned[m[1].toLowerCase()]) return null;
    return mirrorBase(m[1], m[2], m[3]) + m[4];
  }

  // Rewrites banned-account jsDelivr URLs found in game HTML.
  function rewriteHtml(html) {
    return html.replace(GH_IN_TEXT, function (all, user, repo, ref) {
      return banned[user.toLowerCase()] ? mirrorBase(user, repo, ref) : all;
    });
  }

  function injectIntoHead(html, tag) {
    if (html.includes('<head>')) return html.replace('<head>', '<head>' + tag);
    if (html.includes('<html>')) return html.replace('<html>', '<html><head>' + tag + '</head>');
    return tag + html;
  }

  function audioScriptTag(origin) {
    return '<scr' + 'ipt src="' + origin + '/js/game-audio.js"></scr' + 'ipt>';
  }

  // Same-origin URL served by /game-sw.js for a jsDelivr game file, or null.
  function playUrl(fileUrl) {
    if (typeof fileUrl !== 'string' || fileUrl.indexOf(JSDELIVR) !== 0) return null;
    return PLAY_PREFIX + fileUrl.slice(JSDELIVR.length).split('/').map(function (p) {
      var raw = p;
      try { raw = decodeURIComponent(p); } catch (e) {}
      return encodeURIComponent(raw).replace(/%40/g, '@');
    }).join('/');
  }

  // Maps a /__play/ path back to the upstream URL (mirror for banned accounts).
  function upstreamFor(pathAndQuery) {
    var url = JSDELIVR + pathAndQuery.slice(PLAY_PREFIX.length);
    return mirrorUrl(url) || url;
  }

  var workerPromise = null;
  // Registers /game-sw.js and resolves true once it is active. Resolves false when
  // service workers are unavailable so callers can fall back to a blob URL.
  function ensurePlayWorker(timeoutMs) {
    if (workerPromise) return workerPromise;
    var nav = root.navigator;
    if (!nav || !nav.serviceWorker || !root.isSecureContext) return Promise.resolve(false);
    workerPromise = new Promise(function (resolve) {
      var timer = setTimeout(function () { resolve(false); }, timeoutMs || 4000);
      function done(ok) { clearTimeout(timer); resolve(ok); }
      nav.serviceWorker.register('/game-sw.js', { scope: PLAY_PREFIX }).then(function (reg) {
        if (reg.active) return done(true);
        var sw = reg.installing || reg.waiting;
        if (!sw) return done(false);
        sw.addEventListener('statechange', function () {
          if (sw.state === 'activated') done(true);
          else if (sw.state === 'redundant') done(false);
        });
      }).catch(function () { done(false); });
    }).then(function (ok) {
      if (!ok) workerPromise = null;
      return ok;
    });
    return workerPromise;
  }

  root.NexoraGameCDN = {
    PLAY_PREFIX: PLAY_PREFIX,
    BANNED_GH_USERS: BANNED_GH_USERS,
    mirrorUrl: mirrorUrl,
    rewriteHtml: rewriteHtml,
    injectIntoHead: injectIntoHead,
    audioScriptTag: audioScriptTag,
    playUrl: playUrl,
    upstreamFor: upstreamFor,
    ensurePlayWorker: ensurePlayWorker
  };
})(typeof self !== 'undefined' ? self : this);
