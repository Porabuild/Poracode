// Called by one dedicated device worker. A positive read returns a whole
// number of little-endian PCM16 samples at 16 kHz. Zero is a bounded wait.
// A capture that loses samples fails instead of producing a partial prompt.
#include <limits.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

enum { BLOCK_BYTES = 4096, BLOCKS = 4, SILENT_WAIT_MS = 40 };
enum { MIC_GRANTED = 1, MIC_PENDING = 2, MIC_DENIED = 6, MIC_ABSENT = 12, MIC_ERROR = 9 };

static int default_device(const uint8_t *id, size_t n) {
    return n == 0 || (n == 7 && !memcmp(id, "default", 7));
}

static int valid_device(const uint8_t *id, size_t n) {
    return n == 0 || (id && n <= 1024 && !memchr(id, 0, n));
}

#if defined(__APPLE__)
#include <AudioToolbox/AudioToolbox.h>
#include <CoreFoundation/CoreFoundation.h>
#include <dispatch/dispatch.h>
#include <objc/message.h>
#include <objc/runtime.h>
#include <stdatomic.h>

extern const void *AVMediaTypeAudio;
static _Atomic int asking = 0;

// The callback owns no app, stream or window pointers. A late permission
// response after cancellation can never start a second capture.
uint32_t pc_mic_access(uint32_t request) {
    Class device = objc_getClass("AVCaptureDevice");
    if (!device) return MIC_ABSENT;
    SEL status = sel_registerName("authorizationStatusForMediaType:");
    long value = ((long (*)(Class, SEL, const void *))objc_msgSend)(device, status, AVMediaTypeAudio);
    if (value == 3) return MIC_GRANTED;
    if (value == 1 || value == 2) return MIC_DENIED;
    if (value != 0) return MIC_ERROR;
    if (request && !atomic_exchange(&asking, 1)) {
        SEL ask = sel_registerName("requestAccessForMediaType:completionHandler:");
        void (^done)(BOOL) = ^(BOOL ok) {
            (void)ok;
            atomic_store(&asking, 0);
        };
        ((void (*)(Class, SEL, const void *, void (^)(BOOL)))objc_msgSend)(device, ask, AVMediaTypeAudio, done);
    }
    return MIC_PENDING;
}

enum { RING_SIZE = 131072 };
typedef struct {
    AudioQueueRef input;
    dispatch_semaphore_t ready;
    _Atomic uint32_t written, read;
    _Atomic int closing, finishing, failed;
    uint8_t ring[RING_SIZE];
} Mic;

static void receive_pcm(void *user, AudioQueueRef queue, AudioQueueBufferRef buffer,
                        const AudioTimeStamp *start, UInt32 packets,
                        const AudioStreamPacketDescription *description) {
    (void)start;
    (void)packets;
    (void)description;
    Mic *m = user;
    if (atomic_load(&m->closing)) return;
    uint32_t w = atomic_load(&m->written), r = atomic_load(&m->read);
    uint32_t n = buffer->mAudioDataByteSize;
    if ((n & 1u) || n > BLOCK_BYTES || w - r > RING_SIZE - n) {
        atomic_store(&m->failed, 1);
    } else {
        for (uint32_t i = 0; i < n; ++i)
            m->ring[(w + i) % RING_SIZE] = ((uint8_t *)buffer->mAudioData)[i];
        atomic_store(&m->written, w + n);
        if (!atomic_load(&m->closing) && !atomic_load(&m->finishing) &&
            AudioQueueEnqueueBuffer(queue, buffer, 0, NULL) != noErr &&
            !atomic_load(&m->finishing))
            atomic_store(&m->failed, 1);
    }
    dispatch_semaphore_signal(m->ready);
}

static void end_capture(Mic *m) {
    atomic_store(&m->closing, 1);
    if (m->input) {
        AudioQueueStop(m->input, true);
        AudioQueueDispose(m->input, true);
    }
    if (m->ready) dispatch_release(m->ready);
}

