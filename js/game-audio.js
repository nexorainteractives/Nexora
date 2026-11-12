// Injected into every game page by the game loader (see js/game-cdn.js).
// Tracks AudioContexts and media so the loader can pause, resume and set volume.
(function() {
  window._audioContexts = window._audioContexts || [];
  window._volumeLevel = 1.0;
  window._gainNodes = [];
  var OriginalAudioContext = window.AudioContext || window.webkitAudioContext;
  if (OriginalAudioContext) {
    window.AudioContext = window.webkitAudioContext = function() {
      var ctx = new OriginalAudioContext();
      window._audioContexts.push(ctx);
      var gainNode = ctx.createGain();
      gainNode.gain.value = window._volumeLevel;
      gainNode.connect(ctx.destination);
      window._gainNodes.push(gainNode);
      ctx._masterGain = gainNode;
      Object.defineProperty(ctx, "destination", {
        get: function() { return gainNode; },
        set: function() {}
      });
      return ctx;
    };
  }
  window.setVolume = function(vol) {
    window._volumeLevel = vol;
    window._gainNodes.forEach(function(node) {
      node.gain.value = vol;
    });
    document.querySelectorAll("audio, video").forEach(function(el) {
      el.volume = vol;
    });
  };
  window.addEventListener("message", function(event) {
    if (event.data && event.data.type === "setVolume") {
      window.setVolume(event.data.volume);
    }
  });
  document.addEventListener("visibilitychange", function() {
    if (document.hidden) {
      window._audioContexts.forEach(function(ctx) {
        if (ctx.state === "running") ctx.suspend();
      });
      document.querySelectorAll("audio, video").forEach(function(el) {
        if (!el.paused) { el.dataset.wasPlaying = "true"; el.pause(); }
      });
    } else {
      window._audioContexts.forEach(function(ctx) {
        if (ctx.state === "suspended") ctx.resume();
      });
      document.querySelectorAll("audio, video").forEach(function(el) {
        if (el.dataset.wasPlaying === "true") { el.play(); delete el.dataset.wasPlaying; }
      });
    }
  });
  var observer = new MutationObserver(function() {
    document.querySelectorAll("audio, video").forEach(function(el) {
      if (!el.dataset.volumeSet) {
        el.volume = window._volumeLevel;
        el.dataset.volumeSet = "true";
      }
    });
  });
  observer.observe(document.body || document.documentElement, { childList: true, subtree: true });
})();
