// libproc metadata from the local Darwin kernel.
#include <libproc.h>
#include <sys/proc_info.h>
#include <sys/socket.h>

static int bsd_info(pid_t pid, struct proc_bsdinfo *info) {
    return proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, info, sizeof(*info)) == (int)sizeof(*info)
           && info->pbi_pid == (uint32_t)pid;
}

static uint64_t process_birth(const struct proc_bsdinfo *info) {
    return info->pbi_start_tvsec*1000000ULL + info->pbi_start_tvusec;
}

static int darwin_listeners(Table *table, pid_t pid) {
    struct proc_bsdinfo info = {0};
    if (!bsd_info(pid,&info)) return !table->only_pid || errno == ESRCH;
    int needed = proc_pidinfo(pid,PROC_PIDLISTFDS,0,NULL,0);
    if (needed <= 0) return !table->only_pid || errno == ESRCH || !info.pbi_nfiles;
    if (needed > 16*1024*1024) return 0;
    int size = needed + 64*(int)sizeof(struct proc_fdinfo);
    struct proc_fdinfo *fds = malloc((size_t)size);
    if (!fds) return 0;
    int n = proc_pidinfo(pid,PROC_PIDLISTFDS,0,fds,size);
    if (n <= 0 || n >= size) {
        int ok = n <= 0 && (!table->only_pid || errno == ESRCH);
        free(fds);
        return ok;
    }
    int permitted = pid != getpid() && pid != getppid() && info.pbi_uid == geteuid();
    info.pbi_name[sizeof(info.pbi_name)-1] = 0;
    info.pbi_comm[sizeof(info.pbi_comm)-1] = 0;
    const char *name = info.pbi_name[0] ? info.pbi_name : info.pbi_comm;
    for (int i = 0; i < n/(int)sizeof(*fds); ++i) {
        if (fds[i].proc_fdtype != PROX_FDTYPE_SOCKET) continue;
        struct socket_fdinfo fd = {0};
        if (proc_pidfdinfo(pid,fds[i].proc_fd,PROC_PIDFDSOCKETINFO,&fd,sizeof(fd)) != (int)sizeof(fd)) {
            if (table->only_pid && errno != EBADF && errno != ENOENT && errno != ESRCH) {
                free(fds);
                return 0;
            }
            continue;
        }
        const struct tcp_sockinfo *tcp = &fd.psi.soi_proto.pri_tcp;
        if (fd.psi.soi_kind != SOCKINFO_TCP || tcp->tcpsi_state != TSI_S_LISTEN) continue;
        const struct in_sockinfo *in = &tcp->tcpsi_ini;
        char addr[INET6_ADDRSTRLEN];
        if ((in->insi_vflag & INI_IPV4) && fd.psi.soi_family == AF_INET) {
            if (!inet_ntop(AF_INET,&in->insi_laddr.ina_46.i46a_addr4,addr,sizeof(addr))) continue;
        } else if (in->insi_vflag & INI_IPV6) {
            if (!inet_ntop(AF_INET6,&in->insi_laddr.ina_6,addr,sizeof(addr))) continue;
        } else continue;
        const char *host = !strcmp(addr,"0.0.0.0") || !strcmp(addr,"::") ? "*" : addr;
        record_listener(table,(uint32_t)pid,ntohs((uint16_t)in->insi_lport),
                        process_birth(&info),permitted,host,name);
    }
    free(fds);
    return 1;
}

static int snapshot_listeners(Table *table) {
    if (table->only_pid) return darwin_listeners(table,(pid_t)table->only_pid);
    int needed = proc_listallpids(NULL,0);
    if (needed <= 0 || needed>1000000) return 0;
    size_t count = (size_t)needed+512;
    pid_t *pids = calloc(count,sizeof(pid_t));
    if (!pids) return 0;
    int n = proc_listallpids(pids,(int)(count*sizeof(pid_t)));
    int ok = n > 0 && n < (int)count;
    for (int i = 0; ok && i < n && !table->overflow; ++i) {
        if (pids[i] > 0 && !darwin_listeners(table,pids[i])) ok = 0;
    }
    free(pids);
    return ok;
}

static int stop_listener_owner(const Listener *target) {
    const pid_t pid=(pid_t)target->pid;
    struct proc_bsdinfo owner = {0};
    if (pid == getpid() || pid == getppid() || !bsd_info(pid,&owner) ||
        owner.pbi_uid != geteuid() || process_birth(&owner) != target->birth) return 0;
    return kill(pid,SIGTERM)==0 || errno==ESRCH;
}
