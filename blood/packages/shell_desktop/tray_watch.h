#pragma once
#include <poll.h>
#include <pthread.h>
#include <stdatomic.h>
#include <sys/timerfd.h>

// GTK, XCB and sd-bus stay on the main thread. The waiter receives a copy
// of their descriptors and posts at most one wake until the pump rearms it.
enum { GLIB_FD_LIMIT=512, WATCH_CAP=GLIB_FD_LIMIT+5 };
struct WatchSet {
    struct pollfd fds[WATCH_CAP];
    size_t count;
};
static struct {
    pthread_mutex_t lock;
    pthread_t thread;
    int wake_pipe[2],timer,started,stopping;
    uint64_t host,version;
    struct WatchSet next;
    atomic_int pending,failed;
} watcher={.lock=PTHREAD_MUTEX_INITIALIZER,.timer=-1};

static void wake_waiter(void) {
    ssize_t n;
    do {n=write(watcher.wake_pipe[1],"w",1);} while (n<0 && errno==EINTR);
    // EAGAIN means an earlier signal is already waiting.
}
static void *wait_for_descriptors(void *arg) {
    (void)arg;
    for (;;) {
        pthread_mutex_lock(&watcher.lock);
        if (watcher.stopping) {pthread_mutex_unlock(&watcher.lock);break;}
        struct WatchSet set=watcher.next;
        uint64_t version=watcher.version;
        pthread_mutex_unlock(&watcher.lock);
        int ready;
        do {ready=poll(set.fds,set.count,-1);} while (ready<0 && errno==EINTR);
        if (ready<0) {
            atomic_store(&watcher.failed,1);
            blood_ui_post_event(watcher.host,0x5043,0,0,0);
            break;
        }
        if (set.fds[0].revents) {
            char buf[128];
            while (read(watcher.wake_pipe[0],buf,sizeof buf)>0) {}
            continue;
        }
        pthread_mutex_lock(&watcher.lock);
        int notify=!watcher.stopping && version==watcher.version;
        if (notify) {
            watcher.next.count=1;
            atomic_store(&watcher.pending,1);
        }
        pthread_mutex_unlock(&watcher.lock);
        if (notify) blood_ui_post_event(watcher.host,0x5043,0,0,0);
    }
    return NULL;
}
static void add_fd(struct WatchSet *set,int fd,short events) {
    if (fd>=0 && set->count<WATCH_CAP) set->fds[set->count++]=(struct pollfd){fd,events,0};
}
static int watcher_start(void) {
    if (pipe2(watcher.wake_pipe,O_NONBLOCK|O_CLOEXEC)) return 0;
    watcher.host=window_host;
    watcher.stopping=0;
    atomic_store(&watcher.failed,0);
    watcher.next.count=0;
    add_fd(&watcher.next,watcher.wake_pipe[0],POLLIN);
    if (pthread_create(&watcher.thread,NULL,wait_for_descriptors,NULL)) {
        close(watcher.wake_pipe[0]);close(watcher.wake_pipe[1]);
        return 0;
    }
    watcher.started=1;
    atomic_store(&watcher.pending,1);
    return 1;
}
static void watcher_stop(void) {
    if (!watcher.started) return;
    pthread_mutex_lock(&watcher.lock);
    watcher.stopping=1;
    pthread_mutex_unlock(&watcher.lock);
    wake_waiter();
    pthread_join(watcher.thread,NULL);
    close(watcher.wake_pipe[0]);close(watcher.wake_pipe[1]);
    if (watcher.timer>=0) close(watcher.timer);
    watcher.timer=-1;
    watcher.started=0;
    atomic_store(&watcher.pending,0);
}

// A one-shot timer represents an actual GLib source deadline, if any.
// With no pending work there is no timeout on the blocking poll.
static int add_glib_sources(struct WatchSet *set) {
    void *context=gtk.default_context();
    if (!context || !gtk.acquire(context)) return 0;
    struct GlibFD fds[GLIB_FD_LIMIT];
    int priority=0,timeout=-1;
    int ready=gtk.prepare(context,&priority);
    int count=gtk.query(context,priority,&timeout,fds,GLIB_FD_LIMIT);
    gtk.release(context);
    if (count<0 || count>GLIB_FD_LIMIT) return 0;
    for (int i=0;i<count;i++) add_fd(set,fds[i].fd,fds[i].events);
    if (ready) timeout=0;
    if (timeout<0) return 1;
    if (watcher.timer<0) watcher.timer=timerfd_create(CLOCK_MONOTONIC,TFD_CLOEXEC|TFD_NONBLOCK);
    struct itimerspec spec={0};
    spec.it_value.tv_sec=timeout/1000;
    spec.it_value.tv_nsec=timeout ? (timeout%1000)*1000000L : 1;
    if (watcher.timer<0 || timerfd_settime(watcher.timer,0,&spec,NULL)) return 0;
    add_fd(set,watcher.timer,POLLIN);
    return 1;
}

static void watcher_arm(void) {
    if (!watcher.started) return;
    struct WatchSet set={0};
    add_fd(&set,watcher.wake_pipe[0],POLLIN);
    add_fd(&set,focus_fd,POLLIN);
    if (session) {
        int events=bus.get_events(session);
        if (events>0) add_fd(&set,bus.get_fd(session),(short)events);
    }
    add_fd(&set,x_fd(),POLLIN);
    if (indicator && !add_glib_sources(&set) && connected) {
        connected=0;
        theme_changed();
    }
    pthread_mutex_lock(&watcher.lock);
    watcher.next=set;
    ++watcher.version;
    pthread_mutex_unlock(&watcher.lock);
    wake_waiter();
}
