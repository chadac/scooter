# Helpers shared by nix/ci's pipeline files.
{
  # A GitHub Actions expression, `${{ <e> }}`.
  gh = e: "\${{ ${e} }}";
  secret = n: "\${{ secrets.${n} }}";
}
