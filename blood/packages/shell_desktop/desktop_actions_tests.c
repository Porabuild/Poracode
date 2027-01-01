// clang -Wall -Wextra -Werror desktop_actions_tests.c -framework CoreFoundation -o <test>
// Run with an empty disposable directory as argv[1]. No OS handler is invoked.
#ifdef __APPLE__
#include <assert.h>
#include <spawn.h>
#include <string.h>
static int finder_calls;
static int fake_spawn(pid_t *pid,const char *path,const posix_spawn_file_actions_t *io,
                      const posix_spawnattr_t *attr,char *const argv[],char *const env[]) {
    (void)pid;(void)io;(void)attr;(void)env;
    assert(!strcmp(path,"/usr/bin/open") && !strcmp(argv[1],"-a"));
    assert(!strcmp(argv[2],"/System/Library/CoreServices/Finder.app"));
    ++finder_calls;
    return 0;
}
#define posix_spawn fake_spawn
#include "desktop_actions.c"

int main(int argc,char **argv) {
    assert(argc==2 && argv[1][0]=='/');
    char path[4096];
    const char *names[]={"Demo.app","Demo.workflow","Demo.scptd","Docs"};
    for (unsigned i=0;i<4;i++) {
        int n=snprintf(path,sizeof path,"%s/%s",argv[1],names[i]);
        assert(n>0 && (size_t)n<sizeof path && mkdir(path,0700)==0);
        assert(pc_open_path((const uint8_t *)path,(size_t)n)==(i==3));
        assert(rmdir(path)==0);
    }
    assert(finder_calls==1);
    return 0;
}
#endif
