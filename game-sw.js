// Game service worker. Scope: /__play/ only, so it never touches the rest of the site.
// - Serves game pages from a real same-origin URL (/__play/<jsDelivr path>) instead of a
//   blob: URL, which many games need to start.
// - Loads files from GitHub accounts that jsDelivr has banned from rawcdn.githack.com.
importScripts('/js/game-cdn.js');

var CDN = self.NexoraGameCDN;

self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (event) { event.waitUntil(self.clients.claim()); });

function isDocument(request) {
  return request.mode === 'navigate' || request.destination === 'iframe' ||
    request.destination === 'frame' || request.destination === 'document';
}

function upstreamRequest(request, url) {
  var headers = {};
  var range = request.headers.get('Range');
  if (range) headers.Range = range;
  return fetch(url, { method: 'GET', headers: headers, mode: 'cors', credentials: 'omit', redirect: 'follow' });
}

function fetchWithRetry(url, tries) {
  // jsDelivr sometimes answers "Package size exceeded" (403) for files that are not
  // cached yet, then serves them normally a moment later.
  return fetch(url, { mode: 'cors', credentials: 'omit' }).then(function (res) {
    if (res.status !== 403 || tries <= 1) return res;
    return new Promise(function (r) { setTimeout(r, 1500); }).then(function () {
      return fetchWithRetry(url, tries - 1);
    });
  });
}

function serveDocument(request, upstream) {
  return fetchWithRetry(upstream, 3).then(function (res) {
    if (!res.ok) return res;
    return res.text().then(function (html) {
      html = CDN.injectIntoHead(CDN.rewriteHtml(html), CDN.audioScriptTag(self.location.origin));
      return new Response(html, {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }
      });
    });
  });
}

self.addEventListener('fetch', function (event) {
  var request = event.request;
  if (request.method !== 'GET') return;
  var url = new URL(request.url);

  if (url.origin === self.location.origin && url.pathname.indexOf(CDN.PLAY_PREFIX) === 0) {
    var upstream = CDN.upstreamFor(url.pathname + url.search);
    event.respondWith(isDocument(request) ? serveDocument(request, upstream) : upstreamRequest(request, upstream));
    return;
  }

  // Requests made by a running game (including URLs built inside game scripts).
  var mirror = CDN.mirrorUrl(request.url);
  if (mirror) {
    event.respondWith(isDocument(request) ? serveDocument(request, mirror) : upstreamRequest(request, mirror));
  }
});
