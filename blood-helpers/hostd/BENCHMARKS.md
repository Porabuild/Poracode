# `poracode-hostd` Rust vs Blood Benchmark Report

Host: `darwin-arm64`

| Metric                                                    |                            Rust (`ci-release`) |                    Blood (`0.0.25 --release`) |
| --------------------------------------------------------- | ---------------------------------------------: | --------------------------------------------: |
| Binary size (MiB)                                         |                         103.21 (108,223,408 B) |                          12.92 (13,549,195 B) |
| Dynamic linkage clean (`otool -L`/static)                 |                               True (5 OS libs) |                              True (4 OS libs) |
| Idle Node child processes                                 |                                              0 |                                             0 |
| `--hello` median / p95 (ms)                               |                                10.122 / 17.448 |                                9.719 / 17.012 |
| Cold startup median / p95 (ms)                            |                               98.682 / 139.819 |                               40.892 / 82.301 |
| Idle RSS median (MiB)                                     |                                          40.17 |                                         17.77 |
| `GET /.well-known/.../environment` med / p95 ms (req/s)   |                         0.329 / 0.531 (2745.8) |                        0.248 / 0.345 (3881.8) |
| `GET /api/projects?reads=bounded-v1` med / p95 ms (req/s) |                          0.57 / 0.674 (1705.7) |                        0.582 / 0.799 (1708.0) |
| `GET /api/settings` med / p95 ms (req/s)                  |                         0.563 / 1.812 (1521.5) |                         0.26 / 0.342 (3754.7) |
| `GET /api/host/describe` med / p95 ms (req/s)             |                         0.278 / 0.359 (3493.4) |                        0.206 / 0.297 (4737.0) |
| Seeded SQLite/FTS5 read med / p95                         | 0.309 / 0.619 ms [`/api/search/conversations`] | 0.32 / 0.548 ms [`/api/search/conversations`] |
| WS connect + `ready` med / p95 (ms)                       |                                  5.467 / 7.461 |                                 0.192 / 0.268 |
| WS sustained ping/pong med / p95 ms (msg/s)               |                        0.041 / 0.116 (17675.7) |                       0.053 / 0.101 (16977.0) |
| Stdio bridge 8 MiB stream ms (MiB/s)                      |                                   137.9 (58.0) |                                 19.14 (417.9) |
| Graceful shutdown median (ms)                             |                                          8.629 |                                       138.594 |

PR `#1930` 31 MiB NDJSON pipe baseline (`O(n)` 64 KiB scan): **30.31 ms** (1022.6 MiB/s).
