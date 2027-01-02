#pragma once

// libsystemd is optional. The session bus serves appearance, launcher and
// screen saver requests. logind returns an fd whose lifetime is the lease.
typedef struct sd_bus Bus;
typedef struct sd_bus_message Message;
typedef int (*BusHandler)(Message *,void *,void *);
static struct {
    int (*open_user)(Bus **);
    int (*open_system)(Bus **);
    int (*set_method_call_timeout)(Bus *,uint64_t);
    int (*call_method)(Bus *,const char *,const char *,const char *,const char *,void *,Message **,const char *,...);
    int (*match_signal)(Bus *,void **,const char *,const char *,const char *,const char *,BusHandler,void *);
    int (*get_fd)(Bus *);
    int (*get_events)(Bus *);
    int (*queued_read)(Bus *,uint64_t *);
    int (*process)(Bus *,Message **);
    const char *(*message_get_path)(Message *);
    int (*message_read)(Message *,const char *,...);
    int (*message_enter_container)(Message *,char,const char *);
    int (*message_exit_container)(Message *);
    int (*message_skip)(Message *,const char *);
    int (*emit_signal)(Bus *,const char *,const char *,const char *,const char *,...);
    Message *(*message_unref)(Message *);
    Bus *(*flush_close_unref)(Bus *);
} bus;
static Bus *session,*system_bus;
static void session_changed(void);
static unsigned theme;
// UPSTREAM(blood/reduced-motion-host): read the Linux appearance portal, then GNOME.
// The portal's reduced-motion key wins; older desktops only have GNOME's
// enable-animations. -1 means the key was never read.
static int portal_motion=-1,gnome_animations=-1;
static int inhibitors[2]={-1,-1};
static uint32_t cookie;
#define PORTAL "org.freedesktop.portal.Desktop","/org/freedesktop/portal/desktop","org.freedesktop.portal.Settings"
#define SAVER "org.freedesktop.ScreenSaver","/org/freedesktop/ScreenSaver","org.freedesktop.ScreenSaver"
#define APPEARANCE "org.freedesktop.appearance"
#define SCHEME "color-scheme"
#define MOTION "reduced-motion"
#define GNOME "org.gnome.desktop.interface"
#define ANIMATIONS "enable-animations"

