(function () {
  const COOKIE_NAME = 'nexora_disguise';
  const COOKIE_FAV = 'nexora_favicon';
  const THEME_KEY = 'settings.theme';
  const SCHEME_KEY = 'settings.colorScheme';
  const DISGUISE_KEY = 'settings.disguise';
  const FAVICON_KEY = 'settings.faviconData';
  const CUSTOM_TITLE_KEY = 'settings.customTitle';
  const ABOUT_KEY = 'settings.aboutBlank';
  const PERFORMANCE_PRESET_KEY = 'settings.performancePreset';
  const MOUSE_TRACKING_KEY = 'settings.mouseTracking';
  const ANIMATIONS_KEY = 'settings.animations';
  const GLOW_KEY = 'settings.glow';
  const BLUR_KEY = 'settings.blur';
  const TRANSFORMS_KEY = 'settings.transforms';
  const DEFAULT_FALLBACK = 'https://cdn.jsdelivr.net/gh/nexorainteractives/Nexora-Assets@main/logos/nexora-amber.png';
  const CODE_LEVEL_TITLES = {
    "Clever": "Clever | Portal",
    "Google Classroom": "Home",
    "Canvas": "Dashboard",
    "Google Drive": "Home - Google Drive",
    "Seesaw": "Seesaw",
    "Edpuzzle": "Edpuzzle",
    "Kahoot!": "Enter Game PIN - Kahoot!",
    "Quizlet": "Your Sets | Quizlet",
    "Khan Academy": "Dashboard | Khan Academy"
  };

  const FAVICON_MAP = {
    "Clever": "https://cdn.jsdelivr.net/gh/nexorainteractives/Nexora-Assets@main/favicon/clever.ico",
    "Google Classroom": "https://cdn.jsdelivr.net/gh/nexorainteractives/Nexora-Assets@main/favicon/classroom.ico",
    "Canvas": "https://cdn.jsdelivr.net/gh/nexorainteractives/Nexora-Assets@main/favicon/canvas.png",
    "Google Drive": "https://cdn.jsdelivr.net/gh/nexorainteractives/Nexora-Assets@main/favicon/drive.png",
    "Seesaw": "https://cdn.jsdelivr.net/gh/nexorainteractives/Nexora-Assets@main/favicon/seesaw.jpg",
    "Edpuzzle": "https://cdn.jsdelivr.net/gh/nexorainteractives/Nexora-Assets@main/favicon/edpuzzle.png",
    "Kahoot!": "https://cdn.jsdelivr.net/gh/nexorainteractives/Nexora-Assets@main/favicon/kahoot.ico",
    "Quizlet": "https://cdn.jsdelivr.net/gh/nexorainteractives/Nexora-Assets@main/favicon/quizlet.png",
    "Khan Academy": "https://cdn.jsdelivr.net/gh/nexorainteractives/Nexora-Assets@main/favicon/khanacademy.ico"
  };

  const DISGUISE_URLS = {
    "Clever": "https://clever.com/",
    "Google Classroom": "https://classroom.google.com/",
    "Canvas": "https://canvas.instructure.com/",
    "Google Drive": "https://drive.google.com/",
    "Seesaw": "https://web.seesaw.me/",
    "Edpuzzle": "https://edpuzzle.com/",
    "Kahoot!": "https://kahoot.com/",
    "Quizlet": "https://quizlet.com/",
    "Khan Academy": "https://www.khanacademy.org/"
  };

  const _isEdge = /Edg\//.test(navigator.userAgent);

  const PERFORMANCE_PRESETS = {
    fast: {
      mouseTracking: true,
      animations: false,
      glow: false,
      blur: false,
      transforms: true
    },
    normal: {
      mouseTracking: true,
      animations: true,
      glow: false,
      blur: false,
      transforms: true
    },
    fancy: {
      mouseTracking: true,
      animations: true,
      glow: true,
      blur: true,
      transforms: true
    }
  };

  function showPopupBlockedNotification() {
    if (window.NexoraNotify) {
      NexoraNotify.banner('Your screen is visible right now. Click the icon in your address bar, then allow pop-ups to fix it.', {
        icon: '<span style="font-size:24px">🚫</span>',
        title: 'Hide mode is blocked!',
        duration: 10000
      });
    }
  }

  function isInAboutBlankIframe() {
    try {
      if (window.self === window.top) return false;
      // Use window.name set by the cloaking system as a reliable cross-frame signal
      if (window.name === 'nexora-cloaked') return true;
      // Fallback: try direct location check
      try { return window.top.location.href === 'about:blank'; } catch (e) {}
      // Fallback: if we're in an iframe and about:blank is enabled, likely cloaked
      return localStorage.getItem(ABOUT_KEY) === 'true';
    } catch (e) { return false; }
  }

  function showCloakingActiveBadge() {
    if (document.getElementById('nexora-cloak-badge')) return;
    function inject() {
      if (document.getElementById('nexora-cloak-badge')) return;
      const badge = document.createElement('div');
      badge.id = 'nexora-cloak-badge';
      badge.setAttribute('aria-label', 'Cloaking active');
      badge.style.cssText = 'position:fixed;bottom:16px;right:16px;z-index:999999;' +
        'background:rgba(30,30,30,0.85);color:#4ade80;font-family:"Poppins",Arial,sans-serif;' +
        'font-size:13px;font-weight:600;padding:8px 16px;border-radius:10px;' +
        'backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);' +
        'border:1px solid rgba(74,222,128,0.25);pointer-events:none;' +
        'display:flex;align-items:center;gap:8px;opacity:0;transition:opacity 0.4s ease;';
      badge.innerHTML = '<span style="display:inline-block;width:8px;height:8px;' +
        'border-radius:50%;background:#4ade80;box-shadow:0 0 6px #4ade80;"></span> Cloaking active';
      document.body.appendChild(badge);
      requestAnimationFrame(function () { badge.style.opacity = '1'; });
    }
    if (document.body) inject();
    else document.addEventListener('DOMContentLoaded', inject, { once: true });
  }

  // Expose about:blank state globally
  window.__nexoraIsAboutBlank = isInAboutBlankIframe();

  if (window.__nexoraIsAboutBlank) {
    showCloakingActiveBadge();
  }

  // Propagate disguise title + favicon to the parent about:blank document
  function syncDisguiseToParent() {
    if (!window.__nexoraIsAboutBlank) return;
    try {
      const parentDoc = window.top.document;
      if (!parentDoc) return;
      const cookieDisguise = getCookie(COOKIE_NAME);
      const savedDisguise = cookieDisguise || localStorage.getItem(DISGUISE_KEY) || '';
      if (savedDisguise && CODE_LEVEL_TITLES[savedDisguise]) {
        parentDoc.title = CODE_LEVEL_TITLES[savedDisguise];
      }
      const favUrl = savedDisguise && FAVICON_MAP[savedDisguise] ? FAVICON_MAP[savedDisguise] : '';
      if (favUrl) {
        try {
          var oldIcons = parentDoc.querySelectorAll('link[rel~="icon"]');
          for (var i = 0; i < oldIcons.length; i++) oldIcons[i].remove();
          var link = parentDoc.createElement('link');
          link.rel = 'icon';
          link.href = favUrl;
          parentDoc.head.appendChild(link);
        } catch (e) {}
      }
    } catch (e) {}
  }

  // Kept for callers that expect a default target of the current page.
  function launchCloaked(targetUrl) {
    return openCloakedTab(targetUrl || window.location.href);
  }

  function checkAndApplyAutoCloaking() {
    try {

      if (window.self !== window.top) {
        return; // Already in iframe, don't re-cloak
      }

      const hasVisited = localStorage.getItem('nexora_hasVisited');
      if (!hasVisited) {
        return; // Let first-time visitor flow handle cloaking
      }

      if (localStorage.getItem(ABOUT_KEY) === 'true') {
        openCloakedTab(window.location.href);
      }
    } catch (e) {
    }
  }

  // Opens an about:blank tab that frames targetUrl, then closes (or disguises) this tab.
  function openCloakedTab(targetUrl) {
    const savedDisguise = getCookie(COOKIE_NAME) || localStorage.getItem(DISGUISE_KEY) || '';
    const win = window.open('about:blank', '_blank');

    if (!win || win.closed || typeof win.closed === 'undefined') {
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', showPopupBlockedNotification);
      } else {
        showPopupBlockedNotification();
      }
      return false;
    }

    try {
      const doc = win.document;
      const disguiseTitle = savedDisguise && CODE_LEVEL_TITLES[savedDisguise] ? CODE_LEVEL_TITLES[savedDisguise] : 'Loading...';
      const disguiseFavicon = savedDisguise && FAVICON_MAP[savedDisguise] ? FAVICON_MAP[savedDisguise] : '';

      doc.open();
      let htmlContent = `<!DOCTYPE html><html><head><title>${disguiseTitle}</title>`;
      if (disguiseFavicon) {
        htmlContent += `<link rel="icon" href="${disguiseFavicon}">`;
      }
      htmlContent += `<script>window.addEventListener('message',function(e){if(!e.data||e.data.type!=='nexora:faviconChange'||!e.data.href)return;var old=document.querySelectorAll('link[rel~="icon"]');for(var i=0;i<old.length;i++)old[i].parentNode.removeChild(old[i]);var l=document.createElement('link');l.rel='icon';l.href=e.data.href;document.head.appendChild(l);try{if(window.parent&&window.parent!==window)window.parent.postMessage(e.data,'*');}catch(x){}});<\/script>`;
      htmlContent += '</head><body style="margin:0;padding:0;overflow:hidden;"></body></html>';
      doc.write(htmlContent);
      doc.close();

      const iframe = doc.createElement('iframe');
      iframe.style.width = '100%';
      iframe.style.height = '100%';
      iframe.style.border = 'none';
      iframe.style.margin = '0';
      iframe.style.padding = '0';
      iframe.style.position = 'absolute';
      iframe.style.top = '0';
      iframe.style.left = '0';
      iframe.src = targetUrl;
      iframe.name = 'nexora-cloaked';
      iframe.setAttribute('loading', 'eager');
      iframe.setAttribute('referrerpolicy', 'no-referrer');
      doc.body.appendChild(iframe);

      if (!window.opener) {
        window._aboutWin = win;
      }

      const redirectUrl = DISGUISE_URLS[savedDisguise] || 'https://classroom.google.com/';

      // Browsers only let scripts close tabs they opened, so fall back to the disguise site.
      setTimeout(() => {
        try { window.close(); } catch (e) {}
        window.location.replace(redirectUrl);
      }, 100);
      return true;
    } catch (err) {
      win.close();
      return false;
    }
  }

  checkAndApplyAutoCloaking();

  function getCookie(name) {
    try {
      const m = document.cookie.match('(?:^|; )' + encodeURIComponent(name) + '=([^;]*)');
      return m ? decodeURIComponent(m[1]) : '';
    } catch (e) { return ''; }
  }
  function setCookie(name, value, days = 365) {
    try {
      const expires = new Date(Date.now() + days * 864e5).toUTCString();
      let cookie = encodeURIComponent(name) + '=' + encodeURIComponent(value) + '; expires=' + expires + '; path=/; SameSite=Lax';
      if (location.protocol === 'https:') cookie += '; Secure';
      document.cookie = cookie;
    } catch (e) {}
  }

  function removeFavicons() {
    try { Array.from(document.querySelectorAll('link[rel~="icon"]')).forEach(n => n.remove()); } catch (e) {}
  }

  function notifyParentFavicon(href) {
    if (window.self === window.top || !href || /^blob:/i.test(href)) return;
    try {
      var msg = { type: 'nexora:faviconChange', href: href };
      window.parent.postMessage(msg, '*');
      if (window.top !== window.parent) window.top.postMessage(msg, '*');
    } catch (e) {}
  }

  function applyFaviconHref(href) {
    try {
      if (!href) href = DEFAULT_FALLBACK;
      removeFavicons();
      const link = document.createElement('link');
      link.rel = 'icon';
      if (/^data:image\/svg/i.test(href)) link.type = 'image/svg+xml';
      else if (/\.ico($|\?)/i.test(href)) link.type = 'image/x-icon';
      else if (/\.png($|\?)/i.test(href) || /^data:image\/png/i.test(href)) link.type = 'image/png';
      link.href = href;
      document.head.appendChild(link);
      notifyParentFavicon(href);
    } catch (e) {}
  }

  async function fetchAndApplyFavicon(url) {
    try {
      if (!/^https?:\/\//i.test(url)) { applyFaviconHref(url); return; }
      const res = await fetch(url, { mode: 'cors', cache: 'no-store' });
      if (!res.ok) { applyFaviconHref(url); return; }
      const blob = await res.blob();
      const blobUrl = URL.createObjectURL(blob);
      removeFavicons();
      const link = document.createElement('link'); link.rel = 'icon'; if (blob.type) link.type = blob.type; link.href = blobUrl; document.head.appendChild(link);
      const sep = url.includes('?') ? '&' : '?';
      const persisted = url + sep + '_n=' + Date.now();
      try { localStorage.setItem(FAVICON_KEY, persisted); setCookie(COOKIE_FAV, persisted); } catch (e) {}
      notifyParentFavicon(url);
      setTimeout(() => { try { URL.revokeObjectURL(blobUrl); } catch (e) {} }, 60_000);
    } catch (e) { applyFaviconHref(url); }
  }

  function applySavedTitle() {
    try {
      const savedCustom = localStorage.getItem(CUSTOM_TITLE_KEY);
      if (savedCustom) { document.title = savedCustom; return; }
      const cookieDisguise = getCookie(COOKIE_NAME);
      const savedDisguise = cookieDisguise || localStorage.getItem(DISGUISE_KEY) || '';
      if (savedDisguise && CODE_LEVEL_TITLES[savedDisguise]) document.title = CODE_LEVEL_TITLES[savedDisguise];
    } catch (e) {}
  }

  function applySavedFavicon() {
    try {
      const cookieFav = getCookie(COOKIE_FAV);
      const saved = cookieFav || localStorage.getItem(FAVICON_KEY) || '';
      if (!saved) {
        const existing = document.getElementById('page-favicon') || document.querySelector('link[rel~="icon"]');
        if (!existing) {
          applyFaviconHref(DEFAULT_FALLBACK);
        } else {
          notifyParentFavicon(existing.href || DEFAULT_FALLBACK);
        }
        return;
      }
      if (/^https?:\/\//i.test(saved)) {
        fetchAndApplyFavicon(saved);
      } else {
        applyFaviconHref(saved);
      }
    } catch (e) {}
  }

  function applySavedTheme() {
    try {
      const theme = localStorage.getItem(THEME_KEY);
      const scheme = localStorage.getItem(SCHEME_KEY);
      
      if (theme) {
        const map = {
          'midnight-amber': 'theme-midnight-amber',
          'midnight-blueberry': 'theme-midnight-blueberry',
          'midnight-grape': 'theme-midnight-grape'
        };
        const cls = map[theme];
        if (cls) {
          document.documentElement.classList.remove(...Object.values(map));
          document.documentElement.classList.add(cls);
        }
      }

      if (scheme === 'light') {
        document.documentElement.classList.add('light-scheme');
      } else if (scheme === 'dark') {
        document.documentElement.classList.remove('light-scheme');
      }
    } catch (e) {}
  }

  function matchPerformancePreset(settings) {
    if (!settings) return null;
    for (const [presetName, presetSettings] of Object.entries(PERFORMANCE_PRESETS)) {
      if (
        presetSettings.mouseTracking === settings.mouseTracking &&
        presetSettings.animations === settings.animations &&
        presetSettings.glow === settings.glow &&
        presetSettings.blur === settings.blur &&
        presetSettings.transforms === settings.transforms
      ) {
        return presetName;
      }
    }
    return null;
  }

  function readPerformanceSettings() {
    let presetName = null;
    try {
      presetName = localStorage.getItem(PERFORMANCE_PRESET_KEY);
    } catch (e) {
      presetName = null;
    }

    if (presetName && PERFORMANCE_PRESETS[presetName]) {
      const presetSettings = Object.assign({}, PERFORMANCE_PRESETS[presetName]);
      if (_isEdge) presetSettings.blur = false;
      return { settings: presetSettings, preset: presetName };
    }

    const fallbackSettings = {
      mouseTracking: JSON.parse(localStorage.getItem(MOUSE_TRACKING_KEY) || 'true'),
      animations: JSON.parse(localStorage.getItem(ANIMATIONS_KEY) || 'true'),
      glow: JSON.parse(localStorage.getItem(GLOW_KEY) || 'true'),
      blur: _isEdge ? false : JSON.parse(localStorage.getItem(BLUR_KEY) || 'true'),
      transforms: JSON.parse(localStorage.getItem(TRANSFORMS_KEY) || 'true')
    };

    return { settings: fallbackSettings, preset: matchPerformancePreset(fallbackSettings) };
  }

  function applyPerformancePreferences() {
    try {
      const doc = document.documentElement;
      const { settings, preset } = readPerformanceSettings();

      doc.classList.toggle('performance-no-mouse-tracking', !settings.mouseTracking);
      doc.classList.toggle('performance-no-animations', !settings.animations);
      doc.classList.toggle('performance-no-glow', !settings.glow);
      doc.classList.toggle('performance-no-blur', !settings.blur);
      doc.classList.toggle('performance-no-transforms', !settings.transforms);
      doc.classList.toggle('performance-fast', (preset || matchPerformancePreset(settings)) === 'fast');
    } catch (e) {}
  }

  window.NexoraBoot = {
    applySavedTitle,
    applySavedFavicon,
    applySavedTheme,
    applyPerformancePreferences,
    setCookie,
    isInAboutBlank: isInAboutBlankIframe,
    launchCloaked,
    openCloakedTab,
    syncDisguiseToParent
  };

  try {
    applySavedTitle();
    applySavedFavicon();
    applySavedTheme();
    applyPerformancePreferences();
    syncDisguiseToParent();
  } catch (e) {}

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () {
      syncDisguiseToParent();
      if (window.NexoraSettings && typeof window.NexoraSettings.setFavicon === 'function') {
        try {
          const cookieFav = getCookie(COOKIE_FAV);
          const saved = cookieFav || localStorage.getItem(FAVICON_KEY) || '';
          if (saved) window.NexoraSettings.setFavicon(saved).catch(()=>{});
        } catch (e) {}
      }
    }, { once: true });
  } else {
    syncDisguiseToParent();
    if (window.NexoraSettings && typeof window.NexoraSettings.setFavicon === 'function') {
      try {
        const cookieFav = getCookie(COOKIE_FAV);
        const saved = cookieFav || localStorage.getItem(FAVICON_KEY) || '';
        if (saved) window.NexoraSettings.setFavicon(saved).catch(()=>{});
      } catch (e) {}
    }
  }

  try { localStorage.removeItem('nexora_tripwire_sent'); } catch (e) {}

})();

