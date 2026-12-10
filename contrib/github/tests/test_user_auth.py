"""GitHub user auth: profiles, SSH key registration, the bot identity, and the provider wiring."""

from __future__ import annotations

import json
from pathlib import Path

import httpx
import pytest

from scooter_broker_lib import commit_identity, ssh_keys
from scooter_broker_lib.authz import NoopAuthorizer
from scooter_broker_lib.context import BrokerContext
from scooter_broker_lib.owner import OwnerResolver
from scooter_broker_lib.sources.user_first import UserFirstSource
from scooter_broker_lib.commit_identity import Person
from scooter_broker_lib.testing import assert_rows_match_schema_sql, create_schema, sqlite_config
from scooter_broker_lib.user_auth import ForgeAuthError, Profile, Tokens, UserAuth
from scooter_broker_lib.user_secrets import KeyRing, SecretBox, _mint
from scooter_contrib_github import user_auth
from scooter_contrib_github.broker_provider import github

ROOT = Path(__file__).resolve().parents[1]
KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample alice (scooter)"
OLD = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOld alice (scooter)"


class FakeGitHub:
    def __init__(self) -> None:
        self.keys = [{"id": 7, "key": "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOld"}]
        self.calls: list[tuple[str, str, dict | None]] = []

    def handler(self, req: httpx.Request) -> httpx.Response:
        body = json.loads(req.content) if req.content else None
        self.calls.append((req.method, req.url.path, body))
        auth = req.headers.get("authorization", "")
        if req.url.path == "/user":
            if auth != "Bearer good":
                return httpx.Response(401)
            return httpx.Response(200, json={"login": "alice-gh", "id": 42, "name": None})
        if req.url.path == "/user/keys" and req.method == "POST":
            return httpx.Response(201, json={"id": 8})
        if req.url.path == "/user/keys" and req.method == "GET":
            return httpx.Response(200, json=self.keys)
        if req.url.path.startswith("/user/keys/") and req.method == "DELETE":
            return httpx.Response(204)
        if req.url.path == "/app":
            return httpx.Response(200, json={"slug": "scooter-app"})
        if req.url.path == "/users/scooter-app[bot]":
            return httpx.Response(200, json={"id": 99})
        return httpx.Response(404)


@pytest.fixture
def gh() -> FakeGitHub:
    return FakeGitHub()


@pytest.fixture
def users(gh) -> user_auth.GitHubUsers:
    return user_auth.GitHubUsers(host="github.com", client_id="cid", client_secret="cs", transport=httpx.MockTransport(gh.handler))


def test_the_row_model_matches_schema_sql():
    assert_rows_match_schema_sql(user_auth.Base, ROOT / "sql" / "schema.sql")


@pytest.mark.parametrize(
    "host,email",
    [("github.com", "42+alice-gh@users.noreply.github.com"), ("ghe.example.com", "42+alice-gh@users.noreply.ghe.example.com")],
)
def test_the_noreply_email(host, email):
    assert user_auth.noreply_email(host, 42, "alice-gh") == email


async def test_the_profile_uses_the_login_when_there_is_no_name(users):
    profile = await users.profile("good")
    assert (profile.login, profile.name, profile.email) == ("alice-gh", "alice-gh", "42+alice-gh@users.noreply.github.com")
    assert profile.external_id == "42"


async def test_a_refused_token_is_a_forge_auth_error(users):
    with pytest.raises(ForgeAuthError):
        await users.profile("bad")


async def test_the_ssh_key_is_added_without_its_comment(users, gh):
    await users.add_ssh_key("good", KEY)
    assert gh.calls[-1] == ("POST", "/user/keys", {"title": "Scooter", "key": "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample"})


async def test_removing_deletes_only_the_matching_key(users, gh):
    await users.remove_ssh_key("good", OLD)
    assert ("DELETE", "/user/keys/7", None) in gh.calls
    gh.calls.clear()
    await users.remove_ssh_key("good", KEY)
    assert not any(m == "DELETE" for m, _, _ in gh.calls)


def test_the_oauth_endpoints_follow_the_host():
    f = user_auth.GitHubUsers(host="ghe.example.com", client_id="c", client_secret="s").forge("https://x/cb")
    assert f.authorize_url == "https://ghe.example.com/login/oauth/authorize"
    assert f.token_url == "https://ghe.example.com/login/oauth/access_token"
    assert f.scopes == ()


