"""Sample-app entrypoint."""

from services.auth import AuthService
from utils.math import multiply

VERSION = "1.0"


def main() -> None:
    """Run the demo."""
    service = AuthService()
    service.verify_token("abc")
    multiply(2, 3)


if __name__ == "__main__":
    main()
