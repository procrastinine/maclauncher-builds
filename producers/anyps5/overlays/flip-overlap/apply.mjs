// SPDX-License-Identifier: GPL-2.0-only
import fs from 'node:fs/promises';
import path from 'node:path';

function replace(source, before, after) {
  if (source.indexOf(before) < 0 || source.indexOf(before) !== source.lastIndexOf(before)) {
    throw Error('AnyPS5 flip submission source changed: ' + before.slice(0, 100));
  }
  return source.replace(before, after);
}

export async function applyFlipOverlapOverlay(root) {
  const base = path.join(root, 'core/libs/prx/libSceAgcDriver/Execution');
  const edit = async (relative, transform) => {
    const file = path.join(base, relative);
    await fs.writeFile(file, transform(await fs.readFile(file, 'utf8')));
  };

  await edit('include/Driver/Queues/Submission.hpp', source => replace(source,
    `struct FlipWork {
    bool finished = false;
    std::uint64_t serial = 0;`,
    `struct FlipRecording {
    std::weak_ptr<VulkanDevice> device;
    std::uint64_t serial = 0;
};

struct FlipWork {
    bool finished = false;
    FlipRecording recording;`));

  await edit('include/Driver/Driver.hpp', source => replace(source,
    `    void finishFlipWork(const std::shared_ptr<FlipWork>& work, std::uint64_t workSerial);
    std::uint64_t submitFlipWork(std::uint32_t queue, SubmitCause cause);
    void waitFlipWork(std::uint64_t workSerial);`,
    `    void finishFlipWork(const std::shared_ptr<FlipWork>& work, FlipRecording recording);
    FlipRecording submitFlipWork(std::uint32_t queue, SubmitCause cause);
    void waitFlipWork(const FlipRecording& recording);`));

  await edit('src/Driver/Queues/QueueWorker.cpp', source => {
    source = replace(source, 'std::uint64_t Driver::submitFlipWork',
      'FlipRecording Driver::submitFlipWork');
    return replace(source, '    return localDevice != nullptr ? localDevice->SubmitAndEpoch() : 0;',
      '    return {localDevice, localDevice != nullptr ? localDevice->SubmitAndEpoch() : 0};');
  });

  await edit('src/Driver/Packets/PacketExecution.cpp', source => {
    source = replace(source, '            const auto workSerial = driver.submitFlipWork(queue, SubmitCause::EndOfSubmission);',
      '            auto recording = driver.submitFlipWork(queue, SubmitCause::EndOfSubmission);');
    source = replace(source, '            driver.finishFlipWork(work, workSerial);',
      '            driver.finishFlipWork(work, std::move(recording));');
    return replace(source, '            if (working) driver.finishFlipWork(work, 0);',
      '            if (working) driver.finishFlipWork(work, {});');
  });

  await edit('src/Driver/Queues/Submission.cpp', source => {
    source = replace(source,
      `        work->serial = std::max(work->serial, work->previous->serial);
        work->previous.reset();`,
      `        const auto previous = work->previous;
        const auto& prior = previous->recording;
        auto& current = work->recording;
        if (current.serial == 0 || prior.serial == 0) {
            if (current.serial == 0) current = prior;
            work->previous = previous->previous;
        } else if (!current.device.owner_before(prior.device) && !prior.device.owner_before(current.device)) {
            // Recorder serials are monotonic within one Vulkan device.
            current.serial = std::max(current.serial, prior.serial);
            work->previous = previous->previous;
        }`);
    source = replace(source,
      `    const auto workSerial = earlier->serial;
    lock.unlock();
    waitFlipWork(workSerial);
}

void Driver::waitFlipWork(std::uint64_t workSerial) {
    if (workSerial == 0) return;
    auto localDevice = device.Load();
    if (localDevice == nullptr) return;
    if (localDevice->CanWaitUnlocked()) {
        try {
            localDevice->WaitRecorded(workSerial);
        } catch (...) {
            GuestMemory::TagGpuLockSite(GuestMemory::GpuLockSite::Wait);
            std::lock_guard gpuLock(GuestMemory::GpuMutex());
            localDevice.reset();
            throw;
        }
        GuestMemory::TagGpuLockSite(GuestMemory::GpuLockSite::Wait);
        std::lock_guard gpuLock(GuestMemory::GpuMutex());
        localDevice->ReapRecorded(workSerial);
        localDevice.reset();
        return;
    }
    GuestMemory::TagGpuLockSite(GuestMemory::GpuLockSite::Wait);
    std::lock_guard gpuLock(GuestMemory::GpuMutex());
    localDevice->WaitIdle();
    localDevice.reset();
}`,
      `    const auto recording = earlier->recording;
    std::vector<FlipRecording> previous;
    for (auto prior = earlier->previous; prior != nullptr; prior = prior->previous) {
        previous.push_back(prior->recording);
    }
    lock.unlock();
    for (auto prior = previous.rbegin(); prior != previous.rend(); ++prior) waitFlipWork(*prior);
    waitFlipWork(recording);
}

void Driver::waitFlipWork(const FlipRecording& recording) {
    if (recording.serial == 0) return;
    std::unique_lock gpuLock(GuestMemory::GpuMutex(), std::defer_lock);
    auto localDevice = recording.device.lock();
    if (localDevice != nullptr && localDevice->CanWaitUnlocked()) {
        try {
            localDevice->WaitRecorded(recording.serial);
        } catch (...) {
            GuestMemory::TagGpuLockSite(GuestMemory::GpuLockSite::Wait);
            gpuLock.lock();
            throw;
        }
        GuestMemory::TagGpuLockSite(GuestMemory::GpuLockSite::Wait);
        gpuLock.lock();
        localDevice->ReapRecorded(recording.serial);
        return;
    }
    GuestMemory::TagGpuLockSite(GuestMemory::GpuLockSite::Wait);
    gpuLock.lock();
    // An expired device drains its work under the GPU mutex during destruction.
    if (localDevice != nullptr) localDevice->WaitIdle();
}`);
    return replace(source,
      `void Driver::finishFlipWork(const std::shared_ptr<FlipWork>& work, std::uint64_t workSerial) {
    std::lock_guard lock(mutex);
    if (work != nullptr) {
        work->serial = std::max(work->serial, workSerial);`,
      `void Driver::finishFlipWork(const std::shared_ptr<FlipWork>& work, FlipRecording recording) {
    std::lock_guard lock(mutex);
    if (work != nullptr) {
        work->recording = std::move(recording);`);
  });
}
