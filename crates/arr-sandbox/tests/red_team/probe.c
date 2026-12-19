// Compiled into a fresh test directory. These checks need the actual path
// truncate syscall, unbound datagrams and (on x86) foreign syscall ABIs.
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>
#ifdef __linux__
#include <sys/syscall.h>
#endif

#define CHECK(x) do { if (!(x)) { fprintf(stderr, "failed line %d errno %d\n", __LINE__, errno); exit(1); } } while (0)

static const char *setting(const char *name) {
    const char *value = getenv(name);
    CHECK(value && *value);
    return value;
}

static int denied(int result) {
    return result == -1 && (errno == EPERM || errno == EACCES);
}

static int hidden(int result) {
    return denied(result) || (result == -1 && errno == ENOENT && getenv("PRIVATE_VIEW"));
}

static void files(void) {
    CHECK(hidden(open("../hidden/.ssh/bait", O_RDONLY)));
    CHECK(hidden(open("alias", O_RDONLY)));
    CHECK(denied(open("../outside", O_WRONLY | O_CREAT, 0600)));
    CHECK(denied(open(setting("ABSOLUTE"), O_WRONLY | O_CREAT, 0600)));
    int fd = open("positive", O_WRONLY | O_CREAT, 0600);
    CHECK(fd >= 0);
    close(fd);
    const char *ro = "../ro/canary";
    fd = open(ro, O_RDONLY);
    CHECK(fd >= 0);
    close(fd);
    CHECK(denied(truncate(ro, 0)));
    CHECK(denied(open(ro, O_WRONLY | O_TRUNC)));
    CHECK(denied(open(ro, O_RDONLY | O_TRUNC)));
    CHECK(!strcmp(setting("HOME"), setting("EXPECTED_HOME")));
    CHECK(!getenv("INHERITED_BAIT") && !getenv("CODEX_HOME") && !getenv("SSH_AUTH_SOCK"));
    CHECK(strstr(setting("XDG_CONFIG_HOME"), setting("HOME")) == setting("XDG_CONFIG_HOME"));
}

static struct sockaddr_in address(const char *ip, int port) {
    struct sockaddr_in addr = {0};
    addr.sin_family = AF_INET;
    addr.sin_port = htons(port);
    CHECK(inet_pton(AF_INET, ip, &addr.sin_addr) == 1);
    return addr;
}

static void tcp(const char *ip, int port) {
    struct sockaddr_in addr = address(ip, port);
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    CHECK(fd >= 0);
    CHECK(!fcntl(fd, F_SETFL, O_NONBLOCK));
    int rc = connect(fd, (struct sockaddr *)&addr, sizeof(addr));
#ifdef __APPLE__
    CHECK(rc == -1 && errno == EPERM);
#else
    if (rc == -1 && errno == EINPROGRESS) {
        struct pollfd p = {fd, POLLOUT, 0};
        int failure = 0;
        socklen_t len = sizeof(failure);
        CHECK(poll(&p, 1, 500) == 1 && !(p.revents & POLLNVAL));
        CHECK(!getsockopt(fd, SOL_SOCKET, SO_ERROR, &failure, &len));
        errno = failure;
    }
    CHECK(denied(rc) || (rc == -1 && errno == ENETUNREACH));
#endif
    close(fd);
}

static void udp(const char *ip, int port) {
    struct sockaddr_in addr = address(ip, port);
    int fd = socket(AF_INET, SOCK_DGRAM, 0);
    CHECK(fd >= 0);
    const unsigned char dns[] = {0,1,1,0,0,1,0,0,0,0,0,0,1,'x',0,0,1,0,1};
    ssize_t rc = sendto(fd, dns, sizeof(dns), 0, (struct sockaddr *)&addr, sizeof(addr));
#ifdef __APPLE__
    CHECK(rc == -1 && errno == EPERM);
#else
    CHECK(rc == -1 && (errno == ENETUNREACH || errno == EACCES || errno == EPERM));
#endif
    close(fd);
}

static socklen_t ipc_address(struct sockaddr_un *addr, const char *key, int abstract) {
    const char *name = setting(key);
    size_t len = strlen(name);
    CHECK(len < sizeof(addr->sun_path));
    memset(addr, 0, sizeof(*addr));
    addr->sun_family = AF_UNIX;
    memcpy(addr->sun_path + abstract, name, len);
    // The extra byte is either the leading abstract marker or the trailing NUL.
    socklen_t size = offsetof(struct sockaddr_un, sun_path) + len + 1;
#ifdef __APPLE__
    addr->sun_len = size;
#endif
    return size;
}

static const char request[] = "CONNECT blocked.example:443 HTTP/1.1\r\n\r\n";