static int start_capture(Mic *m, const uint8_t *id, size_t n) {
    if (pc_mic_access(0) != MIC_GRANTED) return MIC_DENIED;
    AudioStreamBasicDescription fmt = {
        .mSampleRate = 16000, .mFormatID = kAudioFormatLinearPCM,
        .mFormatFlags = kLinearPCMFormatFlagIsSignedInteger | kLinearPCMFormatFlagIsPacked,
        .mBytesPerPacket = 2, .mFramesPerPacket = 1, .mBytesPerFrame = 2,
        .mChannelsPerFrame = 1, .mBitsPerChannel = 16
    };
    m->ready = dispatch_semaphore_create(0);
    if (!m->ready || AudioQueueNewInput(&fmt, receive_pcm, m, NULL, NULL, 0, &m->input) != noErr)
        return MIC_ABSENT;
    if (!default_device(id, n)) {
        CFStringRef uid = CFStringCreateWithBytes(NULL, id, (CFIndex)n, kCFStringEncodingUTF8, false);
        if (!uid) return MIC_ABSENT;
        OSStatus rc = AudioQueueSetProperty(m->input, kAudioQueueProperty_CurrentDevice, &uid, sizeof(uid));
        CFRelease(uid);
        if (rc != noErr) return MIC_ABSENT;
    }
    for (int i = 0; i < BLOCKS; ++i) {
        AudioQueueBufferRef b = NULL;
        if (AudioQueueAllocateBuffer(m->input, BLOCK_BYTES, &b) != noErr ||
            AudioQueueEnqueueBuffer(m->input, b, 0, NULL) != noErr) return MIC_ERROR;
    }
    return AudioQueueStart(m->input, NULL) == noErr ? MIC_GRANTED : MIC_ERROR;
}

// Synchronous stop can invoke the last partial-buffer callback. Keep
// its samples readable until the worker has drained the ring.
static int finish_capture(Mic *m) {
    atomic_store(&m->finishing, 1);
    return AudioQueueStop(m->input, true) == noErr && !atomic_load(&m->failed);
}

static int poll_capture(Mic *m, uint8_t *out) {
    uint32_t r = atomic_load(&m->read);
    if (!atomic_load(&m->finishing) && r == atomic_load(&m->written)) {
        dispatch_semaphore_wait(m->ready, dispatch_time(DISPATCH_TIME_NOW, SILENT_WAIT_MS * NSEC_PER_MSEC));
    }
    if (atomic_load(&m->failed)) return -1;
    uint32_t n = atomic_load(&m->written) - r;
    if (n > BLOCK_BYTES) n = BLOCK_BYTES;
    for (uint32_t i = 0; i < n; ++i) out[i] = m->ring[(r + i) % RING_SIZE];
    atomic_store(&m->read, r + n);
    return (int)n;
}
#elif defined(_WIN32)
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <mmsystem.h>

typedef struct {
    HWAVEIN input;
    HANDLE ready;
    unsigned next, returned;
    int finishing;
    WAVEHDR queued[BLOCKS];
    uint8_t data[BLOCKS][BLOCK_BYTES];
} Mic;

uint32_t pc_mic_access(uint32_t request) { (void)request; return MIC_GRANTED; }

static void end_capture(Mic *m) {
    if (m->input) {
        waveInReset(m->input);
        for (int i = 0; i < BLOCKS; ++i) {
            if (m->queued[i].dwFlags & WHDR_PREPARED)
                waveInUnprepareHeader(m->input, &m->queued[i], sizeof(WAVEHDR));
        }
        waveInClose(m->input);
    }
    if (m->ready) CloseHandle(m->ready);
}

static int start_capture(Mic *m, const uint8_t *id, size_t n) {
    UINT device = WAVE_MAPPER;
    if (!default_device(id, n)) {
        if (n <= 6 || n > 11 || memcmp(id, "winmm:", 6)) return MIC_ABSENT;
        device = 0;
        for (size_t i = 6; i < n; ++i) {
            if (id[i] < '0' || id[i] > '9') return MIC_ABSENT;
            device = device * 10u + (id[i] - '0');
        }
        if (device >= waveInGetNumDevs()) return MIC_ABSENT;
    }
    WAVEFORMATEX fmt = { WAVE_FORMAT_PCM, 1, 16000, 32000, 2, 16, 0 };
    m->ready = CreateEventW(NULL, FALSE, FALSE, NULL);
    if (!m->ready) return MIC_ERROR;
    MMRESULT rc = waveInOpen(&m->input, device, &fmt, (DWORD_PTR)m->ready, 0, CALLBACK_EVENT);
    if (rc != MMSYSERR_NOERROR) return rc == MMSYSERR_NOTSUPPORTED ? MIC_DENIED : MIC_ABSENT;
    for (int i = 0; i < BLOCKS; ++i) {
        WAVEHDR *h = m->queued + i;
        h->lpData = (LPSTR)m->data[i];
        h->dwBufferLength = BLOCK_BYTES;
        if (waveInPrepareHeader(m->input, h, sizeof(*h)) ||
            waveInAddBuffer(m->input, h, sizeof(*h))) return MIC_ERROR;
    }
    return waveInStart(m->input) == MMSYSERR_NOERROR ? MIC_GRANTED : MIC_ERROR;
}

static int finish_capture(Mic *m) {
    // Reset returns the current (possibly partial) buffer and all other
    // pending buffers in submission order. Do not requeue any of them.
    m->finishing = 1;
    return waveInReset(m->input) == MMSYSERR_NOERROR;
}