async def test_the_bot_is_the_app_slug(gh):
    class App:
        def _generate_jwt(self) -> str:
            return "jwt"

    bot = user_auth.GitHubBot(App(), "github.com", transport=httpx.MockTransport(gh.handler))  # type: ignore[arg-type]
    person = await bot.person()
    assert (person.name, person.email) == ("scooter-app[bot]", "99+scooter-app[bot]@users.noreply.github.com")
    await bot.person()
    assert sum(1 for _, p, _ in gh.calls if p == "/app") == 1


async def test_a_key_change_swaps_the_key_on_the_linked_account(users, gh):
    class Auth:
        async def access_token(self, grant):
            return "good" if grant.user == "alice" else None

    await user_auth.on_key_change(Auth(), users, ssh_keys.SshKeyChange(grant=_mint("alice", "settings-session"), new=KEY, old=OLD))  # type: ignore[arg-type]
    paths = [(m, p) for m, p, _ in gh.calls]
    assert ("DELETE", "/user/keys/7") in paths and ("POST", "/user/keys") in paths
    gh.calls.clear()
    await user_auth.on_key_change(Auth(), users, ssh_keys.SshKeyChange(grant=_mint("bob", "settings-session"), new=KEY))  # type: ignore[arg-type]
    assert gh.calls == []


# -- provider wiring -----------------------------------------------------------


def _ctx() -> BrokerContext:
    async def fetch(conv):
        return None

    return BrokerContext(
        authorizer=NoopAuthorizer(),
        store_config=sqlite_config(),
        owners=OwnerResolver(fetch),
        user_secrets=SecretBox.of(KeyRing.generate()),
    )


@pytest.fixture
def token_env(monkeypatch):
    monkeypatch.setenv("GITHUB_TOKEN", "ghp_deployment")
    monkeypatch.delenv("GITHUB_APP_ID", raising=False)


def test_user_auth_off_keeps_the_deployment_credential(token_env, monkeypatch):
    monkeypatch.setenv("GITHUB_USER_AUTH_ENABLED", "false")
    p = github(_ctx())
    assert not isinstance(p.credential, UserFirstSource)
    assert not any(isinstance(t, UserAuth) for t in p.transports)


def test_user_auth_on_acts_as_the_user_first(token_env, monkeypatch):
    monkeypatch.setenv("GITHUB_USER_AUTH_ENABLED", "true")
    monkeypatch.setenv("GITHUB_OAUTH_REDIRECT_URL", "https://scooter.test/contrib-api/github/callback")
    p = github(_ctx())
    assert isinstance(p.credential, UserFirstSource)
    # Mounted before the http-proxy, whose catch-all would otherwise take /user/*.
    assert isinstance(p.transports[0], UserAuth)


def test_user_auth_needs_the_broker_context(token_env, monkeypatch):
    monkeypatch.setenv("GITHUB_USER_AUTH_ENABLED", "true")
    assert not isinstance(github().credential, UserFirstSource)


async def test_the_commit_identity_names_a_linked_user(token_env, monkeypatch):
    monkeypatch.setenv("GITHUB_USER_AUTH_ENABLED", "true")
    auth = github(_ctx()).transports[0]
    await create_schema(auth, user_auth.Base)
    await auth._save(_mint("alice", "settings-session"), "pat", Profile("alice-gh", "Alice", "42+alice-gh@users.noreply.github.com"), Tokens("x"))
    # A PAT deployment has no App, so no bot to credit.
    got = await commit_identity.resolve("alice")
    assert got == commit_identity.CommitIdentity(author=Person("Alice", "42+alice-gh@users.noreply.github.com"))
    assert await commit_identity.resolve("bob") == commit_identity.CommitIdentity(author=None)


async def test_a_token_deployment_commits_as_commit_as(token_env, monkeypatch):
    monkeypatch.setenv("GITHUB_COMMIT_NAME", "Alice")
    monkeypatch.setenv("GITHUB_COMMIT_EMAIL", "alice@example.com")
    github()
    alice = Person("Alice", "alice@example.com")
    assert await commit_identity.resolve(None) == commit_identity.CommitIdentity(author=alice)
    assert await commit_identity.resolve("bob", owner="bob") == commit_identity.CommitIdentity(author=alice)


# -- a profile's user auth -------------------------------------------------------------


