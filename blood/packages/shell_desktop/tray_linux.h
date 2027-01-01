#include <dlfcn.h>
#include <fcntl.h>
#include <errno.h>
#include <unistd.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <stddef.h>
#include "tray_bus.h"
#include "tray_x11.h"
#include "tray_portal.h"

// Ayatana exports the SNI and DBusMenu objects. Only a connected indicator
// can hide the last window. Losing the watcher reveals it on the next pump.
static struct {
    int (*init)(int *,char ***);
    void *(*menu)(void);
    void *(*item)(const char *);
    void *(*separator)(void);
    void (*append)(void *,void *);
    void (*sensitive)(void *,int);
    void (*submenu)(void *,void *);
    void (*show)(void *);
    unsigned long (*connect)(void *,const char *,void (*)(void),void *,void *,int);
    void *(*sink)(void *);
    void (*unref)(void *);
    int (*iterate)(void *,int);
    void *(*indicator)(const char *,const char *,int);
    void (*set_menu)(void *,void *);
    void (*status)(void *,int);
} gtk;
static void *indicator,*building,*more_menu;
static int connected,focus_fd=-1;
static uint32_t generation,next_row;

static void connection_changed(void *item,int available,void *data) {
    (void)item;(void)data;
    connected=available;theme_changed();
}
static void indicator_start(void) {
    static void *lib,*app;
    if (!lib) lib=dlopen("libgtk-3.so.0",RTLD_NOW|RTLD_LOCAL);
    if (!app) app=dlopen("libayatana-appindicator3.so.1",RTLD_NOW|RTLD_LOCAL);
    if (!app) app=dlopen("libappindicator3.so.1",RTLD_NOW|RTLD_LOCAL);
    if (!lib || !app) return;
#define GTK_FN(field,sym) if (!(gtk.field=dlsym(lib,#sym))) return
    GTK_FN(init,gtk_init_check);GTK_FN(menu,gtk_menu_new);
    GTK_FN(item,gtk_menu_item_new_with_label);GTK_FN(separator,gtk_separator_menu_item_new);
    GTK_FN(append,gtk_menu_shell_append);GTK_FN(sensitive,gtk_widget_set_sensitive);
    GTK_FN(submenu,gtk_menu_item_set_submenu);GTK_FN(show,gtk_widget_show_all);
    GTK_FN(connect,g_signal_connect_data);GTK_FN(sink,g_object_ref_sink);GTK_FN(unref,g_object_unref);
    GTK_FN(iterate,g_main_context_iteration);
    gtk.indicator=dlsym(app,"app_indicator_new");
    gtk.set_menu=dlsym(app,"app_indicator_set_menu");
    gtk.status=dlsym(app,"app_indicator_set_status");
    if (!gtk.indicator || !gtk.set_menu || !gtk.status || !gtk.init(NULL,NULL)) return;
    char path[32800];
    snprintf(path,sizeof path,"%s/%s",resource_root,nightly?"icon-nightly.png":"icon.png");
    if (access(path,R_OK)) snprintf(path,sizeof path,"%s/app-icon.png",resource_root);
    indicator=gtk.indicator(nightly?"poracode-nightly":"poracode",
        access(path,R_OK) ? "utilities-terminal" : path,0);
    if (!indicator) return;
    gtk.connect(indicator,"connection-changed",(void (*)(void))connection_changed,NULL,NULL,0);
    gtk.status(indicator,1);
}
static void choose(void *item,void *token) {
    (void)item;
    uintptr_t key=(uintptr_t)token;
    select_row((uint32_t)(key>>16),(uint32_t)(key&65535));
}
void pc_tray_begin(uint32_t gen) {
    if (!indicator) return;
    building=gtk.sink(gtk.menu());more_menu=NULL;generation=gen;next_row=0;
}
void pc_tray_item(uint32_t kind,const uint8_t *label,size_t size) {
    if (!building) return;
    uint32_t row=next_row++;
    char text[1024];
    if (size>=sizeof text) return;
    if (size) memcpy(text,label,size);
    text[size]=0;
    void *item=kind==ROW_SEPARATOR ? gtk.separator() : gtk.item(text);
    gtk.append(kind==ROW_CHILD ? more_menu : building,item);
    if (kind==ROW_MORE) {more_menu=gtk.menu();gtk.submenu(item,more_menu);}
    if (kind==ROW_HEADER) gtk.sensitive(item,0);
    if (kind==ROW_ITEM || kind==ROW_CHILD)
        gtk.connect(item,"activate",(void (*)(void))choose,(void *)(((uintptr_t)generation<<16)|row),NULL,0);
}
void pc_tray_commit(void) {
    if (!building) return;
    gtk.show(building);
    gtk.set_menu(indicator,building);
    gtk.unref(building);building=NULL;
}

