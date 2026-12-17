import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import {crossFile,nativeFile,configureVersion,sourceVersion,TARGETS} from '../producers/dxmt/build.mjs';
import {buildRecord} from '../lib/projects.mjs';
import {applyWindowOverlay} from '../producers/dxmt/window-overlay.mjs';
import {applyCompatibilityOverlay} from '../producers/dxmt/compatibility-overlay.mjs';
import {applyStreamlineCapture} from '../producers/dxmt/streamline-capture.mjs';
import {applyNvidiaIdentityOverlay,nvidiaDriverIdentity} from '../producers/dxmt/nvidia-identity-overlay.mjs';
const dxmtSource=path.resolve(import.meta.dirname,'../producers/dxmt/source');
const temporary=t=>{const root=fs.mkdtempSync(path.join(os.tmpdir(),'dxmt-producer-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));return root;};

test('the DXMT cross file preserves the upstream ARM64X compile and link contract',t=>{
 const root=temporary(t),bin=path.join(root,'bin');fs.mkdirSync(bin);
 const files=['clang','clang++','ar','strip','windres'].map(name=>path.join(bin,'arm64ec-w64-mingw32-'+name));
 for(const file of files)fs.writeFileSync(file,'');
 const text=crossFile({compiler:root});
 for(const key of ['c_args','cpp_args','c_link_args','cpp_link_args'])assert.ok(text.includes(key+" = ['-marm64x']"));
 assert.match(text,/cpu_family = 'aarch64'/);assert.match(text,/needs_exe_wrapper = true/);
 fs.unlinkSync(files[1]);assert.throws(()=>crossFile({compiler:root}),/lacks arm64ec-w64-mingw32-clang\+\+/);
});

test('the DXMT x64 cross file targets x86_64 Windows without ARM64X arguments',t=>{
 const root=temporary(t),bin=path.join(root,'bin');fs.mkdirSync(bin);
 for(const name of ['clang','clang++','ar','strip','windres'])fs.writeFileSync(path.join(bin,'x86_64-w64-mingw32-'+name),'');
 const text=crossFile({compiler:root,arch:'x64'});
 for(const key of ['c_args','cpp_args','c_link_args','cpp_link_args'])assert.ok(text.includes(key+' = []'));
 assert.match(text,/cpu_family = 'x86_64'/);assert.match(text,/x86_64-w64-mingw32-clang\+\+/);
 assert.ok(nativeFile({clang:'/c',clangxx:'/cxx',args:[],arch:'x64'}).includes("cpp_link_args = ['-arch', 'x86_64']"));
 assert.deepEqual(Object.keys(TARGETS),['arm64','x64']);
 assert.throws(()=>crossFile({compiler:root,arch:'riscv64'}),/arm64 and x64/);
});

test('DXMT machine files hold only single-quoted Meson strings',t=>{
 const root=temporary(t),bin=path.join(root,'bin');fs.mkdirSync(bin);
 for(const name of ['clang','clang++','ar','strip','windres'])fs.writeFileSync(path.join(bin,'arm64ec-w64-mingw32-'+name),'');
 const native=nativeFile({clang:"/X/it's/clang",clangxx:'/X/clang++',args:['-arch','arm64','-ffile-prefix-map=/w=source/dxmt']});
 for(const text of [crossFile({compiler:root}),native])assert.doesNotMatch(text,/"/);
 assert.ok(native.includes("c = '/X/it\\'s/clang'"));
 assert.ok(native.includes("c_args = ['-arch', 'arm64', '-ffile-prefix-map=/w=source/dxmt']"));
 assert.ok(native.includes("cpp_link_args = ['-arch', 'arm64']"));
});


test('DXMT Meson uses the same pinned Ninja as LLVM with no host Ninja on PATH',async t=>{
 const work=temporary(t),compiler=path.join(work,'llvm-mingw'),bin=path.join(work,'build-tools','tools','bin');
 const source=fs.readFileSync(new URL('../producers/dxmt/build.mjs',import.meta.url),'utf8');
 const start=source.indexOf('export async function compile('),end=source.indexOf('export async function inspectBuiltPayload(',start);
 assert.ok(start>=0&&end>start);
 const calls=[],hostPath='/usr/bin:/bin';
 const compile=vm.runInNewContext(source.slice(start,end).replace(/^export /,'')+'\ncompile',{
  path,fs:{realpathSync:fs.realpathSync,statSync:()=>({isFile:()=>true}),writeFileSync:()=>{}},
  inputs:{minimumMacOS:'15.0'},process:{env:{PATH:hostPath,NINJA:'/host/unpinned/ninja'}},
  findBuildTool:name=>'/usr/bin/'+name,read:(_command,args)=>'/sdk/'+args.at(-1),
  reproducibleEnvironment:env=>env,target:arch=>TARGETS[arch],crossFile:()=>'',nativeFile:()=>'',write:()=>{},
  run:(command,args,{env})=>calls.push({command,action:args[0],args:Array.from(args),env})
 });
 await compile({work,prepared:{arch:'arm64',compiler,tools:{bin},source:path.join(work,'source'),sdk:path.join(work,'wine-sdk'),llvmSource:path.join(work,'llvm-source')}});
 const ninja=path.join(bin,'ninja');
 assert.ok(calls[0].args.includes('-DCMAKE_MAKE_PROGRAM='+ninja));
 const meson=calls.filter(call=>call.command===path.join(bin,'meson'));
 assert.deepEqual(meson.map(call=>call.action),['setup','compile','install']);
 for(const call of meson){
  assert.equal(call.env.NINJA,ninja);
  assert.equal(call.env.PATH,path.join(compiler,'bin')+path.delimiter+hostPath);
 }
});

test('DXMT version metadata comes from the declared source revision',t=>{
 const root=temporary(t),file=path.join(root,'meson.build'),revision='f9bff574266e135291e00099de2268738b1f72ce';
 fs.mkdirSync(path.join(root,'include'));fs.writeFileSync(path.join(root,'version.h.in'),'#pragma once\n\n#define DXMT_VERSION "@VCS_TAG@"\n');
 fs.writeFileSync(file,"dxmt_version = vcs_tag(\n input: 'version.h.in',\n output: 'version.h'\n)\nstatic_library('dxmt', dxmt_version)\n");
 configureVersion(root,revision);
 // The header sits in the searched include folder; Meson generates no second one.
 assert.equal(fs.readFileSync(path.join(root,'include/version.h'),'utf8'),'#pragma once\n\n#define DXMT_VERSION "v0.81-2-gf9bff57"\n');
 assert.throws(()=>sourceVersion('7c8dee1c2d73415301ceb7d1fa810861cef4cd67'),/differs from its declared description/);
 assert.equal(fs.readFileSync(file,'utf8'),"dxmt_version = []\nstatic_library('dxmt', dxmt_version)\n");
 assert.throws(()=>configureVersion(root,revision),/source anchor changed/);
});

test('one DXMT build compiles both packages, each from its own Wine SDK',()=>{
 const registry=JSON.parse(fs.readFileSync(new URL('../projects/downloadable.json',import.meta.url))),row=registry.find(row=>row.id==='dxmt');
 const record=buildRecord(row,'0.81-MCLv2');
 assert.deepEqual(record?.architectures,['arm64','x64']);
 assert.equal(row.upstreams.find(upstream=>upstream.id==='dxmt').pin.gitlink,'producers/dxmt/source');
 const inputs=JSON.parse(fs.readFileSync(new URL('../producers/dxmt/inputs.json',import.meta.url)));
 for(const name of ['llvm','llvmCmake','wineSdk','wineSdkX64']){
  assert.match(inputs[name].sha256,/^[a-f0-9]{64}$/);assert.ok(inputs[name].bytes>0);
  assert.ok(record.archives.some(item=>item.pointer==='/'+name));
 }
 assert.equal(record.archives.find(item=>item.pointer==='/wineSdk').arch,'arm64');
 assert.equal(record.archives.find(item=>item.pointer==='/wineSdkX64').arch,'x64');
 for(const [index,notice] of inputs.wineSdkX64.notices.entries()){
  assert.match(notice.url,/^https:\/\/raw\.githubusercontent\.com\/3Shain\/wine\/[a-f0-9]{40}\//);
  assert.ok(record.archives.some(item=>item.pointer==='/wineSdkX64/notices/'+index&&item.arch==='x64'));
 }
 for(const name of ['wineSdk','wineSdkX64'])assert.match(inputs[name].usage,/no Wine runtime is packaged/);
 assert.ok(!fs.existsSync(new URL('../producers/dxmt/x64-template.json',import.meta.url)));
});

test('the Wine window adapter retains both original call tables and appends one matching operation',t=>{
 const source=dxmtSource;
 if(!fs.existsSync(path.join(source,'src/winemetal/unix/winemetal_unix.c')))return t.skip('Optional DXMT source is not initialized.');
 const root=temporary(t),files=['src/winemetal/winemetal.h','src/winemetal/winemetal_thunks.h','src/winemetal/winemetal_thunks.c','src/winemetal/unix/winemetal_unix.c','src/d3d11/d3d11_swapchain.cpp','src/d3d12/d3d12_swapchain.cpp'];
 for(const file of files){const target=path.join(root,file);fs.mkdirSync(path.dirname(target),{recursive:true});fs.copyFileSync(path.join(source,file),target);}
 const unix=path.join(root,'src/winemetal/unix/winemetal_unix.c'),before=fs.readFileSync(unix,'utf8');
 const tables=text=>[...text.matchAll(/const void \*__wine_unix_call(?:_wow64)?_funcs\[\] = \{([\s\S]+?)\};/g)].map(match=>match[1].split(',').map(s=>s.trim()).filter(Boolean));
 assert.ok(!before.includes('objc_getClass("WineWindow")'));
 const abi=applyWindowOverlay(root),after=fs.readFileSync(unix,'utf8'),original=tables(before),adapted=tables(after);
 assert.equal(adapted.length,2);assert.equal(abi.tableCount,abi.originalTableCount+1);
 for(let i=0;i<2;i++)assert.deepEqual(adapted[i],[...original[i],'&_UpdateMetalViewPlacement']);
 assert.ok(after.includes('objc_getClass("WineWindow")'));assert.ok(after.includes('pfn_release_win_data(win_data)'));
 assert.ok(after.includes('dispatch_async(dispatch_get_main_queue()'));assert.ok(!after.includes('dispatch_sync(dispatch_get_main_queue(), ^{ DXMTPlace'));
 for(const api of ['d3d11','d3d12'])assert.ok(fs.readFileSync(path.join(root,'src',api,api+'_swapchain.cpp'),'utf8').includes('UpdateMetalViewPlacement((intptr_t)hWnd, native_view_.handle)'));
  assert.throws(()=>applyWindowOverlay(root),/source anchor changed/);
});

test('the compatibility corrections apply once to the pinned DXMT source',t=>{
 if(!fs.existsSync(path.join(dxmtSource,'src/d3d12/d3d12_command_list.cpp')))return t.skip('Optional DXMT source is not initialized.');
 const root=temporary(t),files=['src/dxmt/dxmt_presenter.cpp','src/d3d12/d3d12_device.hpp','src/d3d12/d3d12_device.cpp','src/d3d12/d3d12_command_list.cpp',
  'src/d3d12/d3d12_command_queue.cpp','src/d3d12/d3d12_pipeline_graphics.cpp','src/d3d12/d3d12_pipeline_compute.cpp',
  'src/dxmt/dxmt_command_queue.cpp','src/dxmt/dxmt_command_queue.hpp'];
 for(const file of files){const target=path.join(root,file);fs.mkdirSync(path.dirname(target),{recursive:true});fs.copyFileSync(path.join(dxmtSource,file),target);}
 applyCompatibilityOverlay(root);
 const read=file=>fs.readFileSync(path.join(root,file),'utf8');
 // The back buffer keeps its own format; only the layer takes BGR10A2.
 assert.match(read('src/dxmt/dxmt_presenter.cpp'),/source_format_ = format;/);
 assert.match(read('src/dxmt/dxmt_presenter.cpp'),/layer_format == WMTPixelFormatRGB10A2Unorm \? WMTPixelFormatBGR10A2Unorm : layer_format/);
 assert.match(read('src/d3d12/d3d12_device.hpp'),/public ID3D12GraphicsCommandList4 \{/);
 const list=read('src/d3d12/d3d12_command_list.cpp');
 for(const method of ['SetProtectedResourceSession','BeginRenderPass','EndRenderPass','InitializeMetaCommand','ExecuteMetaCommand',
  'BuildRaytracingAccelerationStructure','EmitRaytracingAccelerationStructurePostbuildInfo','CopyRaytracingAccelerationStructure','SetPipelineState1','DispatchRays'])
  assert.equal(list.split('\n  '+method+'(').length,2,method);
 assert.match(list,/__uuidof\(ID3D12GraphicsCommandList4\)\) \{/);
 assert.ok(list.indexOf('AllocateTempBuffer(bytes_per_image * depth, 256)')<list.indexOf('EncodeBlitCommand<wmtcmd_blit_copy_from_texture_to_texture>'));
 const device=read('src/d3d12/d3d12_device.cpp');
 assert.match(device,/case D3D12_FEATURE_D3D12_OPTIONS5:[\s\S]+?RenderPassesTier = D3D12_RENDER_PASS_TIER_0;[\s\S]+?RaytracingTier = D3D12_RAYTRACING_TIER_NOT_SUPPORTED;/);
 assert.match(device,/CreatePipelineLibrary\([^)]*\) \{\n    if \(lib\)\n      \*lib = nullptr;\n    return DXGI_ERROR_UNSUPPORTED;/);
 for(const file of ['src/d3d12/d3d12_pipeline_graphics.cpp','src/d3d12/d3d12_pipeline_compute.cpp'])
  assert.doesNotMatch(read(file).match(/GetCachedBlob[\s\S]+?\n  \}/)[0],/IMPLEMENT_ME/);
 const queue=read('src/d3d12/d3d12_command_queue.cpp');
 assert.match(queue,/\*pFrequency = 1000000000ull;/);assert.match(queue,/QueryPerformanceCounter\(&counter\);/);
 // Queue shutdown keeps waking both threads until each has left its loop, then joins them.
 const shutdown=read('src/dxmt/dxmt_command_queue.cpp');
 assert.match(shutdown,/while \(!encode_exited\.load\(\) \|\| !finish_exited\.load\(\)\) \{\n    ready_for_encode\.notify_all\(\);[\s\S]+?\n  \}\n  encodeThread\.join\(\);/);
 assert.equal(shutdown.split('encode_exited.store(true);').length,2);assert.equal(shutdown.split('finish_exited.store(true);').length,2);
 assert.match(read('src/dxmt/dxmt_command_queue.hpp'),/std::atomic_bool finish_exited = false;/);
 assert.throws(()=>applyCompatibilityOverlay(root),/compatibility source anchor changed/);
});

test('the Streamline capture compiles for x64 code only and joins the NGX library',t=>{
 if(!fs.existsSync(path.join(dxmtSource,'src/nvngx/meson.build')))return t.skip('Optional DXMT source is not initialized.');
 const root=temporary(t),owned=path.join(root,'owned'),shared=path.join(root,'shared'),minhook=path.join(root,'minhook-src'),streamline=path.join(root,'sl');
 fs.mkdirSync(path.join(root,'src/nvngx'),{recursive:true});fs.mkdirSync(path.join(root,'include'));
 fs.copyFileSync(path.join(dxmtSource,'src/nvngx/meson.build'),path.join(root,'src/nvngx/meson.build'));
 for(const folder of [owned,shared,path.join(minhook,'src/hde'),path.join(minhook,'include'),path.join(streamline,'include')])fs.mkdirSync(folder,{recursive:true});
 for(const file of ['streamline-capture.hpp','streamline-camera.hpp','streamline-resources.hpp','streamline-snapshots.hpp','streamline-snapshot-budget.hpp','streamline-capture.cpp'])fs.writeFileSync(path.join(owned,file),'// '+file+'\n');
 fs.writeFileSync(path.join(shared,'image-budget.hpp'),'');fs.writeFileSync(path.join(minhook,'include/MinHook.h'),'');fs.writeFileSync(path.join(streamline,'include/sl.h'),'');
 applyStreamlineCapture(root,{streamline,minhook,owned,shared});
 const build=fs.readFileSync(path.join(root,'src/nvngx/meson.build'),'utf8');
 for(const unit of ['streamline-capture.cpp','minhook-buffer.c','minhook-hook.c','minhook-trampoline.c','minhook-hde64.c'])assert.ok(build.includes("  '"+unit+"',\n"));
 assert.match(build,/include_directories\('\.\.\/\.\.\/minhook\/include', '\.\.\/\.\.\/streamline\/include'\)/);
 const capture=fs.readFileSync(path.join(root,'src/nvngx/streamline-capture.cpp'),'utf8');
 assert.match(capture,/^#if defined\(__x86_64__\)\n#include "streamline-capture-x64\.inc"\n#else\n[\s\S]*void ml_streamline::Hook\(\) \{\}\n#endif\n$/);
 assert.match(fs.readFileSync(path.join(root,'src/nvngx/minhook-hde64.c'),'utf8'),/^#if defined\(__x86_64__\)\n#include "\.\.\/\.\.\/minhook\/src\/hde\/hde64\.c"\n#endif\n$/);
 assert.ok(fs.existsSync(path.join(root,'streamline/include/sl.h'))&&fs.existsSync(path.join(root,'include/image-budget.hpp')));
 assert.throws(()=>applyStreamlineCapture(root,{streamline,minhook,owned,shared}),/NGX build source anchor changed/);
});

test('NVEXT reports one NVIDIA release driver through NvAPI, DXGI and the display driver keys',t=>{
 if(!fs.existsSync(path.join(dxmtSource,'src/nvapi/nvapi.cpp')))return t.skip('Optional DXMT source is not initialized.');
 const root=temporary(t);
 for(const file of ['src/dxgi/dxgi_interfaces.h','src/dxgi/dxgi.cpp','src/dxgi/dxgi_factory.cpp','src/dxgi/dxgi_adapter.cpp','src/nvapi/nvapi.cpp']){
  const target=path.join(root,file);fs.mkdirSync(path.dirname(target),{recursive:true});fs.copyFileSync(path.join(dxmtSource,file),target);}
 fs.mkdirSync(path.join(root,'include'));
 const identity=applyNvidiaIdentityOverlay(root),read=file=>fs.readFileSync(path.join(root,file),'utf8');
 assert.equal(nvidiaDriverIdentity({release:'560.94',branch:'r560_00'}).windows,'32.0.15.6094');
 // Unreal Engine's NVIDIA conversion of the registry version: the last six characters without the dot, then NNN.NN.
 const unified=version=>{const digits=version.slice(-6).replace('.','');return digits.slice(0,3)+'.'+digits.slice(3);};
 assert.equal(unified(identity.windows),identity.release);assert.equal(identity.nvapi,Number(identity.release.replace('.','')));
 const header=read('include/dxmt_nvidia_identity.h'),[a,b,c,d]=identity.parts;
 assert.match(header,new RegExp('nvapi_driver_version = '+identity.nvapi+';'));
 assert.ok(header.includes('driver_version[] = L"'+identity.windows+'";'));
 assert.ok(header.includes(`umd_version = (${a}ull << 48) | (${b}ull << 32) | (${c}ull << 16) | ${d}ull;`));
 const nvapi=read('src/nvapi/nvapi.cpp');
 assert.doesNotMatch(nvapi,/99999|r\{\}_000/);assert.equal(nvapi.split('nvidia_identity::nvapi_driver_version').length,3);
 assert.match(read('src/dxgi/dxgi_adapter.cpp'),/QuadPart = g_extension_enabled == VendorExtension::Nvidia \? nvidia_identity::umd_version : ~0ull;/);
 assert.match(read('src/dxgi/dxgi_factory.cpp'),/try \{\n#ifdef _WIN32\n    if \(g_extension_enabled == VendorExtension::Nvidia\)\n      HoldNvidiaDriverIdentity\(\);/);
 const dxgi=read('src/dxgi/dxgi.cpp');
 assert.match(dxgi,/RegDeleteValueW\(key3, name2\);\n    RecordNvidiaDriverIdentity\(false\);/);
 assert.ok(dxgi.includes('L"SYSTEM\\\\CurrentControlSet\\\\Control\\\\Class\\\\{4d36e968-e325-11ce-bfc1-08002be10318}"'));
 assert.ok(dxgi.indexOf('GetDesktopWindow();')<dxgi.indexOf('EnumDisplayDevicesW(nullptr, i, &device, 0)'));
 // The values last only for the NVEXT session: Wine's own version is kept beside them and put back by the last
 // NVEXT process to end, or by DXGI starting with NVEXT off.
 assert.match(dxgi,/if \(reason == DLL_PROCESS_DETACH\)\n    ReleaseNvidiaDriverIdentity\(\);\n  if \(reason != DLL_PROCESS_ATTACH\)/);
 assert.match(dxgi,/wcscmp\(value, nvidia_identity::driver_version\)\)\n        WriteDriverString\(key, kWineDriverVersion, value\);/);
 assert.match(dxgi,/!wcscmp\(value, nvidia_identity::driver_version\)\)\n          WriteDriverString\(key, L"DriverVersion", wine\);\n        RegDeleteValueW\(key, kWineDriverVersion\);/);
 assert.match(dxgi,/if \(!others\)\n    RecordNvidiaDriverIdentity\(false\);/);
 assert.throws(()=>applyNvidiaIdentityOverlay(root),/NVIDIA identity source anchor changed/);
});
