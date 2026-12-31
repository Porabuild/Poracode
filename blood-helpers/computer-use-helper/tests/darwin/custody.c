// Run from a fresh, private disposable directory. This translation unit
// intentionally cannot open a real plug-in socket or manipulate a display.
#include "../../backend/darwin/locked/listener.c"
#include "../../backend/darwin/locked/storage.c"
#include "expect.h"

static const char *state_dir = ".";
const char *cu_directory(void) { return state_dir; }

static int connect_peer(void) {
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    EXPECT(fd >= 0);
    EXPECT(!connect(fd, (struct sockaddr *)&address, sizeof(address)));
    return fd;
}

static void peer_contract(void) {
    uid_t self = getuid();
    EXPECT(listen_in("no-such-directory", self) < 0);
    EXPECT(listen_in(".", self + 1) < 0);
    EXPECT(chmod(".", 0755) == 0);
    EXPECT(listen_in(".", self) < 0);
    EXPECT(chmod(".", 0700) == 0);
    int fixed = open("helper.sock", O_EXCL | O_CREAT | O_WRONLY, 0600);
    EXPECT(fixed >= 0);
    close(fixed);
    EXPECT(listen_in(".", self) < 0 && !access("helper.sock", F_OK));
    EXPECT(!unlink("helper.sock"));
    EXPECT(listen_in(".", self) >= 0 && owns_socket());
    struct stat bound;
    EXPECT(!lstat(address.sun_path, &bound) && (bound.st_mode & 0777) == 0600);
    int fd = connect_peer();
    EXPECT(accept_from(self + 1) == 0);
    char bytes[128];
    EXPECT(read(fd, bytes, sizeof(bytes)) == 0);
    close(fd);
    fd = connect_peer();
    EXPECT(write(fd, "CONSUME 1\n", 10) == 10);
    EXPECT(accept_from(self) == GUARD_CONSUME);
    static const uint8_t deny[] = "DENY 1 none_pending\n";
    EXPECT(cu_write_reply(deny, sizeof(deny) - 1));
    EXPECT(read(fd, bytes, sizeof(bytes)) == (ssize_t)sizeof(deny) - 1 &&
           !memcmp(bytes, deny, sizeof(deny) - 1));
    close(fd);
    fd = connect_peer();
    EXPECT(write(fd, "CONSUME 2\n", 10) == 10);
    EXPECT(accept_from(self) == GUARD_INVALID);
    EXPECT(cu_write_reply(deny, sizeof(deny) - 1));
    close(fd);
    EXPECT(!unlink(address.sun_path));
    EXPECT(!owns_socket());
    cu_close_listener();
    EXPECT(listen_in(".", self) >= 0);
    close(listener);
    listener = -1;
    EXPECT(listen_in(".", self) >= 0);
    cu_close_listener();
    EXPECT(access("helper.sock", F_OK) && errno == ENOENT);
}

static void pause_contract(void) {
    uint8_t data[1024] = {0};
    static const uint8_t bytes[] = "{\"schemaVersion\":1,\"paused\":true}";
    EXPECT(pc_cu_pause_read(data, sizeof(data)) == -1);
    EXPECT(pc_cu_pause_write(bytes, sizeof(bytes) - 1) == 1);
    struct stat s;
    EXPECT(stat("locked-use.json", &s) == 0 && (s.st_mode & 0777) == 0600);
    EXPECT(pc_cu_pause_read(data, sizeof(data)) == (int64_t)sizeof(bytes) - 1);
    EXPECT(!memcmp(data, bytes, sizeof(bytes) - 1));
    state_dir = NULL;
    EXPECT(pc_cu_pause_read(data, sizeof(data)) == -1);
    EXPECT(pc_cu_pause_write(NULL, 0) == 0 && !access("locked-use.json", F_OK));
    state_dir = ".";
    EXPECT(pc_cu_pause_read(data, sizeof(data)) == (int64_t)sizeof(bytes) - 1);
    EXPECT(!rename("locked-use.json", "prior.json"));
    int fd = open("locked-use.json", O_CREAT | O_EXCL | O_WRONLY, 0600);
    EXPECT(fd >= 0 && write(fd, "future", 6) == 6);
    close(fd);
    EXPECT(pc_cu_pause_write(NULL, 0) == 0 && !access("locked-use.json", F_OK));
    EXPECT(!unlink("locked-use.json"));
    EXPECT(!rename("prior.json", "locked-use.json"));
    EXPECT(pc_cu_pause_read(data, sizeof(data)) > 0 && pc_cu_pause_write(NULL, 0) == 1);
    EXPECT(access("locked-use.json", F_OK) && errno == ENOENT);
}

int main(void) {
    EXPECT(!access(".cu-disposable", F_OK));
    peer_contract();
    pause_contract();
    puts("private socket, identity, peer, grammar and pause publication passed");
    return 0;
}
