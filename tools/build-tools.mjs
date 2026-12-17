import './producer-environment.mjs';
import {retryNetwork,downloadFileSync} from './download.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
const linuxTools=Object.freeze({
 cmake:{packages:['cmake'],commands:['cmake','ctest','cpack']},
 ninja:{packages:['ninja-build'],commands:['ninja']},
 meson:{packages:['meson'],commands:['meson']},
 pkgconf:{packages:['pkgconf'],commands:['pkgconf','pkg-config']},
 uv:{packages:['python3-venv'],commands:['uv']},
 go:{packages:['golang-go'],commands:['go','gofmt']},
 'git-lfs':{packages:['git-lfs'],commands:['git-lfs']},
 autoconf:{packages:['autoconf'],commands:['autoconf','autoheader','autoreconf','autom4te','autoscan','autoupdate','ifnames']},
 automake:{packages:['automake'],commands:['automake','aclocal']},
 libtool:{packages:['libtool','libtool-bin','libltdl-dev'],commands:['libtool','libtoolize']},
 bison:{packages:['bison'],commands:['bison']},
 flex:{packages:['flex'],commands:['flex']},
 make:{packages:['make'],commands:['make']},
 gcc:{packages:['gcc','g++'],commands:['gcc','g++']},
 clang:{packages:['clang'],commands:['clang','clang++']},
 llvm:{packages:['llvm','llvm-dev','clang','lld'],commands:['llvm-config','llvm-ar','llvm-readelf','llvm-objcopy','clang','clang++','ld.lld']},
 nasm:{packages:['nasm'],commands:['nasm']},
 patchelf:{packages:['patchelf'],commands:['patchelf']},
 unzip:{packages:['unzip'],commands:['unzip']},
 zip:{packages:['zip'],commands:['zip']},
 xz:{packages:['xz-utils'],commands:['xz']},
 zstd:{packages:['zstd'],commands:['zstd']}
});
// On macOS the Python-packaged tools come from the hashed wheels in darwin-build-requirements.txt. Homebrew builds
// no Intel macOS bottles, so on an Intel runner `brew install` compiles them, and meson's Python, from source. On
// Intel hosts pkgconf also comes from its wheel, flex from the Xcode toolchain (flex 2.6.4), and git-lfs and go from
// their official release archives, hash-locked in darwin-build-archives.json, because none has a pourable Intel
// bottle. Every other declared tool still comes from Homebrew.
const darwinWheelTools=Object.freeze({cmake:['cmake','ctest','cpack'],ninja:['ninja'],meson:['meson'],uv:['uv','uvx'],pkgconf:['pkgconf','pkg-config']});
const darwinWheelsEverywhere=new Set(['cmake','ninja','meson','uv']);
const intelXcodeTools=new Set(['flex']);
const darwinArchives=JSON.parse(fs.readFileSync(new URL('./darwin-build-archives.json',import.meta.url),'utf8'));
export function darwinToolSelection(tools,cpu=process.arch,archives=darwinArchives){
 if(!Array.isArray(tools)||tools.some(name=>typeof name!=='string'))throw Error('Choose declared build-tool names.');
 const wheels=tools.filter(name=>Object.hasOwn(darwinWheelTools,name)&&(darwinWheelsEverywhere.has(name)||cpu==='x64'));
 const archived=cpu==='x64'?tools.filter(name=>Object.hasOwn(archives,name)):[];
 const xcode=cpu==='x64'?tools.filter(name=>intelXcodeTools.has(name)):[];
 return {wheels,archives:archived,xcode,brew:tools.filter(name=>!wheels.includes(name)&&!archived.includes(name)&&!xcode.includes(name)),
  commands:[...new Set([...wheels.flatMap(name=>darwinWheelTools[name]),...archived.flatMap(name=>Object.keys(archives[name].commands))])]};
}
/** The requirement blocks of a hashed requirements file for the named packages, in file order. */
export function requirementBlocks(text,names){
 const blocks=text.split(/\n(?=[A-Za-z0-9])/).map(block=>block.trim()).filter(Boolean),wanted=new Set(names);
 const picked=blocks.filter(block=>wanted.has(/^([A-Za-z0-9_.-]+)==/.exec(block)?.[1].toLowerCase()));
 if(picked.length!==wanted.size)throw Error('The build tool requirements do not lock every selected tool.');
 return picked.join('\n')+'\n';
}
export function linuxToolSelection(tools){
 if(!Array.isArray(tools)||tools.some(name=>typeof name!=='string'||!Object.hasOwn(linuxTools,name)))throw Error('A Linux recipe names an unsupported build tool.');
 return {packages:[...new Set(tools.flatMap(name=>linuxTools[name].packages))],commands:[...new Set(tools.flatMap(name=>linuxTools[name].commands))]};
}
export function installedToolsDirectory(environment=process.env){
 const root=environment.RUNNER_TEMP||os.tmpdir();
 if(!path.isAbsolute(root))throw Error('Build-tool installation requires an absolute temporary directory.');
 return path.join(root,'runtime-installed-tools');
}
/** Install the declared host tools; source and package architectures are independent. */
export function installBuildTools(tools,{platform=process.platform,cpu=process.arch,environment=process.env,execute=(command,args,options)=>execFileSync(command,args,{...options,maxBuffer:Infinity}),rootUser=process.getuid?.()===0,archives=darwinArchives,download=downloadFileSync}={}){
 if(!Array.isArray(tools)||tools.some(name=>!(/^[a-z0-9][a-z0-9@+._-]{0,63}$/).test(name)))throw Error('Choose declared build-tool names.');
 if(!tools.length)return {tools:[],platform};
 const run=(command,args)=>{const step=()=>execute(command,args,{maxBuffer:Infinity,env:{...environment,DEBIAN_FRONTEND:'noninteractive'},stdio:['inherit','inherit','pipe']});return ['brew','apt-get','sudo'].includes(command)||args.includes('pip')?retryNetwork(step):step();};
 if(platform==='darwin'){
  const selected=darwinToolSelection(tools,cpu,archives);
  // Xcode's Python (/usr/bin/python3, 3.9) is the same on every Mac runner and in local builds; an image's other Pythons
  // differ by image. The locked versions support it.
  if(selected.wheels.length)wheelTools({run,environment,python:'/usr/bin/python3',requirements:'darwin-build-requirements.txt',packages:selected.wheels,commands:[...new Set(selected.wheels.flatMap(name=>darwinWheelTools[name]))],venvName:'python-tools'});
  for(const name of selected.archives)archiveTool({run,environment,name,cpu,lock:archives[name],download});
  // An installed but outdated image formula is kept as it is: upgrading it could compile it from source.
  if(selected.brew.length)run('brew',['install',...selected.brew]);
  return {tools,platform,wheels:selected.wheels,archives:selected.archives,brew:selected.brew};
 }
 if(platform!=='linux')throw Error('Runtime build tools support macOS and Linux.');
 const selected=linuxToolSelection(tools),apt=args=>rootUser?run('apt-get',args):run('sudo',['apt-get',...args]);
 apt(['update']);apt(['install','--yes','--no-install-recommends',...selected.packages]);
 if(tools.includes('uv'))wheelTools({run,environment,python:'python3',requirements:'linux-build-requirements.txt',packages:['uv'],commands:['uv'],venvName:'uv'});
 return {tools,platform,packages:selected.packages};
}
// pkgconf's console scripts are Python wrappers that need importlib_metadata on Python 3.9; its wheel carries the
// pkgconf executable itself (libSystem only), which serves both command names.
const packageExecutables=Object.freeze({pkgconf:'pkgconf/.bin/pkgconf','pkg-config':'pkgconf/.bin/pkgconf'});
function packageFile(venv,file){
 const lib=path.join(venv,'lib'),versions=fs.readdirSync(lib).filter(name=>/^python3\.\d+$/.test(name));
 if(versions.length!==1)throw Error('The build-tool environment has no single Python library directory.');
 return path.join(lib,versions[0],'site-packages',file);
}
/** Download a hash-locked official release archive, unpack it and link its commands into the installed-tools bin directory. */
function archiveTool({run,environment,name,cpu,lock,download}){
 const entry=lock?.[cpu],root=installedToolsDirectory(environment),bin=path.join(root,'bin');
 if(!entry||!/^https:\/\//.test(entry.url)||!/^[0-9a-f]{64}$/.test(entry.sha256))throw Error('The build tool archives do not lock '+name+' for '+cpu+'.');
 const archive=path.join(root,name+'-'+lock.version+'-'+cpu+'.'+(entry.url.endsWith('.zip')?'zip':'tar.gz')),tree=path.join(root,name+'-'+lock.version+'-'+cpu);
 fs.mkdirSync(bin,{recursive:true});fs.rmSync(archive,{force:true});fs.rmSync(tree,{recursive:true,force:true});fs.mkdirSync(tree);
 download(entry.url,archive);
 const digest=crypto.createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
 if(digest!==entry.sha256)throw Error('The '+name+' release archive does not match its locked digest.');
 run('/usr/bin/tar',['-xf',archive,'-C',tree]);fs.rmSync(archive,{force:true});
 for(const [command,file] of Object.entries(lock.commands))linkTool(bin,command,path.join(tree,file));
 if(environment.GITHUB_PATH)fs.appendFileSync(environment.GITHUB_PATH,bin+'\n');
}
function linkTool(bin,command,source){
 const target=path.join(bin,command);
 if(fs.lstatSync(target,{throwIfNoEntry:false})){if(!fs.lstatSync(target).isSymbolicLink()||fs.readlinkSync(target)!==source)throw Error('Refuse to replace an unmanaged build tool.');}
 else fs.symlinkSync(source,target);
}
/** Install locked wheels into a virtual environment and link their commands into the installed-tools bin directory. */
function wheelTools({run,environment,python,requirements,packages,commands,venvName}){
 const root=installedToolsDirectory(environment),venv=path.join(root,venvName),bin=path.join(root,'bin');fs.mkdirSync(bin,{recursive:true});
 const selection=path.join(root,venvName+'-requirements.txt');
 fs.writeFileSync(selection,requirementBlocks(fs.readFileSync(new URL('./'+requirements,import.meta.url),'utf8'),packages));
 run(python,['-m','venv',venv]);
 run(path.join(venv,'bin/python'),['-m','pip','install','--disable-pip-version-check','--only-binary=:all:','--no-deps','--require-hashes','--requirement',selection]);
 for(const command of commands){
  linkTool(bin,command,packageExecutables[command]?packageFile(venv,packageExecutables[command]):path.join(venv,'bin',command));
 }
 if(environment.GITHUB_PATH)fs.appendFileSync(environment.GITHUB_PATH,bin+'\n');
}
if(process.argv[1]&&pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url){
 try{const args=process.argv.slice(2);if(args.length!==2||args[0]!=='--tools')throw Error('Use --tools "declared tool names".');console.log(JSON.stringify(installBuildTools(args[1].split(/\s+/).filter(Boolean))));}
 catch(error){console.error(error.message);process.exitCode=1;}
}
