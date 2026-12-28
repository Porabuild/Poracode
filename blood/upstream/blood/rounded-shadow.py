"""Sample a finite box near a rounded edge. Uses only Python's standard library."""
from math import erf, exp, pi, sqrt


def integral(radius, half_width, half_height, x, y, sigma):
    # Integrate the vertical slice analytically and the horizontal axis
    # by midpoint quadrature. The finite extent is essential on short cards.
    step = 0.01
    mass = 0
    for i in range(round(half_width * 2 / step)):
        u = (i + 0.5) * step - half_width
        corner = max(0, abs(u) - (half_width - radius))
        dy = half_height - radius + sqrt(max(0, radius**2 - corner**2))
        flux = exp(-0.5 * ((u-x)/sigma)**2)/(sigma*sqrt(2*pi))
        mass += step * flux * axis(dy,y,sigma)
    return mass


def axis(half, point, sigma):
    denom = sigma * sqrt(2)
    return (erf((half-point)/denom) + erf((half+point)/denom)) / 2


if __name__ == "__main__":
    r, sigma = 8, 30
    bound = (4-pi)*r*r/(2*pi*sigma*sigma)
    assert bound < 0.01
    for x in (0, 94, 118, 128, 141):
        for y in (11, 20, 33, 74):
            truth = integral(r,128,30,x,y,sigma)
            finite = axis(128,x,sigma)*axis(30,y,sigma)
            assert 0 < finite-truth < bound
    corner = integral(r,128,30,118,11,sigma)
    # Both nearest-edge deltas are inside the rounded branch's inner box.
    single = 0.5*(1+erf(10/(sqrt(2)*sigma)))
    assert single-corner > 0.20
    print(f"Corner coverage, single edge {single:.5f}, finite integral {corner:.5f}, error bound {bound:.5f}")
