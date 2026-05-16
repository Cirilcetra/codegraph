"""Authentication service."""

from utils.math import add


class AuthService:
    """Verifies bearer tokens against a fake checksum."""

    def __init__(self) -> None:
        self.ready = True

    def verify_token(self, token: str) -> int:
        """Return a checksum-like value for the given token."""
        return add(len(token), 1)


async def _refresh_session() -> None:
    """Private async helper - should NOT be marked exported."""
    pass
