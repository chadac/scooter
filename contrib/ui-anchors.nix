# The manifest's `anchors`: core, per tab/section/view, and contribs' own.
{ lib }:

let
  resolveSettingsTabs = import ./settings-tabs.nix { inherit lib; };
  resolveConversationUi = import ./conversation-ui.nix { inherit lib; };

  core = builtins.fromJSON (builtins.readFile ../services/ui/src/anchors.json);

  slug = "[a-z][a-z0-9-]*";
  validRoute = r: r == null || builtins.match "chat|settings|settings/${slug}|view/${slug}" r != null;

  row = where: contrib: a:
    let
      reveal = {
        route = a.reveal.route or null;
        drawer = a.reveal.drawer or null;
        panelTab = a.reveal.panelTab or null;
      };
    in
    assert lib.assertMsg (validRoute reveal.route)
      "${where}: reveal.route \"${toString reveal.route}\" must be chat, settings, settings/<tab> or view/<id>";
    {
      inherit contrib reveal;
      label = a.label;
      description = a.description or "";
    };

  declared = name: c: lib.mapAttrsToList
    (id: a:
      let where = "contribs.${name}.ui.anchors.\"${id}\""; in
      assert lib.assertMsg (builtins.match "${slug}(\\.${slug})+" id != null)
        "${where}: the id must look like \"<contrib>.<name>\" (lowercase, digits, '-' and '.')";
      assert lib.assertMsg (lib.hasPrefix "${name}." id)
        "${where}: the id must start with \"${name}.\", so anchors stay scoped to their contrib";
      { inherit id; value = row where name a; })
    c.ui.anchors;
in

# contribs: the enabled contribs, name -> config.
contribs:
let
  withUi = lib.filterAttrs (_: c: c.ui.enable) contribs;
  ui = resolveConversationUi contribs;

  # The nav's view links are drawn only when some contrib lists a view.
  listed = lib.filterAttrs (_: v: v.switcher) ui.views;
  coreHere = if listed == { } then removeAttrs core [ "nav.views" ] else core;

  rows =
    lib.mapAttrsToList (id: a: { inherit id; value = row "services/ui/src/anchors.json \"${id}\"" null a; }) coreHere
    ++ lib.mapAttrsToList
      (id: t: {
        id = "settings.${id}";
        value = { inherit (t) contrib; label = "${t.label} settings"; description = ""; reveal = { route = "settings/${if t.parent == null then id else t.parent}"; drawer = null; panelTab = null; }; };
      })
      (resolveSettingsTabs contribs)
    ++ lib.mapAttrsToList
      (name: p: {
        id = "panel.${name}";
        value = { contrib = name; label = "${p.label} section"; description = ""; reveal = { route = "chat"; drawer = "panel"; panelTab = "session"; }; };
      })
      ui.panels
    ++ lib.mapAttrsToList
      (name: s: {
        id = "sidebar.${name}";
        value = { contrib = name; inherit (s) label; description = ""; reveal = { route = "chat"; drawer = "sessions"; panelTab = null; }; };
      })
      ui.sidebar
    ++ lib.mapAttrsToList
      (id: v: {
        id = "view.${id}";
        value = { inherit (v) contrib; label = "${v.label} link"; description = ""; reveal = { route = null; drawer = "sessions"; panelTab = null; }; };
      })
      listed
    ++ lib.concatLists (lib.mapAttrsToList declared withUi);

  ids = map (r: r.id) rows;
  dupes = lib.unique (lib.filter (i: lib.count (x: x == i) ids > 1) ids);
in
if dupes != [ ] then
  throw "UI anchors: ${lib.concatMapStringsSep ", " (d: "\"${d}\"") dupes} claimed twice (a core anchor, a tab, section or view, or a contrib's ui.anchors)"
else lib.listToAttrs (map (r: lib.nameValuePair r.id r.value) rows)
