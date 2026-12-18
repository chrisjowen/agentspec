"""Picking a model from `model.prefer` without silently substituting an unrelated one."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Generic, TypeVar

from .errors import BindingError
from .types import ModelPreferences

M = TypeVar("M")


@dataclass(frozen=True, slots=True)
class ModelOption(Generic[M]):
    """One model a harness can serve for a family named in `model.prefer`."""

    model: M
    #: Context window in tokens, used for `model.min_context`.
    context_window: int | None = None


@dataclass(frozen=True, slots=True)
class ModelChoice(Generic[M]):
    #: The preferred family that was chosen, or `override`.
    family: str
    model: M
    #: True when the host forced a model instead of honouring the preferences.
    substituted: bool


def select_model(
    prefs: ModelPreferences | None,
    catalog: dict[str, ModelOption[M]],
    *,
    harness: str,
    default_family: str,
    override: M | None = None,
) -> ModelChoice[M]:
    """Pick the first preferred family the catalogue can serve with a large enough context window."""
    if override is not None:
        return ModelChoice("override", override, True)
    families = prefs.prefer if prefs is not None and prefs.prefer else [default_family]
    rejected: list[str] = []
    for family in families:
        option = catalog.get(family)
        if option is None:
            rejected.append(f"{family} (not served)")
            continue
        if prefs is not None and prefs.min_context is not None:
            if option.context_window is None:
                rejected.append(f"{family} (context window unknown, min_context {prefs.min_context})")
                continue
            if option.context_window < prefs.min_context:
                rejected.append(f"{family} (context {option.context_window} < min_context {prefs.min_context})")
                continue
        return ModelChoice(family, option.model, False)
    raise BindingError(
        f"{harness} can serve none of the preferred models: {', '.join(rejected)}; known families: {', '.join(catalog)}"
    )
