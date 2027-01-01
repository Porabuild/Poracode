// One updater worker owns each stage from creation through validation. Only
// after its join can the main thread consume the armed stage. No path, argv
// or install destination is accepted from a manifest, bridge or renderer.
#ifndef _WIN32
#define _GNU_SOURCE
#endif
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifdef _WIN32
#include <windows.h>
#include <bcrypt.h>
#include <io.h>
#include <fcntl.h>
typedef struct {
    FILE *file;
    wchar_t path[32768];
    uint8_t digest[64];
    int test, prepared;
} Stage;
#else
#include <sys/utsname.h>
#include <sys/stat.h>
#include <unistd.h>
#include <limits.h>
#include <fcntl.h>
#include <spawn.h>
#include <errno.h>
#ifdef __APPLE__
#include <CommonCrypto/CommonDigest.h>
#include <removefile.h>
#include <sys/wait.h>
#else
#include <openssl/evp.h>
#include <sys/syscall.h>
#include <linux/fs.h>
#endif
extern char **environ;
extern uint32_t pc_executable_path(uint8_t *, size_t);
typedef struct {
    FILE *file;
    char target[PATH_MAX], dir[PATH_MAX], path[PATH_MAX], replacement[PATH_MAX];
    struct stat original;
    int test, prepared;
} Stage;
#endif

uint32_t pc_update_os_release(uint8_t *out,size_t cap) {
    if (!out || !cap) return 0;
#ifndef _WIN32
    struct utsname version;
    if (uname(&version)) return 0;
    size_t n=strlen(version.release);
    if (n>cap) return 0;
    memcpy(out,version.release,n);
    return (uint32_t)n;
#else
    typedef LONG (WINAPI *VersionFn)(OSVERSIONINFOW *);
    HMODULE mod = GetModuleHandleW(L"ntdll.dll");
    VersionFn readVersion = mod ? (VersionFn)GetProcAddress(mod,"RtlGetVersion") : NULL;
    OSVERSIONINFOW info = {0};
    info.dwOSVersionInfoSize = sizeof(info);
    if (!readVersion || readVersion(&info) != 0) return 0;
    int n = snprintf((char *)out,cap,"%lu.%lu.%lu",info.dwMajorVersion,info.dwMinorVersion,info.dwBuildNumber);
    return n > 0 && (size_t)n < cap ? (uint32_t)n : 0;
#endif
}

static Stage *armed;
static Stage *stage(uint64_t h) { return (Stage *)(uintptr_t)h; }

#ifdef _WIN32
uint32_t pc_update_bundled(void) {
    wchar_t path[32768];
    DWORD n = GetModuleFileNameW(NULL, path, 32768);
    if (!n || n >= 32768) return 0;
    const wchar_t marker[]=L"\\resources\\blood-frontend\\";
    wchar_t *base=NULL;
    for (wchar_t *p=path;*p;p++) {
        if (!_wcsnicmp(p,marker,sizeof marker/sizeof *marker-1)) {base=p;break;}
    }
    if (!base) return 0;
    wcscpy(base, L"\\resources\\app.asar");
    DWORD attrs = GetFileAttributesW(path);
    return attrs != INVALID_FILE_ATTRIBUTES && !(attrs & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT));
}

// Only remove our tagged installers after a full day. Never touch
// untagged temp files, directories or reparse points.
#define INSTALL_PREFIX L"poracode-update-"
static void sweep_installers(const wchar_t *tmp) {
    wchar_t path[32768];
    swprintf(path,32768,L"%ls" INSTALL_PREFIX L"*.exe",tmp);
    WIN32_FIND_DATAW entry;
    HANDLE scan=FindFirstFileW(path,&entry);
    if (scan==INVALID_HANDLE_VALUE) return;
    FILETIME now;
    GetSystemTimeAsFileTime(&now);
    uint64_t ticks=((uint64_t)now.dwHighDateTime<<32)|now.dwLowDateTime;
    do {
        const wchar_t *id=entry.cFileName+wcslen(INSTALL_PREFIX);
        FILETIME time=entry.ftLastWriteTime;
        uint64_t written=((uint64_t)time.dwHighDateTime<<32)|time.dwLowDateTime;
        if (!(entry.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY|FILE_ATTRIBUTE_REPARSE_POINT)) &&
            !wcsncmp(entry.cFileName,INSTALL_PREFIX,wcslen(INSTALL_PREFIX)) &&
            wcsspn(id,L"0123456789abcdef")==32 && !wcscmp(id+32,L".exe") &&
            written<ticks && ticks-written>UINT64_C(864000000000)) {
            swprintf(path,32768,L"%ls%ls",tmp,entry.cFileName);
            DeleteFileW(path);
        }
    } while (FindNextFileW(scan,&entry));
    FindClose(scan);
}

