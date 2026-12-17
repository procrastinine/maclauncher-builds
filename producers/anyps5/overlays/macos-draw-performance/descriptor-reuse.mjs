import fs from 'node:fs/promises';
import path from 'node:path';

function replace(source, before, after) {
  if (source.indexOf(before) < 0 || source.indexOf(before) !== source.lastIndexOf(before))
    throw Error('AnyPS5 draw descriptor source changed: ' + before.slice(0, 80));
  return source.replace(before, after);
}

export async function applyDescriptorReuseOverlay(root) {
  const base = path.join(root, 'core/libs/prx/libSceAgcDriver/Graphics');
  const header = path.join(base, 'include/ShaderResources.hpp');
  let declarations = await fs.readFile(header, 'utf8');
  declarations = replace(declarations, '    mutable std::vector<VkDescriptorPoolSize> drawPoolSizes;',
    '    mutable std::vector<VkDescriptorPoolSize> drawPoolSizes;\n#ifdef __APPLE__\n    mutable std::weak_ptr<DrawBindings> lastDrawBindings;\n    mutable VkDescriptorBufferInfo lastDrawFault{};\n#endif');
  await fs.writeFile(header, declarations);
  const file = path.join(base, 'src/ShaderResources.cpp');
  const original = await fs.readFile(file, 'utf8');
  const begin = original.indexOf('std::shared_ptr<ShaderResources::DrawBindings> ShaderResources::PrepareDrawBindings(');
  const end = original.indexOf('\nnamespace {\nstd::atomic<std::uint64_t> drawSetWrites{0};', begin);
  if (begin < 0 || end < 0) throw Error('AnyPS5 draw bindings source changed');
  let source = original.slice(begin, end);
  // Each snapshot names its allocation, so equal snapshot lists select the same allocations.
  // Draw sets written for a separate fault record, or after a rebind, are never reused; a
  // fault-slot change since the last write also forces a new write.
  source = replace(source, '    if (result == nullptr && !rebound && faultRecord == nullptr) return {};', `    if (result == nullptr && !rebound && faultRecord == nullptr) return {};
#ifdef __APPLE__
    static const bool reuseSets = std::getenv("APS5_NO_DRAW_SET_REUSE") == nullptr;
    const bool reusable = reuseSets && result != nullptr && !rebound && faultRecord == nullptr;
    const auto fault = faultDescriptors.empty() ? VkDescriptorBufferInfo{} : descriptorBuffers[faultDescriptors.front().buffer];
    if (reusable) {
        if (auto last = lastDrawBindings.lock(); last != nullptr && lastDrawFault.buffer == fault.buffer && lastDrawFault.offset == fault.offset && lastDrawFault.range == fault.range && std::equal(last->snapshots.begin(), last->snapshots.end(), result->snapshots.begin(), result->snapshots.end(), [](const auto& left, const auto& right) {
            return left.allocation == right.allocation && left.address == right.address && left.buffer == right.buffer && left.offset == right.offset && left.bytes == right.bytes && left.handle == right.handle;
        })) {
            recorder.Keep(last);
            for (const auto& snapshot : last->snapshots) {
                if (snapshot.buffer != nullptr) recorder.KeepBytes(snapshot.buffer.get(), snapshot.buffer->Bytes().size());
            }
            return last;
        }
    }
#endif`);
  source = replace(source, '    return result;\n}', `#ifdef __APPLE__
    if (reusable) {
        lastDrawBindings = result;
        lastDrawFault = fault;
    }
#endif
    return result;
}`);
  await fs.writeFile(file, original.slice(0, begin) + source + original.slice(end));
}

/*
 * Portions adapted from AnyPS5-ARM (GPL-2.0-only).
 * unchanged draw-descriptor reuse:
 * https://github.com/AnyTogether/AnyPS5-ARM/commit/3023832ab76e41aa2596647e18c2fb3cec07660e
 */
