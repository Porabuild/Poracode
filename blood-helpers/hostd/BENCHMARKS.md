# `poracode-hostd` Rust vs Blood Benchmark Report

Host: `darwin-arm64`

| Metric                                                    |                            Rust (`ci-release`) |                    Blood (`0.0.25 --release`) |
| --------------------------------------------------------- | ---------------------------------------------: | --------------------------------------------: |
| Binary size (MiB)                                         |                         103.24 (108,259,136 B) |                          12.80 (13,419,585 B) |
| Dynamic linkage clean (`otool -L`/static)                 |                               True (5 OS libs) |                              True (4 OS libs) |
| Idle Node child processes                                 |                                              0 |                                             0 |
| `--hello` median / p95 (ms)                               |                                  7.644 / 8.046 |                                 6.458 / 6.952 |
| Cold startup median / p95 (ms)                            |                                65.256 / 72.893 |                                45.38 / 46.061 |
| Idle RSS median (MiB)                                     |                                          40.64 |                                         15.16 |
| `GET /.well-known/.../environment` med / p95 ms (req/s)   |                         0.265 / 0.321 (3809.7) |                         0.158 / 0.19 (6341.2) |
| `GET /api/projects?reads=bounded-v1` med / p95 ms (req/s) |                         0.278 / 0.317 (3542.8) |                        0.444 / 0.486 (2251.4) |
| `GET /api/settings` med / p95 ms (req/s)                  |                          0.28 / 0.319 (3499.2) |                        0.104 / 0.161 (8581.7) |
| `GET /api/host/describe` med / p95 ms (req/s)             |                         0.154 / 0.176 (6373.2) |                          0.1 / 0.113 (9469.8) |
| Seeded SQLite/FTS5 read med / p95                         | 0.214 / 0.265 ms [`/api/search/conversations`] | 0.211 / 0.28 ms [`/api/search/conversations`] |
| WS connect + `ready` med / p95 (ms)                       |                                  3.814 / 4.412 |                                 0.087 / 0.125 |
| WS sustained ping/pong med / p95 ms (msg/s)               |                        0.028 / 0.044 (32367.7) |                       0.029 / 0.052 (31540.0) |
| Stdio bridge 8 MiB stream ms (MiB/s)                      |                                  112.25 (71.3) |                                 14.36 (557.0) |
| Graceful shutdown median (ms)                             |                                         44.432 |                                          19.7 |

PR `#1930` 31 MiB NDJSON pipe baseline (`O(n)` 64 KiB scan): **7.67 ms** (4043.1 MiB/s).
