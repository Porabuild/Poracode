// The owner drives connection, writes and reads incrementally on each tick.
// Restrict the address at the native boundary too. No DNS or proxy lookup.
// UPSTREAM(blood/static-msvc-crt): use the same CRT as the other adapters.
#ifdef _WIN32
#undef _DLL
#endif
#include <stdint.h>
#include <stddef.h>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <winsock2.h>
#include <ws2tcpip.h>
typedef SOCKET stream_fd;
extern void pc_hd_wsa_once(void);
#else
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <unistd.h>
typedef int stream_fd;
#endif

int64_t pc_hd_stream_connect(uint16_t port) {
    if (!port) return -1;
#ifdef _WIN32
    pc_hd_wsa_once();
    stream_fd fd = WSASocketW(AF_INET, SOCK_STREAM, IPPROTO_TCP, NULL, 0,
                              WSA_FLAG_NO_HANDLE_INHERIT | WSA_FLAG_OVERLAPPED);
    if (fd == INVALID_SOCKET) return -1;
    u_long nb = 1;
    if (ioctlsocket(fd, FIONBIO, &nb)) goto failed;
#else
    stream_fd fd = socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0) return -1;
    if (fcntl(fd, F_SETFD, FD_CLOEXEC) || fcntl(fd, F_SETFL, O_NONBLOCK)) goto failed;
#ifdef SO_NOSIGPIPE
    int yes = 1;
    if (setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &yes, sizeof(yes))) goto failed;
#endif
#endif
    struct sockaddr_in address = {0};
    address.sin_family = AF_INET;
    address.sin_port = htons(port);
    address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    if (connect(fd, (struct sockaddr *)&address, sizeof(address)) == 0) return (int64_t)fd;
#ifdef _WIN32
    if (WSAGetLastError() == WSAEWOULDBLOCK) return (int64_t)fd;
failed:
    closesocket(fd);
#else
    if (errno == EINPROGRESS) return (int64_t)fd;
failed:
    close(fd);
#endif
    return -1;
}

int64_t pc_hd_stream_send(int64_t raw, const uint8_t *bytes, size_t size) {
    stream_fd fd = (stream_fd)raw;
    if (size > 65536) size = 65536;
#ifdef _WIN32
    int n = send(fd, (const char *)bytes, (int)size, 0);
    if (n < 0) {
        int error = WSAGetLastError();
        if (error == WSAEWOULDBLOCK || error == WSAENOTCONN) return 0;
    }
#else
    int flags = 0;
#ifdef MSG_NOSIGNAL
    flags = MSG_NOSIGNAL;
#endif
    ssize_t n = send(fd, bytes, size, flags);
    if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR ||
                  errno == ENOTCONN)) return 0;
#endif
    return n > 0 ? (int64_t)n : -1;
}