// Screen calibration: brightness/contrast compensation for monitors that render the site too bright or too dark
(function () {
  var BRIGHTNESS_KEY = 'settings.brightness';
  var CONTRAST_KEY = 'settings.contrast';
  var STYLE_HREF = '/css/screen-calibration.css';
  var LIMITS = {
    brightness: { min: 60, max: 140, def: 100 },
    contrast: { min: 70, max: 130, def: 100 }
  };
  var PRESETS = [
    { id: 'dim', label: 'Too bright', hint: 'Dim it down', brightness: 82, contrast: 95 },
    { id: 'normal', label: 'Looks fine', hint: 'Default', brightness: 100, contrast: 100 },
    { id: 'boost', label: 'Too dark', hint: 'Brighten it up', brightness: 120, contrast: 106 }
  ];

  function clamp(kind, value) {
    var lim = LIMITS[kind];
    var n = Math.round(Number(value));
    if (!isFinite(n)) return lim.def;
    return Math.min(lim.max, Math.max(lim.min, n));
  }

  function read() {
    var b = null, c = null;
    try {
      b = localStorage.getItem(BRIGHTNESS_KEY);
      c = localStorage.getItem(CONTRAST_KEY);
    } catch (e) {}
    return {
      brightness: b === null ? LIMITS.brightness.def : clamp('brightness', b),
      contrast: c === null ? LIMITS.contrast.def : clamp('contrast', c)
    };
  }

  function apply(values) {
    var v = values || read();
    var b = clamp('brightness', v.brightness);
    var c = clamp('contrast', v.contrast);
    var doc = document.documentElement;
    // Filter on the root element does not create a containing block for fixed elements.
    if (b === 100 && c === 100) {
      doc.style.removeProperty('filter');
      doc.classList.remove('screen-calibrated');
    } else {
      doc.style.filter = 'brightness(' + (b / 100) + ') contrast(' + (c / 100) + ')';
      doc.classList.add('screen-calibrated');
    }
    return { brightness: b, contrast: c };
  }

  function save(values) {
    var v = apply(values);
    try {
      localStorage.setItem(BRIGHTNESS_KEY, String(v.brightness));
      localStorage.setItem(CONTRAST_KEY, String(v.contrast));
    } catch (e) {}
    try { document.dispatchEvent(new CustomEvent('settings:calibrationChanged', { detail: v })); } catch (e) {}
    return v;
  }

  function reset() { return save({ brightness: 100, contrast: 100 }); }

  function ensureStyles() {
    if (document.querySelector('link[data-screen-calibration]')) return;
    var link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = STYLE_HREF;
    link.setAttribute('data-screen-calibration', '');
    (document.head || document.documentElement).appendChild(link);
  }

  var panelSeq = 0;

  // Builds the interactive calibration panel (used by the first-time setup and Settings).
  function createPanel(options) {
    var opts = options || {};
    ensureStyles();
    var id = 'calib-' + (++panelSeq);
    var state = read();

    var el = document.createElement('div');
    el.className = 'calib-panel' + (opts.compact ? ' calib-compact' : '');

    var steps = '';
    for (var i = 0; i <= 10; i++) {
      var g = Math.round((i / 10) * 255);
      steps += '<span class="calib-step" style="background:rgb(' + g + ',' + g + ',' + g + ')"></span>';
    }

    var presetHtml = PRESETS.map(function (p) {
      return '<button type="button" class="calib-preset" data-preset="' + p.id + '">' +
        '<span class="calib-preset-label">' + p.label + '</span>' +
        '<span class="calib-preset-hint">' + p.hint + '</span></button>';
    }).join('');

    el.innerHTML =
      '<div class="calib-pattern" aria-hidden="true">' +
        '<div class="calib-ramp">' + steps + '</div>' +
        '<div class="calib-boxes">' +
          '<div class="calib-box calib-box-dark"><span>Can you see this?</span></div>' +
          '<div class="calib-box calib-box-light"><span>Can you see this?</span></div>' +
        '</div>' +
      '</div>' +
      '<p class="calib-help">Every gray square should look different, and the faint text in both boxes should be readable.</p>' +
      '<div class="calib-presets" role="group" aria-label="Quick calibration">' + presetHtml + '</div>' +
      '<div class="calib-sliders">' +
        '<label class="calib-slider" for="' + id + '-b">' +
          '<span class="calib-slider-head"><span>Brightness</span><output id="' + id + '-bv"></output></span>' +
          '<input type="range" id="' + id + '-b" min="' + LIMITS.brightness.min + '" max="' + LIMITS.brightness.max + '" step="1" />' +
        '</label>' +
        '<label class="calib-slider" for="' + id + '-c">' +
          '<span class="calib-slider-head"><span>Contrast</span><output id="' + id + '-cv"></output></span>' +
          '<input type="range" id="' + id + '-c" min="' + LIMITS.contrast.min + '" max="' + LIMITS.contrast.max + '" step="1" />' +
        '</label>' +
      '</div>' +
      '<div class="calib-footer"><button type="button" class="calib-reset">Reset to default</button></div>';

    var bIn = el.querySelector('#' + id + '-b');
    var cIn = el.querySelector('#' + id + '-c');
    var bOut = el.querySelector('#' + id + '-bv');
    var cOut = el.querySelector('#' + id + '-cv');
    var presetBtns = Array.prototype.slice.call(el.querySelectorAll('.calib-preset'));

    function render() {
      bIn.value = state.brightness;
      cIn.value = state.contrast;
      bOut.textContent = state.brightness + '%';
      cOut.textContent = state.contrast + '%';
      [[bIn, 'brightness'], [cIn, 'contrast']].forEach(function (pair) {
        var lim = LIMITS[pair[1]];
        var pct = ((state[pair[1]] - lim.min) / (lim.max - lim.min)) * 100;
        pair[0].style.setProperty('--calib-fill', pct + '%');
      });
      presetBtns.forEach(function (btn) {
        var p = PRESETS.filter(function (x) { return x.id === btn.dataset.preset; })[0];
        var active = p && p.brightness === state.brightness && p.contrast === state.contrast;
        btn.classList.toggle('selected', !!active);
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
    }

    function commit(next) {
      state = save(next);
      render();
      if (typeof opts.onChange === 'function') opts.onChange(state);
    }

    bIn.addEventListener('input', function () { commit({ brightness: bIn.value, contrast: state.contrast }); });
    cIn.addEventListener('input', function () { commit({ brightness: state.brightness, contrast: cIn.value }); });
    presetBtns.forEach(function (btn) {
      btn.addEventListener('click', function () {
        var p = PRESETS.filter(function (x) { return x.id === btn.dataset.preset; })[0];
        if (p) commit({ brightness: p.brightness, contrast: p.contrast });
      });
    });
    el.querySelector('.calib-reset').addEventListener('click', function () { commit({ brightness: 100, contrast: 100 }); });

    // Keep multiple panels / tabs in sync
    function onExternalChange() {
      if (!el.isConnected) { el._calibCleanup(); return; }
      state = read(); render();
    }
    document.addEventListener('settings:calibrationChanged', onExternalChange);
    el._calibCleanup = function () { document.removeEventListener('settings:calibrationChanged', onExternalChange); };

    render();
    return el;
  }

  window.NexoraCalibration = {
    read: read,
    apply: apply,
    save: save,
    reset: reset,
    createPanel: createPanel,
    ensureStyles: ensureStyles,
    LIMITS: LIMITS
  };

  try { apply(); } catch (e) {}

  window.addEventListener('storage', function (e) {
    if (e.key === BRIGHTNESS_KEY || e.key === CONTRAST_KEY || e.key === null) {
      apply();
      try { document.dispatchEvent(new CustomEvent('settings:calibrationChanged', { detail: read() })); } catch (err) {}
    }
  });
  window.addEventListener('nexora:datasynced', function () {
    apply();
    try { document.dispatchEvent(new CustomEvent('settings:calibrationChanged', { detail: read() })); } catch (err) {}
  });
})();

// Favicon change → postMessage to parent frame
(function () {
  if (window.self === window.top) return;

  function postFaviconToParent(href) {
    var msg = { type: 'nexora:faviconChange', href: href };
    try { window.parent.postMessage(msg, '*'); } catch (e) {}
    try { if (window.top !== window.parent) window.top.postMessage(msg, '*'); } catch (e) {}
  }

  function startFaviconObserver() {
    var head = document.head;
    if (!head) return;
    var lastHref = '';

    var attrObserver = new MutationObserver(function (mutations) {
      mutations.forEach(function (m) {
        var el = m.target;
        if (el.tagName === 'LINK' && /\bicon\b/i.test(el.rel || '')) {
          var href = el.href;
          if (href && href !== lastHref && href.indexOf('blob:') !== 0) { lastHref = href; postFaviconToParent(href); }
        }
      });
    });

    function watchLink(link) {
      attrObserver.observe(link, { attributes: true, attributeFilter: ['href'] });
    }

    document.querySelectorAll('link[rel~="icon"]').forEach(function (link) {
      watchLink(link);
      var href = link.href;
      if (href && href !== lastHref && href.indexOf('blob:') !== 0) {
        lastHref = href;
        postFaviconToParent(href);
      }
    });

    new MutationObserver(function (mutations) {
      mutations.forEach(function (m) {
        m.addedNodes.forEach(function (node) {
          if (node.nodeType === 1 && node.tagName === 'LINK' && /\bicon\b/i.test(node.rel || '')) {
            var href = node.href;
            if (href && href !== lastHref && href.indexOf('blob:') !== 0) { lastHref = href; postFaviconToParent(href); }
            watchLink(node);
          }
        });
      });
    }).observe(head, { childList: true });
  }

  if (document.head) {
    startFaviconObserver();
  } else {
    document.addEventListener('DOMContentLoaded', startFaviconObserver, { once: true });
  }

  // Re-send current favicon after DOMContentLoaded to catch late changes
  document.addEventListener('DOMContentLoaded', function () {
    var icon = document.querySelector('link[rel~="icon"]');
    if (icon && icon.href && icon.href.indexOf('blob:') !== 0) {
      postFaviconToParent(icon.href);
    }
  }, { once: true });
})();

(function () {
  const PANIC_KEY_KEY = 'settings.panicKey';
  const PANIC_URL_KEY = 'settings.panicUrl';

  let isSettingPanicKey = false;

  function checkPanicKey(event) {

    if (isSettingPanicKey) return;

    const target = event.target;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA') && !target.readOnly) {
      return;
    }
    
    try {
      const savedKey = localStorage.getItem(PANIC_KEY_KEY);
      const savedUrl = localStorage.getItem(PANIC_URL_KEY);
      
      if (!savedKey || !savedUrl) return;

      const parts = [];
      if (event.ctrlKey) parts.push('Ctrl');
      if (event.altKey) parts.push('Alt');
      if (event.shiftKey) parts.push('Shift');
      if (event.metaKey) parts.push('Meta');
      
      const mainKey = event.key;
      if (!['Control', 'Alt', 'Shift', 'Meta'].includes(mainKey)) {
        parts.push(mainKey === ' ' ? 'Space' : mainKey);
      }
      
      const currentCombo = parts.join(' + ');

      if (currentCombo === savedKey) {
        event.preventDefault();
        event.stopPropagation();

        window.open(savedUrl, '_blank');


        try {
          window.close();
        } catch (e) {

          window.location.href = 'about:blank';
        }
      }
    } catch (e) {
      
    }
  }

  document.addEventListener('keydown', checkPanicKey);

  window.NexoraPanicButton = {
    setIsSettingKey: function(value) {
      isSettingPanicKey = !!value;
    }
  };

  // =============================================
  // ANTI-INSPECT PROTECTION
  // =============================================

  // Disable on localhost for development
  const isLocalhost = window.location.hostname === '127.0.0.1' || 
                      window.location.hostname === 'localhost';

  if (!isLocalhost) {
    // Disable right-click context menu
    document.addEventListener('contextmenu', function(e) {
      e.preventDefault();
      return false;
    });

    // Disable keyboard shortcuts for dev tools
    document.addEventListener('keydown', function(e) {
      // Skip if setting panic key
      if (isSettingPanicKey) return;
      
      // F12
      if (e.key === 'F12' || e.keyCode === 123) {
        e.preventDefault();
        return false;
      }
      
      // Ctrl+Shift+I (Inspect)
      if (e.ctrlKey && e.shiftKey && (e.key === 'I' || e.key === 'i' || e.keyCode === 73)) {
        e.preventDefault();
        return false;
      }
      
      // Ctrl+Shift+J (Console)
      if (e.ctrlKey && e.shiftKey && (e.key === 'J' || e.key === 'j' || e.keyCode === 74)) {
        e.preventDefault();
        return false;
      }
      
      // Ctrl+Shift+C (Element picker)
      if (e.ctrlKey && e.shiftKey && (e.key === 'C' || e.key === 'c' || e.keyCode === 67)) {
        e.preventDefault();
        return false;
      }
      
      // Ctrl+U (View source)
      if (e.ctrlKey && (e.key === 'U' || e.key === 'u' || e.keyCode === 85)) {
        e.preventDefault();
        return false;
      }
    });

    // Disable drag (prevents dragging images/links to inspect)
    document.addEventListener('dragstart', function(e) {
      e.preventDefault();
      return false;
    });
  }
})();



