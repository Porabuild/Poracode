"""Compare wire data without treating booleans as numbers or losing signed zero."""

import math


def equivalent(left, right):
    if type(left) is not type(right):
        return False
    if isinstance(left, dict):
        return left.keys() == right.keys() and all(equivalent(v, right[k]) for k, v in left.items())
    if isinstance(left, (list, tuple)):
        return len(left) == len(right) and all(equivalent(a, b) for a, b in zip(left, right))
    if isinstance(left, float):
        return math.isfinite(left) and left.hex() == right.hex()
    return left == right
