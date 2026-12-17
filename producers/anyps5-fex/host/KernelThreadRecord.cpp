// SPDX-License-Identifier: GPL-2.0-only
// libkernel's thread cancellation and CPU clocks for a guest thread without a libkernel thread record, and libkernel's
// live-thread queries and resume calls answered from GuestThreads' records.
//
// libkernel's ThreadCancel functions (prx/libkernel/Pthread/src/Thread.cpp) read the calling thread's record
// (PthreadPrivate) through CurrentGuestState().current. RunThread and the main-thread set-up create that record; until
// the arm64 libkernel with those functions links into this host, the guest's main thread has none. With no record,
// libkernel finds no cancellation request and registers no cancellable wait, and the CPU-clock registry holds no thread,
// which is what these definitions return.
// Thread.cpp itself is not compiled here: its guest entry is x86-64 assembly.
#include "prx/libkernel/Pthread/include/Cancel.hpp"
#include "prx/libkernel/Pthread/include/Pthread.hpp"

#include "GuestThreads.h"

#include <algorithm>
#include <cstring>

bool ThreadCancel::Requested() {
  return false;
}
void ThreadCancel::Check() {}
void ThreadCancel::BeginWait(TimedWait::Condition*) {}
void ThreadCancel::EndWait() {}

// Thread.cpp looks the id up among the registered threads' CPU clocks and returns false for an unknown one.
bool GuestThreadCpuNanos(int, std::uint64_t*) {
  return false;
}

// libkernel's live-thread queries (sysctl's thread list, pthread_get_name_np by id), from GuestThreads' records: a
// thread's id is its pthread_getthreadid_np value.
bool LiveGuestThreadExists(std::int64_t tid) {
  const auto Live = GuestThreads::LiveThreads();
  return std::any_of(Live.begin(), Live.end(), [tid](const GuestThreads::LiveThread& T) { return T.Id == tid; });
}
extern "C" bool LiveGuestThreadName_nid_no_patch(std::int64_t tid, char* name, std::size_t capacity) {
  for (const auto& T : GuestThreads::LiveThreads()) {
    if (T.Id != tid) {
      continue;
    }
    if (capacity == 0) {
      return true;
    }
    const std::size_t Length = std::min(T.Name.size(), capacity - 1);
    std::memcpy(name, T.Name.data(), Length);
    name[Length] = '\0';
    return true;
  }
  return false;
}
std::vector<LiveGuestThreadName> LiveGuestThreadNames() {
  std::vector<LiveGuestThreadName> Names;
  for (auto& T : GuestThreads::LiveThreads()) {
    Names.push_back({T.Id, std::move(T.Name)});
  }
  return Names;
}
extern "C" bool IsInitialPthread_nid_no_patch() {
  return GuestThreads::IsInitialThread();
}
// No guest thread is suspended on this route (libkernel_sys's pthread_suspend_np and pthread_suspend_all_np are not
// implemented), so resuming a live thread changes nothing.
extern "C" int ResumeGuestThread_nid_no_patch(PthreadPrivate* thread) {
  return GuestThreads::IsLive(reinterpret_cast<std::uint64_t>(thread)) ? 0 : 3; // ESRCH
}
extern "C" void ResumeAllGuestThreads_nid_no_patch() {}
