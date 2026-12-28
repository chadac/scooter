"""Boards and their stages, kept in step across the router's folders and kanban's store.

The routes and the agent tools both go through here. A card's stage is the folder its
conversation is filed in; a conversation filed in the board folder itself is in the
first stage.
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
from dataclasses import dataclass, replace

import httpx

from .filed import Filings
from .folders import Conversation, FolderError, Folders
from .messages import Send
from .store import (
    GATE_DIRECTIONS, GATE_KINDS, PRIORITIES, Card, Details, Gate, GateResult, KanbanStore, Place, Skill, Stage, Tag,
)

MAX_TAG_CHARS = 24
MAX_BOARD_TAGS = 20
MAX_CARD_TAGS = 5
# A board's skills: what every agent on it is told when its conversation starts.
MAX_BOARD_SKILLS = 10
MAX_SKILL_NAME_CHARS = 60
MAX_SKILL_CHARS = 4_000
# What a board skill's name becomes in the agent's skill list, e.g. "board-release-steps".
SKILL_PREFIX = "board-"
# A gate's `added_by` when an agent set it: this, then its conversation's id.
AGENT_PREFIX = "agent:"
# A board's gates, and what one may hold.
MAX_BOARD_GATES = 20
MAX_GATE_NAME_CHARS = 60
MAX_GATE_PROMPT_CHARS = 4_000
# How much of the agent's note on a gate its next refusal repeats.
NOTE_CLIP_CHARS = 400
# Palette keys; the board maps each to its own classes.
TAG_COLORS = ("gray", "red", "orange", "yellow", "green", "teal", "blue", "purple")
# Router lookups a board load runs at once.
MAX_LOOKUPS = 8
# The most cards one board read may ask for.
MAX_READ_CARDS = 200
# More card ids than this push as none, meaning any.
MAX_PUSH_IDS = 100

logger = logging.getLogger(__name__)


class BoardError(Exception):
    """A request kanban refuses; `status` is the HTTP status the routes answer with."""

    def __init__(self, status: int, detail: str) -> None:
        super().__init__(detail)
        self.status = status
        self.detail = detail


def _refused(e: FolderError) -> BoardError:
    # User errors pass through; router failures are ours.
    return BoardError(e.status if e.status in (400, 404, 409) else 502, e.detail)


@dataclass(frozen=True)
class Located:
    """Where a conversation's card is: its board, the board's stages, and its stage."""

    conversation: Conversation
    place: Place
    stages: list[Stage]
    stage: Stage
    folder: str


@dataclass(frozen=True)
class Blocker:
    """A card another waits on, and whether it has reached its board's last stage."""

    id: str
    title: str
    stage: str
    done: bool
    note: str = ""

    def payload(self) -> dict:
        return {"id": self.id, "title": self.title, "stage": self.stage, "done": self.done}


def skill_slug(name: str) -> str:
    """The agent's name for a board skill: "Release steps" is `board-release-steps`."""
    slug = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")
    return (SKILL_PREFIX + slug)[:64].rstrip("-") if slug else ""


def skill_file(skill: Skill) -> dict:
    """A board skill as a skill provider prints it: its name and a whole SKILL.md."""
    name = skill_slug(skill.name)
    description = (
        f"The user's notes for every card on this kanban board: {skill.name}. "
        "Read them before you start work on the card, and follow them."
    )
    content = f"---\nname: {name}\ndescription: {json.dumps(description)}\n---\n\n# {skill.name}\n\n{skill.body}\n"
    return {"name": name, "content": content}


def gate_ask(g: Gate, skill: str = "") -> str:
    """What a prompt gate asks of the agent, e.g. `asks you to follow the skill board-release: tag, then deploy`."""
    follow = f" to follow the skill `{skill}`" if skill else ""
    return f"asks you{follow}" + (f": {g.prompt}" if g.prompt else "")


def gate_line(g: Gate, r: GateResult | None, stage: str = "", skill: str = "") -> str:
    """One gate as the agent reads it, e.g. `"Unit tests" (leaving Design; asks you: run the tests) — passed`.

    `skill` is the agent's name for the board skill a prompt gate follows, if it does.
    """
    what = gate_ask(g, skill) if g.kind == "prompt" else "the user's approval"
    when = f"{'entering' if g.direction == 'enter' else 'leaving'} {stage}; " if stage else ""
    said = f' ("{r.detail[:NOTE_CLIP_CHARS]}")' if r and r.detail else ""
    state = f" — {r.state}{said}" if r else ""
    return f'"{g.name}" ({when}{what}){state}'


def parse_priority(name: str) -> int:
    """A priority's stored number, from its name, e.g. "high"."""
    want = name.strip().casefold()
    if want not in PRIORITIES:
        raise BoardError(400, f"priority must be one of {', '.join(PRIORITIES)}")
    return PRIORITIES.index(want)


def quote_blockers(blockers: list[Blocker]) -> str:
    return ", ".join(f'"{b.title or b.id}" ({b.stage})' for b in blockers)


def positions(old: list[float | None]) -> list[float]:
    """Positions for items in this order, keeping the most old ones that stay in order.

    `old` is each item's current position, None for a new one. Keeping positions spares
    a router call per stage that didn't move.
    """
    n = len(old)
    # Longest strictly increasing run of old positions.
    best, prev = [0] * n, [-1] * n
    for i, p in enumerate(old):
        if p is None:
            continue
        best[i] = 1
        for j in range(i):
            q = old[j]
            if q is not None and q < p and best[j] + 1 > best[i]:
                best[i], prev[i] = best[j] + 1, j
    out: list[float | None] = [None] * n
    i = max(range(n), key=lambda k: best[k], default=-1)
    while i >= 0 and best[i]:
        out[i] = old[i]
        i = prev[i]
    # Spread the rest evenly between their kept neighbours.
    i = 0
    while i < n:
        if out[i] is not None:
            i += 1
            continue
        j = i
        while j < n and out[j] is None:
            j += 1
        lo, hi, k = out[i - 1] if i else None, out[j] if j < n else None, j - i
        for x in range(k):
            if lo is None and hi is None:
                out[i + x] = float(x + 1)
            elif lo is None:
                out[i + x] = hi - (k - x)
            elif hi is None:
                out[i + x] = lo + x + 1
            else:
                out[i + x] = lo + (hi - lo) * (x + 1) / (k + 1)
        i = j
    return [p for p in out if p is not None]


def _pick_color(used: list[str]) -> str:
    # The first palette color no tag has yet, cycling once all are used.
    return min(TAG_COLORS, key=lambda c: (used.count(c), TAG_COLORS.index(c)))


