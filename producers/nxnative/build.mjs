import {gitlink,sourceCheckout,sourceProvenance,sourceRevision} from '../../lib/pins.mjs';
import {addLicense,addLicenses} from '../../lib/licenses.mjs';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {execFileSync, spawn} from 'node:child_process';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import {applyOverlays} from './overlays/apply.mjs';
import {prepareDependencies} from './dependencies.mjs';

const require = createRequire(import.meta.url);
const B = require('../../lib/package-format.cjs');
const Native = require('../../lib/package-format.cjs');
const MachO = require('../../lib/macho-load-commands.cjs');
const producer = import.meta.dirname, repository = path.resolve(producer, '../..');
const pin = JSON.parse(fs.readFileSync(path.join(producer, 'source.json')));
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const json = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
const read = (tool, args, options = {}) => execFileSync(tool, args, {encoding:'utf8', ...options}).trim();
const run = (tool, args, options = {}) => execFileSync(tool, args, {stdio:'inherit', ...options});

function files(root) {
    return fs.readdirSync(root, {withFileTypes:true}).flatMap(entry => entry.isDirectory() ? files(path.join(root,entry.name)) : [path.join(root,entry.name)]);
}
function copyFile(source, destination) {
    fs.mkdirSync(path.dirname(destination), {recursive:true}); fs.copyFileSync(source,destination); fs.chmodSync(destination,fs.statSync(source).mode&0o777);
}
function mapFiles(root, destination, select = () => true) {
    for (const file of files(root)) {
        if (fs.lstatSync(file).isSymbolicLink()) throw Error('Runtime inputs must be regular files.');
        const relative = path.relative(root,file); if (select(relative)) copyFile(file,path.join(destination,relative));
    }
}
function inputFiles() {
    return files(producer).filter(file => !path.relative(producer,file).split(path.sep).some(part => part.startsWith('.')))
        .map(file => ({path:path.relative(producer,file).split(path.sep).join('/'),sha256:sha(fs.readFileSync(file))}));
}
function cached(command, args, inputs, output, options = {}) {
    const identity = sha(JSON.stringify({command,args,inputs:inputs.map(file=>[file,sha(fs.readFileSync(file))])}));
    const record = output + '.inputs';
    if (fs.existsSync(output) && fs.existsSync(record) && fs.readFileSync(record,'utf8') === identity) return;
    fs.mkdirSync(path.dirname(output), {recursive:true}); run(command,args,options); fs.writeFileSync(record,identity);
}

function nativeFile(file) {
    const fd=fs.openSync(file,'r'),magic=Buffer.alloc(4);fs.readSync(fd,magic,0,4,0);fs.closeSync(fd);
    return ['cffaedfe','feedfacf','cafebabe','bebafeca','cafebabf','bfbafeca'].includes(magic.toString('hex'));
}
function nativeClosure(output) {
    const all=files(output),result=[];
    for(const file of all.filter(nativeFile)){
        const info=MachO.readMachOLoadCommands(file),links=new Set();let changed=false;
        const relative=path.relative(output,file).split(path.sep).join('/');
        const executable=relative.startsWith('python/')?path.join(output,'python/bin'):path.dirname(file);
        const expand=value=>value.startsWith('@loader_path/')?path.resolve(path.dirname(file),value.slice(13)):value.startsWith('@executable_path/')?path.resolve(executable,value.slice(17)):value;
        for(const image of info.slices){
            for(const dependency of image.dependencies){
                const link=dependency.path;if(link.startsWith('/usr/lib/')||link.startsWith('/System/Library/')){links.add(link);continue;}
                const direct=expand(link),candidates=link.startsWith('@rpath/')?[...image.runPaths.map(rpath=>path.join(expand(rpath),link.slice(7))),...all.filter(candidate=>path.basename(candidate)===path.basename(link))]:[direct];
                const selected=candidates.find(candidate=>path.isAbsolute(candidate)&&candidate.startsWith(path.resolve(output)+path.sep)&&fs.existsSync(candidate));
                if(!selected){links.add(link);continue;}
                const normalized='@loader_path/'+path.relative(path.dirname(file),selected).split(path.sep).join('/');
                if(normalized!==link){run('/usr/bin/install_name_tool',['-change',link,normalized,file]);changed=true;}
                links.add(normalized);
            }
        }
        if(changed)run('/usr/bin/codesign',['--force','--sign','-','--timestamp=none',file]);
        try{execFileSync('/usr/bin/codesign',['--verify','--strict',file],{stdio:'ignore'});}catch{run('/usr/bin/codesign',['--force','--sign','-','--timestamp=none',file]);}
        result.push({file:relative,links:[...links]});
    }
    return result;
}

