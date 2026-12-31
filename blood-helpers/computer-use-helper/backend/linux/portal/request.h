#ifndef PORACODE_COMPUTER_USE_PORTAL_H
#define PORACODE_COMPUTER_USE_PORTAL_H
#include "../linux.h"

#define PORTAL "org.freedesktop.portal.Desktop"
#define DESKTOP "/org/freedesktop/portal/desktop"
#define REMOTE "org.freedesktop.portal.RemoteDesktop"
#define SCREENCAST "org.freedesktop.portal.ScreenCast"
#define REQUEST "org.freedesktop.portal.Request"

GVariant *cu_request(GDBusConnection *bus, const char *iface, const char *method, const char *path,
                     GVariantBuilder *options, uint64_t token);
char *cu_restore_token(void);
void cu_store_token(const char *token);
#endif
