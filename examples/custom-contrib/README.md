# A contrib outside Scooter

A deployment flake with a contrib of its own, `contribs/acme`, that never goes
upstream. The contrib has the same layout as one under `contrib/` in Scooter; see
[Writing a contrib](../../docs/tutorial/writing-a-contrib/index.md).

- `contribs.nix` adds it: it imports the declaration and deployment half into the
  platform, and lists the declaration in `scooter.config.deploymentModules`, the
  contrib set the images are built from, beside Scooter's published set.
- `scooter.nix` configures it. The images that carry it are built by this
  deployment, not pulled: here `images.agent-broker.local.build`.
- `nix flake check` builds the contrib against the pinned Scooter, which runs
  `contribs/acme/tests/`.

Scooter's CI builds the same (`example-custom-contrib`), so a change that breaks
this route fails there first.