static int poll_capture(Mic *m, uint8_t *out) {
    if (m->finishing && m->returned == BLOCKS) return 0;
    WAVEHDR *h = m->queued + m->next;
    if (m->finishing && !(h->dwFlags & WHDR_DONE)) return -1;
    if (!(h->dwFlags & WHDR_DONE) && WaitForSingleObject(m->ready, SILENT_WAIT_MS) == WAIT_FAILED) return -1;
    if (!(h->dwFlags & WHDR_DONE)) return 0;
    DWORD n = h->dwBytesRecorded;
    if (n > BLOCK_BYTES || (n & 1u)) return -1;
    memcpy(out, h->lpData, n);
    h->dwBytesRecorded = 0;
    if (m->finishing) ++m->returned;
    else if (waveInAddBuffer(m->input, h, sizeof(*h))) return -1;
    m->next = (m->next + 1u) % BLOCKS;
    return (int)n;
}
#else
#include <dlfcn.h>
#include <errno.h>

typedef struct {
    void *lib, *pcm;
    int (*close)(void *);
    int (*wait)(void *, int);
    int (*drain)(void *);
    long (*available)(void *);
    long remaining;
    int finishing;
    long (*read)(void *, void *, unsigned long);
} Mic;

uint32_t pc_mic_access(uint32_t request) { (void)request; return MIC_GRANTED; }

static void end_capture(Mic *m) {
    if (m->pcm && m->close) m->close(m->pcm);
    if (m->lib) dlclose(m->lib);
}

static int start_capture(Mic *m, const uint8_t *id, size_t n) {
    // Limit user choices to ALSA hardware indexes. Do not interpret PCM
    // plug-in names or config fragments received from a remote session.
    char name[48] = "default";
    if (!default_device(id, n)) {
        if (n <= 3 || n >= sizeof(name) || memcmp(id, "hw:", 3)) return MIC_ABSENT;
        for (size_t i = 3; i < n; ++i)
            if ((id[i] < '0' || id[i] > '9') && id[i] != ',') return MIC_ABSENT;
        memcpy(name, id, n);
        name[n] = 0;
    }
    m->lib = dlopen("libasound.so.2", RTLD_LOCAL | RTLD_NOW);
    if (!m->lib) return MIC_ABSENT;
    int (*open_pcm)(void **, const char *, int, int) = dlsym(m->lib, "snd_pcm_open");
    int (*setup)(void *, int, int, unsigned, unsigned, int, unsigned) = dlsym(m->lib, "snd_pcm_set_params");
    int (*start)(void *) = dlsym(m->lib, "snd_pcm_start");
    m->close = dlsym(m->lib, "snd_pcm_close");
    m->wait = dlsym(m->lib, "snd_pcm_wait");
    m->read = dlsym(m->lib, "snd_pcm_readi");
    m->drain = dlsym(m->lib, "snd_pcm_drain");
    m->available = dlsym(m->lib, "snd_pcm_avail_update");
    if (!open_pcm || !setup || !start || !m->close || !m->wait || !m->read ||
        !m->drain || !m->available) return MIC_ABSENT;
    // Capture, non-blocking, PCM S16_LE and interleaved frames.
    int status = open_pcm(&m->pcm, name, 1, 1);
    if (status < 0) return status == -EACCES || status == -EPERM ? MIC_DENIED : MIC_ABSENT;
    if (setup(m->pcm, 2, 3, 1, 16000, 1, 120000) < 0 || start(m->pcm) < 0) return MIC_ERROR;
    return MIC_GRANTED;
}

static int finish_capture(Mic *m) {
    // Capture drain stops the device while preserving its unread frames.
    if (m->drain(m->pcm) < 0) return 0;
    m->finishing = 1;
    m->remaining = m->available(m->pcm);
    return m->remaining >= 0;
}

static int poll_capture(Mic *m, uint8_t *out) {
    if (m->finishing) {
        if (!m->remaining) return 0;
        long count = m->remaining < BLOCK_BYTES / 2 ? m->remaining : BLOCK_BYTES / 2;
        long frames = m->read(m->pcm, out, (unsigned long)count);
        if (frames <= 0 || frames > count) return -1;
        m->remaining -= frames;
        return (int)frames * 2;
    }
    int ready = m->wait(m->pcm, SILENT_WAIT_MS);
    if (ready <= 0) return ready;
    long frames = m->read(m->pcm, out, BLOCK_BYTES / 2);
    if (frames == -EAGAIN || frames == -EINTR) return 0;
    if (frames < 0 || frames > BLOCK_BYTES / 2) return -1;
    return (int)frames * 2;
}
#endif

