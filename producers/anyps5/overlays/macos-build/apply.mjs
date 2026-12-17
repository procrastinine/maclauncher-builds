import fs from 'node:fs';
import path from 'node:path';
function replaceOnce(text,before,after,file){
 if(text.indexOf(before)<0||text.indexOf(before)!==text.lastIndexOf(before))throw Error('AnyPS5 macOS build overlay does not match '+file);
 return text.replace(before,after);
}
export function applyBuildOverlay(projectionRoot){
 const changes=[];
 const edit=(relative,adapt)=>{const file=path.join(projectionRoot,relative),before=fs.readFileSync(file,'utf8'),after=adapt(before,relative);if(before!==after){fs.writeFileSync(file,after);changes.push(relative);}};
 edit('3rdparty/libpsl/src/psl-make-dafsa',(text,file)=>replaceOnce(text,
  'bytes(psl_input_file, **codecs)',
  'bytes(os.path.basename(psl_input_file), **codecs)',file));
 // Upstream's Darwin page query intersects the Mach protection with the write-watch protection. Read-trapped
 // texture-label pages are host PROT_NONE while still logically readable, and trap changes do not invalidate
 // the page cache, so CheckRange and CopyMapped would report those pages as unmapped. This branch reports the
 // write-watch protection for watched pages.
 edit('core/libs/prx/libSceAgcDriver/Execution/src/GuestMemory.cpp',(text,file)=>{
  const branch=fs.readFileSync(new URL('./DarwinDescribePages.inc',import.meta.url),'utf8');
  return replaceOnce(text,'#else\n        const auto generation = GuestAllocations::GuestAllocationsGeneration_nid_postfix();',
   '#elif defined(__APPLE__)\n'+branch+'#else\n        const auto generation = GuestAllocations::GuestAllocationsGeneration_nid_postfix();',file);
 });
 edit('core/libs/prx/libkernel/System/src/Exception.cpp',(text,file)=>{
  text=replaceOnce(text,'#include <ucontext.h>','#ifdef __APPLE__\n#include <sys/ucontext.h>\n#include <mach/i386/thread_status.h>\n#else\n#include <ucontext.h>\n#endif',file);
  const start=text.indexOf('void FromHost(const mcontext_t& host, GuestMcontext& m) {'),end=text.indexOf('\n#else\nvoid FromHost(const mcontext_t& host, GuestMcontext& m)',start);
  if(start<0||end<0)throw Error('AnyPS5 signal context overlay does not match '+file);
  return text.slice(0,start)+fs.readFileSync(new URL('./DarwinSignalContext.inc',import.meta.url),'utf8')+text.slice(end);
 });
 edit('core/libs/prx/libSceAgcDriver/Execution/src/VulkanDevice.cpp',(text,file)=>replaceOnce(text,
  '#ifndef _WIN32\n    state->dmaBufImport = importsAllowed', '#if defined(__linux__)\n    state->dmaBufImport = importsAllowed',file));
 edit('core/libs/prx/libSceAudioIn/CMakeLists.txt',(text,file)=>replaceOnce(text,
  'target_link_options(libSceAudioIn PRIVATE LINKER:--exclude-libs,ALL)',
  'if(NOT APPLE)\n    target_link_options(libSceAudioIn PRIVATE LINKER:--exclude-libs,ALL)\nendif()',file));
 edit('core/Decoder/Jpeg/CMakeLists.txt',(text,file)=>replaceOnce(text,
  '                -DCMAKE_OSX_ARCHITECTURES=${CMAKE_OSX_ARCHITECTURES}',
  '                -DCMAKE_OSX_ARCHITECTURES=${CMAKE_OSX_ARCHITECTURES}\n                -DCMAKE_OSX_DEPLOYMENT_TARGET=${CMAKE_OSX_DEPLOYMENT_TARGET}\n                "-DCMAKE_C_FLAGS=${CMAKE_C_FLAGS}"\n                "-DCMAKE_CXX_FLAGS=${CMAKE_CXX_FLAGS}"',file));
 // Upstream passes the architectures; the curl backend also needs the deployment target, SDK and C flags.
 edit('core/libs/prx/libcurl/CMakeLists.txt',(text,file)=>replaceOnce(text,
  '    list(APPEND curlBackendOptions -DCMAKE_OSX_ARCHITECTURES:STRING=${curlBackendArchitectures})\nendif()\n',
  '    list(APPEND curlBackendOptions -DCMAKE_OSX_ARCHITECTURES:STRING=${curlBackendArchitectures})\n    list(APPEND curlBackendOptions\n        "-DCMAKE_OSX_DEPLOYMENT_TARGET:STRING=${CMAKE_OSX_DEPLOYMENT_TARGET}"\n        "-DCMAKE_OSX_SYSROOT:PATH=${CMAKE_OSX_SYSROOT}"\n        "-DCMAKE_C_FLAGS:STRING=${CMAKE_C_FLAGS}")\nendif()\n',file));
 edit('core/libs/prx/libSceLibreSsl/CMakeLists.txt',(text)=>text+'\nif(APPLE AND CMAKE_CXX_COMPILER_ID MATCHES "Clang")\n    target_compile_options(libSceLibreSsl PRIVATE -fconstexpr-steps=10000000)\nendif()\n');
 return changes;
}
