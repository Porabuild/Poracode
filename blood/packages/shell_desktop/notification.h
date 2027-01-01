#ifndef PC_NOTIFICATION_H
#define PC_NOTIFICATION_H
#include <stdint.h>
/* One UI thread, one primary host. Numbers, never pointers, cross into Blood.
   setup returns 1 for an available service and 0 if unsupported. show returns
   1 only when accepted (late failures post a dismissal). Nonzero IDs identify
   clicks. The caller owns text bytes only until show returns. The OS must be
   silent unless sound is explicitly true. close and shutdown are idempotent. */
uint32_t pc_notice_setup(uint64_t host);
uint32_t pc_notice_show(uint64_t ident, const uint8_t *title, uint64_t title_len,
                        const uint8_t *body, uint64_t body_len, uint32_t sound);
void pc_notice_close(uint64_t ident);
void pc_notice_shutdown(void);
/* UI thread. Give the process an application identity, then set up. */
uint32_t pc_notice_open(uint64_t host);
/* UI thread. Next queued answer for host as ident*2+clicked, or 0. */
uint64_t pc_notice_next(uint64_t host);
/* UI thread. Restart the bundled sound at the app's volume. 1 when playing. */
void pc_notice_release(void);
uint32_t pc_notice_sound(const uint8_t *path, uint64_t length);
/* Implemented by the parent C bridge. Thread safe, no UI calls in callbacks.
   An adapter must invoke this at most once per successfully submitted ticket.
   User action=1, OS dismissal/failure=0. Suppress stale events after shutdown. */
void pc_notice_complete(uint64_t host, uint64_t ident, uint32_t clicked);
#endif
