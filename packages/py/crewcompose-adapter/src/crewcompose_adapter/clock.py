"""Times as the stores write them: ISO 8601 in UTC with milliseconds, like JavaScript's `Date.prototype.toISOString`."""

from __future__ import annotations

from datetime import UTC, datetime
from urllib.parse import quote


def utc_now() -> datetime:
    return datetime.now(UTC)


def iso(moment: datetime) -> str:
    """`2026-01-01T00:00:00.000Z`: the same text the TypeScript runtime stores, so times sort alike across languages."""
    moment = moment.astimezone(UTC)
    return f"{moment.strftime('%Y-%m-%dT%H:%M:%S')}.{moment.microsecond // 1000:03d}Z"


def epoch_ms(text: str) -> float:
    """Milliseconds since the epoch of an ISO 8601 time (`Date.parse`)."""
    moment = datetime.fromisoformat(text)
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=UTC)
    return moment.timestamp() * 1000


def encode_component(value: str) -> str:
    """JavaScript's `encodeURIComponent`, for file names a store shares with the TypeScript runtime."""
    return quote(value, safe="!*'()")
