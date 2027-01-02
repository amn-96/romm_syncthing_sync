"""/llms.txt: how an agent uses the API. Everything about a kind of issue, its options and the filters comes from their definitions."""
import inspect

from fastapi.routing import APIRoute

from ..sync.issues import KINDS, IssueKind
from .schemas import GamesQuery, IssuesQuery

TEMPLATE = """# romm_sync

> Two-way sync of emulator saves and states between Syncthing folders and a RomM server. This JSON API serves the dashboard and is open to scripts and agents.

Games are identified by `rom_id`, RomM's ID for the ROM. A game can have several tracked files (saves and states).

## Settling what needs a decision

These actions change the user's save files, and only the user knows which progress they want. So:

1. GET /api/status. `issues` counts what is open, per kind below.
2. GET /api/issues, narrowed to the game or problem at hand (see Filters). Each issue has a `kind`, the `game`, the `details` to compare and the `actions` that settle it.
3. Read the kind's section below. Show the user what each copy is (device, time, size), say what the option you recommend keeps and replaces, and wait for their answer.
4. POST the chosen action's `body`, unchanged, to /api/issues/resolve. Don't send an action whose `unavailable` says why it would be refused. Several bodies can go to /api/issues/resolve-many as a list: all are checked before any is applied, and an issue can be named only once.
5. GET /api/issues with the same filters to confirm. Settling one issue can bring up another for the same game.

Errors carry a `detail` text. 404: the issue is gone, so it may already be resolved. 409: it changed since you listed it, or the option is refused now. Every action first checks the sync folder and RomM for a change you haven't seen; if there is one it does nothing and syncs, so the list is current. After either, list again, and show the user what is there before choosing again. 500: RomM or the disk failed; for a list, `detail` says how many were settled.

Whatever an action replaces or removes is backed up on the server first. The API can't restore a backup.

## Filters

Every filter given has to match, and an unknown one gets a 422. If what you asked for covers more than one game, ask the user which one is meant.

{filters}

## Kinds of issue

{kinds}

## Reading more

{routes}
- [OpenAPI schema](/openapi.json): what each kind's details and actions hold.
- [Interactive docs](/docs)
- [Route list](/api)
"""


def unwrapped(doc: str) -> str:
    return "\n\n".join(" ".join(paragraph.split()) for paragraph in inspect.cleandoc(doc).split("\n\n"))


def kind_section(kind: type[IssueKind]) -> str:
    notes = ["Counted in Needs You." if kind.counts else "Not counted in Needs You."]
    if not kind.listed:
        notes.append(f"Not in /api/issues: it is the `{kind.name}` field of GET /api/games/{{rom_id}}.")
    options = [f"- `{name}`{' (finished in the web UI)' if option.web_only else ''}: {unwrapped(option.doc)}" for name, option in kind.options.items()]
    return "\n\n".join([f"### {kind.name}", unwrapped(kind.__doc__), " ".join(notes), "\n".join(options) or "No options."])


def filters() -> str:
    def lines(model: type, names: list[str]) -> str:
        grouped: dict[str, list[str]] = {}
        for name in names:
            grouped.setdefault(model.model_fields[name].description, []).append(f"`{name}`")
        return "\n".join(f"- {', '.join(group)}: {meaning}" for meaning, group in grouped.items())

    shared = [name for name in IssuesQuery.model_fields if name in GamesQuery.model_fields]
    return "\n\n".join([f"/api/issues and /api/games take:\n\n{lines(IssuesQuery, shared)}",
                        *(f"Only {route}:\n\n{lines(model, [name for name in model.model_fields if name not in shared])}"
                          for route, model in (("/api/issues", IssuesQuery), ("/api/games", GamesQuery)))])


def render(api_routes: list[APIRoute]) -> str:
    # a path with a parameter can't be a link
    routes = "\n".join(f"- {f'GET {route.path}' if '{' in route.path else f'[GET {route.path}]({route.path})'}: "
                       f"{route.endpoint.__doc__.splitlines()[0]}" for route in api_routes if "status" in route.tags and "GET" in route.methods)
    return TEMPLATE.format(filters=filters(), kinds="\n\n".join(map(kind_section, KINDS)), routes=routes)