@dataclass
class Boards:
    store: KanbanStore
    folders: Folders
    # The stages a new board starts with.
    default_stages: list[str]
    # Tells a conversation its blockers are done; None sends nothing.
    send: Send | None = None
    # Reads placements straight from agent_host; None asks the router per card.
    filings: Filings | None = None

    async def stages(self, board: str, owner: str) -> list[Stage]:
        """A board's stages, giving one made before stages were folders its defaults."""
        stages = await self.store.stages(board)
        if stages:
            return stages
        for i, name in enumerate(self.default_stages):
            try:
                folder = await self.folders.create(owner, name, board)
            except FolderError as e:
                raise _refused(e) from None
            await self.store.add_stage(board, folder, name, float(i + 1))
        return await self.store.stages(board)

    async def changed(self, owner: str, *conversations: str) -> None:
        """Tell `owner`'s open boards; never raises, and no ids means anything."""
        ids = list(dict.fromkeys(c for c in conversations if c))
        try:
            await self.folders.changed(owner, ids if len(ids) <= MAX_PUSH_IDS else [])
        except FolderError as e:
            logger.warning("kanban change push failed", extra={"status": e.status, "error": e.detail})

    async def changed_card(self, key: str, owner: str = "") -> None:
        """`changed` for a card known only by its key."""
        try:
            conv = await self.folders.conversation(key)
        except FolderError as e:
            logger.warning("kanban change push failed", extra={"status": e.status, "error": e.detail})
            return
        if conv is not None:
            await self.changed(owner or conv.owner, conv.id)

    async def list(self, owner: str, board: str | None = None) -> list[dict]:
        """`owner`'s boards with their stages and tags; only `board` when given."""
        return [
            {
                "folder": b,
                "stages": [s.payload() for s in stages or await self.stages(b, owner)],
                "tags": [t.payload() for t in tags],
                "skills": [k.payload() for k in skills],
                "gates": [g.payload() for g in await self.store.gates(b)],
            }
            for b, stages, tags, skills in await self.store.layout(owner, board)
        ]

    async def own(self, owner: str, board: str) -> str:
        if await self.store.board_owner(board) != owner:
            raise BoardError(404, "no such board")
        return board

    async def save(
        self,
        owner: str,
        board: str,
        stages: list[Stage],
        tags: list[Tag],
        skills: list[Skill] | None = None,
        gates: list[Gate] | None = None,
    ) -> dict:
        """Make a board's stages, tags and skills these, in this order; returns the board as `list` shows it.

        An item with an empty id is new, a listed one keeps its id, and the rest are deleted.
        Stage folders change first, as the router can't share kanban's transaction; what they
        refuse is left as it was, and the store records what happened before the error is raised.
        """
        have = {s.folder: s for s in await self.stages(await self.own(owner, board), owner)}
        old_tags = {t.id: t for t in await self.store.tags(board)}
        stages, tags = self._check(stages, tags, have, old_tags)
        if skills is not None:
            skills = self._check_skills(skills, {k.id for k in await self.store.skills(board)})
        if gates is not None:
            kept = skills if skills is not None else await self.store.skills(board)
            gates = self._check_gates(
                gates, {s.folder for s in stages if s.folder}, {g.id for g in await self.store.gates(board)},
                {k.id for k in kept if k.id},
            )
        at = positions([have[s.folder].position if s.folder else None for s in stages])

        async def put(s: Stage, position: float) -> tuple[Stage | None, FolderError | None]:
            """The stage as the router now has it, and what it refused."""
            old = have.get(s.folder)
            try:
                folder = s.folder or await self.folders.create(owner, s.name, board)
            except FolderError as e:
                return None, e
            name = None if old and old.name == s.name else s.name
            moved = None if old and old.position == position else position
            try:
                if name is not None or moved is not None:
                    # The sidebar shows stages in the board's order.
                    await self.folders.update(owner, folder, name=name, position=moved)
            except FolderError as e:
                # The new folder exists even though the update failed.
                return old or Stage(folder, s.name, position), e
            return Stage(folder, s.name, position), None

        async def drop(stage: Stage) -> tuple[Stage | None, FolderError | None]:
            try:
                # Its conversations move up to the board's first stage.
                await self.folders.delete(owner, stage.folder)
            except FolderError as e:
                if e.status != 404:
                    return stage, e
            return None, None

        keep = {s.folder for s in stages}
        done = await asyncio.gather(
            *(put(s, p) for s, p in zip(stages, at)), *(drop(s) for f, s in have.items() if f not in keep)
        )
        outcome = sorted((st for st, _ in done if st is not None), key=lambda st: st.position)
        tag_at = positions([old_tags[t.id].position if t.id else None for t in tags])
        await self.store.save_board(
            board,
            outcome,
            [replace(t, position=p) for t, p in zip(tags, tag_at)],
            None if skills is None else [replace(k, position=float(i + 1)) for i, k in enumerate(skills)],
            None if gates is None else [replace(g, position=float(i + 1)) for i, g in enumerate(gates)],
        )
        await self.changed(owner)
        failed = next((e for _, e in done if e is not None), None)
        if failed is not None:
            raise _refused(failed)
        return (await self.list(owner, board))[0]

    def _check(
        self, stages: list[Stage], tags: list[Tag], have: dict[str, Stage], old_tags: dict[str, Tag]
    ) -> tuple[list[Stage], list[Tag]]:
        """The stages and tags a save asks for, cleaned up, or the BoardError refusing them."""
        if not stages:
            raise BoardError(409, "a board needs at least one stage")
        ids = [s.folder for s in stages if s.folder]
        if any(i not in have for i in ids) or len(set(ids)) != len(ids):
            raise BoardError(400, "stages must be new or this board's, each once")
        out_stages = []
        for s in stages:
            name = s.name.strip()
            if not name:
                raise BoardError(400, "a stage needs a name")
            out_stages.append(replace(s, name=name))
        if len(tags) > MAX_BOARD_TAGS:
            raise BoardError(409, f"a board has at most {MAX_BOARD_TAGS} tags")
        ids = [t.id for t in tags if t.id]
        if any(i not in old_tags for i in ids) or len(set(ids)) != len(ids):
            raise BoardError(400, "tags must be new or this board's, each once")
        out_tags: list[Tag] = []
        seen: set[str] = set()
        for t in tags:
            name = t.name.strip()
            if not name:
                raise BoardError(400, "a tag needs a name")
            if len(name) > MAX_TAG_CHARS:
                raise BoardError(400, f"a tag name is at most {MAX_TAG_CHARS} characters")
            if name.casefold() in seen:
                raise BoardError(409, f"this board already has a tag named `{name}`")
            seen.add(name.casefold())
            color = t.color or (old_tags[t.id].color if t.id else _pick_color([x.color for x in out_tags]))
            out_tags.append(replace(t, name=name, color=self._color(color)))
        return out_stages, out_tags

    @staticmethod
    def _check_skills(skills: list[Skill], have: set[str]) -> list[Skill]:
        """The skills a save asks for, trimmed, or the BoardError refusing them."""
        if len(skills) > MAX_BOARD_SKILLS:
            raise BoardError(409, f"a board has at most {MAX_BOARD_SKILLS} skills")
        ids = [k.id for k in skills if k.id]
        if any(i not in have for i in ids) or len(set(ids)) != len(ids):
            raise BoardError(400, "skills must be new or this board's, each once")
        out: list[Skill] = []
        seen: set[str] = set()
        for k in skills:
            name, body = k.name.strip(), k.body.strip()
            if not name:
                raise BoardError(400, "a skill needs a name")
            if len(name) > MAX_SKILL_NAME_CHARS:
                raise BoardError(400, f"a skill name is at most {MAX_SKILL_NAME_CHARS} characters")
            slug = skill_slug(name)
            if not slug:
                raise BoardError(400, f"the skill name `{name}` needs a letter or a digit")
            if slug in seen:
                raise BoardError(409, f"this board already has a skill named like `{name}`")
            seen.add(slug)
            if not body:
                raise BoardError(400, f"the skill `{name}` needs some text")
            if len(body) > MAX_SKILL_CHARS:
                raise BoardError(400, f"a skill is at most {MAX_SKILL_CHARS} characters")
            out.append(replace(k, name=name, body=body))
        return out

    @staticmethod
    def _check_gates(gates: list[Gate], stages: set[str], have: set[str], skills: set[str]) -> list[Gate]:
        """The gates a save asks for, cleaned up, or the BoardError refusing them.

        A gate sits on one of the board's saved stages, and follows one of its saved skills
        if any; a stage or skill new in this save gets gates once it is saved.
        """
        if len(gates) > MAX_BOARD_GATES:
            raise BoardError(409, f"a board has at most {MAX_BOARD_GATES} gates")
        ids = [g.id for g in gates if g.id]
        if any(i not in have for i in ids) or len(set(ids)) != len(ids):
            raise BoardError(400, "gates must be new or this board's, each once")
        out: list[Gate] = []
        for g in gates:
            if g.stage not in stages:
                raise BoardError(400, "a gate must be on one of this board's saved stages")
            if g.kind not in GATE_KINDS:
                raise BoardError(400, f"a gate's kind is one of {', '.join(GATE_KINDS)}")
            if g.direction not in GATE_DIRECTIONS:
                raise BoardError(400, f"a gate's direction is one of {', '.join(GATE_DIRECTIONS)}")
            name = g.name.strip()
            if not name:
                raise BoardError(400, "a gate needs a name")
            if len(name) > MAX_GATE_NAME_CHARS:
                raise BoardError(400, f"a gate name is at most {MAX_GATE_NAME_CHARS} characters")
            prompt = g.prompt.strip()
            if g.kind == "prompt":
                if not prompt and not g.skill:
                    raise BoardError(400, f"the gate `{name}` needs a prompt, or a skill of this board to follow")
                if len(prompt) > MAX_GATE_PROMPT_CHARS:
                    raise BoardError(400, f"a gate's prompt is at most {MAX_GATE_PROMPT_CHARS} characters")
                if g.skill and g.skill not in skills:
                    raise BoardError(400, f"the gate `{name}` follows a skill this board doesn't have")
                out.append(replace(g, name=name, prompt=prompt))
            else:
                out.append(replace(g, name=name, prompt="", skill=""))
        return out

    async def create(self, owner: str, name: str) -> str:
        try:
            board = await self.folders.create(owner, name)
        except FolderError as e:
            raise _refused(e) from None
        await self.store.add_board(owner, board)
        await self.stages(board, owner)
        await self.changed(owner)
        return board

    async def rename(self, owner: str, board: str, name: str) -> None:
        try:
            await self.folders.update(owner, await self.own(owner, board), name=name)
        except FolderError as e:
            raise _refused(e) from None
        await self.changed(owner)

    async def delete(self, owner: str, board: str) -> None:
        try:
            await self.folders.delete(owner, await self.own(owner, board), subfolders=True)
        except FolderError as e:
            # Already gone from the sidebar, so just forget it.
            if e.status != 404:
                raise _refused(e) from None
        await self.store.remove_board(owner, board)
        await self.changed(owner)

    async def at(self, folder: str) -> tuple[Place, list[Stage], Stage] | None:
        """The board, its stages and the stage a folder shows as; None off every board."""
        place = await self.store.place(folder) if folder else None
        if place is None:
            return None
        stages = await self.stages(place.board, place.owner)
        stage = next((s for s in stages if s.folder == place.stage), stages[0])
        return place, stages, stage

    async def locate(self, key: str) -> Located:
        """Where the conversation with broker key `key` is filed, as its owner sees it."""
        try:
            conv = await self.folders.conversation(key)
            folder = await self.folders.placement(conv.owner, conv.id) if conv else None
        except FolderError as e:
            raise _refused(e) from None
        if conv is None:
            raise BoardError(404, "kanban can't find this conversation")
        found = await self.at(folder or "")
        if found is None or found[0].owner != conv.owner:
            raise BoardError(409, "this conversation isn't filed on a board")
        place, stages, stage = found
        return Located(conversation=conv, place=place, stages=stages, stage=stage, folder=folder or "")

    async def set_stage(self, key: str, stage: str, *, note: str | None) -> tuple[Located, Card]:
        """The agent moves its card: file the conversation in the stage named, by name or id.

        A blocked card can't move to a later stage; the user's moves are never gated.
        """
        where = await self.locate(key)
        want = stage.strip().casefold()
        to = next((s for s in where.stages if want in (s.name.casefold(), s.folder.casefold())), None)
        if to is None:
            raise BoardError(400, f"`{stage}` is not a stage on this board")
        owner, board, last = where.conversation.owner, where.place.board, where.stages[-1]
        if where.stages.index(to) > where.stages.index(where.stage):
            waiting = [b for b in await self.blockers(key, owner, board) if not b.done]
            if waiting:
                raise BoardError(
                    409,
                    f"this card is blocked by {quote_blockers(waiting)}, so it stays in \"{where.stage.name}\" "
                    f"or earlier until they reach \"{last.name}\". Do what you can here, then end your turn: "
                    "a message comes when they are done",
                )
        gates = self._owed(where.stages, where.stage, to, await self.store.gates(board))
        if gates:
            await self._pass_gates(key, where, gates)
        if to.folder != where.folder:
            try:
                await self.folders.file(owner, where.conversation.id, to.folder)
            except FolderError as e:
                raise _refused(e) from None
        card = await self.store.put(key, column=to.folder, by="agent", note=note)
        if to != where.stage:
            # Passing a gate counts once; back in its stage, the card meets it again.
            await self.store.clear_results(key, [g.id for g in await self.store.gates(board) if g.stage == where.stage.folder] + [g.id for g in gates])
        if to == last and where.stage != last:
            await self.release(key, owner, board)
        await self.changed(owner, where.conversation.id)
        return Located(where.conversation, where.place, where.stages, to, to.folder), card

    async def user_move(self, key: str, owner: str, column: str, position: float | None) -> Card:
        """Record the user's move to a stage of their board; reaching the last one releases its dependents."""
        place = await self.store.place(column)
        if place is None or place.stage is None or place.owner != owner:
            raise BoardError(400, "column must be one of your boards' stage ids")
        before = await self.store.card(key)
        left = await self.store.place(before.column) if before else None
        if left is not None and left.board != place.board:
            await self._leave(key, left.board, by="user")
        card = await self.store.put(key, column=column, by="user", position=position)
        if before is None or before.column != column:
            # The user's move is never gated, and the stage it left is met afresh; with no
            # card yet, any stage but this one may be the one it left.
            left = [
                g.id for g in await self.store.gates(place.board)
                if (g.stage == before.column if before else g.stage != column)
            ]
            await self.store.clear_results(key, left)
        stages = await self.stages(place.board, owner)
        if column == stages[-1].folder and (before is None or before.column != column):
            await self.release(key, owner, place.board)
        await self.changed_card(key, owner)
        return card

    async def named_boards(self, owner: str) -> list[tuple[str, str, list[Stage]]]:
        """`owner`'s boards as (folder id, name, stages), oldest first."""
        try:
            names = await self.folders.folder_names(owner)
        except FolderError as e:
            raise _refused(e) from None
        return [
            (b, names.get(b, ""), stages or await self.stages(b, owner))
            for b, stages, _, _ in await self.store.layout(owner)
        ]

    async def move_to_board(
        self, key: str, ref: str, board: str, stage: str = "", *, note: str | None = None
    ) -> tuple[Conversation, str, Stage]:
        """The agent moves `ref` (its own card when empty, else a card on its board) to another of the
        owner's boards, named by name or id, in `stage` or the first one; no gate holds it."""
        where = await self.locate(key)
        owner, here = where.conversation.owner, where.place.board
        conv = await self.card_on(owner, here, ref) if ref.strip() else where.conversation
        want = board.strip().casefold()
        found = next(
            ((b, n, s) for b, n, s in await self.named_boards(owner) if want in (b.casefold(), n.casefold())), None
        )
        if found is None:
            raise BoardError(404, f"`{board}` is not one of the user's boards; kanban_list_boards lists them")
        to_board, name, stages = found
        if to_board == here:
            raise BoardError(400, "the card is already on this board; use kanban_set_status to change its stage")
        pick = stage.strip().casefold()
        to = next((s for s in stages if pick in (s.name.casefold(), s.folder.casefold())), None) if pick else stages[0]
        if to is None:
            raise BoardError(400, f'`{stage}` is not a stage on "{name}"')
        try:
            await self.folders.file(owner, conv.id, to.folder)
        except FolderError as e:
            raise _refused(e) from None
        await self._leave(conv.key, here, by="agent")
        await self.store.put(conv.key, column=to.folder, by="agent", note=note)
        if to == stages[-1]:
            await self.release(conv.key, owner, to_board)
        await self.changed(owner, conv.id)
        return conv, name, to

    async def _leave(self, key: str, board: str, *, by: str) -> None:
        """Forget what a card had on the board it moved off: its tags, blockers both ways, and gate results."""
        await self.store.set_card_tags(key, [])
        await self.store.set_blockers(key, [], by=by)
        for dep in await self.store.dependents(key):
            await self.store.set_blockers(dep, [b for b in await self.store.blockers(dep) if b != key], by=by)
        await self.store.clear_results(key, [g.id for g in await self.store.gates(board)])

    async def user_request_move(self, key: str, owner: str, column: str) -> Stage:
        """The user asks the card's agent to move it to `column`, so its gates run on the way.

        The agent's kanban_set_status owes the gates as for its own moves; the card moves only
        once it has passed them. Nothing changes here until it does.
        """
        if self.send is None:
            raise BoardError(503, "kanban can't message this conversation's agent")
        on = await self._board_of(key, owner)
        if on is None:
            raise BoardError(409, "this conversation isn't filed on one of your boards")
        conv, board, _ = on
        to = next((s for s in await self.stages(board, owner) if s.folder == column), None)
        if to is None:
            raise BoardError(400, "column must be a stage of this card's board")
        try:
            await self.send(
                conv.id,
                f'The user wants this card moved to "{to.name}" on the kanban board, once its gates pass. '
                f'Call kanban_set_status with column "{to.name}" now: it lists what the move owes. Carry each '
                "prompt out, answer it with kanban_answer_gate, and call kanban_set_status again; if something "
                "is in the way, tell the user what.",
            )
        except httpx.HTTPError as e:
            logger.warning("kanban move request failed", extra={"conversation_id": conv.id, "error": str(e)})
            raise BoardError(502, "couldn't reach this conversation's agent") from None
        return to

    @staticmethod
    def _owed(stages: list[Stage], at: Stage, to: Stage, gates: list[Gate]) -> list[Gate]:
        """The gates a move from `at` to `to` must pass: for leaving each stage it leaves and
        entering each it enters, the stages it jumps over included; none going back."""
        i, j = stages.index(at), stages.index(to)
        left = {s.folder for s in stages[i:j]}
        entered = {s.folder for s in stages[i + 1 : j + 1]}
        return [g for g in gates if g.stage in (entered if g.direction == "enter" else left)]

    @staticmethod
    def _in_order(stages: list[Stage], gates: list[Gate]) -> list[Gate]:
        """Gates in the order a move meets them: leaving a stage, then entering the next."""
        order = {s.folder: i for i, s in enumerate(stages)}
        return sorted(gates, key=lambda g: (order.get(g.stage, 0) * 2 - (g.direction == "enter"), g.position))

    async def _pass_gates(self, key: str, where: Located, gates: list[Gate]) -> None:
        """Raise the BoardError holding the card back, unless it has passed every gate.

        Prompts go first: the agent carries each out and answers it with kanban_answer_gate,
        then moves. Approvals come last, so the user is asked once the rest passes; asking
        records a pending request the board shows.
        """
        results = await self.store.gate_results(key)
        skills = {k.id: skill_slug(k.name) for k in await self.store.skills(where.place.board)}
        names = {s.folder: s.name for s in where.stages}
        gates = sorted(self._in_order(where.stages, gates), key=lambda g: g.kind != "prompt")
        todo: list[str] = []
        for g in (g for g in gates if g.kind == "prompt"):
            r = results.get(g.id)
            if r is not None and r.state == "passed":
                continue
            line = gate_line(g, None, names.get(g.stage, ""), skills.get(g.skill, ""))
            if r is not None and r.state == "failed":
                said = f' ("{r.detail[:NOTE_CLIP_CHARS]}")' if r.detail else ""
                line += f" — you answered that it failed{said}; address that, then answer it again"
            todo.append(line)
        if todo:
            raise BoardError(
                409,
                f"this card can't move on from \"{where.stage.name}\" until it passes:\n- " + "\n- ".join(todo)
                + "\n\nCarry each out, answer it with kanban_answer_gate(gate, passed, note), and call "
                "kanban_set_status again",
            )
        waiting: list[Gate] = []
        for g in (g for g in gates if g.kind == "approval"):
            r = results.get(g.id)
            if r is not None and r.state == "approved":
                continue
            if r is None or r.state != "pending":
                await self.store.put_result(key, g.id, state="pending", by="agent")
            waiting.append(g)
        if waiting:
            await self.changed(where.conversation.owner, where.conversation.id)
            names = ", ".join(f'"{g.name}"' for g in waiting)
            raise BoardError(
                409,
                f"moving on from \"{where.stage.name}\" needs the user's approval ({names}). They have been asked "
                "on the board. Tell them what to look at, then end your turn: a message comes when they approve "
                "or reject it",
            )

    async def gate_view(
        self, key: str, board: str, stages: list[Stage], stage: Stage
    ) -> list[tuple[Gate, GateResult | None]]:
        """The gates the card's move to the next stage owes, each with where the card stands on it."""
        i = stages.index(stage)
        if i + 1 >= len(stages):
            return []
        gates = self._in_order(stages, self._owed(stages, stage, stages[i + 1], await self.store.gates(board)))
        results = await self.store.gate_results(key) if gates else {}
        return [(g, results.get(g.id)) for g in gates]

    async def answer(self, key: str, gate: str, *, passed: bool, note: str = "") -> tuple[Located, Gate, GateResult]:
        """The agent answers one of its board's prompt gates, by name or id, with a note the user sees.

        Any prompt gate of the board may be answered, so a move can be prepared ahead; the
        pass is used up by the move, as any gate's is.
        """
        where = await self.locate(key)
        want = gate.strip().casefold()
        prompts = [g for g in await self.store.gates(where.place.board) if g.kind == "prompt"]
        found = [g for g in prompts if want in (g.id.casefold(), g.name.casefold())]
        if not found:
            names = ", ".join(f'"{g.name}"' for g in prompts) or "there are none"
            raise BoardError(404, f"`{gate}` is not a prompt gate on this card's board ({names})")
        if len(found) > 1:
            raise BoardError(409, f'several gates are called "{found[0].name}"; answer by id: ' + ", ".join(g.id for g in found))
        g = found[0]
        result = await self.store.put_result(
            key, g.id, state="passed" if passed else "failed", by="agent", detail=note.strip()
        )
        await self.changed(where.conversation.owner, where.conversation.id)
        return where, g, result

    async def decide(self, owner: str, key: str, gate_id: str, *, approve: bool, comment: str = "") -> GateResult:
        """The user approves or rejects one of a card's approval gates, and its agent is told."""
        on = await self._board_of(key, owner)
        if on is None:
            raise BoardError(409, "this conversation isn't filed on one of your boards")
        conv, board, _ = on
        gate = next((g for g in await self.store.gates(board) if g.id == gate_id), None)
        if gate is None or gate.kind != "approval":
            raise BoardError(404, "no such approval gate on this card's board")
        comment = comment.strip()
        before = (await self.store.gate_results(key)).get(gate_id)
        result = await self.store.put_result(
            key, gate_id, state="approved" if approve else "rejected", by="user", detail=comment
        )
        said = f' They said: "{comment}".' if comment else ""
        if approve:
            text = (
                f'The user approved "{gate.name}" on the kanban board.{said} '
                "Move the card on to its next stage with kanban_set_status now."
            )
        else:
            text = (
                f'The user rejected "{gate.name}" on the kanban board.{said} '
                "Address it, then call kanban_set_status again to ask for approval."
            )
        # A rejection is always feedback; an approval only matters to an agent that asked.
        if self.send is not None and (not approve or (before is not None and before.state == "pending")):
            try:
                await self.send(conv.id, text)
            except httpx.HTTPError as e:
                logger.warning("kanban approval message failed", extra={"conversation_id": conv.id, "error": str(e)})
        await self.changed(owner, conv.id)
        return result

    async def stage_of_card(self, key: str, owner: str) -> tuple[str, list[Stage], Stage] | None:
        """The board, its stages and the stage `owner` filed the card on; None off every board."""
        on = await self._board_of(key, owner)
        if on is None:
            return None
        conv, board, placements = on
        found = await self.at(placements.get(conv.id) or "")
        return (board, found[1], found[2]) if found else None

    async def _conversation(self, ref: str) -> Conversation | None:
        try:
            return await self.folders.conversation(ref)
        except FolderError as e:
            raise _refused(e) from None

    async def _placements(self, owner: str) -> dict[str, str]:
        try:
            return await self.folders.filed(owner)
        except FolderError as e:
            raise _refused(e) from None

    async def _filed_on(
        self, filings: Filings, owner: str, folders: list[str]
    ) -> tuple[dict[str, str], dict[str, Conversation]]:
        """Placements in `folders`, and their conversations by id and key, from one read."""
        placements: dict[str, str] = {}
        known: dict[str, Conversation] = {}
        for f in await filings.filed_in(owner, folders):
            conv = f.conversation
            # No workspace recorded yet, so only the agent-host knows its key.
            if not conv.key:
                conv = await self._conversation(conv.id) or conv
            placements[conv.id] = f.folder
            known[conv.id] = conv
            if conv.key and not f.subagent:
                known[conv.key] = conv
        return placements, known

    async def _stage_of(self, conv: Conversation, owner: str, board: str, placements: dict[str, str]) -> Stage | None:
        """The stage `conv` shows in on `board`; None when it isn't on it."""
        if conv.owner != owner:
            return None
        found = await self.at(placements.get(conv.id) or "")
        if found is None or found[0].board != board or found[0].owner != owner:
            return None
        return found[2]

    async def blockers(
        self, key: str, owner: str, board: str, *, placements: dict[str, str] | None = None
    ) -> list[Blocker]:
        """The cards `key` waits on that are still on its board; the rest no longer block it."""
        keys = await self.store.blockers(key)
        if not keys:
            return []
        placements = await self._placements(owner) if placements is None else placements
        last = (await self.stages(board, owner))[-1]
        out: list[Blocker] = []
        for k in keys:
            conv = await self._conversation(k)
            stage = await self._stage_of(conv, owner, board, placements) if conv else None
            if conv is None or stage is None:
                continue
            card = await self.store.card(k)
            out.append(Blocker(conv.id, conv.title, stage.name, stage.folder == last.folder, card.note if card else ""))
        return out

    async def card_on(
        self, owner: str, board: str, ref: str, placements: dict[str, str] | None = None
    ) -> Conversation:
        """The conversation `ref` (its id or card key) names, if it is a card on `board`."""
        placements = await self._placements(owner) if placements is None else placements
        conv = await self._conversation(ref.strip()) if ref.strip() else None
        if conv is None or await self._stage_of(conv, owner, board, placements) is None:
            raise BoardError(404, f"`{ref}` is not a card on this board")
        return conv

    async def _waits_on(self, start: str, target: str) -> bool:
        """Whether `start` already waits on `target`, directly or through other cards."""
        seen: set[str] = set()
        todo = [start]
        while todo:
            k = todo.pop()
            if k == target:
                return True
            if k not in seen:
                seen.add(k)
                todo.extend(await self.store.blockers(k))
        return False

    async def set_blockers(
        self, owner: str, board: str, card: Conversation, refs: list[str], *, by: str
    ) -> list[Blocker]:
        """Replace `card`'s blockers with the cards `refs` names, all on `board`."""
        placements = await self._placements(owner)
        chosen: list[Conversation] = []
        for ref in refs:
            conv = await self.card_on(owner, board, ref, placements)
            if conv.key == card.key:
                raise BoardError(400, "a card can't block itself")
            if await self._waits_on(conv.key, card.key):
                raise BoardError(409, f'"{conv.title or conv.id}" already waits on this card, so it can\'t block it')
            chosen.append(conv)
        await self.store.set_blockers(card.key, [c.key for c in chosen], by=by)
        await self.changed(owner, card.id)
        return await self.blockers(card.key, owner, board, placements=placements)

    async def add_card(self, key: str, ref: str, refs: list[str]) -> tuple[Conversation, Stage, list[Blocker]]:
        """File another of the owner's conversations on the caller's board, in its first stage unless already on it."""
        where = await self.locate(key)
        owner, board = where.conversation.owner, where.place.board
        conv = await self._conversation(ref.strip()) if ref.strip() else None
        if conv is None or conv.owner != owner:
            raise BoardError(404, f"`{ref}` isn't a conversation of this board's owner")
        placements = await self._placements(owner)
        stage = await self._stage_of(conv, owner, board, placements)
        if stage is None:
            if await self.at(placements.get(conv.id) or ""):
                raise BoardError(409, "that conversation is on another board")
            stage = where.stages[0]
            try:
                await self.folders.file(owner, conv.id, stage.folder)
            except FolderError as e:
                raise _refused(e) from None
        blockers = (
            await self.set_blockers(owner, board, conv, refs, by="agent")
            if refs else await self.blockers(conv.key, owner, board)
        )
        return conv, stage, blockers

    async def cards(self, owner: str, board: str) -> list[dict]:
        """Every card on `board`, in stage order, with its blockers."""
        placements = await self._placements(owner)
        stages = await self.stages(board, owner)
        at = {s.folder: i for i, s in enumerate(stages)} | {board: 0}
        out: list[tuple[int, dict]] = []
        for conv_id, folder in placements.items():
            if folder not in at:
                continue
            conv = await self._conversation(conv_id)
            if conv is None or conv.owner != owner:
                continue
            blockers = await self.blockers(conv.key, owner, board, placements=placements)
            out.append((at[folder], {
                "id": conv.id, "title": conv.title, "stage": stages[at[folder]].name,
                "blocked_by": [b.payload() for b in blockers],
            }))
        return [c for _, c in sorted(out, key=lambda t: t[0])]

    async def board_cards(self, owner: str, board: str, conversations: list[str]) -> dict[str, dict]:
        """The cards of `conversations` on `board`, by conversation id, in one read."""
        stages = await self.stages(await self.own(owner, board), owner)
        # The board folder itself shows as its first stage.
        stage_of = {s.folder: s for s in stages} | {board: stages[0]}
        if self.filings is not None:
            placements, known = await self._filed_on(self.filings, owner, list(stage_of))
        else:
            placements, known = await self._placements(owner), {}
        gate = asyncio.Semaphore(MAX_LOOKUPS)

        async def look(ref: str) -> Conversation | None:
            conv = known.get(ref)
            if conv is None and self.filings is None:
                async with gate:
                    conv = await self._conversation(ref)
            on_board = conv is not None and conv.owner == owner and placements.get(conv.id) in stage_of
            return conv if on_board else None

        asked = list(dict.fromkeys(conversations))
        on = {c.key: c for c in await asyncio.gather(*(look(c) for c in asked)) if c is not None}
        view = await self.store.board_view(list(on))
        # Blockers outside the asked cards still need their stage.
        rest = {k for ks in view.blockers.values() for k in ks} - on.keys()
        near = on | {c.key: c for c in await asyncio.gather(*(look(k) for k in rest)) if c is not None}

        # As in `blockers`, only cards on this board block.
        def blocker(k: str) -> dict:
            stage = stage_of[placements[near[k].id]]
            return Blocker(near[k].id, near[k].title, stage.name, stage == stages[-1]).payload()

        return {
            conv.id: {
                "card": view.cards[key].payload() if key in view.cards else None,
                "blockers": [blocker(k) for k in view.blockers.get(key, []) if k in near],
                "tags": view.tags.get(key, []),
                "priority": view.details.get(key, Details()).payload()["priority"],
                # Approval gates the agent has asked the user for.
                "awaiting": view.pending.get(key, []),
            }
            for key, conv in on.items()
        }

    async def release(self, key: str, owner: str, board: str) -> list[str]:
        """Message each card whose last open blocker `key` was; returns their conversation ids.

        A failure here is logged, never raised: the move it follows has already happened.
        """
        if self.send is None:
            return []
        told: list[str] = []
        try:
            placements = await self._placements(owner)
            for dep in await self.store.dependents(key):
                conv = await self._conversation(dep)
                if conv is None or await self._stage_of(conv, owner, board, placements) is None:
                    continue
                blockers = await self.blockers(dep, owner, board, placements=placements)
                if not blockers or not all(b.done for b in blockers):
                    continue
                done = ", ".join(
                    f'"{b.title or b.id}"' + (f' (note: "{b.note}")' if b.note else "") for b in blockers
                )
                text = (
                    f"The cards blocking this one on the kanban board are done: {done}. "
                    "You can move this card on to its next stage now."
                )
                try:
                    await self.send(conv.id, text)
                    told.append(conv.id)
                except httpx.HTTPError as e:
                    logger.warning("kanban unblock message failed", extra={"conversation_id": conv.id, "error": str(e)})
        except BoardError as e:
            logger.warning("kanban could not release dependents", extra={"card": key, "error": e.detail})
        return told

    async def blockers_of(self, key: str, owner: str) -> list[Blocker]:
        """`key`'s blockers on whatever board `owner` filed it on; [] off every board."""
        if not await self.store.blockers(key):
            return []
        on = await self._board_of(key, owner)
        if on is None:
            return []
        _, board, placements = on
        return await self.blockers(key, owner, board, placements=placements)

    async def _board_of(self, key: str, owner: str) -> tuple[Conversation, str, dict[str, str]] | None:
        """`key`'s conversation, the board `owner` filed it on, and their placements; None off every board."""
        conv = await self._conversation(key)
        if conv is None or conv.owner != owner:
            return None
        placements = await self._placements(owner)
        found = await self.at(placements.get(conv.id) or "")
        if found is None or found[0].owner != owner:
            return None
        return conv, found[0].board, placements

    async def dependents_of(self, key: str, owner: str) -> list[Blocker]:
        """The cards on `key`'s board that wait on it, each with its own stage."""
        keys = await self.store.dependents(key)
        on = await self._board_of(key, owner) if keys else None
        if on is None:
            return []
        _, board, placements = on
        last = (await self.stages(board, owner))[-1]
        out: list[Blocker] = []
        for k in keys:
            conv = await self._conversation(k)
            stage = await self._stage_of(conv, owner, board, placements) if conv else None
            if conv is not None and stage is not None:
                out.append(Blocker(conv.id, conv.title, stage.name, stage.folder == last.folder))
        return out

    async def user_set_blockers(self, owner: str, key: str, refs: list[str]) -> list[Blocker]:
        """The user replaces a card's blockers; clearing its last open one tells its agent."""
        on = await self._board_of(key, owner)
        if on is None:
            raise BoardError(409, "this conversation isn't filed on one of your boards")
        conv, board, placements = on
        waited = any(not b.done for b in await self.blockers(key, owner, board, placements=placements))
        blockers = await self.set_blockers(owner, board, conv, refs, by="user")
        if waited and all(b.done for b in blockers) and self.send is not None:
            try:
                await self.send(
                    conv.id,
                    "The user removed the open blockers from this card on the kanban board. "
                    "You can move it on to its next stage now.",
                )
            except httpx.HTTPError as e:
                logger.warning("kanban unblock message failed", extra={"conversation_id": conv.id, "error": str(e)})
        return blockers

    async def set_details(
        self, key: str, *, by: str, description: str | None = None, priority: str | None = None, owner: str = ""
    ) -> Details:
        """Change a card's description or priority, named as `parse_priority` takes it.

        With `owner`, the user's edit: only to a conversation of theirs, not one shared with them.
        """
        conv = await self._conversation(key) if owner else None
        if owner and (conv is None or conv.owner != owner):
            raise BoardError(404, "you can only change the details of your own conversations")
        level = None if priority is None else parse_priority(priority)
        details = await self.store.set_details(key, by=by, description=description, priority=level)
        if conv is not None:
            await self.changed(owner, conv.id)
        else:
            await self.changed_card(key)
        return details

    @staticmethod
    def _color(color: str) -> str:
        if color not in TAG_COLORS:
            raise BoardError(400, f"color must be one of {', '.join(TAG_COLORS)}")
        return color

    async def tag_card(
        self, owner: str, key: str, tags: list[str], *, board: str = "", create: list[str] | None = None
    ) -> tuple[list[str], list[Tag]]:
        """The user replaces a card's tags, all from one of their boards, by id.

        `create` names tags to add to `board` and put on the card too; one the board
        already has is used as is. Returns the card's tag ids and the tags made.
        """
        tags = list(dict.fromkeys(tags))
        names = list(dict.fromkeys(n.strip() for n in create or [] if n.strip()))
        if board:
            await self.own(owner, board)
        if names and not board:
            raise BoardError(400, "board is required to create tags")
        if tags:
            board_of = await self.store.tag_boards(owner, tags)
            on = {board_of.get(t) for t in tags}
            if None in on or len(on) != 1 or (board and on != {board}):
                raise BoardError(400, "tags must be ids of one of your boards' tags")
        made: list[Tag] = []
        if names:
            have = await self.store.tags(board)
            by_name = {t.name.casefold(): t for t in have}
            for n in names:
                if n.casefold() in by_name:
                    tags.append(by_name[n.casefold()].id)
                    continue
                if len(n) > MAX_TAG_CHARS:
                    raise BoardError(400, f"a tag name is at most {MAX_TAG_CHARS} characters")
                used = [t.color for t in [*have, *made]]
                last = (made or have)[-1].position if made or have else 0.0
                made.append(Tag("", n, _pick_color(used), last + 1))
            if len(have) + len(made) > MAX_BOARD_TAGS:
                raise BoardError(409, f"a board has at most {MAX_BOARD_TAGS} tags")
            tags = list(dict.fromkeys(tags))
        if len(tags) + len(made) > MAX_CARD_TAGS:
            raise BoardError(400, f"a card has at most {MAX_CARD_TAGS} tags")
        made = await self.store.set_card_tags(key, tags, board_id=board, create=made)
        # New tags change the board, not just the card.
        await (self.changed(owner) if made else self.changed_card(key, owner))
        return [*tags, *(t.id for t in made)], made

    async def set_tags(self, key: str, names: list[str]) -> Located:
        """The agent replaces its card's tags, by name, from its board's tags."""
        where = await self.locate(key)
        board = await self.store.tags(where.place.board)
        by_name = {t.name.casefold(): t for t in board}
        unknown = [n for n in names if n.strip().casefold() not in by_name]
        if unknown:
            have = ", ".join(f"`{t.name}`" for t in board) or "none"
            raise BoardError(400, f"{', '.join(f'`{n}`' for n in unknown)} not on this board; its tags: {have}")
        picked = list(dict.fromkeys(by_name[n.strip().casefold()].id for n in names))
        if len(picked) > MAX_CARD_TAGS:
            raise BoardError(400, f"a card has at most {MAX_CARD_TAGS} tags")
        await self.store.set_card_tags(key, picked)
        await self.changed(where.conversation.owner, where.conversation.id)
        return where

    async def set_skill(self, key: str, name: str, body: str) -> tuple[Located, str, str]:
        """The agent writes, replaces or (with an empty `body`) deletes one of its board's skills.

        The skill is matched by the name the agent sees it as, so "Release steps" and
        "board-release-steps" are the same one. Returns where the card is, the skill's name
        as the agent sees it, and what happened: "added", "updated" or "deleted".
        """
        where = await self.locate(key)
        board = where.place.board
        have = await self.store.skills(board)
        want = name.strip()
        if want.casefold().startswith(SKILL_PREFIX):
            want = want[len(SKILL_PREFIX) :].strip()
        slug = skill_slug(want)
        if not slug:
            raise BoardError(400, f"the skill name `{name}` needs a letter or a digit")
        at = next((i for i, k in enumerate(have) if skill_slug(k.name) == slug), None)
        if not body.strip():
            if at is None:
                names = ", ".join(f"`{skill_slug(k.name)}`" for k in have) or "none"
                raise BoardError(404, f"this board has no skill `{slug}`; its skills: {names}")
            skills, done = have[:at] + have[at + 1 :], "deleted"
        elif at is None:
            skills, done = [*have, Skill(id="", name=want, body=body, position=0.0)], "added"
        else:
            # It keeps the name the user gave it.
            skills, done = [*have[:at], replace(have[at], body=body), *have[at + 1 :]], "updated"
        skills = self._check_skills(skills, {k.id for k in have})
        await self.store.save_skills(board, [replace(k, position=float(i + 1)) for i, k in enumerate(skills)])
        await self.changed(where.conversation.owner)
        return where, slug, done

    async def set_gate(
        self, key: str, stage: str, name: str, *, prompt: str = "", skill: str = "", direction: str = "leave",
    ) -> tuple[Located, Gate | None, str]:
        """The agent adds, changes or (with no `prompt` and no `skill`) deletes a prompt gate on its board.

        A gate is matched by its name on `stage`. The agent adds only prompt gates, and
        changes or deletes only the gates its own conversation set: an approval, a gate the
        user set or has since edited, or one another card's agent set is the user's to change
        in Edit board, so an agent can't lift a gate holding its card. `skill` is a board
        skill's name, with or without `board-`. Returns where the card is, the gate as saved
        (None once deleted), and what happened: "added", "updated" or "deleted".
        """
        where = await self.locate(key)
        board = where.place.board
        want = stage.strip().casefold()
        at = next((s for s in where.stages if s.name.casefold() == want), None)
        if at is None:
            names = ", ".join(f'"{s.name}"' for s in where.stages)
            raise BoardError(404, f'no stage "{stage}" on this board; its stages: {names}')
        if direction not in GATE_DIRECTIONS:
            raise BoardError(400, f"a gate's direction is one of {', '.join(GATE_DIRECTIONS)}")
        title = name.strip()
        if not title:
            raise BoardError(400, "a gate needs a name")
        mine = AGENT_PREFIX + where.conversation.id
        have = await self.store.gates(board)
        i = next(
            (i for i, g in enumerate(have) if g.stage == at.folder and g.name.casefold() == title.casefold()), None
        )
        old = have[i] if i is not None else None
        if old is not None and (old.kind != "prompt" or old.added_by != mine):
            whose = (
                "the user's approval" if old.kind != "prompt"
                else "set by another card's agent" if old.added_by.startswith(AGENT_PREFIX)
                else "set by the user"
            )
            raise BoardError(
                409, f'the gate "{old.name}" on {at.name} is {whose}; only the user changes it, in Edit board. '
                "Add a gate with another name, or ask them"
            )
        skills = await self.store.skills(board)
        skill_id = ""
        if skill.strip():
            want_skill = skill.strip()
            if want_skill.casefold().startswith(SKILL_PREFIX):
                want_skill = want_skill[len(SKILL_PREFIX) :]
            slug = skill_slug(want_skill)
            found = next((k for k in skills if skill_slug(k.name) == slug), None)
            if found is None:
                names = ", ".join(f"`{skill_slug(k.name)}`" for k in skills) or "none"
                raise BoardError(404, f"this board has no skill `{slug}`; its skills: {names}")
            skill_id = found.id
        if not prompt.strip() and not skill_id:
            if old is None:
                raise BoardError(404, f'no gate "{title}" on {at.name} to delete; give a prompt or a skill to add one')
            gates, done, made = have[:i] + have[i + 1 :], "deleted", None
        else:
            made = Gate(
                id=old.id if old else "", stage=at.folder, kind="prompt", name=title, prompt=prompt,
                skill=skill_id, direction=direction, added_by=mine,
            )
            if old is None:
                gates, done = [*have, made], "added"
            else:
                gates, done = [*have[:i], made, *have[i + 1 :]], "updated"
        gates = self._check_gates(
            gates, {s.folder for s in where.stages}, {g.id for g in have},
            {k.id for k in skills},
        )
        gates = [replace(g, position=float(n + 1)) for n, g in enumerate(gates)]
        await self.store.save_gates(board, gates)
        await self.changed(where.conversation.owner)
        if made is not None:
            saved = await self.store.gates(board)
            made = next(g for g in saved if g.stage == at.folder and g.name.casefold() == title.casefold())
        return where, made, done

    async def tag_view(self, key: str, board: str) -> dict[str, list[Tag]]:
        """A board's tags and the card's, as `view` takes them."""
        tags = await self.store.tags(board)
        mine = set(await self.store.card_tags(key))
        return {"tags": tags, "card_tags": [t for t in tags if t.id in mine]}