function exportSource(source, work, identity, python) {
    const projected=path.join(work,'source'),generated=path.join(work,'profile'),record=path.join(work,'projection.json');
    if(fs.existsSync(record)&&JSON.parse(fs.readFileSync(record)).identity===identity&&fs.existsSync(projected)&&fs.existsSync(generated))
        return {projected,generated,profiles:JSON.parse(fs.readFileSync(record)).profiles};
    fs.rmSync(projected,{recursive:true,force:true});fs.mkdirSync(projected,{recursive:true});
    const archive=path.join(work,'source.tar');run('git',['-C',source,'archive','--format=tar','--output',archive,sourceRevision(pin.source)]);
    run('/usr/bin/tar',['-xf',archive,'-C',projected]);fs.unlinkSync(archive);
    const profiles=applyOverlays(projected,{python,generated});json(record,{identity,profiles});return {projected,generated,profiles};
}

// bin/xcrun, with libexec/metal and libexec/metallib as the entry points xcrun -f names for a managed Metal toolchain
function metalTool(output) {
    const executable=path.join(output,'bin/xcrun'),source=path.join(producer,'runtime/metal-toolchain.m');
    cached('/usr/bin/clang',['-arch','arm64','-mmacosx-version-min='+pin.minimumMacOS,'-fobjc-arc','-O2','-ffile-prefix-map='+producer+'=/nxnative-producer',source,'-framework','Foundation','-o',executable],[source],executable);
    return executable;
}

// The host builds for one registered profile (the Makefile requires GAME); the generated header in front of the
// include path replaces that profile's constants with the table NXNATIVE_PROFILE fills at start.
async function nativeHost(source,work,output,jobs,generated,profile) {
    const host=path.join(source,'dm/host'),python=path.join(output,'python/bin/python3');
    const flags=['-O2','-g','-Wall','-Wno-unused-function','-mmacosx-version-min='+pin.minimumMacOS,'-I'+generated,'-ffile-prefix-map='+source+'=/nxnative','-ffile-prefix-map='+generated+'=/nxnative/profile','-fdebug-prefix-map='+work+'=/build'];
    run('make',['-C',host,'-j'+jobs,'GAME='+profile,'gen/'+profile+'/dmhost','CFLAGS='+flags.join(' '),'PYTHON='+python],{env:{...process.env,PATH:path.join(output,'python/bin')+path.delimiter+process.env.PATH,PYTHONDONTWRITEBYTECODE:'1'}});
    const executable=path.join(output,'bin/nxnative-host');copyFile(path.join(host,'gen',profile,'dmhost'),executable);
    const arm32=path.join(output,'bin/nxnative-arm32-xlate'),arm32Inputs=[path.join(source,'dm/tools/arm32_xlate.c'),path.join(source,'dm/host/arm32.h')];
    run('/usr/bin/clang',['-arch','arm64','-mmacosx-version-min='+pin.minimumMacOS,'-O2','-Wall','-Wextra','-Wno-unused-function','-I'+host,'-ffile-prefix-map='+source+'=/nxnative',arm32Inputs[0],'-o',arm32]);
    const bootstrap=path.join(output,'bin/nxnative');
    cached('/usr/bin/clang',['-arch','arm64','-mmacosx-version-min='+pin.minimumMacOS,'-O2','-ffile-prefix-map='+producer+'=/nxnative-producer',path.join(producer,'runtime/bootstrap.c'),'-o',bootstrap],[path.join(producer,'runtime/bootstrap.c')],bootstrap);
    const metal=metalTool(output);
    for(const file of [executable,arm32,metal,bootstrap]){run('/usr/bin/strip',['-S',file]);run('/usr/bin/codesign',['--force','--sign','-','--timestamp=none',file]);}
    for(const name of ['metal','metallib'])copyFile(metal,path.join(output,'libexec',name));
    return Object.fromEntries(arm32Inputs.map(file=>[path.relative(source,file),sha(fs.readFileSync(file))]));
}

