// Gives ttyd's xterm the viewer's Scooter theme.
(function () {
  // <prefix>/terminal/ → <prefix>/_scooter/theme.json
  var url = location.pathname.replace(/\/+$/, "").replace(/\/[^/]*$/, "") + "/_scooter/theme.json";
  var media = matchMedia("(prefers-color-scheme: dark)");
  var ANSI = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"];
  var theme = null;

  function tokens() {
    if (!theme) return null;
    var os = media.matches ? "dark" : "light";
    var want = theme.fixed || (theme.mode === "system" ? os : theme.mode);
    return theme.variants[want] || theme.variants[theme.fixed || os] || null;
  }

  function apply() {
    var t = tokens();
    if (!t) return;
    var x = {
      background: t["terminal-background"],
      foreground: t["terminal-foreground"],
      cursor: t["terminal-foreground"],
      cursorAccent: t["terminal-background"],
      selectionBackground: t.accent,
      selectionForeground: t["accent-foreground"],
    };
    ANSI.forEach(function (c) {
      x[c] = t["terminal-" + c];
      x["bright" + c[0].toUpperCase() + c.slice(1)] = t["terminal-bright-" + c];
    });
    document.documentElement.style.colorScheme = theme.fixed || (theme.mode === "system" ? "light dark" : theme.mode);
    document.body && (document.body.style.background = x.background);
    // xterm exists once ttyd's app opens it; retry until then.
    if (window.term) window.term.options.theme = x;
    else setTimeout(apply, 50);
  }

  function load() {
    fetch(url, { cache: "no-cache" })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) { if (j) { theme = j; apply(); } })
      .catch(function () {});
  }

  media.addEventListener("change", apply);
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "visible") load();
  });
  load();
})();
