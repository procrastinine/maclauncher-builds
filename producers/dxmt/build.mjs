import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {execFileSync} from 'node:child_process';
import inputs from './inputs.json' with {type:'json'};
import {applyWindowOverlay} from './window-overlay.mjs';
import {applyCompatibilityOverlay} from './compatibility-overlay.mjs';
import {applyNvidiaIdentityOverlay} from './nvidia-identity-overlay.mjs';
import {applyStreamlineCapture} from './streamline-capture.mjs';
import {buildInput,llvmMingwInput} from '../../tools/build-input.mjs';
import {declaredSource,stageSource,findBuildTool,run} from '../../tools/build-source.mjs';
import {upstreamRevision} from '../../lib/projects.mjs';
import {appPath,appRequire} from '../../tools/app-source.mjs';
import {pythonBuildTools} from '../../tools/python-build-tools.mjs';
import {reproducibleEnvironment} from '../../lib/reproducible-build.mjs';
import {helperPackage} from '../../tools/helper-package.mjs';
import {addLicenses} from '../../lib/licenses.mjs';
import {applyStartupOverlay} from '../package-support/src/modules/crossover/temporal/dxmt/startup-overlay.mjs';
import {applyReferenceOwnershipOverlay} from '../package-support/src/modules/crossover/temporal/dxmt/reference-ownership-overlay.mjs';
import {applyRingCapacityOverlay} from '../package-support/src/modules/crossover/temporal/dxmt/ring-capacity-overlay.mjs';
import {applyCompilerShutdownOverlay} from '../package-support/src/modules/crossover/temporal/dxmt/compiler-shutdown-overlay.mjs';
const sha=file=>crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const write=(file,value)=>fs.writeFileSync(file,JSON.stringify(value,null,2)+'\n');
const read=(command,args,options={})=>execFileSync(command,args,{encoding:'utf8',...options}).trim();
// Meson machine files take single-quoted strings only.
const quote=value=>"'"+String(value).replaceAll('\\','\\\\').replaceAll("'","\\'")+"'";
const list=values=>'['+values.map(quote).join(', ')+']';
const owned=()=>appPath('src/modules/crossover/temporal/dxmt');
// DXMT's own version text is its Git description; the staged source has no Git metadata.
export function sourceVersion(revision){
 if(!revision.startsWith(inputs.source.revision))throw Error('DXMT source differs from its declared description.');
 return inputs.source.description+'-g'+revision.slice(0,7);
}
// Each package architecture names its Windows compiler, its native CPU, Wine's library folders and its Wine SDK.
export const TARGETS=Object.freeze({
 arm64:Object.freeze({prefix:'arm64ec-w64-mingw32-',cpuFamily:'aarch64',args:['-marm64x'],native:'arm64',wine:'aarch64',windowsArchitecture:'arm64ec',sdk:'wineSdk'}),
 x64:Object.freeze({prefix:'x86_64-w64-mingw32-',cpuFamily:'x86_64',args:[],native:'x86_64',wine:'x86_64',windowsArchitecture:'x86_64',sdk:'wineSdkX64'})
});
const target=arch=>{if(!Object.hasOwn(TARGETS,arch))throw Error('DXMT builds arm64 and x64 packages.');return TARGETS[arch];}
export function configureVersion(source,revision){
 const file=path.join(source,'meson.build'),before=fs.readFileSync(file,'utf8');
 const expression=/dxmt_version = vcs_tag\([\s\S]*?\n\)/;
 if((before.match(new RegExp(expression.source,'g'))||[]).length!==1)throw Error('DXMT version source anchor changed.');
 // The staged source has no Git metadata. Its version header joins the include folder its
 // sources already search, as the x64 DXMT build writes it, and Meson generates none.
 const template=fs.readFileSync(path.join(source,'version.h.in'),'utf8');
 if(!template.includes('@VCS_TAG@'))throw Error('DXMT version template changed.');
 fs.writeFileSync(path.join(source,'include/version.h'),template.replaceAll('@VCS_TAG@',sourceVersion(revision)));
 fs.writeFileSync(file,before.replace(expression,'dxmt_version = []'));
}
async function extract(input,destination,{members,strip=1}={}){
 const archive=await buildInput(input);
 fs.mkdirSync(destination,{recursive:true});
 run('/usr/bin/tar',['-xf',archive,'--no-same-owner','--strip-components',String(strip),'-C',destination,...(members||[])]);
 return archive;
}
export async function prepare({arch,work}){
 const machine=target(arch),sdkInput=inputs[machine.sdk];
 if(!path.isAbsolute(work||'')||fs.existsSync(path.join(work,'source')))throw Error('Use a new absolute DXMT work directory.');
 fs.mkdirSync(work,{recursive:true});
 const source=path.join(work,'source'),sourceRoot=declaredSource('dxmt','dxmt'),revision=upstreamRevision('dxmt','dxmt');
 const streamline=declaredSource('dxmt','streamline'),minhook=declaredSource('dxmt','minhook');
 const sourceFacts=await stageSource(sourceRoot,revision,source);
 for(const file of ['include/native/directx/d3d11.h','external/nvapi/nvapi.h'])if(!fs.existsSync(path.join(source,file)))throw Error('A declared DXMT source dependency is missing: '+file);
 const native=path.join(work,'llvm-source'),sdk=path.join(work,'wine-sdk'),compiler=path.join(work,'llvm-mingw');
 await extract(inputs.llvm,native);
 const cmake=path.join(work,'cmake');
 await extract(inputs.llvmCmake,cmake);
 // Only headers, Windows import libraries, the two native link inputs and the build tools are taken.
 const sdkArchive=await buildInput(sdkInput),root=sdkInput.root.replaceAll('.','\\.');
 const sdkMembers=read('/usr/bin/tar',['-tf',sdkArchive]).split('\n').filter(name=>
  new RegExp('^'+root+'include/').test(name)||
  new RegExp('^'+root+'lib/wine/'+machine.wine+'-windows/[^/]+\\.a$').test(name)||
  new RegExp('^'+root+'lib/wine/'+machine.wine+'-unix/(?:winemac|ntdll)\\.so$').test(name)||
  new RegExp('^'+root+'bin/(?:winebuild|winegcc)$').test(name)||
  new RegExp('^'+root+'(?:COPYING[^/]*|LICENSE[^/]*|AUTHORS)$').test(name));
 if(!sdkMembers.some(name=>name.endsWith('/bin/winebuild'))||!sdkMembers.some(name=>name.endsWith('/'+machine.wine+'-unix/winemac.so')))throw Error('The declared Wine SDK is incomplete.');
 await extract(sdkInput,sdk,{members:sdkMembers,strip:sdkInput.strip});
 // An SDK archive without the Wine licence texts takes them from the declared Wine source revision.
 for(const notice of sdkInput.notices||[])fs.copyFileSync(await buildInput(notice),path.join(sdk,notice.name));
 await extract(llvmMingwInput(),compiler);
 const tools=await pythonBuildTools(path.join(work,'build-tools'),'sdk27');
 const shared=appPath('src/modules/shared/reshade/temporal');
 for(const file of ['camera.h','frame.h','scene-aovs.h'])fs.copyFileSync(path.join(shared,file),path.join(source,'include',file));
 fs.copyFileSync(appPath('src/modules/shared/reshade/native/image-color.h'),path.join(source,'include/image-color.h'));
 for(const file of ['camera-transport.hpp','streamline-transport.hpp','streamline-native.h','streamline-snapshot.hpp'])fs.copyFileSync(path.join(owned(),file),path.join(source,'include',file));
 applyStartupOverlay(source);applyReferenceOwnershipOverlay(source);applyRingCapacityOverlay(source);applyCompilerShutdownOverlay(source);
 const {applyCameraOverlay}=await import(path.join(owned(),'patch.mjs'));
 const {applyTemporalD3D12}=await import(path.join(owned(),'d3d12-overlay.mjs'));
 applyCameraOverlay(source);applyTemporalD3D12(source);
 applyStreamlineCapture(source,{streamline,minhook,owned:owned(),shared:appPath('src/modules/shared/reshade/native')});
 const windowAbi=applyWindowOverlay(source);applyCompatibilityOverlay(source);applyNvidiaIdentityOverlay(source);configureVersion(source,revision);
 const result={arch,source,sourceRoot,revision,sourceFacts,windowAbi,llvmSource:native,sdk,compiler,tools,work,streamline,minhook};
 write(path.join(work,'source-inputs.json'),{revision,sourceFacts,archives:[inputs.llvm,inputs.llvmCmake,sdkInput,...(sdkInput.notices||[]),llvmMingwInput()]});
 return result;
}
export function crossFile(prepared){
 const machine=target(prepared.arch||'arm64'),bin=path.join(prepared.compiler,'bin'),prefix=machine.prefix;
 const commands={c:'clang',cpp:'clang++',ar:'ar',strip:'strip',windres:'windres'};
 for(const executable of Object.values(commands))if(!fs.existsSync(path.join(bin,prefix+executable)))throw Error('The declared compiler lacks '+prefix+executable+'.');
 const args=list(machine.args);
 return '[binaries]\n'+Object.entries(commands).map(([key,value])=>key+' = '+quote(path.join(bin,prefix+value))).join('\n')+
  '\n[properties]\nneeds_exe_wrapper = true\n[built-in options]\nc_args = '+args+'\ncpp_args = '+args+'\nc_link_args = '+args+'\ncpp_link_args = '+args+
  "\n[host_machine]\nsystem = 'windows'\ncpu_family = "+quote(machine.cpuFamily)+'\ncpu = '+quote(machine.cpuFamily)+"\nendian = 'little'\n";
}
export function nativeFile({clang,clangxx,args,arch='arm64'}){
 const link=list(['-arch',target(arch).native]);
 return '[binaries]\nc = '+quote(clang)+'\ncpp = '+quote(clangxx)+'\n[built-in options]\nc_args = '+list(args)+'\ncpp_args = '+list(args)+'\nc_link_args = '+link+'\ncpp_link_args = '+link+'\n';
}
export async function compile({work,prepared}){
 const machine=target(prepared.arch);
 const cmake=findBuildTool('cmake'),ninja=path.join(prepared.tools.bin,'ninja'),meson=path.join(prepared.tools.bin,'meson');
 const sdk=read('/usr/bin/xcrun',['--sdk','macosx','--show-sdk-path']),clang=read('/usr/bin/xcrun',['--find','clang']),clangxx=read('/usr/bin/xcrun',['--find','clang++']);
 for(const tool of ['metal','metallib'])if(!fs.statSync(read('/usr/bin/xcrun',['--sdk','macosx','--find',tool])).isFile())throw Error('The selected Xcode lacks '+tool+'.');
 const maps=[...new Set([work,fs.realpathSync(work)])].flatMap(from=>['file','debug','macro'].map(kind=>'-f'+kind+'-prefix-map='+from+'=source/dxmt'));
 const flags=['-O2','-g0',...maps].join(' ');
 const env=reproducibleEnvironment({...process.env,SDKROOT:sdk,MACOSX_DEPLOYMENT_TARGET:inputs.minimumMacOS,NINJA:ninja,PATH:path.join(prepared.compiler,'bin')+path.delimiter+process.env.PATH});
 const llvmBuild=path.join(work,'llvm-build'),llvm=path.join(work,'llvm');
 run(cmake,['-S',prepared.llvmSource,'-B',llvmBuild,'-G','Ninja','-DCMAKE_MAKE_PROGRAM='+ninja,'-DCMAKE_BUILD_TYPE=Release','-DCMAKE_INSTALL_PREFIX='+llvm,
  '-DCMAKE_OSX_ARCHITECTURES='+machine.native,'-DLLVM_HOST_TRIPLE='+machine.native+'-apple-darwin','-DCMAKE_OSX_DEPLOYMENT_TARGET='+inputs.minimumMacOS,'-DCMAKE_C_COMPILER='+clang,'-DCMAKE_CXX_COMPILER='+clangxx,
  '-DCMAKE_C_FLAGS='+flags,'-DCMAKE_CXX_FLAGS='+flags,'-DLLVM_TARGETS_TO_BUILD=','-DLLVM_APPEND_VC_REV=OFF','-DLLVM_BUILD_TOOLS=OFF','-DLLVM_BUILD_UTILS=OFF',
  '-DLLVM_INCLUDE_TESTS=OFF','-DLLVM_INCLUDE_BENCHMARKS=OFF','-DLLVM_INCLUDE_EXAMPLES=OFF','-DLLVM_ENABLE_ZSTD=OFF','-DLLVM_ENABLE_LIBXML2=OFF','-DLLVM_ENABLE_TERMINFO=OFF','-DCMAKE_POLICY_VERSION_MINIMUM=3.5'],{env});
 run(cmake,['--build',llvmBuild,'--target','install','--parallel','6'],{env});
 const cross=path.join(work,'windows.ini'),native=path.join(work,'native.ini'),build=path.join(work,'renderer'),staged=path.join(work,'installed');
 fs.writeFileSync(cross,crossFile(prepared));
 const nativeArgs=['-arch',machine.native,'-mmacosx-version-min='+inputs.minimumMacOS,'-O2','-g0',...maps];
 fs.writeFileSync(native,nativeFile({clang,clangxx,args:nativeArgs,arch:prepared.arch}));
 run(meson,['setup',build,prepared.source,'--cross-file',cross,'--native-file',native,'--prefix','/','--buildtype','release',
  '-Dnative_llvm_path='+llvm,'-Dwine_install_path='+prepared.sdk,'-Dwine_builtin_dll=true','-Denable_tests=false','-Denable_nvapi=true','-Denable_nvngx=true','-Denable_d3d12=true'],{env:{...env,CFLAGS:maps.join(' '),CXXFLAGS:maps.join(' ')}});
 run(meson,['compile','-C',build,'-j','6'],{env});
 run(meson,['install','-C',build,'--destdir',staged,'--no-rebuild'],{env});
 const result={...prepared,staged};write(path.join(work,'compiled.json'),result);return result;
}
export async function inspectBuiltPayload(payload,arch='arm64'){
 const machine=target(arch),Binary=appRequire('src/core/binary-arch'),{readPeExports}=appRequire('src/modules/shared/runtime/pe-exports');
 const {readMachOLoadCommands}=appRequire('src/modules/shared/runtime/macho-load-commands');
 const {inspectMachOExports}=appRequire('src/modules/shared/runtime/macho-exports');
 const native=path.join(payload,'wine',machine.wine+'-unix/winemetal.so'),facts=Binary.inspectBinary(native);
 if(facts.format!=='macho'||!facts.architectures.includes(machine.native))throw Error('DXMT did not produce its native '+machine.native+' renderer.');
 const image=readMachOLoadCommands(native,{architecture:machine.native,imports:true}).slices[0];
 if(image.fileType!==6||image.installName?.path!=='@rpath/winemetal.so')throw Error('DXMT native library identity is invalid.');
 const permitted=new Set(['@rpath/winemac.so','@rpath/ntdll.so']);
 for(const dependency of image.dependencies)if(!/^\/(?:usr\/lib|System\/Library)\//.test(dependency.path)&&!permitted.has(dependency.path))throw Error('DXMT has an undeclared native dependency: '+dependency.path);
 if(image.runPaths.some(value=>!value.startsWith('@loader_path')&&!value.startsWith('@executable_path')))throw Error('DXMT retains a build search path.');
 const names=await inspectMachOExports(native,{arch:machine.native});
 for(const name of ['__wine_unix_call_funcs','__wine_unix_call_wow64_funcs'])if(!names.includes(name))throw Error('DXMT is missing its Unix call table: '+name);
 const required={'d3d11.dll':'D3D11CreateDevice','d3d12.dll':'D3D12CreateDevice','dxgi.dll':'CreateDXGIFactory1','winemetal.dll':'UpdateMetalViewPlacement'};
 const windows=[],directory=path.join(payload,'wine',machine.wine+'-windows');
 for(const file of fs.readdirSync(directory).filter(file=>file.endsWith('.dll'))){
  const absolute=path.join(directory,file),binary=Binary.inspectBinary(absolute),pe=readPeExports(absolute);
  const cpus=binary.hybrid?.codeArchitectures||[binary.machine];
  const fits=arch==='arm64'?cpus.some(cpu=>['arm64ec','arm64x'].includes(cpu)):binary.machine==='x86_64';
  if(binary.format!=='pe'||!fits||!pe?.isDll)throw Error('DXMT produced an incompatible Windows library: '+file);
  if(required[file]&&!pe.exports.get(required[file])?.executable)throw Error('DXMT is missing its executable API: '+required[file]);
  windows.push({file,machine:binary.machine,machineCode:binary.machineCode,codeArchitectures:cpus});
 }
 if(Object.keys(required).some(file=>!windows.some(row=>row.file===file)))throw Error('DXMT Windows library closure is incomplete.');
 return {native:image,windows};
}
export async function assemble({project='dxmt',version,arch,output,work,compiled}){
 compiled ||= JSON.parse(fs.readFileSync(path.join(work,'compiled.json')));
 const machine=target(arch);
 if(compiled.arch!==arch||fs.existsSync(output))throw Error('DXMT needs a new immutable '+arch+' output.');
 const payload=path.join(output,'payload'),wine=path.join(payload,'wine');fs.mkdirSync(wine,{recursive:true});
 const windows=machine.wine+'-windows',unix=machine.wine+'-unix';
 for(const directory of [windows,unix]){
  const source=path.join(compiled.staged,directory);if(!fs.existsSync(source))throw Error('DXMT did not produce '+directory+'.');
  fs.mkdirSync(path.join(wine,directory));
  for(const file of fs.readdirSync(source))if(directory===windows?file.endsWith('.dll'):file==='winemetal.so')fs.copyFileSync(path.join(source,file),path.join(wine,directory,file));
 }
 for(const file of ['d3d11.dll','d3d12.dll','dxgi.dll','winemetal.dll'].map(file=>windows+'/'+file).concat(unix+'/winemetal.so'))if(!fs.existsSync(path.join(wine,file)))throw Error('DXMT runtime closure is missing '+file+'.');
 fs.writeFileSync(path.join(wine,'VERSION'),'DXMT '+sourceVersion(compiled.revision)+'\n');
 await inspectBuiltPayload(payload,arch);
 const executableRelative='wine/'+unix+'/winemetal.so';
 run('/usr/bin/codesign',['--force','--sign','-','--timestamp=none',path.join(payload,executableRelative)]);
 addLicenses(payload,'DXMT',compiled.source);
 addLicenses(payload,'Mullion window presentation',import.meta.dirname);
 addLicenses(payload,'LLVM',compiled.llvmSource);
 addLicenses(payload,'Wine build SDK',compiled.sdk);
 addLicenses(payload,'DirectX headers',path.join(compiled.source,'include/native/directx'));
 addLicenses(payload,'MinHook',compiled.minhook);
 addLicenses(payload,'Streamline',compiled.streamline);
 return helperPackage({id:project,version,arch,output,minimumMacOS:inputs.minimumMacOS,sourceSha256:sha(path.join(import.meta.dirname,'build.mjs')),manifestRelative:'manifest.json',
  rosettaFiles:arch==='x64'?[executableRelative]:[],
  record:{engine:'dxmt',platform:'darwin',executableRelative,upstreamRevision:compiled.revision,dependencies:[],
   windowsArchitecture:machine.windowsArchitecture,nativeArchitecture:machine.native,unixCallCount:compiled.windowAbi.tableCount,wineLinkLibraries:['winemac.so','ntdll.so']}});
}
