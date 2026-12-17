import fs from 'node:fs/promises';
import path from 'node:path';

async function adapt(root, relative, transform) {
  const location = path.join(root, 'core/libs/prx/libkernel', relative);
  const original = await fs.readFile(location, 'utf8');
  const replacement = transform(original);
  if (replacement === original) throw new Error(`No Darwin adaptation applied to ${relative}`);
  await fs.writeFile(location, replacement);
}

function replace(source, before, after) {
  if (!source.includes(before)) throw new Error(`Cannot locate Darwin adaptation boundary: ${before.slice(0, 80)}`);
  return source.replace(before, after);
}

export async function applyKernelOverlay(root) {
  await adapt(root, 'DirectMemory/DirectMemory.cpp', source => {
    // A fixed mapping inside the guest arena is placed there; one outside the arena is mapped where it asks.
    // The AMM range keeps its mapper-access requirement.
    source = replace(source, '        if (ArenaAvailable() && !GuestArena::GuestArenaFixedTarget_nid_no_patch(addr, len))\n            throw std::invalid_argument("fixed mapping is outside the guest address space arena");\n        if (ArenaAvailable()) {', '#ifndef __APPLE__\n        if (ArenaAvailable() && !GuestArena::GuestArenaFixedTarget_nid_no_patch(addr, len))\n            throw std::invalid_argument("fixed mapping is outside the guest address space arena");\n#else\n        GuestArena::GuestArenaRequireMapperAccess_nid_no_patch(addr, len);\n#endif\n        if (ArenaAvailable() && GuestArena::GuestArenaContains_nid_postfix(addr, len)) {');
    source = replace(source, 'void Unmap(void* addr, size_t len) {', 'void Unmap(void* addr, size_t len) {\n#ifdef __APPLE__\n    GuestWriteWatch::GuestWriteWatchUnregister_nid_postfix(addr, len);\n#endif');
    source = replace(source, '    ArenaForget(addr, len);\n    GuestWriteWatch::GuestWriteWatchUnregister_nid_postfix(addr, len);', '    ArenaForget(addr, len);\n#ifndef __APPLE__\n    GuestWriteWatch::GuestWriteWatchUnregister_nid_postfix(addr, len);\n#endif');
    return source;
  });
}

/*
 * Portions adapted from AnyPS5-ARM (GPL-2.0-only).
 * Apple guest-arena placement:
 * https://github.com/AnyTogether/AnyPS5-ARM/commit/90352825c5e49a8d84eeace9a2dd670da5ea81ab
 */