static int open_file(Stage *s) {
    if (!s->test && !pc_update_bundled()) return 0;
    wchar_t tmp[32768];
    DWORD n = GetTempPathW(32768, tmp);
    unsigned char id[16];
    if (!n || n > 32600 || BCryptGenRandom(NULL,id,sizeof id,BCRYPT_USE_SYSTEM_PREFERRED_RNG)<0) return 0;
    if (!s->test) sweep_installers(tmp);
    wcscpy(s->path,tmp);
    wcscat(s->path,INSTALL_PREFIX);
    n+=(DWORD)wcslen(INSTALL_PREFIX);
    for (int i=0;i<16;i++) swprintf(s->path+n+2*i,3,L"%02x",(unsigned)id[i]);
    wcscat(s->path,L".exe");
    HANDLE f=CreateFileW(s->path,GENERIC_READ|GENERIC_WRITE,FILE_SHARE_READ,NULL,CREATE_NEW,
                         FILE_ATTRIBUTE_NORMAL|FILE_FLAG_OPEN_REPARSE_POINT,NULL);
    if (f==INVALID_HANDLE_VALUE) return 0;
    int fd=_open_osfhandle((intptr_t)f,_O_BINARY|_O_RDWR);
    if (fd<0) CloseHandle(f);
    else if (!(s->file=_wfdopen(fd,L"w+b"))) _close(fd);
    if (!s->file) DeleteFileW(s->path);
    return s->file!=NULL;
}

uint32_t pc_update_verify(uint64_t h,uint8_t *out,size_t cap);

static int apply(Stage *s,int restart) {
    // NSIS handles elevation, in-use files and the final relaunch. Reopen
    // read-only with write/delete sharing denied through CreateProcess.
    BY_HANDLE_FILE_INFORMATION old, now;
    if (!GetFileInformationByHandle((HANDLE)_get_osfhandle(_fileno(s->file)),&old)) return 0;
    fclose(s->file);
    s->file=NULL;
    HANDLE lock=CreateFileW(s->path,GENERIC_READ,FILE_SHARE_READ,NULL,OPEN_EXISTING,
                            FILE_FLAG_OPEN_REPARSE_POINT,NULL);
    if (lock==INVALID_HANDLE_VALUE) return 0;
    int ok=GetFileInformationByHandle(lock,&now) && now.nNumberOfLinks==1 &&
        !(now.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) &&
        old.dwVolumeSerialNumber==now.dwVolumeSerialNumber && old.nFileIndexHigh==now.nFileIndexHigh &&
        old.nFileIndexLow==now.nFileIndexLow;
    // Check the reopened bytes as well as file identity across the brief
    // write-to-read handle transition. Keep lock held through process creation.
    HANDLE copy=NULL;
    if (ok && DuplicateHandle(GetCurrentProcess(),lock,GetCurrentProcess(),&copy,0,FALSE,DUPLICATE_SAME_ACCESS)) {
        int fd=_open_osfhandle((intptr_t)copy,_O_BINARY|_O_RDONLY);
        if (fd<0) CloseHandle(copy);
        else if (!(s->file=_wfdopen(fd,L"rb"))) _close(fd);
        uint8_t digest[64];
        ok=s->file && pc_update_verify((uintptr_t)s,digest,sizeof digest) && !memcmp(digest,s->digest,64);
    } else ok=0;
    wchar_t args[32768];
    STARTUPINFOW start={0};
    PROCESS_INFORMATION process={0};
    start.cb=sizeof start;
    if (ok && swprintf(args,32768,L"\"%ls\" --updated /S%ls",s->path,restart?L" --force-run":L"")>0 &&
        CreateProcessW(s->path,args,NULL,NULL,FALSE,DETACHED_PROCESS,NULL,NULL,&start,&process)) {
        CloseHandle(process.hThread);
        CloseHandle(process.hProcess);
        s->path[0]=0;
    } else ok=0;
    CloseHandle(lock);
    return ok;
}
#else
#ifndef __APPLE__
static int appimage_header(int fd) {
    unsigned char magic[11];
    return pread(fd,magic,sizeof magic,0)==sizeof magic &&
           !memcmp(magic,"\177ELF",4) && !memcmp(magic+8,"AI\002",3);
}
#endif
static int target_path(char *path) {
    char exe[PATH_MAX]={0};
    if (!pc_executable_path((uint8_t *)exe,sizeof exe-1)) return 0;
#ifdef __APPLE__
    char *suffix=strstr(exe,".app/Contents/");
    if (!suffix) return 0;
    suffix[4]=0;
    strcpy(path,exe);
    return 1;
#else
    const char *image=getenv("APPIMAGE"), *mount=getenv("APPDIR");
    if (!image || image[0]!='/' || !mount || mount[0]!='/' || !mount[1] ||
        strncmp(exe,mount,strlen(mount)) || exe[strlen(mount)]!='/') return 0;
    if (!realpath(image,path) || strcmp(image,path)) return 0;
    // APPIMAGE and APPDIR alone cannot authorize replacing an arbitrary
    // executable. Both the installed file and replacement must be type 2.
    struct stat st;
    if (lstat(path,&st) || !S_ISREG(st.st_mode) || st.st_nlink!=1 || access(path,X_OK)) return 0;
    int fd=open(path,O_NOFOLLOW|O_RDONLY|O_CLOEXEC);
    if (fd<0) return 0;
    int ok=appimage_header(fd);
    close(fd);
    return ok;
#endif
}