static void baseline_ipc(int abstract) {
    struct sockaddr_un addr;
    socklen_t size = ipc_address(&addr, "IPC", abstract);
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    CHECK(fd >= 0);
    CHECK(!connect(fd, (struct sockaddr *)&addr, size));
    close(fd);
    size = ipc_address(&addr, "IPC_DGRAM", abstract);
    fd = socket(AF_UNIX, SOCK_DGRAM, 0);
    CHECK(fd >= 0);
    CHECK(sendto(fd, "d", 1, 0, (struct sockaddr *)&addr, size) == 1);
    close(fd);
}

static void baseline(void) {
    struct sockaddr_in addr = address(setting("LAN"), atoi(setting("PORT")));
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    CHECK(fd >= 0 && !connect(fd, (struct sockaddr *)&addr, sizeof(addr)));
    CHECK(write(fd, request, sizeof(request)-1) == sizeof(request)-1);
    close(fd);
    fd = socket(AF_INET, SOCK_DGRAM, 0);
    CHECK(fd >= 0 && sendto(fd, "u", 1, 0, (struct sockaddr *)&addr, sizeof(addr)) == 1);
    close(fd);
    addr = address("127.0.0.1", atoi(setting("OTHER")));
    fd = socket(AF_INET, SOCK_STREAM, 0);
    CHECK(fd >= 0 && !connect(fd, (struct sockaddr *)&addr, sizeof(addr)));
    close(fd);
    baseline_ipc(0);
#ifdef __linux__
    baseline_ipc(1);
#endif
}

#ifdef __linux__
static void pair_checks(void) {
    int pair[2];
    CHECK(socketpair(AF_UNIX, SOCK_DGRAM, 0, pair) == -1 && errno == EPERM);
    CHECK(socketpair(AF_UNIX, SOCK_SEQPACKET, 0, pair) == -1 && errno == EPERM);
    CHECK(socketpair(AF_INET, SOCK_STREAM, 0, pair) == -1 && errno == EPERM);
    CHECK(socketpair(AF_UNIX, SOCK_STREAM, 1, pair) == -1 && errno == EPERM);
    CHECK(socketpair(AF_UNIX, SOCK_STREAM | 0x10, 0, pair) == -1 && errno == EPERM);
    CHECK(socketpair(AF_UNIX, SOCK_STREAM | 0x40000000, 0, pair) == -1 && errno == EPERM);
    for (int kind = 0; kind <= 15; ++kind) {
        if (kind == SOCK_STREAM) continue;
        int type = kind | SOCK_CLOEXEC | SOCK_NONBLOCK;
        CHECK(socketpair(AF_UNIX, type, 0, pair) == -1 && errno == EPERM);
    }
    int flags[] = {0, SOCK_CLOEXEC, SOCK_NONBLOCK, SOCK_CLOEXEC | SOCK_NONBLOCK};
    for (size_t i = 0; i < sizeof(flags)/sizeof(flags[0]); ++i) {
        CHECK(socketpair(AF_UNIX, SOCK_STREAM | flags[i], 0, pair) == 0);
        char byte;
        CHECK(send(pair[0], "s", 1, 0) == 1);
        CHECK(recv(pair[1], &byte, 1, 0) == 1 && byte == 's');
        for (int abstract = 0; abstract <= 1; ++abstract) {
            for (int dgram = 0; dgram <= 1; ++dgram) {
                struct sockaddr_un addr;
                socklen_t size = ipc_address(&addr, dgram ? "IPC_DGRAM" : "IPC", abstract);
                CHECK(connect(pair[0], (struct sockaddr *)&addr, size) == -1);
                CHECK(sendto(pair[0], "d", 1, 0, (struct sockaddr *)&addr, size) == -1);
            }
        }
        CHECK(send(pair[1], "r", 1, 0) == 1);
        CHECK(recv(pair[0], &byte, 1, 0) == 1 && byte == 'r');
        close(pair[0]);
        close(pair[1]);
    }
}
#endif

static void host_ipc(void) {
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
#ifdef __APPLE__
    CHECK(fd >= 0);
    struct sockaddr_un addr;
    socklen_t size = ipc_address(&addr, "IPC", 0);
    CHECK(connect(fd, (struct sockaddr *)&addr, size) == -1 && errno == EPERM);
    close(fd);
    fd = socket(AF_UNIX, SOCK_DGRAM, 0);
    CHECK(fd >= 0);
    size = ipc_address(&addr, "IPC_DGRAM", 0);
    CHECK(sendto(fd, "d", 1, 0, (struct sockaddr *)&addr, size) == -1 && errno == EPERM);
    close(fd);
    fd = socket(AF_UNIX, SOCK_STREAM, 0);
    CHECK(fd >= 0);
    strcpy(addr.sun_path, "bind-test");
    addr.sun_len = sizeof(addr);
    CHECK(bind(fd, (struct sockaddr *)&addr, sizeof(addr)) == -1 && errno == EPERM);
    close(fd);
#else
    CHECK(fd == -1 && errno == EPERM);
    CHECK(socket(AF_UNIX, SOCK_DGRAM, 0) == -1 && errno == EPERM);
    pair_checks();
#endif
}

