// The macOS SDK exports libarchive but omits its headers. Use only its
// public read ABI. Create files ourselves; never restore ownership, device
// nodes, hardlinks, setuid bits, extended attributes or absolute paths.
#include <Security/Security.h>
struct archive;
struct archive_entry;
extern struct archive *archive_read_new(void);
extern int archive_read_support_format_zip(struct archive *);
extern int archive_read_open_filename(struct archive *,const char *,size_t);
extern int archive_read_next_header(struct archive *,struct archive_entry **);
extern ssize_t archive_read_data(struct archive *,void *,size_t);
extern int archive_read_free(struct archive *);
extern const char *archive_entry_pathname(struct archive_entry *);
extern const char *archive_entry_symlink(struct archive_entry *);
extern const char *archive_entry_hardlink(struct archive_entry *);
extern mode_t archive_entry_mode(struct archive_entry *);

static int signed_bundle(const char *old,const char *next) {
    CFURLRef installed=CFURLCreateFromFileSystemRepresentation(NULL,(const UInt8 *)old,strlen(old),true);
    CFURLRef replacement=CFURLCreateFromFileSystemRepresentation(NULL,(const UInt8 *)next,strlen(next),true);
    SecStaticCodeRef current=NULL,candidate=NULL;
    SecRequirementRef requirement=NULL;
    int ok=installed && replacement &&
        !SecStaticCodeCreateWithPath(installed,kSecCSDefaultFlags,&current) &&
        !SecCodeCopyDesignatedRequirement(current,kSecCSDefaultFlags,&requirement) &&
        !SecStaticCodeCreateWithPath(replacement,kSecCSDefaultFlags,&candidate) &&
        !SecStaticCodeCheckValidity(candidate,kSecCSStrictValidate|kSecCSCheckAllArchitectures|
            kSecCSCheckNestedCode|kSecCSRestrictSymlinks,requirement);
    if (candidate) CFRelease(candidate);
    if (current) CFRelease(current);
    if (installed) CFRelease(installed);
    if (replacement) CFRelease(replacement);
    if (requirement) CFRelease(requirement);
    return ok;
}

static int safe_relative(const char *name) {
    if (!name || !*name || *name=='/' || strchr(name,'\\') || strchr(name,':')) return 0;
    for (const char *p=name;*p;) {
        size_t n=strcspn(p,"/");
        if (!n || (n==1 && *p=='.') || (n==2 && !strncmp(p,"..",2))) return 0;
        p+=n;
        if (*p) p++;
    }
    return 1;
}

// Exact one .app root. All regular files are materialized before any
// framework symlink; no extraction write can ever traverse a link.
typedef struct DeferredLink {
    struct DeferredLink *next;
    char path[PATH_MAX],target[PATH_MAX];
} DeferredLink;

static int ensure_directory(const char *path) {
    struct stat st;
    return !mkdir(path,0755) || (errno==EEXIST && !lstat(path,&st) && S_ISDIR(st.st_mode));
}

static int unpack_entries(Stage *s,struct archive *a,DeferredLink **links,char *buf) {
    uint64_t remaining=UINT64_C(4294967296);
    int rc,entries=0,link_count=0;
    struct archive_entry *entry;
    while ((rc=archive_read_next_header(a,&entry))==0) {
        const char *name=archive_entry_pathname(entry);
        if (!safe_relative(name) || ++entries>200000 || archive_entry_hardlink(entry)) return 0;
        size_t n=strcspn(name,"/");
        if (n<5 || strncmp(name+n-4,".app",4)) return 0;
        char root[PATH_MAX],path[PATH_MAX];
        if (snprintf(root,sizeof root,"%s/%.*s",s->dir,(int)n,name)>=(int)sizeof root ||
            snprintf(path,sizeof path,"%s/%s",s->dir,name)>=(int)sizeof path) return 0;
        if (s->replacement[0] && strcmp(root,s->replacement)) return 0;
        strcpy(s->replacement,root);
        for (char *p=path+strlen(s->dir)+1;*p;p++) {
            if (*p!='/') continue;
            *p=0;
            if (!ensure_directory(path)) return 0;
            *p='/';
        }
        mode_t mode=archive_entry_mode(entry);
        if (S_ISDIR(mode)) {
            if (!ensure_directory(path)) return 0;
        } else if (S_ISLNK(mode)) {
            const char *to=archive_entry_symlink(entry);
            if (!safe_relative(to) || strlen(to)>=PATH_MAX || ++link_count>4096) return 0;
            DeferredLink *link=calloc(1,sizeof *link);
            if (!link) return 0;
            strcpy(link->path,path);
            strcpy(link->target,to);
            link->next=*links;
            *links=link;
        } else if (S_ISREG(mode)) {
            int fd=open(path,O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW|O_CLOEXEC,mode&0111?0755:0644);
            if (fd<0) return 0;
            ssize_t len;
            while ((len=archive_read_data(a,buf,65536))>0) {
                if ((uint64_t)len>remaining || write(fd,buf,len)!=len) {close(fd); return 0;}
                remaining-=len;
            }
            if (close(fd) || len<0) return 0;
        } else return 0;
    }
    if (rc!=1 || !entries) return 0;
    for (DeferredLink *link=*links;link;link=link->next) {
        if (symlink(link->target,link->path)) return 0;
    }
    for (DeferredLink *link=*links;link;link=link->next) {
        char resolved[PATH_MAX];
        size_t n=strlen(s->replacement);
        if (!realpath(link->path,resolved) || strncmp(resolved,s->replacement,n) || resolved[n]!='/') return 0;
    }
    return 1;
}

static int unpack(Stage *s,struct archive *a,DeferredLink **links) {
    char *buf=malloc(65536);
    if (!buf) return 0;
    int ok=unpack_entries(s,a,links,buf);
    free(buf);
    return ok;
}

// Do not turn a standalone installation into an Electron-only bundle.
// Preserve the current launcher's relative path and its local host when present.
static int preserves_runtime(Stage *s) {
    char exe[PATH_MAX]={0},file[PATH_MAX],host[PATH_MAX];
    size_t n=strlen(s->target);
    if (!pc_executable_path((uint8_t *)exe,sizeof exe-1) || strncmp(exe,s->target,n) || exe[n]!='/') return 0;
    if (snprintf(file,sizeof file,"%s%s",s->replacement,exe+n)>=(int)sizeof file) return 0;
    struct stat st;
    if (lstat(file,&st) || !S_ISREG(st.st_mode) || access(file,X_OK)) return 0;
    *strrchr(exe,'/')=0;
    *strrchr(file,'/')=0;
    if (snprintf(host,sizeof host,"%s/libexec/poracode-hostd",exe)>=(int)sizeof host) return 0;
    if (access(host,F_OK)) return errno==ENOENT;
    return snprintf(host,sizeof host,"%s/libexec/poracode-hostd",file)<(int)sizeof host &&
        !lstat(host,&st) && S_ISREG(st.st_mode) && !access(host,X_OK);
}

static int extract_bundle(Stage *s) {
    struct archive *a=archive_read_new();
    if (!a) return 0;
    DeferredLink *links=NULL;
    int ok=!archive_read_support_format_zip(a) &&
        !archive_read_open_filename(a,s->path,65536) && unpack(s,a,&links);
    archive_read_free(a);
    while (links) {
        DeferredLink *next=links->next;
        free(links);
        links=next;
    }
    return ok && preserves_runtime(s) && signed_bundle(s->target,s->replacement);
}
