#define _POSIX_C_SOURCE 200809L
#include "strumdown-static.h"
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#ifdef __APPLE__
#include <mach/mach_time.h>
#endif

enum { N=51200, MAX_NODES=N*2+128, MAX_TEXT=N*8+512 };
static uint8_t input[N], pool[MAX_TEXT];
static strumdown_Node nodes[MAX_NODES];
static double samples[N];

static double ns(void) {
#ifdef __APPLE__
    // CLOCK_MONOTONIC rounds short samples to whole microseconds on macOS.
    static mach_timebase_info_data_t rate;
    if (!rate.denom) assert(mach_timebase_info(&rate) == 0);
    return (double)mach_absolute_time() * rate.numer / rate.denom;
#else
    struct timespec t;
    assert(clock_gettime(CLOCK_MONOTONIC, &t) == 0);
    return 1e9 * t.tv_sec + t.tv_nsec;
#endif
}
static int compare(const void *x,const void *y) {
    double a=*(const double *)x, b=*(const double *)y;
    return (a>b)-(a<b);
}
static void report(unsigned step, size_t count, uint64_t before, uint64_t result) {
    double alloc = (strumdown_allocs()-before)/(double)count;
    assert(result && strumdown_rt_last_trap_code()==0);
    qsort(samples,count,sizeof(double),compare);
    printf("%u %.0f %.0f %.3f %llu\n",step,samples[count/2],samples[count*95/100],alloc,
        (unsigned long long)result);
}

static uint64_t parse(void) {
    return strumdown_parse(input,N,0,nodes,MAX_NODES,pool,MAX_TEXT);
}

static void stream(unsigned width, uint64_t expected) {
    strumdown_Cursor c={0};
    uint64_t before=strumdown_allocs(), result=0;
    size_t count=0;
    for (size_t i=width;i<=N;i+=width) {
        const double start=ns();
        result=strumdown_append(input,i,i==N,&c,1,nodes,MAX_NODES,pool,MAX_TEXT);
        samples[count++]=ns()-start;
        assert(result && c.received==i && strumdown_rt_last_trap_code()==0);
    }
    assert(result==expected && c.sealed);
    report(width,count,before,result);
}

int main(int argc,char **argv) {
    assert(argc==2);
    FILE *f=fopen(argv[1],"rb");
    assert(f && fread(input,1,N,f)==N && fgetc(f)==EOF);
    fclose(f);
    (void)strumdown_rt_thread_enter();
    for(unsigned i=0;i<8;i++) assert(parse());
    uint64_t before=strumdown_allocs(), result=0;
    for(unsigned i=0;i<101;i++) {
        const double start=ns();
        result=parse();
        samples[i]=ns()-start;
        assert(result);
    }
    report(0,101,before,result);
    stream(1,result);
    stream(4,result);
    stream(256,result);
    strumdown_rt_thread_leave();
    return 0;
}
