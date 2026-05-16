"""Math helpers used by the rest of the sample app."""


def add(a: int, b: int) -> int:
    """Return the sum of two integers."""
    return a + b


def multiply(a: int, b: int) -> int:
    """Return the product of two integers."""
    return a * b


def _internal_double(x: int) -> int:
    return multiply(x, 2)
