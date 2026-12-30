# `poracode-hostd` Rust vs Blood Benchmark Report

Host: `darwin-arm64`

| Metric                                                    |                            Rust (`ci-release`) |                     Blood (`0.0.25 --release`) |
| --------------------------------------------------------- | ---------------------------------------------: | ---------------------------------------------: |
| Binary size (MiB)                                         |                         103.24 (108,259,136 B) |                           12.80 (13,419,585 B) |
| Dynamic linkage clean (`otool -L`/static)                 |                               True (5 OS libs) |                               True (4 OS libs) |
| Idle Node child processes                                 |                                              0 |                                              0 |
| `--hello` median / p95 (ms)                               |                                  8.636 / 9.131 |                                  6.206 / 6.498 |
| Cold startup median / p95 (ms)                            |                                63.341 / 63.846 |                                44.742 / 46.273 |
| Idle RSS median (MiB)                                     |                                          40.73 |                                          14.97 |
| `GET /.well-known/.../environment` med / p95 ms (req/s)   |                         0.266 / 0.331 (3746.5) |                         0.163 / 0.218 (6312.8) |
| `GET /api/projects?reads=bounded-v1` med / p95 ms (req/s) |                         0.277 / 0.343 (3466.9) |                          0.443 / 0.47 (2309.6) |
| `GET /api/settings` med / p95 ms (req/s)                  |                          0.29 / 0.338 (3361.6) |                          0.098 / 0.16 (8568.5) |
| `GET /api/host/describe` med / p95 ms (req/s)             |                         0.162 / 0.224 (5864.5) |                        0.093 / 0.101 (10705.7) |
| Seeded SQLite/FTS5 read med / p95                         | 0.226 / 0.344 ms [`/api/search/conversations`] | 0.196 / 0.255 ms [`/api/search/conversations`] |
| WS connect + `ready` med / p95 (ms)                       |                                  3.769 / 4.881 |                                  0.078 / 0.118 |
| WS sustained ping/pong med / p95 ms (msg/s)               |                        0.032 / 0.052 (28901.0) |                        0.028 / 0.038 (34109.3) |
| Stdio bridge 8 MiB stream ms (MiB/s)                      |                                  111.56 (71.7) |                                  15.19 (526.6) |
| Graceful shutdown median (ms)                             |                                         49.997 |                                          21.55 |

PR `#1930` 31 MiB NDJSON pipe baseline (`O(n)` 64 KiB scan): **7.37 ms** (4205.3 MiB/s).
