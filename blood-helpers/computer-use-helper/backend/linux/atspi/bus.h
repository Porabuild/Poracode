#ifndef PORACODE_COMPUTER_USE_ACCESSIBILITY_BUS_H
#define PORACODE_COMPUTER_USE_ACCESSIBILITY_BUS_H
#include "../linux.h"

#define ACCESS "org.a11y.atspi.Accessible"
#define COMPONENT "org.a11y.atspi.Component"
#define ACTION "org.a11y.atspi.Action"
#define VALUE "org.a11y.atspi.Value"
#define TEXT "org.a11y.atspi.Text"
#define EDIT "org.a11y.atspi.EditableText"
#define PROPERTIES "org.freedesktop.DBus.Properties"
#include "policy.h"

typedef struct {
    char *name, *path;
} Accessible;
GDBusConnection *cu_access_bus(void);
GVariant *cu_call(GDBusConnection *, const Accessible *, const char *, const char *, GVariant *,
                  const char *);
GVariant *cu_action_call(GDBusConnection *, const Accessible *, const char *, const char *, GVariant *,
                         const char *, uint64_t token, const char *phase);
GVariant *cu_property(GDBusConnection *, const Accessible *, const char *, const char *);
char *cu_string(GDBusConnection *, const Accessible *, const char *, const char *);
char *cu_role(GDBusConnection *, const Accessible *);
uint32_t cu_state(GDBusConnection *, const Accessible *);
bool cu_extents(GDBusConnection *, const Accessible *, CuRect *);
Accessible *cu_ref(const char *, const char *);
Accessible *cu_root_for_window(GDBusConnection *, const CuWindow *, uint64_t);
int64_t cu_accessible_id(const char *, const char *);
#endif
