# Enabled contribs' card kinds that set `requires`: kind -> conditions.
{ lib }:

contribs:
lib.filterAttrs (_: r: r != [ ]) (lib.foldl' (a: b: a // b) { } (lib.mapAttrsToList
  (_: c: lib.mapAttrs (_: r: r.requires) c.ui.interruptRenderers)
  (lib.filterAttrs (_: c: c.enable) contribs)))
