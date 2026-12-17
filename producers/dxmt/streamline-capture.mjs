import fs from 'node:fs';
import path from 'node:path';

// DXMT's NGX captures the camera and tags a game gives its own Streamline interposer. The
// capture hooks that x64 interposer with MinHook, so it is compiled for x64 and ARM64EC code;
// the native arm64 half of an ARM64X library loads no x64 interposer and installs no hooks.
const headers = ['streamline-capture.hpp', 'streamline-camera.hpp', 'streamline-resources.hpp',
  'streamline-snapshots.hpp', 'streamline-snapshot-budget.hpp'];
const minhookSources = ['buffer.c', 'hook.c', 'trampoline.c', 'hde/hde64.c'];

export function applyStreamlineCapture(root, {streamline, minhook, owned, shared}) {
  for (const folder of ['src', 'include'])
    fs.cpSync(path.join(minhook, folder), path.join(root, 'minhook', folder), {recursive: true});
  fs.cpSync(path.join(streamline, 'include'), path.join(root, 'streamline', 'include'), {recursive: true});
  for (const file of headers) fs.copyFileSync(path.join(owned, file), path.join(root, 'include', file));
  fs.copyFileSync(path.join(shared, 'image-budget.hpp'), path.join(root, 'include', 'image-budget.hpp'));
  const nvngx = path.join(root, 'src/nvngx');
  fs.copyFileSync(path.join(owned, 'streamline-capture.cpp'), path.join(nvngx, 'streamline-capture-x64.inc'));
  fs.writeFileSync(path.join(nvngx, 'streamline-capture.cpp'), `#if defined(__x86_64__)
#include "streamline-capture-x64.inc"
#else
#include "streamline-capture.hpp"
void ml_streamline::Hook() {}
#endif
`);
  const units = minhookSources.map(file => {
    const name = 'minhook-' + path.basename(file, '.c') + '.c';
    fs.writeFileSync(path.join(nvngx, name), `#if defined(__x86_64__)\n#include "../../minhook/src/${file}"\n#endif\n`);
    return name;
  });
  const build = path.join(nvngx, 'meson.build'), before = fs.readFileSync(build, 'utf8');
  const sources = "nvngx_src = [\n  'nvngx.cpp',\n]", includes = 'include_directories : [ dxmt_include_path ],';
  if (before.split(sources).length !== 2 || before.split(includes).length !== 2)
    throw Error('DXMT NGX build source anchor changed.');
  fs.writeFileSync(build, before
    .replace(sources, "nvngx_src = [\n  'nvngx.cpp',\n  'streamline-capture.cpp',\n" + units.map(name => `  '${name}',\n`).join('') + ']')
    .replace(includes, "include_directories : [ dxmt_include_path, include_directories('../../minhook/include', '../../streamline/include') ],"));
}
