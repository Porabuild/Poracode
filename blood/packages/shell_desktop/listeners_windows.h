// Query the OS table of listening sockets. Use the process handle for
// creation-time validation and termination, so PID reuse cannot redirect it.
static uint64_t windows_birth(HANDLE process) {
    FILETIME creation,finish,kernel,user;
    if (!GetProcessTimes(process,&creation,&finish,&kernel,&user)) return 0;
    return ((uint64_t)creation.dwHighDateTime<<32) | creation.dwLowDateTime;
}

static void windows_listener(Table *t, DWORD pid, DWORD network_port, int family,
                             const void *addr, DWORD scope) {
    if (t->only_pid && pid!=t->only_pid) return;
    char address[64]={0},name[300]={0};
    if (!InetNtopA(family,(PVOID)addr,address,sizeof(address))) return;
    if (scope && family==AF_INET6) {
        size_t used=strlen(address);
        snprintf(address+used,sizeof(address)-used,"%%%lu",(unsigned long)scope);
    }
    uint64_t birth=0;
    HANDLE process=OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION,FALSE,pid);
    if (process) {
        birth=windows_birth(process);
        WCHAR path[32768];
        DWORD n=(DWORD)(sizeof(path)/sizeof(*path));
        if (QueryFullProcessImageNameW(process,0,path,&n)) {
            WCHAR *file=wcsrchr(path,L'\\');
            file=file ? file+1 : path;
            WCHAR *ext=wcsrchr(file,L'.');
            if (ext && !_wcsicmp(ext,L".exe")) *ext=0;
            if (!WideCharToMultiByte(CP_UTF8,WC_ERR_INVALID_CHARS,file,-1,name,sizeof(name),NULL,NULL))
                name[0]=0;
        }
        CloseHandle(process);
    }
    record_listener(t,(uint32_t)pid,ntohs((u_short)network_port),birth,pid!=GetCurrentProcessId(),address,name);
}

static int windows_family(Table *t, int family) {
    DWORD length=0;
    DWORD result=GetExtendedTcpTable(NULL,&length,FALSE,family,TCP_TABLE_OWNER_PID_LISTENER,0);
    if (family==AF_INET6 && result==ERROR_NOT_SUPPORTED) return 1;
    if (result==NO_ERROR && !length) return 1;
    for (unsigned attempt=0; attempt<3 && result==ERROR_INSUFFICIENT_BUFFER; ++attempt) {
        if (!length || length>16*1024*1024) return 0;
        void *storage=malloc(length);
        if (!storage) return 0;
        result=GetExtendedTcpTable(storage,&length,FALSE,family,TCP_TABLE_OWNER_PID_LISTENER,0);
        if (result==NO_ERROR) {
            if (family==AF_INET6) {
                MIB_TCP6TABLE_OWNER_PID *rows=storage;
                for (DWORD i=0; i<rows->dwNumEntries; ++i) {
                    const MIB_TCP6ROW_OWNER_PID *r=&rows->table[i];
                    windows_listener(t,r->dwOwningPid,r->dwLocalPort,AF_INET6,r->ucLocalAddr,r->dwLocalScopeId);
                }
            } else {
                MIB_TCPTABLE_OWNER_PID *rows=storage;
                for (DWORD i=0; i<rows->dwNumEntries; ++i) {
                    const MIB_TCPROW_OWNER_PID *r=&rows->table[i];
                    windows_listener(t,r->dwOwningPid,r->dwLocalPort,AF_INET,&r->dwLocalAddr,0);
                }
            }
        }
        free(storage);
    }
    return result==NO_ERROR;
}

static int snapshot_listeners(Table *table) {
    return windows_family(table,AF_INET) && windows_family(table,AF_INET6);
}

static int stop_listener_owner(const Listener *target) {
    if (target->pid==GetCurrentProcessId()) return 0;
    HANDLE process=OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE,FALSE,target->pid);
    if (!process) return 0;
    int ok=windows_birth(process)==target->birth && listener_present(target,1)==1 &&
           TerminateProcess(process,1);
    CloseHandle(process);
    return ok;
}
