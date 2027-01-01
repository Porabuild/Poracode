#pragma once
// Quote Exec for the desktop-entry grammar (including field-code expansion).
// Publish only complete entries in the user's own autostart directory.
static int desktop_entry(char *out,size_t cap,const char *exe) {
    if (!exe || exe[0]!='/') return 0;
    char quoted[16384];
    size_t n=0;
    for (;*exe;exe++) {
        if ((unsigned char)*exe<32 || *exe==127 || n+5>=sizeof quoted) return 0;
        if (*exe=='%') quoted[n++]='%';
        if (strchr("\"$\x60\\",*exe)) {quoted[n++]='\\';quoted[n++]='\\';}
        if (*exe=='\\') quoted[n++]='\\';
        quoted[n++]=*exe;
    }
    quoted[n]=0;
    int len=snprintf(out,cap,"[Desktop Entry]\nType=Application\nName=Poracode%s\nExec=\"%s\" --startup\n",
        nightly?" Nightly":"",quoted);
    return len>0 && (size_t)len<cap ? len : 0;
}
uint32_t pc_tray_login(uint32_t enabled) {
    char dir[4096],parent[4096];
    const char *config=getenv("XDG_CONFIG_HOME"),*home=getenv("HOME");
    if (!config || *config!='/') {
        if (!home || home[0]!='/' || snprintf(parent,sizeof parent,"%s/.config",home)>=(int)sizeof parent) return 0;
        config=parent;
    }
    if (snprintf(dir,sizeof dir,"%s/autostart",config)>=(int)sizeof dir) return 0;
    if (enabled) {mkdir(config,0700);mkdir(dir,0700);}
    int fd=open(dir,O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC);
    if (fd<0) return !enabled && errno==ENOENT;
    const char *file=nightly?"poracode-blood-nightly.desktop":"poracode-blood.desktop";
    int ok=0;
    if (!enabled) ok=unlinkat(fd,file,0)==0 || errno==ENOENT;
    else {
        char exe[4096],data[16640],old[16640],temp[128];
        unsigned n=pc_executable_path((uint8_t*)exe,sizeof exe-1);
        if (!n || n>=sizeof exe) {close(fd);return 0;}
        exe[n]=0;
        int len=desktop_entry(data,sizeof data,exe);
        if (!len) {close(fd);return 0;}
        int prev=openat(fd,file,O_RDONLY|O_NOFOLLOW|O_NONBLOCK|O_CLOEXEC);
        if (prev>=0) {ok=read(prev,old,sizeof old)==len && !memcmp(data,old,len);close(prev);}
        snprintf(temp,sizeof temp,".%s.%u",file,getpid());
        int out=ok ? -1 : openat(fd,temp,O_WRONLY|O_CREAT|O_EXCL|O_CLOEXEC,0600);
        if (out>=0) {
            ok=write(out,data,len)==len;
            if (close(out) || !ok || renameat(fd,temp,fd,file)) {unlinkat(fd,temp,0);ok=0;}
        }
    }
    close(fd);
    return ok;
}
