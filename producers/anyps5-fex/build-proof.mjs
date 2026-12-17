// SPDX-License-Identifier: GPL-2.0-only
// Builds the AnyPS5 under FEXCore proof host for arm64 macOS from pinned sources and owned overlays.
//
//   node producers/anyps5-fex/build-proof.mjs --out <directory> --anyps5-arm64 <directory>
//     [--check <eboot.elf> <function> <slot> <bss> <main>] [--only proof,abi,start,syscall,exception]
//
// --anyps5-arm64 names the arm64 AnyPS5 tree that producers/anyps5's buildRuntime({libraryArchitecture:'arm64',
// configureOnly:true}) prepares at the same AnyPS5 revision: <directory>/source is its projection (every runtime
// overlay and the arm64 library overlay applied) and <directory>/build its configured CMake build. The AnyPS5
// objects come from that build: every source AnyPS5's own CMake targets list for libc, libkernel and the other PRX
// libraries source.json's anyps5.cmakeLibraries names (and the PRX libraries they link), compiled with AnyPS5's own
// commands, with their static libraries and other link inputs.
// The FEX checkout (with the submodules source.json lists) and the AnyPS5 paths are projected into
// <directory>, this producer's overlays are applied there, and the hosts are linked against static FEXCore and the
// AnyPS5 objects as one static archive, from which each host takes the objects it reaches. Every host links every
// symbol it references, so a missing definition fails the build.
// The guest code of the ABI proof and the exception check (host/guest-abi.c) is compiled for x86-64 and its text
// extracted for the hosts to map.
// --check runs the module function twice, with the import slot unbound (must fail) and bound to the thunk (must
// print PASS), and the ABI proof twice, through the generic register shim (must fail) and through per-signature
// thunks (must print PASS), and the start host twice, without the game's sce_module PRX modules (must stop) and with
// them (must reach main and print PASS), the SYSCALL entry check once (must print PASS), and the guest exception check
// twice, taking each exception wherever the signal lands in translated code (must fail) and at FEXCore's interrupt
// checks (must print PASS).
import {gitlink} from '../../lib/pins.mjs';
import {projectedInclude} from './projected-include.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync,spawnSync} from 'node:child_process';

const root=path.resolve(import.meta.dirname,'../..');
const recipe=JSON.parse(fs.readFileSync(path.join(import.meta.dirname,'source.json'),'utf8'));
const git=(directory,args,options={})=>execFileSync('git',['-C',directory,...args],{encoding:'utf8',maxBuffer:Infinity,stdio:['ignore','pipe','pipe'],...options});
const run=(command,args,options={})=>execFileSync(command,args,{stdio:'inherit',...options});

function argumentsOf(argv){
 const options={};
 for(let at=0;at<argv.length;at++){
  if(argv[at]==='--out')options.out=path.resolve(argv[++at]);
  else if(argv[at]==='--check'){options.check=argv.slice(at+1,at+6);at+=5;}
  else if(argv[at]==='--python')options.python=path.resolve(argv[++at]);
  else if(argv[at]==='--only')options.only=new Set(argv[++at].split(','));
  else if(argv[at]==='--anyps5-arm64')options.anyps5Arm64=path.resolve(argv[++at]);
  else throw Error('Unknown argument: '+argv[at]);
 }
 if(!options.out||!options.anyps5Arm64)throw Error('--out and --anyps5-arm64 are required.');
 if(options.check&&options.check.length!==5)throw Error('--check takes an eboot and four addresses.');
 return options;
}

function verifyCheckout(record){
 const directory=path.join(root,record.gitlink),expected=gitlink(record.gitlink);
 if(git(directory,['rev-parse','HEAD']).trim()!==expected)throw Error('Source pin mismatch: '+record.gitlink);
 if(git(directory,['remote','get-url','origin']).trim().replace(/\.git$/,'')!==record.repository.replace(/\.git$/,''))throw Error('Source origin mismatch: '+record.gitlink);
 if(git(directory,['status','--porcelain','--untracked-files=no']).trim())throw Error('Source checkout has local changes: '+record.gitlink);
 for(const submodule of record.submodules||[]){
  const status=git(directory,['submodule','status','--',submodule]);
  if(!status.startsWith(' '))throw Error('Submodule is not initialized at its pinned commit: '+record.gitlink+'/'+submodule);
 }
 return directory;
}

