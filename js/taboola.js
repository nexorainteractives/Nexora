(function () {
  if (window.NexoraTaboola) return;
  window._taboola = window._taboola || [];

  // The initial page's details; later page views send their own in render().
  // Landing URLs like /?route=/games are rewritten to /games by app.js, so track the route path.
  function currentRoute() { return location.pathname.replace(/\/+$/, '') || '/'; }
  var initialRoute = (new URLSearchParams(location.search).get('route') || location.pathname).replace(/\/+$/, '') || '/';
  var flushed = false;
  var pageViews = 0;
  _taboola.push({ article: 'auto' });

  !function (e, f, u, i) {
    if (!document.getElementById(i)) {
      e.async = 1;
      e.src = u;
      e.id = i;
      f.parentNode.insertBefore(e, f);
    }
  }(document.createElement('script'),
    document.getElementsByTagName('script')[0],
    '//cdn.taboola.com/libtrc/anymindgroup-thenexoraprojectxyz/loader.js',
    'tb_loader_script');
  if (window.performance && typeof window.performance.mark === 'function') {
    window.performance.mark('tbl_ic');
  }

  // Requests fresh ads for every [data-tb-placement] container on screen, following Taboola's
  // SPA flow: newPageLoad + page details (for any page after the first), then each placement
  // in a brand-new container with a never-reused ID, then a single flush.
  function render() {
    var feeds = Array.prototype.slice.call(document.querySelectorAll('[data-tb-placement]'));
    if (!feeds.length) return false;
    var q = window._taboola = window._taboola || [];

    if (flushed || currentRoute() !== initialRoute) {
      q.push({ notify: 'newPageLoad' });
      q.push({ article: 'auto', url: location.href });
    }

    pageViews++;
    feeds.forEach(function (old) {
      var base = old.getAttribute('data-tb-base-id') || old.id;
      var feed = document.createElement('div');
      feed.setAttribute('data-tb-base-id', base);
      feed.setAttribute('data-tb-placement', old.getAttribute('data-tb-placement'));
      if (old.hasAttribute('data-tb-mode')) feed.setAttribute('data-tb-mode', old.getAttribute('data-tb-mode'));
      if (old.hasAttribute('style')) feed.setAttribute('style', old.getAttribute('style'));
      feed.id = base + '-pv' + pageViews;
      old.parentNode.replaceChild(feed, old);
      q.push({
        mode: feed.getAttribute('data-tb-mode') || 'thumbnails-base-mode',
        container: feed.id,
        placement: feed.getAttribute('data-tb-placement'),
        target_type: 'mix'
      });
    });

    q.push({ flush: true });
    flushed = true;
    if (debugOn()) watchFeeds(pageViews);
    return true;
  }

  // Diagnostics for devices where ads actually load: add ?tbdebug=1 to any URL (turn off with
  // ?tbdebug=0). Shows each request and the first items Taboola returned for every slot.
  function debugOn() {
    try {
      var p = new URLSearchParams(location.search).get('tbdebug');
      if (p === '1') sessionStorage.setItem('nexora.tbdebug', '1');
      if (p === '0') sessionStorage.removeItem('nexora.tbdebug');
      return sessionStorage.getItem('nexora.tbdebug') === '1';
    } catch (e) { return false; }
  }

  function debugPanel() {
    var el = document.getElementById('tb-debug-panel');
    if (el) return el;
    el = document.createElement('div');
    el.id = 'tb-debug-panel';
    el.style.cssText = 'position:fixed;left:8px;bottom:8px;z-index:2147483647;max-width:min(420px,calc(100vw - 16px));' +
      'max-height:45vh;overflow:auto;background:rgba(0,0,0,0.88);color:#9f9;font:11px/1.4 monospace;' +
      'padding:8px 10px;border-radius:8px;white-space:pre-wrap;pointer-events:auto;';
    document.body.appendChild(el);
    return el;
  }

  function slotSummary(feed) {
    var links = Array.prototype.slice.call(feed.querySelectorAll('a[href]'));
    var titles = [];
    links.forEach(function (a) {
      var t = (a.getAttribute('title') || a.textContent || '').replace(/\s+/g, ' ').trim();
      if (t && titles.indexOf(t) === -1) titles.push(t);
    });
    if (!feed.children.length) return 'waiting / empty';
    return titles.length + ' items: ' + titles.slice(0, 3).map(function (t) { return t.slice(0, 50); }).join(' | ');
  }

  function watchFeeds(pv) {
    var started = Date.now();
    (function tick() {
      if (pv !== pageViews) return;
      var feeds = document.querySelectorAll('[data-tb-placement]');
      var lines = ['Taboola request #' + pv + ' at ' + new Date(started).toLocaleTimeString() +
        '  (' + location.pathname + ')', 'loader: ' + (window.TRC ? 'loaded' : 'NOT loaded (blocked?)')];
      Array.prototype.forEach.call(feeds, function (f) { lines.push(f.id + ' -> ' + slotSummary(f)); });
      debugPanel().textContent = lines.join('\n');
      if (Date.now() - started < 15000) setTimeout(tick, 1000);
    })();
  }

  window.NexoraTaboola = { render: render };

  // Returning from another site via Back restores the old page (and its old ads) from the
  // back/forward cache without re-running scripts, so request new ones.
  window.addEventListener('pageshow', function (e) {
    if (e.persisted) render();
  });
})();
