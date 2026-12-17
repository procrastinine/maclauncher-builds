// SPDX-License-Identifier: GPL-2.0-only
import {edit} from '../macos-aborts/apply.mjs';
export function applyLibraryCompatibilityOverlay(root) {
  // Upstream gives guest loads with a protection maxprot RWX; padding segments without one get the same maximum,
  // so a guest can change the protection of any page of its own image.
  edit(root, `core/relinker/elfpatcher/src/macos/MacOsImage.cpp`, [
    [`        const bool guestLoad = segment.Name.starts_with("__ELF") && segment.Protection != 0;
        Io::AppendU32(commands, guestLoad ? VmProtRead | VmProtWrite | VmProtExecute : segment.Protection);
        Io::AppendU32(commands, segment.Protection);`, `#ifdef __APPLE__
        const bool guestLoad = segment.Name.starts_with("__ELF");
#else
        const bool guestLoad = segment.Name.starts_with("__ELF") && segment.Protection != 0;
#endif
        Io::AppendU32(commands, guestLoad ? VmProtRead | VmProtWrite | VmProtExecute : segment.Protection);
        Io::AppendU32(commands, segment.Protection);`]
  ]);
  edit(root, `core/libs/prx/libc/src/GuestAllocations.cpp`, [
    [`                if (segment.vmsize != 0 && segment.initprot != VM_PROT_NONE)`, `                if (segment.vmsize != 0 && (segment.initprot != VM_PROT_NONE || std::strncmp(segment.segname, "__ELF", 5) == 0))`]
  ]);
  return ["core/relinker/elfpatcher/src/macos/MacOsImage.cpp","core/libs/prx/libc/src/GuestAllocations.cpp"];
}

/*
 * Portions adapted from AnyPS5-ARM (GPL-2.0-only).
 * __ELF maxprot and padding registration:
 * https://github.com/AnyTogether/AnyPS5-ARM/commit/8bc1dd19dcec1fe67d7e14184e2def07015905fc
 */
