// Read the kernel listener tables. A socket whose owner is inaccessible
// stays visible without a close action. No ss, lsof, shell or elevated uid.
#include <dirent.h>
#include <inttypes.h>
#include <sys/stat.h>
#include <sys/syscall.h>

typedef struct {
    uint64_t inode;
    char address[INET6_ADDRSTRLEN];
    unsigned port;
    int resolved;
} TcpSocket;

static int by_inode(const void *a, const void *b) {
    uint64_t left=((const TcpSocket *)a)->inode, right=((const TcpSocket *)b)->inode;
    return (left > right) - (left < right);
}

static int read_sockets(TcpSocket *list, size_t *n, int v6) {
    FILE *f=fopen(v6 ? "/proc/net/tcp6" : "/proc/net/tcp","re");
    if (!f) return v6 && errno==ENOENT;
    char line[1024];
    if (!fgets(line,sizeof(line),f)) { fclose(f); return 0; }
    int ok=1;
    while (fgets(line,sizeof(line),f)) {
        char hex[33];
        unsigned port, state;
        uint64_t inode;
        if (sscanf(line," %*u: %32[0-9A-Fa-f]:%x %*s %x %*s %*s %*s %*s %*s %" SCNu64,
                   hex,&port,&state,&inode) != 4) { ok=0; break; }
        if (state!=10 || !port || !inode) continue;  // TCP_LISTEN
        if (*n==ROW_MAX || strlen(hex)!=(v6 ? 32u : 8u)) { ok=0; break; }
        uint32_t ip[4]={0};
        for (size_t i=0; i<(v6?4u:1u); ++i) {
            unsigned word;
            if (sscanf(hex+8*i,"%8x",&word)!=1) { ok=0; break; }
            ip[i]=word;
        }
        if (!ok) break;
        TcpSocket *entry=&list[*n];
        if (!inet_ntop(v6?AF_INET6:AF_INET,ip,entry->address,sizeof(entry->address))) { ok=0; break; }
        entry->port=port;
        entry->inode=inode;
        ++*n;
    }
    if (ferror(f)) ok=0;
    fclose(f);
    return ok;
}

// Field 22 is the process start tick. The preceding comm field can
// contain spaces and closing parentheses, so parse from the final ')'.
static uint64_t process_info(uint32_t pid, char name[300]) {
    char path[64], line[4096];
    snprintf(path,sizeof(path),"/proc/%u/stat",pid);
    FILE *file=fopen(path,"re");
    if (!file) return 0;
    size_t n=fread(line,1,sizeof(line)-1,file);
    fclose(file);
    line[n]=0;
    char *end=strrchr(line,')'), *start=strchr(line,'(');
    if (!start || !end || end<=start || end[1]!=' ') return 0;
    *end=0;
    snprintf(name,300,"%.299s",start+1);
    char *p=end+2;
    for (unsigned field=3; field<22; ++field) {
        p=strchr(p,' ');
        if (!p) return 0;
        ++p;
    }
    char *suffix;
    uint64_t birth=strtoull(p,&suffix,10);
    if (suffix==p || *suffix!=' ') return 0;
    snprintf(path,sizeof(path),"/proc/%u/exe",pid);
    char exe[4096];
    ssize_t used=readlink(path,exe,sizeof(exe)-1);
    if (used>0) {
        exe[used]=0;
        const char *part=strrchr(exe,'/');
        if (part && part[1]) snprintf(name,300,"%.299s",part+1);
    }
    return birth;
}

static int match_fds(Table *t, TcpSocket *list, size_t n, uint32_t pid) {
    char path[64];
    snprintf(path,sizeof(path),"/proc/%u/fd",pid);
    DIR *fds=opendir(path);
    if (!fds) return !t->only_pid || errno==ENOENT || errno==ESRCH;
    char name[300]={0};
    uint64_t born=0;
    struct stat user;
    int permitted=pid!=(uint32_t)getpid() && pid!=(uint32_t)getppid() &&
                  fstat(dirfd(fds),&user)==0 && user.st_uid==geteuid();
    struct dirent *fd;
    int ok=1;
    while ((fd=readdir(fds))) {
        if (fd->d_name[0]=='.') continue;
        char link[64];
        ssize_t len=readlinkat(dirfd(fds),fd->d_name,link,sizeof(link)-1);
        if (len<0) {
            if (t->only_pid && errno!=ENOENT && errno!=ESRCH) ok=0;
            continue;
        }
        link[len]=0;
        TcpSocket key={0};
        if (sscanf(link,"socket:[%" SCNu64 "]",&key.inode)!=1 || !key.inode) continue;
        TcpSocket *found=bsearch(&key,list,n,sizeof(*list),by_inode);
        if (!found) continue;
        if (!born) born=process_info(pid,name);
        if (t->only_pid && !born) { ok=0; break; }
        record_listener(t,pid,found->port,born,permitted,found->address,name);
        found->resolved=1;
    }
    closedir(fds);
    return ok;
}

static int snapshot_listeners(Table *t) {
    TcpSocket *list=calloc(ROW_MAX,sizeof(TcpSocket));
    if (!list) return 0;
    size_t n=0;
    int ok=read_sockets(list,&n,0) && read_sockets(list,&n,1);
    if (!ok || !n) { free(list); return ok; }
    qsort(list,n,sizeof(*list),by_inode);
    if (t->only_pid) {
        ok=match_fds(t,list,n,t->only_pid);
    } else {
        DIR *procs=opendir("/proc");
        if (!procs) { free(list); return 0; }
        struct dirent *entry;
        while ((entry=readdir(procs))) {
            char *end;
            unsigned long pid=strtoul(entry->d_name,&end,10);
            if (*end || !pid || pid>INT_MAX) continue;
            if (!match_fds(t,list,n,(uint32_t)pid)) { ok=0; break; }
        }
        closedir(procs);
        for (size_t i=0; i<n; ++i) {
            if (!list[i].resolved) record_listener(t,0,list[i].port,0,0,list[i].address,NULL);
        }
    }
    free(list);
    return ok;
}

static int stop_listener_owner(const Listener *target) {
    const pid_t pid=(pid_t)target->pid;
    if (pid==getpid() || pid==getppid()) return 0;
    char name[300];
#if defined(SYS_pidfd_open) && defined(SYS_pidfd_send_signal)
    int handle=(int)syscall(SYS_pidfd_open,pid,0);
    if (handle>=0) {
        int ok=process_info(target->pid,name)==target->birth && !protected_name(name) &&
               listener_present(target,1)==1 &&
               (syscall(SYS_pidfd_send_signal,handle,SIGTERM,NULL,0)==0 || errno==ESRCH);
        close(handle);
        return ok;
    }
    if (errno!=ENOSYS) return errno==ESRCH;
#endif
    if (process_info(target->pid,name)!=target->birth || protected_name(name)) return 0;
    return kill(pid,SIGTERM)==0 || errno==ESRCH;
}
