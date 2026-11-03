const app = document.getElementById('app');

const routes = {
  '/home':      renderHome,
  '/games':     renderGamesRoute,
  '/chatbot':   renderChatbot,
  '/chatroom':  renderChatroom,
  '/loader':    renderLoader,
  '/settings':  renderSettings,
  '/account':   renderAccount
};

// /games/<n> is the games view showing page n (the view reads n from the URL).
function routeFor(path) {
  const clean = path.length > 1 ? path.replace(/\/+$/, '') : path;
  return routes[clean] || (/^\/games\/\d+$/.test(clean) ? routes['/games'] : undefined);
}

// The shell's static canonical points at '/', so ad scripts see every route as the homepage.
function syncCanonical() {
  const link = document.querySelector('link[rel="canonical"]');
  if (link) link.href = location.origin + location.pathname;
}

// Fire a unique daily visit event (once per device per day)
(function() {
  if (typeof gtag !== 'function') return;
  var today = new Date().toISOString().slice(0, 10);
  var key = 'nexora_daily_visit';
  if (localStorage.getItem(key) === today) return;
  localStorage.setItem(key, today);
  gtag('event', 'daily_unique_visit', {
    page_location: window.location.origin + window.location.pathname
  });
})();

function navigate(path) {
  history.pushState({}, '', path);
  syncCanonical();
  const routeKey = path.split('?')[0];

  if (routeKey === '/chatroom' && window.NexoraCircleNotifications) {
    window.NexoraCircleNotifications.dismissAll();
  }

  // Send pageview to GA
  if (typeof gtag === 'function') {
    gtag('event', 'page_view', {
      page_location: window.location.origin + path
    });
  }

  const renderFn = routeFor(routeKey);
  if (renderFn) {
    renderFn();
  } else {
    renderHome();
  }
}

// Expose navigate globally for dynamically loaded views
window.navigate = navigate;

document.addEventListener('click', e => {
  const link = e.target.closest('[data-route]');
  if (link) {
    e.preventDefault();

    if (location.pathname === '/chatroom' && typeof window.saveChatroomState === 'function') {
      window.saveChatroomState();
    }
    navigate(link.dataset.route);
  }
});

window.onpopstate = () => {

  if (location.pathname === '/chatroom' && typeof window.saveChatroomState === 'function') {
    window.saveChatroomState();
  }

  // Send pageview to GA
  if (typeof gtag === 'function') {
    gtag('event', 'page_view', {
      page_location: window.location.href
    });
  }

  const path = location.pathname;
  syncCanonical();
  (routeFor(path) || renderHome)();
};

const urlParams = new URLSearchParams(window.location.search);
const redirectRoute = urlParams.get('route');

if (redirectRoute) {
  urlParams.delete('route');
  const remainingParams = urlParams.toString();
  const newUrl = redirectRoute + (remainingParams ? '?' + remainingParams : '');
  window.history.replaceState({}, '', newUrl);
  syncCanonical();
  (routeFor(redirectRoute) || renderHome)();
} else {
  const initialPath = location.pathname;
  syncCanonical();
  (routeFor(initialPath) || renderHome)();
}

function renderHome()        { loadView('home.html'); }
function renderChatbot()     { loadView('chatbot.html'); }
function renderChatroom()    { loadView('chatroom.html'); }
function renderLoader()      { loadView('gameloader.html'); }
function renderGamesRoute()  { loadView('games.html'); }
function renderSettings()    { loadView('settings.html'); }
function renderAccount()     { loadView('account.html'); }
