// SPDX-License-Identifier: GPL-2.0-only
// The arm64 library overlay moves libc's standard stream objects (_Stdin/_Stdout/_Stderr and the __stdinp, __stdoutp
// and __stderrp pointers) into StandardStreamObjects.cpp and removes their previous definitions from RuntimeSupport.cpp
// and StandardStreams.cpp in applyArm64LibrariesOverlay (producers/anyps5/overlays/arm64-libs/apply.mjs), so each
// object refers to the one set of stream objects, which guest data imports also bind to.
import fs from 'node:fs';
import path from 'node:path';

// StandardStreams.cpp uses the three pointers after their definitions are removed (putchar uses __stdoutp), so they
// are declared before that use.
export function applyStandardStreamDeclarations(root) {
    const file = path.join(root, 'core/libs/prx/libc/src/StandardStreams.cpp');
    const source = fs.readFileSync(file, 'utf8');
    const before = 'extern "C" {\n\nint __isthreaded_nid_postfix = 1;\n';
    if (source.indexOf(before) < 0 || source.indexOf(before) !== source.lastIndexOf(before) || /FileStream\* __stdoutp_nid_postfix\b/.test(source)) {
        throw Error('Standard stream boundary changed: core/libs/prx/libc/src/StandardStreams.cpp');
    }
    fs.writeFileSync(file, source.replace(before, before +
        'extern FileStream* __stdinp_nid_postfix;\nextern FileStream* __stdoutp_nid_postfix;\nextern FileStream* __stderrp_nid_postfix;\n'));
}
