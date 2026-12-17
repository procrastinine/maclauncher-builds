// SPDX-License-Identifier: GPL-2.0-only
import fs from 'node:fs';
import path from 'node:path';

function replace(source,before,after,file){
 if(source.indexOf(before)<0||source.indexOf(before)!==source.lastIndexOf(before))throw Error('AnyPS5 Darwin host boundary changed: '+file);
 return source.replace(before,after);
}
export function applyHostKernelOverlay(root){
 const changes=[];
 const edit=(relative,adapt)=>{const file=path.join(root,'core/libs',relative);const before=fs.readFileSync(file,'utf8');const after=adapt(before,relative);fs.writeFileSync(file,after);changes.push(relative);};
 edit('prx/libc/src/HostErrno.cpp',(source,file)=>{
  return replace(source,'    return error > 0 && error <= 34 ? error : GuestEio;\n}',`#ifdef __APPLE__
    // Darwin and the guest share the original BSD errno values through 81; these Darwin codes have guest equivalents.
    if (error > 0 && error <= 81) return error;
    switch (error) {
        case EBADEXEC: case EBADARCH: case ESHLIBVERS: case EBADMACHO: return 8;
        case ENOATTR: return 87;
        case ENOTCAPABLE: return 93;
        default: return GuestEio;
    }
#endif
    return error > 0 && error <= 34 ? error : GuestEio;
}`,file);
 });
 for(const relative of ['prx/libkernel/File/src/Open.cpp','prx/libkernel/File/src/Stdio.cpp'])edit(relative,(source,file)=>{
  source='#ifdef __APPLE__\n#include "prx/libc/include/HostErrno.hpp"\n#endif\n'+source;
  const marker='static int SceErrorFromErrno(int error) {';
  const start=source.indexOf(marker),end=source.indexOf('\n}',start);
  if(start<0||end<0||source.indexOf(marker,start+1)>=0)throw Error('AnyPS5 Darwin errno boundary changed: '+file);
  return source.slice(0,start)+marker+'\n#ifdef __APPLE__\n    return SceKernelError(GuestErrnoFromHost_nid_no_patch(error));\n#else'+source.slice(start+marker.length,end)+'\n#endif'+source.slice(end);
 });
 edit('prx/libkernel/Socket/src/Socket.cpp',(source,file)=>{
  source='#ifdef __APPLE__\n#include <sys/select.h>\n#endif\n'+source;
  source=replace(source,'int HostPoll(KernelSocketPoll::Entry* descriptors, int count, int timeoutMilliseconds) {\n    std::vector<struct pollfd>',`int HostPoll(KernelSocketPoll::Entry* descriptors, int count, int timeoutMilliseconds) {
#ifdef __APPLE__
    if (count < 0) return -GuestEinval;
    if (count > 0 && descriptors == nullptr) return -EFAULT;
    fd_set reads, writes, urgent;
    FD_ZERO(&reads); FD_ZERO(&writes); FD_ZERO(&urgent);
    int highest = -1;
    for (int index = 0; index < count; ++index) {
        const auto& entry = descriptors[index];
        if (entry.descriptor < 0 || entry.descriptor >= FD_SETSIZE) return -GuestEinval;
        if (entry.events & KernelSocketPoll::Readable) FD_SET(entry.descriptor, &reads);
        if (entry.events & KernelSocketPoll::Writable) FD_SET(entry.descriptor, &writes);
        if (entry.events & KernelSocketPoll::Urgent) FD_SET(entry.descriptor, &urgent);
        highest = std::max(highest, entry.descriptor);
    }
    timeval timeout{timeoutMilliseconds < 0 ? 0 : timeoutMilliseconds / 1000,
                    timeoutMilliseconds < 0 ? 0 : (timeoutMilliseconds % 1000) * 1000};
    // Native select supports valid character devices which Darwin poll rejects.
    const int result = ::select(highest + 1, &reads, &writes, &urgent,
                                timeoutMilliseconds < 0 ? nullptr : &timeout);
    if (result < 0) return -errno;
    for (int index = 0; index < count; ++index) {
        auto& entry = descriptors[index];
        entry.revents = static_cast<short>((FD_ISSET(entry.descriptor, &reads) ? KernelSocketPoll::Readable : 0) |
            (FD_ISSET(entry.descriptor, &writes) ? KernelSocketPoll::Writable : 0) |
            (FD_ISSET(entry.descriptor, &urgent) ? KernelSocketPoll::Urgent : 0));
    }
    return result;
#else
    std::vector<struct pollfd>`,file);
  return replace(source,'    return result;\n}\n\n#else\n\nint HostPoll','    return result;\n#endif\n}\n\n#else\n\nint HostPoll',file);
 });
 edit('prx/libc/src/HeapDiagnostics.cpp',(source,file)=>{
  source='#ifdef __APPLE__\n#include <pthread.h>\n#endif\n'+source;
  return replace(source,'#else\n    return static_cast<unsigned long>(::syscall(SYS_gettid));',`#elif defined(__APPLE__)
    std::uint64_t id = 0;
    if (::pthread_threadid_np(nullptr, &id) != 0) throw std::runtime_error("Cannot read the host thread identifier");
    return static_cast<unsigned long>(id);
#else
    return static_cast<unsigned long>(::syscall(SYS_gettid));`,file);
 });
 // Keep the native SA_SIGINFO watch installed; publish guest handlers atomically.
 edit('prx/libc/include/GuestWriteWatch.hpp',(source,file)=>replace(source,
  'bool GuestWriteWatchAvailable_nid_postfix();',
  'bool GuestWriteWatchAvailable_nid_postfix();\n#ifdef __APPLE__\nbool GuestWriteWatchChainSignal_nid_no_patch(int signal, void (*handler)(int));\n#endif',file));
 edit('prx/libc/src/GuestWriteWatch.cpp',(whole,file)=>{
  // The Linux read-trap class has the same signal members, so these edits are made inside the Darwin class only.
  const classStart='#elif defined(__APPLE__)\nclass Watch {',classEnd='\nconst bool g_opened = (Watch::Get(), true);\n#elif defined(APS5_WINDOWS_READ_TRAPS)';
  const from=whole.indexOf(classStart),to=whole.indexOf(classEnd,from);
  if(from<0||to<0||whole.indexOf(classStart,from+1)>=0||whole.indexOf(classEnd,to+1)>=0)throw Error('AnyPS5 Darwin write-watch class changed');
  let source=whole.slice(from,to+classEnd.length);
  source=replace(source,'        erase(begin, end);\n        _ranges.emplace(begin, Range{end, std::move(pages)});',`        if (auto host = _ranges.upper_bound(begin); host != _ranges.begin() && std::prev(host)->second.end >= end) {
            --host;
            auto& range = host->second;
            for (auto page = begin; page < end; page += _page) {
                auto& state = range.pages[(page - host->first) / _page];
                if ((state & Protected) != 0) ::mprotect(reinterpret_cast<void*>(page), _page, state & ProtectionMask);
                state = pages[(page - begin) / _page];
            }
            return;
        }
        erase(begin, end);
        _ranges.emplace(begin, Range{end, std::move(pages)});`,file);
  const method=source.indexOf('    void Register(std::uintptr_t begin, std::uintptr_t end) {');
  if(method<0)throw Error('AnyPS5 Darwin write-watch class changed');
  source=source.slice(0,method)+
   '    bool ChainSignal(int signal, void (*handler)(int)) {\n        if (!_available || (signal != SIGBUS && signal != SIGSEGV)) return false;\n        (signal == SIGBUS ? _guestBus : _guestSegv).store(handler, std::memory_order_release);\n        return true;\n    }\n\n'+source.slice(method);
  source=replace(source,'        const auto& previous = signal == SIGBUS ? watch._previousBus : watch._previousSegv;',
   '        reportUnownedFault(signal, info, context);\n        const auto chained = (signal == SIGBUS ? watch._guestBus : watch._guestSegv).load(std::memory_order_acquire);\n        if (chained != SIG_ERR) {\n            if (chained == SIG_IGN) return;\n            if (chained != SIG_DFL && chained != nullptr) { chained(signal); return; }\n            ::signal(signal, SIG_DFL);\n            return;\n        }\n        const auto& previous = signal == SIGBUS ? watch._previousBus : watch._previousSegv;',file);
  source=replace(source,'    struct sigaction _previousBus {};',
   '    using HostHandler = void (*)(int);\n    static_assert(std::atomic<HostHandler>::is_always_lock_free);\n    std::atomic<HostHandler> _guestBus{SIG_ERR};\n    std::atomic<HostHandler> _guestSegv{SIG_ERR};\n    struct sigaction _previousBus {};',file);
  // Report faults that write-watch does not own, with frames and loaded images, using write(2) only.
  source=replace(source,'    static void fault(int signal, siginfo_t* info, void* context) {',String.raw`    // A fault that write-watch does not own is reported on standard error before it is chained or takes the
    // default action: the signal, the fault address, the faulting thread's frames and the loaded images. Only
    // write(2) is used. A fault loop reports its first four faults.
    static void reportUnownedFault(int signal, const siginfo_t* info, void* context) {
        static std::atomic<unsigned> reported{0};
        if (reported.fetch_add(1, std::memory_order_relaxed) >= 4) return;
        const auto text = [](const char* value) {
            if (value != nullptr) static_cast<void>(::write(STDERR_FILENO, value, std::strlen(value)));
        };
        const auto hex = [](std::uint64_t value) {
            char digits[18] = {'0', 'x'};
            std::size_t length = 2;
            int shift = 60;
            while (shift > 0 && ((value >> shift) & 0xfu) == 0) shift -= 4;
            for (; shift >= 0; shift -= 4) digits[length++] = "0123456789abcdef"[(value >> shift) & 0xfu];
            static_cast<void>(::write(STDERR_FILENO, digits, length));
        };
        text("[fault] signal ");
        hex(static_cast<std::uint32_t>(signal));
        text(" code ");
        hex(static_cast<std::uint32_t>(info->si_code));
        text(" address ");
        hex(reinterpret_cast<std::uintptr_t>(info->si_addr));
#if defined(__x86_64__)
        if (context != nullptr) {
            if (const auto state = static_cast<ucontext_t*>(context)->uc_mcontext) {
                text(" pc ");
                hex(state->__ss.__rip);
                text(" sp ");
                hex(state->__ss.__rsp);
                text(" fp ");
                hex(state->__ss.__rbp);
            }
        }
#else
        static_cast<void>(context);
#endif
        text("\n");
        void* frames[64];
        ::backtrace_symbols_fd(frames, ::backtrace(frames, 64), STDERR_FILENO);
        for (std::uint32_t index = 0, count = ::_dyld_image_count(); index < count; ++index) {
            text("[fault] image ");
            hex(reinterpret_cast<std::uintptr_t>(::_dyld_get_image_header(index)));
            text(" ");
            text(::_dyld_get_image_name(index));
            text("\n");
        }
    }

    static void fault(int signal, siginfo_t* info, void* context) {`,file);
  // Line-buffered standard output keeps the last log lines when the process ends abnormally.
  source=replace(source,classEnd,'\n[[maybe_unused]] const bool g_lineBufferedOutput = ::isatty(STDOUT_FILENO) == 0 && std::setvbuf(stdout, nullptr, _IOLBF, 0) == 0;'+classEnd,file);
  whole=whole.slice(0,from)+source+whole.slice(to+classEnd.length);
  whole=replace(whole,'#include <mach/semaphore.h>\n','#include <mach/semaphore.h>\n#include <execinfo.h>\n#include <mach-o/dyld.h>\n',file);
  return replace(whole,'bool GuestWriteWatchAvailable_nid_postfix() {',
   '#ifdef __APPLE__\nbool GuestWriteWatchChainSignal_nid_no_patch(int signal, void (*handler)(int)) {\n    return Watch::Get().ChainSignal(signal, handler);\n}\n#endif\n\nbool GuestWriteWatchAvailable_nid_postfix() {',file);
 });
 edit('prx/libkernel/System/src/Signals.cpp',(source,file)=>{
  source=replace(source,'#include <new>','#include <new>\n#include <pthread/qos.h>',file);
  source=replace(source,'void RunAlarms() {','void RunAlarms() {\n#ifdef __APPLE__\n    pthread_set_qos_class_self_np(QOS_CLASS_USER_INTERACTIVE, 0);\n#endif',file);
  source='#ifdef __APPLE__\n#include "prx/libc/include/GuestWriteWatch.hpp"\n#endif\n'+source;
  source=replace(source,'void ResetToDefault(int guest) {',
   'bool InstallHostHandler(int native, void (*handler)(int)) {\n#ifdef __APPLE__\n    if (GuestWriteWatch::GuestWriteWatchChainSignal_nid_no_patch(native, handler)) return true;\n#endif\n    return std::signal(native, handler) != SIG_ERR;\n}\nvoid ResetToDefault(int guest) {',file);
  source=replace(source,'    if (const int native = NativeSignal(guest)) {\n        std::signal(native, SIG_DFL);',
   '    if (const int native = NativeSignal(guest)) {\n        (void)InstallHostHandler(native, SIG_DFL);',file);
  return replace(source,'    if (std::signal(native, hostHandler) == SIG_ERR) {',
   '    if (!InstallHostHandler(native, hostHandler)) {',file);
 });
 edit('prx/libkernel/Time/Time.cpp',(source,file)=>{
  source='#ifdef __APPLE__\n#include <pthread.h>\n#endif\n'+source;
  return replace(source,'    return static_cast<unsigned long>(gettid());\n#else\n    return 0;',`    return static_cast<unsigned long>(gettid());
#elif defined(__APPLE__)
    std::uint64_t id = 0;
    if (::pthread_threadid_np(nullptr, &id) != 0) throw std::runtime_error("Cannot read the host thread identifier");
    return static_cast<unsigned long>(id);
#else
    return 0;`,file);
 });
 edit('prx/libc/include/CpuTopology.hpp',(source,file)=>{
  source=replace(source,'#elif defined(__linux__)\n#include <fstream>','#elif defined(__APPLE__)\n#include <pthread.h>\n#elif defined(__linux__)\n#include <fstream>',file);
  return replace(source,'    return handle == nullptr ? static_cast<unsigned long>(gettid()) : 0;\n#else',`    return handle == nullptr ? static_cast<unsigned long>(gettid()) : 0;
#elif defined(__APPLE__)
    std::uint64_t id = 0;
    if (::pthread_threadid_np(reinterpret_cast<pthread_t>(handle), &id) != 0) return 0;
    return static_cast<unsigned long>(id);
#else`,file);
 });

 return changes;
}

/*
 * Portions adapted from AnyPS5-ARM (GPL-2.0-only).
 * guest fault handlers chained behind write-watch:
 * https://github.com/AnyTogether/AnyPS5-ARM/commit/c589601fdf3b7149a65f40da7005e2e5e65d3a81
 * historical source snapshot for that signal-chain boundary:
 * https://github.com/AnyTogether/AnyPS5-ARM/commit/61c1c59a4ba7add23da7234b3b482a6d4405a741
 * in-place contained write-watch registration:
 * https://github.com/AnyTogether/AnyPS5-ARM/commit/3d464c88fb249aa743be907c2bf0947d27328ef3
 * alarm-thread QoS:
 * https://github.com/AnyTogether/AnyPS5-ARM/commit/c611231587420e141cd6060cd800df73326b8621
 */
