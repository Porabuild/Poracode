// The wait for the end of a process goes on after a signal that has nothing
// to do with it, as retirement_wait_survives_an_unrelated_signal shows for Rust.
#include <pthread.h>
#include <signal.h>
#include <stdint.h>
#include <sys/wait.h>
#include <unistd.h>

int64_t pc_cli_retired(uint32_t pid, uint64_t wait_ms);

static volatile sig_atomic_t seen;
static void note(int number) { (void)number; seen = 1; }

static void *disturb(void *waiter) {
    for (int i = 0; i < 5; ++i) { usleep(40000); pthread_kill(*(pthread_t *)waiter, SIGUSR2); }
    return NULL;
}

int main(void) {
    struct sigaction action = {.sa_handler = note};
    pthread_t self = pthread_self(), other;
    sigaction(SIGUSR2, &action, NULL);
    pid_t child = fork();
    if (!child) { execl("/bin/sleep", "sleep", "0.4", (char *)NULL); _exit(9); }
    if (child < 0 || pthread_create(&other, NULL, disturb, &self)) return 1;
    int64_t result = pc_cli_retired((uint32_t)child, 10000);
    int status;
    pthread_join(other, NULL);
    // The child must have ended already, so this does not wait.
    int ended = waitpid(child, &status, WNOHANG) == child;
    return result || !seen || !ended ? 2 : 0;
}