export async function buildNxNative({work,output,dependencyWork,jobs=4,version=pin.version,check=false}={}) {
    const source=fs.realpathSync(path.join(repository,sourceCheckout(pin.source)));
    if(check)return {id:pin.id,revision:sourceRevision(pin.source),architecture:pin.architecture};
    if(process.platform!=='darwin'||process.arch!=='arm64')throw Error('nxnative builds require Apple Silicon macOS.');
    if(!path.isAbsolute(work||'')||!path.isAbsolute(output||'')||!Number.isInteger(jobs)||jobs<1||jobs>8)throw Error('Use absolute work/output paths and one to eight jobs.');
    if(work===source||output===source||work.startsWith(source+path.sep)||output.startsWith(source+path.sep))throw Error('Build paths must be outside the upstream checkout.');
    if(fs.existsSync(path.join(output,'manifest.json')))throw Error('The output already contains a sealed runtime. Select a new output directory.');
    fs.mkdirSync(work,{recursive:true});fs.mkdirSync(output,{recursive:true});
    const dependencies=await prepareDependencies({work:dependencyWork||path.join(work,'dependencies'),output,jobs});
    const python=path.join(output,'python/bin/python3'),revision=sourceRevision(pin.source);
    const owned=inputFiles(),identity=sha(JSON.stringify({source:sourceProvenance(pin.source),owned}));
    const {projected,generated,profiles}=exportSource(source,work,identity,python);
    // The host loads only the shader libraries of its chain version; the committed header must describe its own source.
    const shaderChain=/^#define DMSH_CHAIN\s+"([0-9a-f]{12})"/m.exec(fs.readFileSync(path.join(projected,'dm/gfx/nvn/dmsh_chain.h'),'utf8'))?.[1];
    if(!shaderChain||read(python,['-I','-B',path.join(projected,'dm/gfx/tools/dmsh_chain.py')],{env:{...process.env,PYTHONDONTWRITEBYTECODE:'1'}})!==shaderChain)
        throw Error('The source shader chain header differs from its chain inputs.');
    const arm32Sources=await nativeHost(projected,work,output,jobs,generated,profiles.buildProfile);
    copyFile(path.join(producer,'runtime/nxnative.py'),path.join(output,'runtime/nxnative.py'));
    for (const name of ['keyless_input.py']) copyFile(path.join(producer,'runtime',name),path.join(output,'runtime',name));
    copyFile(path.join(generated,'profile-keys.json'),path.join(output,'runtime/profile-keys.json'));
    const committed=read('git',['-C',source,'show','-s','--format=%cI',revision],{env:{...process.env,GIT_NO_LAZY_FETCH:'1',GIT_TERMINAL_PROMPT:'0'}});
    if(!Number.isFinite(Date.parse(committed)))throw Error('The native source commit timestamp is unavailable.');
    const runtime={schemaVersion:1,id:pin.id,version,nativeSourceRevision:revision,nativeSourceCommittedAt:new Date(committed).toISOString(),architecture:pin.architecture,minimumMacOS:pin.minimumMacOS,executableRelative:pin.output.executableRelative,
        runtimeFiles:{cli:'runtime/nxnative.py',host:'bin/nxnative-host',python:'python/bin/python3',profileKeys:'runtime/profile-keys.json',arm32Translator:'bin/nxnative-arm32-xlate'},
        sourceRequirement:{repository:pin.runtimeSource.repository,nativeSourceRevision:revision,adapter:pin.runtimeSource.adapter,shaderChain},
        arm32Translator:{sources:arm32Sources},
        capabilities:{keylessInputs:['nup','dump'],packageSelection:true,profileTable:true},
        requirements:{metalCompiler:{required:true,sdk:'macosx',tools:['metal','metallib']}}};
    json(path.join(output,'runtime.json'),runtime);
    const origins={schemaVersion:1,id:pin.id,version,source:sourceProvenance(pin.source),sourceRequirement:runtime.sourceRequirement,nativeSourceCommittedAt:runtime.nativeSourceCommittedAt,producerInputs:owned,dependencies};
    json(path.join(output,'source.json'),origins);
    addLicenses(output,pin.id,source);
    addLicenses(output,'libvpx',path.join(source,'dm/third_party/libvpx'));
    addLicense(output,'libvpx patent grant',path.join(source,'dm/third_party/libvpx/PATENTS'));
    addLicenses(output,'dav1d',path.join(source,'dm/third_party/dav1d'));
    addLicenses(output,'opus',path.join(source,'dm/third_party/opus'));
    addLicenses(output,'SPIRV-Cross',path.join(source,'dm/third_party/spirv-cross'));
    addLicenses(output,'SPIRV-Cross',path.join(source,'dm/third_party/spirv-cross/LICENSES'));
    addLicenses(output,'stb_vorbis',path.join(source,'dm/third_party/stb_vorbis'));
    addLicenses(output,'Vulkan-Headers',path.join(source,'dm/third_party/vulkan-headers'));
    addLicense(output,'NVN',path.join(producer,'licenses/NVN.txt'));
    addLicense(output,'deko3d',path.join(producer,'licenses/deko3d.txt'));
    const closure=nativeClosure(output);
    for(const file of files(output)){const mode=fs.statSync(file).mode&0o777;fs.chmodSync(file,mode&0o111?0o755:0o644);}
    const inventory=B.fileInventory(output).filter(file=>!file.endsWith('.inputs')).map(relative=>{
        const file=path.join(output,relative),stat=fs.statSync(file);let architectures;
        if(nativeFile(file))architectures=Native.readMachOArchitectures(file,{allowLibrary:true});
        return {path:relative,size:stat.size,mode:stat.mode&0o777,sha256:sha(fs.readFileSync(file)),...(architectures?{architectures}:{})};
    });
    for(const file of files(output).filter(file=>file.endsWith('.inputs')))fs.unlinkSync(file);
    const manifest={schemaVersion:1,managerId:pin.id,version,upstreamRevision:revision,platform:pin.platform,arch:pin.architecture,minimumMacOS:pin.minimumMacOS,executableRelative:pin.output.executableRelative,files:inventory,dependencies:closure,provenance:{sourceUrl:pin.source.repository,sourceRevision:revision,nativeSourceCommittedAt:runtime.nativeSourceCommittedAt,verifiedBuild:true,producerInputs:owned}};
    B.validateManifest(manifest);json(path.join(output,'manifest.json'),manifest);
    return {id:pin.id,version,output,executable:path.join(output,pin.output.executableRelative)};
}

if(process.argv[1]&&pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url){
    const options={};for(let index=2;index<process.argv.length;index+=2){const key=process.argv[index]?.slice(2),value=process.argv[index+1];if(!['work','output','dependency-work','jobs','version'].includes(key)||!value)throw Error('Use --work, --output, --dependency-work, --jobs or --version.');options[key==='dependency-work'?'dependencyWork':key]=key==='jobs'?Number(value):value;}
    buildNxNative(options).then(value=>console.log(JSON.stringify(value))).catch(error=>{console.error(error.message);process.exitCode=1;});
}