// Read returns v(v(x)), SettingChanged returns v(x).
static int read_setting(Message *m,const char *type,void *value) {
    for (int i=0;i<2;i++) {
        if (bus.message_enter_container(m,'v',NULL)<=0) return 0;
        if (bus.message_read(m,type,value)>0) return 1;
    }
    return 0;
}
static int apply_setting(Message *m,const char *group,const char *name) {
    unsigned value=0;
    int flag=0;
    if (!strcmp(group,APPEARANCE) && !strcmp(name,SCHEME)) {
        if (!read_setting(m,"u",&value)) return 0;
        theme=value==1 ? 2 : 1;
    } else if (!strcmp(group,APPEARANCE) && !strcmp(name,MOTION)) {
        if (!read_setting(m,"u",&value)) return 0;
        portal_motion=value==1;
    } else if (portal_motion<0 && !strcmp(group,GNOME) && !strcmp(name,ANIMATIONS)) {
        if (!read_setting(m,"b",&flag)) return 0;
        gnome_animations=flag!=0;
    } else return 0;
    return 1;
}
static unsigned motion_flag(void) {
    return (portal_motion>=0 ? portal_motion==1 : gnome_animations==0) ? 16u : 0u;
}
static int changed(Message *msg,void *data,void *error) {
    (void)data;(void)error;
    const char *group=NULL,*name=NULL;
    if (bus.message_read(msg,"ss",&group,&name)>0 && apply_setting(msg,group,name)) theme_changed();
    return 0;
}
static void read_portal(const char *group,const char *name) {
    Message *reply=NULL;
    if (bus.call_method(session,PORTAL,"Read",NULL,&reply,"ss",group,name)>=0) apply_setting(reply,group,name);
    bus.message_unref(reply);
}
static void bus_start(void) {
    if (!bus.open_user) {
        static void *lib;
        if (!lib) lib=dlopen("libsystemd.so.0",RTLD_NOW|RTLD_LOCAL);
        if (!lib) return;
#define LOAD_BUS(name) if (!(bus.name=dlsym(lib,"sd_bus_" #name))) return
        bus.queued_read=dlsym(lib,"sd_bus_get_n_queued_read");
        LOAD_BUS(get_events);LOAD_BUS(get_fd);LOAD_BUS(open_system);LOAD_BUS(set_method_call_timeout);
        LOAD_BUS(call_method);LOAD_BUS(match_signal);LOAD_BUS(process);LOAD_BUS(message_read);
        LOAD_BUS(message_enter_container);LOAD_BUS(emit_signal);LOAD_BUS(message_unref);
        LOAD_BUS(flush_close_unref);LOAD_BUS(message_get_path);
        LOAD_BUS(message_exit_container);LOAD_BUS(message_skip);
        LOAD_BUS(open_user);
#undef LOAD_BUS
    }
    if (standalone && !system_bus && bus.open_system(&system_bus)>=0) bus.set_method_call_timeout(system_bus,300000);
    if (session || bus.open_user(&session)<0) return;
    bus.set_method_call_timeout(session,300000);
    bus.match_signal(session,NULL,PORTAL,"SettingChanged",changed,NULL);
    read_portal(APPEARANCE,SCHEME);
    read_portal(APPEARANCE,MOTION);
    if (portal_motion<0) read_portal(GNOME,ANIMATIONS);
}
void pc_tray_badge(uint32_t count,uint32_t alert) {
    if (!session) return;
    bus.emit_signal(session,"/com/poracode/Blood","com.canonical.Unity.LauncherEntry","Update","sa{sv}",
        nightly ? "application://poracode-nightly.desktop" : "application://poracode.desktop",
        3,"count","x",(int64_t)count,"count-visible","b",count!=0,"urgent","b",alert!=0);
    session_changed();
}

static int hold_logind(unsigned channel) {
    if (!system_bus) return -1;
    Message *reply=NULL;
    int fd=-1,held=-1;
    if (bus.call_method(system_bus,"org.freedesktop.login1","/org/freedesktop/login1",
        "org.freedesktop.login1.Manager","Inhibit",NULL,&reply,"ssss",channel?"idle":"sleep",
        "Poracode","Poracode is active","block")>=0 && bus.message_read(reply,"h",&fd)>0)
        held=fcntl(fd,F_DUPFD_CLOEXEC,3);
    bus.message_unref(reply);
    return held;
}
uint32_t pc_tray_power(uint32_t mask) {
    int transaction=0;
    if (session && cookie && !(mask&2)) {
        transaction=1;
        if (bus.call_method(session,SAVER,"UnInhibit",NULL,NULL,"u",cookie)>=0) cookie=0;
    }
    if (session && !cookie && (mask&2) && inhibitors[1]<0) {
        transaction=1;
        Message *reply=NULL;
        if (bus.call_method(session,SAVER,"Inhibit",NULL,&reply,"ss","Poracode","Poracode is active")>=0)
            bus.message_read(reply,"u",&cookie);
        bus.message_unref(reply);
    }
    if (transaction) session_changed();
    unsigned actual=cookie ? 2 : 0;
    for (unsigned i=0;i<2;i++) {
        if (!(mask&(1u<<i)) && inhibitors[i]>=0) {close(inhibitors[i]);inhibitors[i]=-1;}
        if ((mask&(1u<<i)) && inhibitors[i]<0 && (!i || !cookie)) inhibitors[i]=hold_logind(i);
        if (inhibitors[i]>=0) actual|=1u<<i;
    }
    return actual;
}
static void bus_stop(void) {
    if (session) session=bus.flush_close_unref(session);
    if (system_bus) system_bus=bus.flush_close_unref(system_bus);
    cookie=theme=0;
    portal_motion=gnome_animations=-1;
}
