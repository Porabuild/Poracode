"""Check the contribution of the prepass after the same SDF is applied twice."""


def blur_after_tint(coverage, alpha, frost, corrected):
    first = coverage * frost
    if corrected:
        first *= (1 - alpha) / max(1 - coverage * alpha, 0.0005)
    assert 0 <= first <= 1
    return first * (1 - coverage * alpha)


if __name__ == "__main__":
    assert blur_after_tint(0.5, 1, 1, False) == 0.25
    assert blur_after_tint(0.5, 1, 1, True) == 0
    peak = 0.0
    count = 0
    for pixel in range(129):
        for clip in [0, 0.125, 0.5, 0.75, 1]:
            coverage = pixel * clip / 128
            for tint in [0, 0.1, 0.5, 0.94, 0.96, 0.995, 1 - 1 / 2048, 1]:
                for material in [0, 0.25, 0.75, 1]:
                    filtered = blur_after_tint(coverage, tint, material, True)
                    error = abs(filtered - coverage * material * (1 - tint))
                    peak = max(peak, error)
                    count += 1
    assert peak < 0.0005
    print(f"{count} pixel, clip and opacity combinations. Maximum error {peak:.7f}")
