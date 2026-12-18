"""`top_k` resolution: a whole-number float (schema-valid under `type: integer`) must resolve the same as the TS adapter, not silently fall back to the default."""

from crewcompose_adapter.load_sources import resolve_memory


def test_top_k_accepts_a_whole_number_float() -> None:
    specs = resolve_memory({"notes": {"provider": "mem0", "scope": "user", "top_k": 10.0}})
    assert specs[0].top_k == 10


def test_top_k_falls_back_to_the_default_for_a_fractional_value() -> None:
    specs = resolve_memory({"notes": {"provider": "mem0", "scope": "user", "top_k": 10.5}})
    assert specs[0].top_k == 5


def test_top_k_defaults_when_absent() -> None:
    specs = resolve_memory({"notes": {"provider": "mem0", "scope": "user"}})
    assert specs[0].top_k == 5