@pytest.fixture
def work_profile(token_env, monkeypatch):
    """The root with user auth, and a GHES `work` profile with its own OAuth client."""
    monkeypatch.setenv("GITHUB_USER_AUTH_ENABLED", "true")
    monkeypatch.setenv("GITHUB_OAUTH_REDIRECT_URL", "https://scooter.test/contrib-api/github/callback")
    monkeypatch.setenv("GITHUB_PROFILES", json.dumps({"work": {"host": "ghe.example.com", "user_auth": True, "client_id": "work-cid"}}))
    monkeypatch.setenv("GITHUB_PROFILE_WORK_TOKEN", "ghes-pat")
    monkeypatch.setenv("GITHUB_PROFILE_WORK_APP_CLIENT_SECRET", "work-cs")


def _auths(p) -> dict[str, UserAuth]:
    return {t.connection: t for t in p.transports if isinstance(t, UserAuth)}


def _req(host: str):
    from scooter_broker_lib.forge.policy import ForgeRequest
    from scooter_broker_lib.types import Identity

    ident = Identity(conversation_id="c", namespace="ns", service_account="sa")
    return ForgeRequest(identity=ident, provider="github", via="forge-proxy", method="GET", host=host, path="/", kind="api")


def test_each_profile_with_user_auth_gets_its_own_oauth_client_and_callback(work_profile):
    auths = _auths(github(_ctx()))
    assert set(auths) == {"", "work"}
    work = auths["work"].forge
    assert (work.client_id, work.client_secret) == ("work-cid", "work-cs")
    assert work.authorize_url == "https://ghe.example.com/login/oauth/authorize"
    assert work.redirect_uri == "https://scooter.test/contrib-api/github/work/callback"
    assert auths[""].forge.redirect_uri == "https://scooter.test/contrib-api/github/callback"
    # The agent-host keeps a GHES account apart from a github.com one with the same id.
    assert (auths[""].provider, auths["work"].provider) == ("github", "github:work")


def test_a_profile_s_requests_try_its_own_linked_account(work_profile):
    connections = github(_ctx()).credential
    for host in ("ghe.example.com", "api.github.com"):
        assert isinstance(connections.pick(_req(host)).source, UserFirstSource)
    work = connections.pick(_req("ghe.example.com")).source
    assert work.user_credential.__self__.connection == "work"


def test_a_profile_without_user_auth_never_uses_a_linked_account(work_profile, monkeypatch):
    monkeypatch.setenv("GITHUB_PROFILES", json.dumps({"work": {"host": "ghe.example.com"}}))
    p = github(_ctx())
    assert set(_auths(p)) == {""}
    assert not isinstance(p.credential.pick(_req("ghe.example.com")).source, UserFirstSource)


def test_user_auth_on_a_profile_alone(token_env, monkeypatch):
    monkeypatch.setenv("GITHUB_PROFILES", json.dumps({"work": {"host": "ghe.example.com", "user_auth": True}}))
    monkeypatch.setenv("GITHUB_PROFILE_WORK_TOKEN", "ghes-pat")
    p = github(_ctx())
    assert set(_auths(p)) == {"work"}
    assert not isinstance(p.credential.pick(_req("api.github.com")).source, UserFirstSource)


async def test_the_settings_tab_lists_each_connection(work_profile):
    from fastapi import FastAPI
    from httpx import ASGITransport, AsyncClient
    from scooter_broker_lib.types import Identity

    p = github(_ctx())
    listing = next(t for t in p.transports if isinstance(t, user_auth.LinkableConnections))

    async def authed() -> Identity:
        return Identity(conversation_id="", namespace="ns", service_account="sa", relayed_user="alice")

    app = FastAPI()
    app.include_router(listing.routes(p, authed), prefix="/github")
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://broker") as c:
        assert (await c.get("/github/user/connections")).json() == [
            {"name": "", "label": "GitHub", "oauth": False},  # the root has no client id here
            {"name": "work", "label": "GitHub (ghe.example.com)", "oauth": True},
        ]


async def test_the_commit_identity_falls_back_to_a_profile_s_linked_account(work_profile):
    auths = _auths(github(_ctx()))
    await create_schema(auths[""], user_auth.Base)
    work = auths["work"]
    work._engine, work._session = auths[""]._engine, auths[""]._session
    ghes = Profile("alice-ghes", "Alice W", "7+alice-ghes@users.noreply.ghe.example.com")
    await work._save(_mint("alice", "settings-session"), "pat", ghes, Tokens("x"))
    got = await commit_identity.resolve("alice")
    assert got.author == Person("Alice W", "7+alice-ghes@users.noreply.ghe.example.com")


def test_each_connection_keeps_its_own_ssh_key_hook(work_profile):
    github(_ctx())
    names = [n for n in ssh_keys._listeners if "_on_key_change" in n]
    assert any(n.endswith("[]") for n in names) and any(n.endswith("[work]") for n in names)