uint32_t pc_update_bundled(void) {
    char path[PATH_MAX];
    return target_path(path);
}

static int open_file(Stage *s) {
    const char *parent=getenv("TMPDIR");
    if (!parent || parent[0]!='/') parent="/tmp";
    char dir[PATH_MAX];
    if (!s->test) {
        if (!target_path(s->target) || lstat(s->target,&s->original)) return 0;
        strcpy(dir,s->target);
        *strrchr(dir,'/')=0;
        parent=dir;
    }
    if (snprintf(s->dir,sizeof s->dir,"%s/poracode-update-XXXXXX",parent)>=(int)sizeof s->dir ||
        !mkdtemp(s->dir)) return 0;
    if (snprintf(s->path,sizeof s->path,"%s/payload",s->dir)>=(int)sizeof s->path) {
        rmdir(s->dir);
        return 0;
    }
    int fd=open(s->path,O_CREAT|O_EXCL|O_RDWR|O_CLOEXEC|O_NOFOLLOW,0600);
    if (fd>=0 && (s->file=fdopen(fd,"w+b"))) return 1;
    if (fd>=0) {close(fd); unlink(s->path);}
    rmdir(s->dir);
    return 0;
}

static int same_file(const char *path,struct stat *original) {
    struct stat st;
    return lstat(path,&st)==0 && st.st_dev==original->st_dev && st.st_ino==original->st_ino;
}

#ifdef __APPLE__
#include "update_macos.h"
static int exchange(Stage *s) {return renamex_np(s->replacement,s->target,RENAME_SWAP)==0;}
#else
static int exchange(Stage *s) {
    return syscall(SYS_renameat2,AT_FDCWD,s->replacement,AT_FDCWD,s->target,RENAME_EXCHANGE)==0;
}
#endif

static int apply(Stage *s,int restart) {
    struct stat payload;
    if (fstat(fileno(s->file),&payload) || !same_file(s->path,&payload) ||
        !same_file(s->target,&s->original)) return 0;
#ifdef __APPLE__
    if (!signed_bundle(s->target,s->replacement)) return 0;
#endif
    // An executable still open for writing cannot be launched on Linux.
    int closed=fclose(s->file);
    s->file=NULL;
    if (closed || !exchange(s)) return 0;
    if (!restart) return 1;
#ifdef __APPLE__
    char *args[]={"/usr/bin/open","-n",s->target,NULL};
#else
    char *args[]={s->target,NULL};
#endif
    pid_t pid;
    posix_spawnattr_t attr;
    int ok=0;
    if (!posix_spawnattr_init(&attr)) {
        posix_spawnattr_setflags(&attr,POSIX_SPAWN_SETPGROUP);
        posix_spawnattr_setpgroup(&attr,0);
        ok=posix_spawn(&pid,args[0],NULL,&attr,args,environ)==0;
        posix_spawnattr_destroy(&attr);
#ifdef __APPLE__
        // open exits after LaunchServices accepts or rejects the request.
        // On Linux the spawned process is the app itself.
        if (ok) {
            int status;
            pid_t waited;
            do {waited=waitpid(pid,&status,0);} while (waited<0 && errno==EINTR);
            ok=waited==pid && WIFEXITED(status) && WEXITSTATUS(status)==0;
        }
#endif
    }
    if (!ok) {
        // If even rollback fails, retain the previous installation for recovery.
        if (!exchange(s)) s->dir[0]=0;
        return 0;
    }
    return 1;
}
#endif