// Use the system binary independently of the project and user PATH.
uint32_t pc_mic_system_curl(uint8_t *out, size_t cap) {
#if defined(_WIN32)
    WCHAR dir[MAX_PATH + 16];
    const WCHAR suffix[] = L"\\curl.exe";
    UINT n = GetSystemDirectoryW(dir, MAX_PATH);
    if (!out || !cap || cap > INT_MAX || !n || n >= MAX_PATH) return 0;
    memcpy(dir + n, suffix, sizeof(suffix));
    int len = (int)n + (int)(sizeof(suffix) / sizeof(WCHAR)) - 1;
    return (uint32_t)WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, dir, len,
                                          (char *)out, (int)cap, NULL, NULL);
#else
    (void)out;
    (void)cap;
    return 0;
#endif
}

uint32_t pc_mic_finish(uint64_t handle) {
    return handle && finish_capture((Mic *)(uintptr_t)handle);
}

void pc_mic_close(uint64_t handle) {
    Mic *m = (Mic *)(uintptr_t)handle;
    if (!m) return;
    end_capture(m);
    memset(m, 0, sizeof(*m));
    free(m);
}

uint64_t pc_mic_start(const uint8_t *id, size_t n, uint32_t *status, size_t length) {
    if (!status || length != 1 || !valid_device(id, n)) return 0;
    *status = MIC_ERROR;
    Mic *m = calloc(1, sizeof(Mic));
    if (!m) return 0;
    uint64_t handle = (uint64_t)(uintptr_t)m;
    *status = (uint32_t)start_capture(m, id, n);
    if (*status == MIC_GRANTED) return handle;
    pc_mic_close(handle);
    return 0;
}

int32_t pc_mic_read(uint64_t handle, uint8_t *out, size_t capacity) {
    if (!handle || !out || capacity < BLOCK_BYTES) return -1;
    return poll_capture((Mic *)(uintptr_t)handle, out);
}

// Return pairs of NUL-terminated device identifiers and labels. These use
// exactly the identifiers accepted by start_capture, never shell commands.
static void mic_pair(uint8_t *out,size_t cap,size_t *pos,const char *id,const char *label) {
    if (!id || !label || !*id || !*label) return;
    size_t a=strlen(id)+1,b=strlen(label)+1;
    if (a>1025 || b>1025 || a+b>cap-*pos) return;
    memcpy(out+*pos,id,a);
    memcpy(out+*pos+a,label,b);
    *pos+=a+b;
}
uint32_t pc_mic_devices(uint8_t *out,size_t cap) {
    if (!out || !cap) return 0;
    size_t pos=0;
#if defined(__APPLE__)
    Class cls=objc_getClass("AVCaptureDevice");
    id pool=((id (*)(Class,SEL))objc_msgSend)(objc_getClass("NSAutoreleasePool"),sel_registerName("new"));
    id items=((id (*)(Class,SEL,const void *))objc_msgSend)(cls,sel_registerName("devicesWithMediaType:"),AVMediaTypeAudio);
    unsigned long count=((unsigned long (*)(id,SEL))objc_msgSend)(items,sel_registerName("count"));
    for (unsigned long i=0;i<count && i<128;i++) {
        id device=((id (*)(id,SEL,unsigned long))objc_msgSend)(items,sel_registerName("objectAtIndex:"),i);
        id uid=((id (*)(id,SEL))objc_msgSend)(device,sel_registerName("uniqueID"));
        id name=((id (*)(id,SEL))objc_msgSend)(device,sel_registerName("localizedName"));
        mic_pair(out,cap,&pos,((const char *(*)(id,SEL))objc_msgSend)(uid,sel_registerName("UTF8String")),
            ((const char *(*)(id,SEL))objc_msgSend)(name,sel_registerName("UTF8String")));
    }
    ((void (*)(id,SEL))objc_msgSend)(pool,sel_registerName("drain"));
#elif defined(_WIN32)
    UINT count=waveInGetNumDevs();
    for (UINT i=0;i<count && i<128;i++) {
        WAVEINCAPSW caps;
        char key[32],label[256];
        if (waveInGetDevCapsW(i,&caps,sizeof(caps))!=MMSYSERR_NOERROR) continue;
        snprintf(key,sizeof(key),"winmm:%u",i);
        if (WideCharToMultiByte(CP_UTF8,0,caps.szPname,-1,label,sizeof(label),NULL,NULL)>0)
            mic_pair(out,cap,&pos,key,label);
    }
#else
    FILE *f=fopen("/proc/asound/pcm","r");
    if (f) {
        char line[1024], key[48];
        unsigned card,device;
        while (fgets(line,sizeof(line),f)) {
            if (!strstr(line,"capture") || sscanf(line,"%u-%u:",&card,&device)!=2) continue;
            snprintf(key,sizeof(key),"hw:%u,%u",card,device);
            line[strcspn(line,"\r\n")]=0;
            mic_pair(out,cap,&pos,key,line);
        }
        fclose(f);
    }
#endif
    return (uint32_t)pos;
}
