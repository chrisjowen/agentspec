"""The pattern registry: strategies a host registers, and those installed pattern packages provide."""

from __future__ import annotations

from importlib.metadata import entry_points

from .strategy import PatternStrategy

#: The entry point group pattern packages register their strategies under.
ENTRY_POINT_GROUP = "crewcompose.patterns"


def pattern_package(id: str) -> str:
    """The distribution that, by convention, provides the strategy for pattern `id`: `crewcompose-pattern-<id>`."""
    return f"crewcompose-pattern-{id}"


#: Strategies registered for the whole process with register_pattern.
_registered: dict[str, PatternStrategy] = {}


def register_pattern(strategy: PatternStrategy) -> None:
    """Register a strategy for the whole process: every discovering registry finds it."""
    _registered[f"{strategy.id}@{strategy.major}"] = strategy


def installed_pattern(id: str, major: int) -> PatternStrategy | None:
    """The strategy an installed pattern package registers under the `crewcompose.patterns` entry point `id`."""
    for entry in entry_points(group=ENTRY_POINT_GROUP, name=id):
        strategy = entry.load()
        if getattr(strategy, "id", None) == id and getattr(strategy, "major", None) == major:
            return strategy
    return None


class PatternRegistry:
    """The pattern strategies a host provides, by id and major version.

    With `discover`, it also finds strategies registered for the whole process and in installed
    pattern packages (the `crewcompose.patterns` entry points). Without it (the default), only
    what is registered here.
    """

    def __init__(self, *, discover: bool = False) -> None:
        self._strategies: dict[str, PatternStrategy] = {}
        self._discover = discover

    def register(self, strategy: PatternStrategy) -> PatternRegistry:
        self._strategies[f"{strategy.id}@{strategy.major}"] = strategy
        return self

    def get(self, id: str, major: int) -> PatternStrategy | None:
        """A strategy registered here, or (when discovering) for the whole process or in an installed package."""
        key = f"{id}@{major}"
        found = self._strategies.get(key)
        if found is not None or not self._discover:
            return found
        found = _registered.get(key) or installed_pattern(id, major)
        if found is not None:
            self.register(found)
        return found


def standard_patterns() -> PatternRegistry:
    """The registry `create_crew` uses by default: it discovers installed pattern packages, so
    installing `crewcompose-pattern-<id>` adds pattern `<id>`. Register your own on top of it."""
    return PatternRegistry(discover=True)
