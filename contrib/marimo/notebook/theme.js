// Gives marimo the viewer's Scooter theme (agent-host's _scooter/theme.json).
(function () {
  // marimo's shadcn variables that Scooter's tokens share by name.
  var SHARED = [
    "background", "foreground", "card", "card-foreground", "popover", "popover-foreground",
    "primary", "primary-foreground", "secondary", "secondary-foreground", "muted",
    "muted-foreground", "accent", "accent-foreground", "destructive", "border", "input", "ring",
  ];
  var CACHE = "scooter.theme.appearance";
  // <prefix>/notebook/ → <prefix>/_scooter/theme.json
  var url = location.pathname.replace(/\/+$/, "").replace(/\/[^/]*$/, "") + "/_scooter/theme.json";
  var realMatchMedia = window.matchMedia.bind(window);
  var os = realMatchMedia("(prefers-color-scheme: dark)");
  var style = document.createElement("style");
  var theme = null;
  var current = localStorage.getItem(CACHE);
  var schemeQueries = [];

  // marimo's `system` theme asks matchMedia; answer with the viewer's appearance.
  function schemeQuery(q) {
    var target = new EventTarget();
    var want = /dark/.test(q) ? "dark" : "light";
    var mql = {
      media: q,
      onchange: null,
      get matches() { return current ? current === want : os.matches === (want === "dark"); },
      addEventListener: target.addEventListener.bind(target),
      removeEventListener: target.removeEventListener.bind(target),
      addListener: function (f) { target.addEventListener("change", f); },
      removeListener: function (f) { target.removeEventListener("change", f); },
      dispatchEvent: target.dispatchEvent.bind(target),
    };
    schemeQueries.push(mql);
    return mql;
  }
  window.matchMedia = function (q) {
    return /prefers-color-scheme/.test(q) ? schemeQuery(q) : realMatchMedia(q);
  };

  function announce() {
    schemeQueries.forEach(function (m) {
      var e = new Event("change");
      e.matches = m.matches;
      e.media = m.media;
      m.dispatchEvent(e);
      if (m.onchange) m.onchange(e);
    });
  }

  // marimo sets these from its own setting; keep the viewer's.
  function pinBody() {
    var b = document.body;
    if (!b || !current) return;
    var other = current === "dark" ? "light" : "dark";
    if (b.classList.contains(current) && !b.classList.contains(other)) return;
    b.classList.remove(other, other + "-theme");
    b.classList.add(current, current + "-theme");
  }

  function apply() {
    if (!theme) return;
    var o = os.matches ? "dark" : "light";
    var want = theme.fixed || (theme.mode === "system" ? o : theme.mode);
    var next = theme.variants[want] ? want : theme.fixed || o;
    var t = theme.variants[next] || {};
    var decls = SHARED.filter(function (k) { return t[k]; }).map(function (k) { return "--" + k + ":" + t[k] + "!important;"; });
    style.textContent = ":root,body,.marimo{" + decls.join("") + "}";
    if (!style.isConnected) document.head.appendChild(style);
    document.documentElement.style.colorScheme = next;
    if (next !== current) {
      current = next;
      localStorage.setItem(CACHE, next);
      announce();
    }
    pinBody();
  }

  function load() {
    fetch(url, { cache: "no-cache" })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) { if (j) { theme = j; apply(); } })
      .catch(function () {});
  }

  function watchBody() {
    new MutationObserver(pinBody).observe(document.body, { attributes: true, attributeFilter: ["class"] });
    pinBody();
  }

  if (document.body) watchBody();
  else document.addEventListener("DOMContentLoaded", watchBody, { once: true });
  os.addEventListener("change", apply);
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "visible") load();
  });
  load();
})();
