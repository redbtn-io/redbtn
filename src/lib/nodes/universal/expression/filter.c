// Installed after Node has loaded its builtins, before reading the first frame.
// TSYNC applies the same allowlist to libuv, V8 and subsequent timeout threads.
#include <errno.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/sched.h>
#include <linux/seccomp.h>
#include <node_api.h>
#include <stddef.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/syscall.h>
#include <unistd.h>

#if defined(__x86_64__)
#define ARCH AUDIT_ARCH_X86_64
#elif defined(__aarch64__)
#define ARCH AUDIT_ARCH_AARCH64
#else
#error Unsupported expression sandbox architecture
#endif

#define LOAD(field) BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, field))
#define MATCH(value, yes, no) BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, value, yes, no)
#define RETURN(action) BPF_STMT(BPF_RET | BPF_K, action)
#define ALLOW(name) MATCH(__NR_##name, 0, 1), RETURN(SECCOMP_RET_ALLOW)

NAPI_MODULE_INIT() {
    struct rlimit memory = { 1536UL << 20, 1536UL << 20 };
    struct rlimit core = { 0, 0 };
    struct sock_filter rules[] = {
        LOAD(arch), MATCH(ARCH, 1, 0), RETURN(SECCOMP_RET_KILL_PROCESS),
        LOAD(nr),
        // The only data channel is the socket pair inherited at fd 3.
        ALLOW(read), ALLOW(write), ALLOW(close), ALLOW(fstat), ALLOW(fcntl),
        ALLOW(mmap), ALLOW(mprotect), ALLOW(madvise), ALLOW(munmap),
        ALLOW(mremap), ALLOW(brk), ALLOW(getrandom),
        ALLOW(futex), ALLOW(set_robust_list), ALLOW(set_tid_address),
        ALLOW(rseq), ALLOW(sched_yield), ALLOW(sched_getaffinity),
        ALLOW(clock_gettime), ALLOW(clock_nanosleep), ALLOW(nanosleep),
        ALLOW(gettimeofday), ALLOW(getrusage), ALLOW(getpid), ALLOW(gettid),
        ALLOW(rt_sigaction), ALLOW(rt_sigprocmask), ALLOW(rt_sigreturn),
        ALLOW(sigaltstack), ALLOW(restart_syscall),
        ALLOW(eventfd2), ALLOW(epoll_create1), ALLOW(epoll_ctl), ALLOW(epoll_pwait),
#ifdef __NR_epoll_wait
        ALLOW(epoll_wait),
#endif
        ALLOW(pipe2), ALLOW(exit), ALLOW(exit_group),
        // pthread_create needs clone. Force the flag-inspectable form.
#ifdef __NR_clone3
        MATCH(__NR_clone3, 0, 1), RETURN(SECCOMP_RET_ERRNO | ENOSYS),
#endif
        MATCH(__NR_clone, 0, 3),
        LOAD(args[0]),
        BPF_JUMP(BPF_JMP | BPF_JSET | BPF_K, CLONE_THREAD, 0, 1),
        RETURN(SECCOMP_RET_ALLOW),
        RETURN(SECCOMP_RET_ERRNO | EPERM),
    };
    struct sock_fprog program = { sizeof(rules) / sizeof(rules[0]), rules };
    if (setrlimit(RLIMIT_AS, &memory) || setrlimit(RLIMIT_CORE, &core) ||
        prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) ||
        syscall(SYS_seccomp, SECCOMP_SET_MODE_FILTER, SECCOMP_FILTER_FLAG_TSYNC, &program) != 0)
        _exit(125);
    return exports;
}