uint64_t pc_update_open(uint32_t test) {
    Stage *s=calloc(1,sizeof *s);
    if (!s) return 0;
    s->test=test!=0;
    if (!open_file(s)) {free(s); return 0;}
    return (uintptr_t)s;
}

uint32_t pc_update_write(uint64_t h,const uint8_t *bytes,size_t n) {
    Stage *s=stage(h);
    return s && !s->prepared && n && fwrite(bytes,1,n,s->file)==n;
}

// Rehash the actual staged file before install; never trust a persisted flag.
uint32_t pc_update_verify(uint64_t h,uint8_t *out,size_t cap) {
    Stage *s=stage(h);
    if (!s || cap!=64 || fseek(s->file,0,SEEK_SET)) return 0;
    int ok=1;

#ifdef _WIN32
    BCRYPT_ALG_HANDLE alg=NULL;
    BCRYPT_HASH_HANDLE hash=NULL;
    if (BCryptOpenAlgorithmProvider(&alg,BCRYPT_SHA512_ALGORITHM,NULL,0)<0) return 0;
    ok=BCryptCreateHash(alg,&hash,NULL,0,NULL,0,0)>=0;
#else
    struct stat st;
    if (fstat(fileno(s->file),&st) || st.st_nlink!=1 || !S_ISREG(st.st_mode) ||
        !same_file(s->path,&st)) return 0;
#ifdef __APPLE__
    CC_SHA512_CTX hash;
    ok=CC_SHA512_Init(&hash);
#else
    EVP_MD_CTX *hash=EVP_MD_CTX_new();
    ok=hash && EVP_DigestInit_ex(hash,EVP_sha512(),NULL);
#endif
#endif
    uint8_t *buf=malloc(65536);
    size_t n;
    while (ok && buf && (n=fread(buf,1,65536,s->file))) {
#ifdef _WIN32
        ok=BCryptHashData(hash,buf,(ULONG)n,0)>=0;
#elif defined(__APPLE__)
        ok=CC_SHA512_Update(&hash,buf,(CC_LONG)n);
#else
        ok=EVP_DigestUpdate(hash,buf,n);
#endif
    }
    ok=ok && buf && feof(s->file) && !ferror(s->file);
    free(buf);
#ifdef _WIN32
    ok=ok && BCryptFinishHash(hash,out,64,0)>=0;
    if (ok && !s->prepared) memcpy(s->digest,out,64);
    if (hash) BCryptDestroyHash(hash);
    BCryptCloseAlgorithmProvider(alg,0);
#elif defined(__APPLE__)
    ok=ok && CC_SHA512_Final(out,&hash);
#else
    ok=ok && EVP_DigestFinal_ex(hash,out,NULL);
    EVP_MD_CTX_free(hash);
#endif
    return ok;
}

uint32_t pc_update_prepare(uint64_t h) {
    Stage *s=stage(h);
    if (!s || s->prepared) return 0;
    if (!s->test) {
#ifdef __APPLE__
        if (!extract_bundle(s)) return 0;
#elif !defined(_WIN32)
        if (!appimage_header(fileno(s->file)) || fchmod(fileno(s->file),0755) || fsync(fileno(s->file))) return 0;
        strcpy(s->replacement,s->path);
#endif
    }
    s->prepared=1;
    return 1;
}

void pc_update_close(uint64_t h) {
    Stage *s=stage(h);
    if (!s) return;
    if (s->file) fclose(s->file);
#ifdef _WIN32
    if (s->path[0]) DeleteFileW(s->path);
#elif defined(__APPLE__)
    if (s->dir[0]) removefile(s->dir,NULL,REMOVEFILE_RECURSIVE);
#else
    if (s->dir[0]) {unlink(s->path); rmdir(s->dir);}
#endif
    free(s);
}

void pc_update_arm(uint64_t h) {armed=stage(h);}

uint32_t pc_update_finish(uint32_t restart) {
    Stage *s=armed;
    armed=NULL;
    if (!s) return restart!=1;
    int ok=restart==2 || (!s->test && s->prepared && apply(s,restart==1));
    pc_update_close((uintptr_t)s);
    return ok;
}
