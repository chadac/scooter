"""Atlassian settings, owned by this contrib; contrib/jira reads the same client from the broker's env."""

from __future__ import annotations

from scooter_lib.settings import ScooterBaseSettings

API_HOST = "api.atlassian.com"

# product -> its API root on API_HOST
PRODUCTS = {
    "jira": "/ex/jira/{cloud_id}/",
    "confluence": "/ex/confluence/{cloud_id}/",
}


class AtlassianSettings(ScooterBaseSettings):
    atlassian_client_id: str = ""
    atlassian_client_secret: str = ""
    atlassian_cloud_id: str = ""
    # e.g. https://acme.atlassian.net; builds /browse/{KEY} links.
    atlassian_site_url: str = ""
    # Space-separated PRODUCTS keys whose paths get the token.
    atlassian_products: str = "jira confluence"
    atlassian_forge_policy: str = ""

    # auth = "token": each product on its own site, with its own token file.
    atlassian_auth: str = "oauth"
    atlassian_email: str = ""
    atlassian_jira_site_url: str = ""
    atlassian_jira_flavor: str = "cloud"
    atlassian_confluence_site_url: str = ""
    atlassian_confluence_flavor: str = "cloud"
    atlassian_tokens_dir: str = "/var/run/scooter/atlassian"

    @property
    def token_auth(self) -> bool:
        return self.atlassian_auth == "token"

    def site(self, product: str) -> str:
        """The product's site root: its own under token auth, else the shared siteUrl for links."""
        url = getattr(self, f"atlassian_{product}_site_url") if self.token_auth else self.atlassian_site_url
        return url.strip().rstrip("/")

    def flavor(self, product: str) -> str:
        """`cloud` or `dc` (Data Center / Server: no /wiki, REST v1 and Jira v2 only); OAuth is always Cloud."""
        return getattr(self, f"atlassian_{product}_flavor") if self.token_auth else "cloud"

    @property
    def products(self) -> list[str]:
        names = self.atlassian_products.replace(",", " ").split()
        unknown = sorted(set(names) - PRODUCTS.keys())
        if unknown:
            raise ValueError(f"unknown Atlassian products {unknown}; known: {sorted(PRODUCTS)}")
        return [p for p in PRODUCTS if p in names]