// Copies the tracked files (and those of initialized submodules) without .git, cloning file data.
function project(directory,destination,paths=[]){
 const listing=git(directory,['ls-files','--stage','--recurse-submodules','-z','--',...paths]).split('\0').filter(Boolean);
 for(const record of listing){
  const separator=record.indexOf('\t'),mode=record.slice(0,6),relative=record.slice(separator+1);
  if(mode==='160000')continue;
  const from=path.join(directory,relative),to=path.join(destination,relative);
  if(!fs.existsSync(from)&&mode!=='120000')continue;
  fs.mkdirSync(path.dirname(to),{recursive:true});
  if(mode==='120000')fs.symlinkSync(fs.readlinkSync(from),to);
  else{fs.copyFileSync(from,to,fs.constants.COPYFILE_FICLONE);fs.chmodSync(to,mode==='100755'?0o755:0o644);}
 }
}

// The objects, static libraries and other link inputs of the PRX libraries named, and of the PRX libraries they link,
// from the arm64 CMake build: each library's sources are the ones AnyPS5's own CMake target lists, compiled with
// its own commands. CMake gives every object and custom command of a target order-only dependencies on the shared
// libraries it links, so Ninja runs on a copy of build.ninja without them.
// overlaid is the projection this producer's overlays edited: an object whose source differs there is compiled from that
// source with its own CMake command, outside the arm64 build tree.
function cmakeLibraries(arm64,names,overlaid){
 const build=path.join(arm64,'build'),manifest=fs.readFileSync(path.join(build,'build.ninja'),'utf8').split('\n');
 // No object needs a linked PRX library to compile: the order-only PRX inputs CMake adds would link libraries that
 // the host never uses.
 fs.writeFileSync(path.join(build,'objects-only.ninja'),manifest.map(line=>{
  if(!line.startsWith('build ')||!line.includes(' || '))return line;
  const at=line.indexOf(' || '),kept=line.slice(at+4).split(' ').filter(target=>!/^core\/libs\/libs\/unpatched\/\S+\.prx$/.test(target));
  return line.slice(0,at)+(kept.some(Boolean)?' || '+kept.join(' '):'');
 }).join('\n'));
 const edges=new Map();
 for(let at=0;at<manifest.length;at++){
  const match=/^build (core\/libs\/libs\/unpatched\/\S+\.prx): \S+ (.*)$/.exec(manifest[at]);
  if(!match)continue;
  const variables={};
  for(let next=at+1;next<manifest.length&&manifest[next].startsWith('  ');next++){
   const separator=manifest[next].indexOf(' = ');
   variables[manifest[next].slice(2,separator)]=manifest[next].slice(separator+3);
  }
  edges.set(match[1],{inputs:match[2].split(' || ')[0].split(' | ')[0].trim().split(/\s+/),variables});
 }
 const commands=JSON.parse(execFileSync('ninja',['-C',build,'-t','compdb'],{encoding:'utf8',maxBuffer:Infinity}));
 const sourceOf=new Map(commands.map(entry=>[path.resolve(entry.directory,entry.output),path.resolve(entry.directory,entry.file)]));
 const commandOf=new Map(commands.map(entry=>[path.resolve(entry.directory,entry.output),entry.command]));
 const libraries=[],objects=[],changed=new Map(),archives=[],link=[],sourceOfObject=new Map(),includes=[],defines=new Map(),seen=new Set(),pending=names.map(name=>'core/libs/libs/unpatched/'+name+'.prx');
 while(pending.length){
  const target=pending.shift();
  if(seen.has(target))continue;
  seen.add(target);
  const edge=edges.get(target);
  if(!edge)throw Error('The arm64 AnyPS5 build has no PRX library '+target);
  libraries.push(path.basename(target,'.prx'));
  for(const input of edge.inputs){
   const object=path.join(build,input),source=sourceOf.get(object);
   const edited=source&&path.join(overlaid,path.relative(path.join(arm64,'source'),source));
   if(edited&&fs.existsSync(edited)&&!fs.readFileSync(edited).equals(fs.readFileSync(source)))changed.set(object,edited);
   objects.push(object);
   if(source)sourceOfObject.set(object,path.relative(path.join(arm64,'source'),source));
   // The include directories outside the projected paths (SDL, the Vulkan headers, generated headers), which the
   // thunk units that include these sources' headers need as well.
   for(const [,directory] of (commandOf.get(object)||'').matchAll(/(?:^|\s)(?:-I|-isystem\s+)(\S+)/g))includes.push(path.resolve(build,directory));
   // And their definitions (APS5_ENABLE_TIMING_LOG, VK_ENABLE_BETA_EXTENSIONS), apart from each library's <name>_EXPORTS.
   for(const [,written] of (commandOf.get(object)||'').matchAll(/(?:^|\s)-D(\S+)/g)){
    // The command is shell text: MBEDTLS_USER_CONFIG_FILE=\"<path>\" names a header in quotes.
    const definition=written.replace(/\\(.)/g,'$1');
    if(/_EXPORTS$/.test(definition))continue;
    const name=definition.split('=')[0];
    if(defines.has(name)&&defines.get(name)!==definition)throw Error('The arm64 AnyPS5 libraries define '+name+' differently: '+defines.get(name)+', '+definition);
    defines.set(name,definition);
   }
  }
  const words=edge.variables.LINK_LIBRARIES.trim().split(/\s+/);
  for(let at=0;at<words.length;at++){
   const word=words[at];
   if(word.endsWith('.prx'))pending.push(word);
   else if(word.endsWith('.a'))archives.push(path.resolve(build,word));
   else if(word==='-framework')link.push(word+' '+words[++at]);
   else if(word.endsWith('.dylib'))link.push(path.resolve(build,word));
   else if(word.startsWith('-l'))link.push(word);
   else if(!word.startsWith('-Wl,-rpath,'))throw Error('Unknown link input of '+target+': '+word);
  }
  if(edge.variables.LINK_FLAGS.includes('-fexperimental-library'))link.push('-fexperimental-library');
 }
 const unique=list=>[...new Set(list)];
 // The unedited objects of the edited sources are built too, which makes the generated headers they include.
 // Static libraries outside the build tree (the prepared FFmpeg) are inputs only.
 const built=unique(archives).filter(file=>!path.relative(build,file).startsWith('..'));
 for(const file of unique(archives))if(!built.includes(file)&&!fs.existsSync(file))throw Error('The arm64 AnyPS5 build links a missing library '+file);
 // An edited source's unedited object is not built (its source may not compile for arm64); its order-only inputs, the
 // generated headers it includes, are.
 const orderOnly=new Map();
 for(const line of manifest){
  const match=/^build (\S+): .*? \|\| (.*)$/.exec(line);
  if(match&&changed.has(path.join(build,match[1])))orderOnly.set(match[1],match[2].split(' ').filter(target=>target&&!/^core\/libs\/libs\/unpatched\/\S+\.prx$/.test(target)));
 }
 // -k 0: every object that does not compile, which the caller judges once it knows the host's names.
 const compiled=spawnSync('ninja',['-C',build,'-k','0','-f','objects-only.ninja',...unique(objects).filter(file=>!changed.has(file)).map(file=>path.relative(build,file)),
  ...[...orderOnly.values()].flat(),...built.map(file=>path.relative(build,file))],{encoding:'utf8',maxBuffer:Infinity});
 const compileLog=path.join(path.dirname(overlaid),'objects-compile.log');
 fs.writeFileSync(compileLog,compiled.stdout+compiled.stderr);
 const failed=new Map([...(compiled.stdout+compiled.stderr).matchAll(/^FAILED: (?:\[code=\d+\] )?(\S+)/gm)].map(([,target])=>[path.join(build,target),compileLog]));
 if(compiled.status!==0&&(!failed.size||[...failed.keys()].some(file=>!objects.includes(file)||changed.has(file))))throw Error('The arm64 AnyPS5 objects did not build; see '+compileLog);
 // An edited source's object takes its unedited object's place in the order.
 const replaced=new Map();
 for(const [object,edited] of changed){
  const words=commandOf.get(object).split(' '),source=sourceOf.get(object),output=path.join(path.dirname(overlaid),'objects-cmake',path.relative(path.join(arm64,'source'),source)+'.o');
  if(/["'\\]/.test(commandOf.get(object)))throw Error('The CMake command of '+object+' is quoted; it is read word by word.');
  const args=[];
  for(let at=1;at<words.length;at++){
   const word=words[at];
   if(word==='-MD')continue;
   if(word==='-MT'||word==='-MF'){at++;continue;}
   if(word==='-o'){args.push('-o',output);at++;continue;}
   if(word===source){args.push(edited);continue;}
   if(word.startsWith('-I')||word==='-isystem'){
    const directory=word==='-isystem'?words[++at]:word.slice(2);
    const projected=projectedInclude(directory,build,path.join(arm64,'source'),overlaid,recipe.anyps5.paths);
    args.push(...(word==='-isystem'?['-isystem',projected]:['-I'+projected]));
    continue;
   }
   args.push(word);
  }
  if(!args.includes(edited)||!args.includes(output))throw Error('The CMake command of '+object+' has no -o or source word.');
  args.push('-ffile-prefix-map='+overlaid+'=/anyps5','-fmacro-prefix-map='+overlaid+'/=');
  fs.mkdirSync(path.dirname(output),{recursive:true});
  run(words[0],args,{cwd:build});
  replaced.set(object,output);
  sourceOfObject.set(output,sourceOfObject.get(object));
 }
 return {libraries,objects:unique(objects.filter(object=>!failed.has(object)).map(object=>replaced.get(object)||object)),failed:[...failed.keys()],sourceOf:sourceOfObject,archives:unique(archives),link:unique(link),includes:unique(includes),defines:[...defines.values()]};
}

// Makes destination hold exactly the files of source, copying a file only when its contents differ.
function syncTree(source,destination){
 const walk=(directory,prefix='')=>fs.readdirSync(directory,{withFileTypes:true}).flatMap(entry=>{
  const relative=path.join(prefix,entry.name);
  return entry.isDirectory()?walk(path.join(directory,entry.name),relative):[relative];
 });
 const wanted=new Set(walk(source));
 if(fs.existsSync(destination))for(const relative of walk(destination))if(!wanted.has(relative))fs.rmSync(path.join(destination,relative),{force:true});
 for(const relative of wanted){
  const from=path.join(source,relative),to=path.join(destination,relative),link=fs.lstatSync(from).isSymbolicLink();
  if(link){
   if(fs.existsSync(to)||fs.lstatSync(to,{throwIfNoEntry:false}))if(fs.lstatSync(to).isSymbolicLink()&&fs.readlinkSync(to)===fs.readlinkSync(from))continue;
   fs.rmSync(to,{force:true});fs.mkdirSync(path.dirname(to),{recursive:true});fs.symlinkSync(fs.readlinkSync(from),to);continue;
  }
  const existing=fs.lstatSync(to,{throwIfNoEntry:false});
  if(existing?.isFile()&&existing.size===fs.statSync(from).size&&fs.readFileSync(to).equals(fs.readFileSync(from))&&existing.mode===fs.statSync(from).mode)continue;
  fs.rmSync(to,{force:true,recursive:true});fs.mkdirSync(path.dirname(to),{recursive:true});
  fs.copyFileSync(from,to,fs.constants.COPYFILE_FICLONE);fs.chmodSync(to,fs.statSync(from).mode);
 }
}

function applyOverlay(target,overlay){
 // The ceiling keeps git apply from discovering an enclosing repository.
 git(target,['apply','--whitespace=nowarn',path.join(import.meta.dirname,overlay.file)],{env:{...process.env,GIT_CEILING_DIRECTORIES:path.dirname(target)}});
}

function configure(out,objects,thunks){
 run('cmake',['-S',path.join(out,'fex'),'-B',path.join(out,'build'),'-G','Ninja','-DCMAKE_BUILD_TYPE=Release','-DCMAKE_OSX_DEPLOYMENT_TARGET='+recipe.host.minimumMacOS,'-DBUILD_TESTING=OFF','-DBUILD_FEXCONFIG=OFF',
  // The host's closure uses the pinned static fmt source, regardless of installed host packages.
  '-DCMAKE_DISABLE_FIND_PACKAGE_fmt=ON',
  '-DENABLE_JEMALLOC_GLIBC_ALLOC=OFF','-DENABLE_OFFLINE_TELEMETRY=OFF','-DENABLE_CCACHE=OFF','-DENABLE_LTO=OFF','-DTUNE_CPU=none','-DTUNE_ARCH=generic',
  '-DCMAKE_PROJECT_FEX_INCLUDE='+path.join(out,'host',recipe.host.entry),'-DANYPS5_ARM64_OBJECTS='+objects.join(';'),'-DANYPS5_SOURCE_DIR='+path.join(out,'anyps5'),'-DANYPS5_GENERATED_THUNKS='+thunks.join(';'),
  '-DANYPS5_ARM64_LINK='+[...cmake.archives,...cmake.link].join(';'),'-DANYPS5_ARM64_INCLUDES='+cmake.includes.join(';'),
  '-DANYPS5_ARM64_DEFINES='+cmake.defines.join(';')],{stdio:['ignore','ignore','inherit']});
}

function link(out,log){
 // -k 0: every target's link errors, not only the first failing target's.
 const result=spawnSync('ninja',['-C',path.join(out,'build'),'-k','0',...recipe.host.targets],{encoding:'utf8',maxBuffer:Infinity});
 fs.writeFileSync(log,result.stdout+result.stderr);
 return result.status===0;
}

// The external names an object defines strongly (weak definitions, such as inline functions and template
// instances, coincide across objects by design), and the names it needs.
function symbolsOf(object){
 const strong=execFileSync('nm',['-gUm',object],{encoding:'utf8',maxBuffer:Infinity}).split('\n').filter(line=>line&&!/\bweak\b/.test(line)).map(line=>line.trim().split(' ').pop());
 const all=execFileSync('nm',['-gU',object],{encoding:'utf8',maxBuffer:Infinity}).split('\n').filter(Boolean).map(line=>line.trim().split(' ').pop());
 const needed=execFileSync('nm',['-u',object],{encoding:'utf8',maxBuffer:Infinity}).split('\n').map(line=>line.trim()).filter(Boolean);
 return {strong,all,needed};
}

// Runs one binary in a failing and a passing mode; the failing mode must not pass.
function check(binary,args,failing,passing){
 const run=mode=>spawnSync(binary,[...args,mode],{encoding:'utf8',timeout:20000});
 const fail=run(failing),pass=run(passing);
 process.stdout.write('--- '+path.basename(binary)+' '+failing+' (exit '+fail.status+')\n'+fail.stdout+'--- '+path.basename(binary)+' '+passing+' (exit '+pass.status+')\n'+pass.stdout);
 if(fail.status===0||/^PASS$/m.test(fail.stdout))throw Error('The '+failing+' run passed; the check proves nothing.');
 if(pass.status!==0||!/^PASS$/m.test(pass.stdout))throw Error('The '+passing+' run failed.');
}

const options=argumentsOf(process.argv.slice(2));
if(process.platform!=='darwin'||process.arch!=='arm64')throw Error('The proof builds on arm64 macOS.');
const fex=verifyCheckout(recipe.source);
// The sources are prepared in a staging directory and then copied into place only where they changed, so unchanged
// files keep their timestamps and Ninja rebuilds only what changed.
const stage=path.join(options.out,'staging');
fs.rmSync(stage,{recursive:true,force:true});
project(fex,path.join(stage,'fex'));
for(const overlay of recipe.overlays.filter(overlay=>overlay.target==='fex'))applyOverlay(path.join(stage,'fex'),overlay);
{
 const exported=fs.readFileSync(path.join(options.anyps5Arm64,'source/AnyPS5ExportedSources.cmake'),'utf8');
 if(!exported.includes('set(ANYPS5_EXPORTED_REVISION "'+gitlink(recipe.anyps5.gitlink)+'")'))throw Error('The arm64 AnyPS5 tree is not at the pinned AnyPS5 revision.');
 for(const relative of recipe.anyps5.paths){
  const destination=path.join(stage,'anyps5',relative);
  fs.mkdirSync(path.dirname(destination),{recursive:true});
  run('cp',['-cR',path.join(options.anyps5Arm64,'source',relative),path.dirname(destination)+'/']);
 }
 // That projection has every runtime overlay and the arm64 library overlay (which also gives GuestCpu.hpp its arm64
 // branch); this producer's overlays come after them.
 for(const [directory,method] of recipe.anyps5.arm64HostOverlays)
  (await import(new URL('overlays/'+directory+'/apply.mjs',import.meta.url)))[method](path.join(stage,'anyps5'));
}
// The host sources sit outside the FEX projection; fex-entry.cmake adds them to FEX's build.
const hostSource=path.join(stage,'host');
fs.mkdirSync(hostSource,{recursive:true});
for(const file of recipe.host.sources)fs.copyFileSync(path.join(import.meta.dirname,recipe.host.directory,file),path.join(hostSource,file));
// The shared native-host identity source: the game's name and Dock icon from MACLAUNCHER_GAME_NAME and MACLAUNCHER_GAME_ICON.
fs.copyFileSync(path.join(import.meta.dirname,recipe.host.identity),path.join(hostSource,'maclauncher-application-identity.m'));
for(const tree of ['fex','anyps5','host'])syncTree(path.join(stage,tree),path.join(options.out,tree));
fs.rmSync(stage,{recursive:true,force:true});

const guestObject=path.join(options.out,'guest-abi.x86_64.o'),guestText=path.join(options.out,'guest-abi.bin');
run('clang',['-arch','x86_64','-O2','-ffreestanding','-fno-builtin','-fno-stack-protector','-fno-asynchronous-unwind-tables','-c',
 path.join(import.meta.dirname,recipe.host.directory,recipe.host.guest.source),'-o',guestObject]);
const guestOffsets=execFileSync(options.python||'python3',['-I',path.join(import.meta.dirname,recipe.host.directory,'macho-text.py'),guestObject,guestText,...recipe.host.guest.symbols],{encoding:'utf8'}).trim().split(' ');
// The AnyPS5 libraries from the arm64 CMake build: libc and libkernel first, so a name another library also defines
// binds to theirs, then the other PRX libraries source.json's anyps5.cmakeLibraries names and those they link.
const cmake=cmakeLibraries(options.anyps5Arm64,recipe.anyps5.cmakeLibraries,path.join(options.out,'anyps5'));
// The thunk units repeat their sources' includes.
cmake.includes.unshift(path.join(options.out,'anyps5/3rdparty/ZArchive/include'));
{
 const projected=path.join(options.anyps5Arm64,'source');
 cmake.includes=[...new Set(cmake.includes.map(directory=>projectedInclude(directory,path.join(options.anyps5Arm64,'build'),projected,path.join(options.out,'anyps5'),recipe.anyps5.paths)))].filter(directory=>directory!==path.join(options.out,'anyps5/core/libs'));
 process.stdout.write('arm64 CMake libraries: '+cmake.libraries.join(', ')+' ('+cmake.objects.length+' objects, '+cmake.archives.length+' static libraries)\n');
}
const linkLog=path.join(options.out,'link.log');
// Links and stub files of an earlier build never stand for this one.
for(const file of ['link-exports.log','link-proof.log','anyps5-unreached-exports.s','anyps5-unreached-exports.o','reachable-roots.txt','reachable-stubs.txt','host-owned.txt'])
 fs.rmSync(path.join(options.out,file),{force:true});
// The FEX host owns guest threads (GuestThreads.cpp), guest modules (GuestImages.cpp and the start host's module
// records) and guest signals (AnyPS5FexStart.cpp's GuestSignals), and defines the AnyPS5 exports and internal calls of
// those components itself: one owner each, whose records the other libraries' calls reach. An AnyPS5 object that
// defines a name a host source defines belongs to such a component and is left out (libkernel's own thread, mutex,
// condition variable, module loader and signal objects, which keep their state in records the host never fills), and
// so is an object that needs a name only a left-out object defines. Every other name an object needs must link.
// The host sources are compiled first, from the FEX build configured with every AnyPS5 object, for their names.
const objects=[];
{
 configure(options.out,cmake.objects,[]);
 const build=path.join(options.out,'build');
 const hostObjects=execFileSync('ninja',['-C',build,'-t','targets','all'],{encoding:'utf8',maxBuffer:Infinity}).split('\n')
  .map(line=>line.slice(0,line.lastIndexOf(':'))).filter(target=>/^CMakeFiles\/anyps5-fex-start\.dir\/.*\.o$/.test(target));
 if(!hostObjects.length)throw Error('The FEX build lists no start host objects.');
 run('ninja',['-C',build,...hostObjects]);
 const host=new Set(),hostAll=new Set();
 for(const object of hostObjects){const symbols=symbolsOf(path.join(build,object));for(const name of symbols.strong)host.add(name);for(const name of symbols.all)hostAll.add(name);}
 const table=cmake.objects.map(object=>({object,...symbolsOf(object)}));
 const left=new Map();
 // A source that does not compile for arm64 is left out only when it defines an export the host defines (its
 // APS5_VABI definitions, the convention generate-thunks.py reads): the component is the host's. Any other compile
 // error fails the build.
 const uncompiled=[];
 for(const object of cmake.failed){
  const source=cmake.sourceOf.get(object),text=source?fs.readFileSync(path.join(options.anyps5Arm64,'source',source),'utf8'):'';
  const owned=[...text.matchAll(/\bAPS5_VABI\s+(\w+)\s*\([^;{]*\)\s*(?:noexcept\s*)?\{/g)].map(([,name])=>'_'+name).find(name=>host.has(name));
  if(owned)left.set(object,'does not compile for arm64 and defines '+owned+', which the host defines');
  else uncompiled.push(source||object);
 }
 if(uncompiled.length)throw Error(uncompiled.length+' AnyPS5 sources do not compile for arm64 ('+uncompiled.join(', ')+'); see '+path.join(options.out,'objects-compile.log'));
 for(const row of table){const owned=row.strong.find(name=>host.has(name));if(owned)left.set(row.object,'defines '+owned+', which the host defines');}
 for(let changed=true;changed;){
  changed=false;
  const kept=new Set(),dropped=new Map();
  for(const row of table)for(const name of row.all){
   if(left.has(row.object))dropped.set(name,row.object);
   else kept.add(name);
  }
  for(const row of table){
   if(left.has(row.object))continue;
   const name=row.needed.find(name=>!kept.has(name)&&!hostAll.has(name)&&dropped.has(name));
   if(name){left.set(row.object,'needs '+name+', which only '+path.basename(dropped.get(name))+' (left out) defines');changed=true;}
  }
 }
 const describe=object=>cmake.sourceOf.get(object)||path.relative(options.anyps5Arm64,object);
 fs.writeFileSync(path.join(options.out,'host-owned.txt'),[...left].map(([object,reason])=>describe(object)+': '+reason).sort().join('\n')+'\n');
 process.stdout.write(left.size+' AnyPS5 objects left out for the host-owned components (host-owned.txt)\n');
 // AnyPS5 builds each PRX as its own library, and two libraries can export the same name (libc's and libkernel's exit,
 // say). In this one image, a strong symbol that an earlier object already defines becomes local to a copy of the later
 // object, whose own calls keep using its definition; imports bind to the first.
 const defined=new Set(),local=path.join(options.out,'objects-local');
 fs.rmSync(local,{recursive:true,force:true});
 for(const row of table){
  if(left.has(row.object))continue;
  const repeated=row.strong.filter(symbol=>defined.has(symbol));
  for(const symbol of row.strong)defined.add(symbol);
  if(!repeated.length){objects.push(row.object);continue;}
  const copy=path.join(local,objects.length+'-'+path.basename(row.object));
  fs.mkdirSync(local,{recursive:true});
  run('ld',['-r','-arch','arm64',row.object,'-o',copy,...repeated.flatMap(symbol=>['-unexported_symbol',symbol])]);
  cmake.sourceOf.set(copy,cmake.sourceOf.get(row.object));
  objects.push(copy);
  process.stdout.write(describe(row.object)+': '+repeated.length+' symbols an earlier object defines made local\n');
 }
}
// One thunk translation unit per source, plus the part and data tables (generate-thunks.py prints the files).
const generatedThunks=path.join(options.out,'generated-thunks.cpp');
const generatedFiles=execFileSync(options.python||'python3',['-I',path.join(import.meta.dirname,recipe.host.directory,recipe.host.generator.script),generatedThunks,
 [path.join(options.out,'anyps5/core/libs'),...cmake.includes].join(':'),...[...new Set(objects.map(object=>cmake.sourceOf.get(object)).filter(source=>source&&fs.existsSync(path.join(options.out,'anyps5',source))))].map(source=>path.join(options.out,'anyps5',source)),'--',...objects],{encoding:'utf8',stdio:['ignore','pipe','inherit']}).trim().split('\n');
configure(options.out,objects,generatedFiles);
if(!link(options.out,linkLog)){
 const missing=[...fs.readFileSync(linkLog,'utf8').matchAll(/^  "(.*)", referenced from:/gm)].map(match=>match[1]);
 throw Error((missing.length?missing.length+' symbols no object defines ('+missing.slice(0,40).join(', ')+(missing.length>40?', ...':'')+')':'The host build failed')+'; see '+linkLog);
}
const [proof,abi,start,syscall,exception]=recipe.host.targets.map(target=>path.join(options.out,'build/Bin',target));
const guestOffset=name=>guestOffsets[recipe.host.guest.symbols.indexOf(name)];
// The dynamic libraries the AnyPS5 libraries link (SDL) load from next to the executables (@executable_path).
for(const library of cmake.link.filter(item=>item.endsWith('.dylib')))fs.copyFileSync(library,path.join(options.out,'build/Bin',path.basename(library)));
process.stdout.write(proof+'\n'+abi+' '+guestText+' '+guestOffset('guest_abi')+' '+guestOffset('guest_callback')+'\n'+start+'\n'+syscall+'\n'+
 exception+' '+guestText+' '+guestOffset('guest_spin')+' '+guestOffset('guest_on_exception')+'\n');
// The start host's static initializers include the AnyPS5 objects' registrations. Run without arguments, it stops at
// its usage message (exit 2) when every initializer returns.
{
 const usage=spawnSync(start,[],{encoding:'utf8',timeout:20000});
 if(usage.status!==2)throw Error(path.basename(start)+' did not reach main (status '+usage.status+', signal '+usage.signal+'): a static initializer failed.\n'+usage.stdout+usage.stderr);
}
if(options.check){
 const [eboot,functionAddress,slot,bss,main]=options.check;
 // A check whose inputs did not change is not rerun: --only names the ones to run.
 const runs=name=>!options.only||options.only.has(name);
 if(runs('proof'))check(proof,[eboot,functionAddress,slot,bss],'unbound','bound');
 if(runs('abi'))check(abi,[guestText,guestOffset('guest_abi'),guestOffset('guest_callback')],'generic','thunks');
 if(runs('exception'))check(exception,[guestText,guestOffset('guest_spin'),guestOffset('guest_on_exception')],'anywhere','checks');
 // The start check's game data folder is a build directory, not a launcher profile.
 const startData=path.join(options.out,'start-data');
 fs.mkdirSync(startData,{recursive:true});
 if(runs('start'))check(start,[path.dirname(eboot),startData,main],'eboot-only','modules');
 if(runs('syscall')){
 const entry=spawnSync(syscall,[eboot,functionAddress,slot,bss],{encoding:'utf8',timeout:20000});
 process.stdout.write('--- '+path.basename(syscall)+' (exit '+entry.status+')\n'+entry.stdout);
 if(entry.status!==0||!/^PASS$/m.test(entry.stdout))throw Error('The SYSCALL entry check failed.');
 }
}
