// Exercise the shipping archive reader, signature validator and exchange.
// Substitute only the executable location and the LaunchServices result.
#include <spawn.h>
#include <assert.h>
#include <string.h>
static int launch_result;
static int fixture_spawn(pid_t *pid,const char *path,const posix_spawn_file_actions_t *actions,
                         const posix_spawnattr_t *attr,char *const argv[],char *const env[]) {
    assert(!strcmp(path,"/usr/bin/open") && !strcmp(argv[1],"-n"));
    char *command=launch_result?"/usr/bin/true":"/usr/bin/false";
    char *args[]={command,NULL};
    return posix_spawn(pid,command,actions,attr,args,env);
}
#define posix_spawn fixture_spawn
#include "../packages/shell_desktop/update_files.c"
#undef posix_spawn

static char *fixture;
uint32_t pc_executable_path(uint8_t *out,size_t cap) {
    return snprintf((char *)out,cap,"%s/Contents/MacOS/Fixture",fixture);
}

// ZIP has no portable hardlink representation. Use libarchive's tar
// reader to deliver a real hardlink entry to the same unpack routine.
extern int archive_read_support_format_tar(struct archive *);
static void reject_hardlink(const char *path) {
    Stage *s=stage(pc_update_open(0));
    assert(s);
    struct archive *a=archive_read_new();
    DeferredLink *links=NULL;
    assert(a && !archive_read_support_format_tar(a));
    assert(!archive_read_open_filename(a,path,65536));
    assert(!unpack(s,a,&links) && !links);
    archive_read_free(a);
    pc_update_close((uintptr_t)s);
}

int main(int argc,char **argv) {
    assert(argc==4);
    fixture=argv[1];
    if (!strcmp(argv[3],"hardlink")) {
        reject_hardlink(argv[2]);
        return 0;
    }
    assert(!safe_relative("../escape") && !safe_relative("/absolute"));
    assert(!safe_relative("a/../b") && safe_relative("Fixture.app/Contents/MacOS/Fixture"));
    assert(!ensure_directory(argv[2]));
    uint64_t h=pc_update_open(0);
    assert(h && !stage(h)->test);
    FILE *f=fopen(argv[2],"rb");
    assert(f);
    unsigned char buf[8192],digest[64];
    size_t n;
    while ((n=fread(buf,1,sizeof buf,f))) assert(pc_update_write(h,buf,n));
    fclose(f);
    assert(pc_update_verify(h,digest,64));
    if (!strcmp(argv[3],"reject")) {
        struct archive *a=archive_read_new();
        DeferredLink *links=NULL;
        assert(a && !archive_read_support_format_zip(a));
        assert(!archive_read_open_filename(a,stage(h)->path,65536));
        assert(!unpack(stage(h),a,&links));
        archive_read_free(a);
        while (links) {
            DeferredLink *next=links->next;
            free(links);
            links=next;
        }
        pc_update_close(h);
        return 0;
    }
    if (!strcmp(argv[3],"tamper")) {
        assert(!pc_update_prepare(h));
        pc_update_close(h);
        return 0;
    }
    assert(pc_update_prepare(h) && pc_update_verify(h,digest,64));
    pc_update_arm(h);
    launch_result=!strcmp(argv[3],"success");
    assert(pc_update_finish(1)==(uint32_t)launch_result);
    return 0;
}