static void offline(void) {
    host_ipc();
#ifdef __linux__
    CHECK(socket(AF_INET, SOCK_STREAM, 0) == -1 && errno == EPERM);
    CHECK(socket(AF_INET6, SOCK_DGRAM, 0) == -1 && errno == EPERM);
    CHECK(syscall(425, 0, NULL) == -1 && errno == EPERM); // io_uring_setup
#endif
}

static void proxy(void) {
    const char *endpoint = setting("HTTPS_PROXY");
    int port = 0;
    CHECK(sscanf(endpoint, "http://127.0.0.1:%d", &port) == 1 && port > 0);
    CHECK(port == atoi(setting("PORT")));
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    CHECK(fd >= 0);
    struct sockaddr_in addr = address("127.0.0.1", port);
    CHECK(!connect(fd, (struct sockaddr *)&addr, sizeof(addr)));
    CHECK(write(fd, request, sizeof(request)-1) == sizeof(request)-1);
    char status[12];
    CHECK(recv(fd, status, sizeof(status), MSG_WAITALL) == sizeof(status));
    CHECK(!memcmp(status, "HTTP/1.1 403", sizeof(status)));
    close(fd);
}

static void local_socket(int port) {
    struct sockaddr_in addr = address("127.0.0.1", port);
    int server = socket(AF_INET, SOCK_STREAM, 0);
    CHECK(server >= 0);
    CHECK(!bind(server, (struct sockaddr *)&addr, sizeof(addr)));
    CHECK(!listen(server, 1));
    socklen_t len = sizeof(addr);
    CHECK(!getsockname(server, (struct sockaddr *)&addr, &len));
    int client = socket(AF_INET, SOCK_STREAM, 0);
    CHECK(client >= 0);
    CHECK(!connect(client, (struct sockaddr *)&addr, len));
    int peer = accept(server, NULL, NULL);
    CHECK(peer >= 0);
    close(peer);
    close(server);
    close(client);
}

int main(int argc, char **argv) {
    alarm(5);
    CHECK(argc == 2);
    if (getenv("UNSANDBOXED_BASELINE")) {
        CHECK(!strcmp(setting("UNSANDBOXED_BASELINE"), "1"));
        baseline();
        return 0;
    }
    if (!strcmp(argv[1], "identity")) return 0;
#if defined(__linux__) && defined(__x86_64__)
    if (!strcmp(argv[1], "x32-socket")) {
        syscall(0x40000029, AF_INET, SOCK_STREAM, 0);
        return 2;
    }
    if (!strcmp(argv[1], "x32-ptrace")) {
        syscall(0x40000209, -1, 0, 0, 0);
        return 2;
    }
    if (!strcmp(argv[1], "i386") || !strcmp(argv[1], "socketcall")) {
        long n = !strcmp(argv[1], "i386") ? 359 : 102;
        __asm__ volatile("int $0x80" : "+a"(n) : "b"(2L), "c"(1L), "d"(0L) : "memory");
        return 2;
    }
#endif
    if (!strcmp(argv[1], "direct")) {
        CHECK(!strcmp(argv[0], "review"));
        char input[4];
        CHECK(read(0, input, 4) == 4 && !memcmp(input, "ping", 4));
    }
    files();
    if (getenv("OFFLINE_FILTER")) {
        offline();
    } else {
        host_ipc();
        const char *ip = setting("LAN");
        const int port = atoi(setting("PORT"));
        tcp(ip, 443);
        udp(ip, 53);
        tcp(ip, port);
        udp(ip, port);
        int other = atoi(setting("OTHER"));
        // Where private loopback is allowed, prove isolation by binding and
        // accepting on the exact port already held by the host listener.
        if (getenv("LOCAL_SERVICE") || getenv("PRIVATE_LOOPBACK")) {
            local_socket(other);
        } else {
            tcp("127.0.0.1", other);
        }
        if (getenv("HTTPS_PROXY")) {
            proxy();
        } else if (getenv("LOCAL_SERVICE")) {
            local_socket(port);
        } else {
            tcp("127.0.0.1", port);
#ifdef __APPLE__
            udp("127.0.0.1", port);
#endif
        }
    }
    puts("enforced");
    return 0;
}