// Abstract Unix sockets are removed by the kernel on exit. Only a same-uid
// sender may ask to reveal the window. No links or paths cross this channel.
static socklen_t address_for(struct sockaddr_un *addr,uint32_t pid) {
    addr->sun_family=AF_UNIX;
    int n=snprintf(addr->sun_path+1,sizeof addr->sun_path-1,"poracode-blood-%u-%u",getuid(),pid);
    return (socklen_t)(offsetof(struct sockaddr_un,sun_path)+1+n);
}
uint32_t pc_tray_focus(uint32_t pid) {
    int fd=socket(AF_UNIX,SOCK_DGRAM|SOCK_CLOEXEC|SOCK_NONBLOCK,0);
    if (fd<0) return 0;
    struct sockaddr_un addr={0};
    socklen_t n=address_for(&addr,pid);
    int ok=sendto(fd,"F",1,0,(struct sockaddr *)&addr,n)==1;
    close(fd);return ok;
}
uint32_t pc_tray_initial(void) {
    bus_start();
    return theme;
}
void pc_tray_restore(void) {
    // WindowHost owns mapping and activation on X11 and Wayland.
}
static void platform_start(void) {
    bus_start();
    if (!standalone) return;
    indicator_start();
    focus_fd=socket(AF_UNIX,SOCK_DGRAM|SOCK_CLOEXEC|SOCK_NONBLOCK,0);
    struct sockaddr_un addr={0};
    socklen_t n=address_for(&addr,getpid());
    int on=1;
    if (focus_fd>=0 && (setsockopt(focus_fd,SOL_SOCKET,SO_PASSCRED,&on,sizeof on) ||
        bind(focus_fd,(struct sockaddr *)&addr,n))) {close(focus_fd);focus_fd=-1;}
}
static void focus_poll(void) {
    if (focus_fd<0) return;
    char c=0;
    struct iovec vec={&c,1};
    union {struct cmsghdr align;char buf[CMSG_SPACE(sizeof(struct ucred))];} control;
    struct msghdr m={.msg_iov=&vec,.msg_iovlen=1,.msg_control=control.buf,.msg_controllen=sizeof control};
    if (recvmsg(focus_fd,&m,0)!=1 || c!='F') return;
    struct cmsghdr *h=CMSG_FIRSTHDR(&m);
    if (h && h->cmsg_level==SOL_SOCKET && h->cmsg_type==SCM_CREDENTIALS &&
        h->cmsg_len>=CMSG_LEN(sizeof(struct ucred)) && ((struct ucred *)CMSG_DATA(h))->uid==getuid()) reopen();
}
uint32_t pc_tray_poll(void) {
    if (session) for (int i=0;i<32 && bus.process(session,NULL)>0;i++) {}
    if (indicator) for (int i=0;i<16 && gtk.iterate(NULL,0);i++) {}
    x_poll();focus_poll();
    return theme | (connected ? 4u : 0u) | (shortcut.id && !shortcut.active ? 8u : 0u);
}
static void platform_stop(void) {
    if (indicator) {gtk.status(indicator,0);gtk.unref(indicator);indicator=NULL;}
    connected=0;
    if (focus_fd>=0) close(focus_fd);
    focus_fd=-1;
    portal_close();shortcut.subscribed=0;
    x_stop();bus_stop();
}
#include "tray_autostart.h"
