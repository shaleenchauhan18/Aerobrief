import asyncio
import time
from collections import OrderedDict
from collections.abc import Awaitable, Callable
from typing import Any


class TTLCache:
    """In-memory TTL cache that collapses concurrent loads of the same key."""

    def __init__(self, max_entries: int = 256, clock: Callable[[], float] = time.monotonic):
        self._entries: OrderedDict[str, tuple[float, Any]] = OrderedDict()
        self._locks: dict[str, asyncio.Lock] = {}
        self._max_entries = max_entries
        self._clock = clock

    def get(self, key: str) -> Any | None:
        entry = self._entries.get(key)
        if entry is None:
            return None
        expires_at, value = entry
        if self._clock() >= expires_at:
            del self._entries[key]
            return None
        return value

    def set(self, key: str, value: Any, ttl: float) -> None:
        self._entries[key] = (self._clock() + ttl, value)
        self._entries.move_to_end(key)
        while len(self._entries) > self._max_entries:
            evicted, _ = self._entries.popitem(last=False)
            lock = self._locks.get(evicted)
            if lock and not lock.locked():
                del self._locks[evicted]

    async def get_or_load(
        self, key: str, loader: Callable[[], Awaitable[tuple[Any, float]]]
    ) -> tuple[Any, bool]:
        """Return (value, was_cached). The loader returns (value, ttl_seconds)."""
        cached = self.get(key)
        if cached is not None:
            return cached, True
        async with self._locks.setdefault(key, asyncio.Lock()):
            cached = self.get(key)
            if cached is not None:
                return cached, True
            value, ttl = await loader()
            self.set(key, value, ttl)
            return value, False

    def clear(self) -> None:
        self._entries.clear()
        self._locks.clear()
