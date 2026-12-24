import './producer-environment.mjs';
import {androidSource} from '../lib/android-source.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {checkoutSource,run,recipeMain} from './build-source.mjs';
import {buildInput} from './build-input.mjs';
import {acquireArtProducer} from './android-art-producer.mjs';
import {rustEnvironment} from './rust-build.mjs';

import {profile,acquireHidl,acquireHwuiSources,hwuiIdentity} from './android-art-hwui-input.mjs';
import {androidComponentInputs,resolveAndroidSignedInputs} from './android-signed-inputs.mjs';
import {readImageDataInputs} from './android-image-data-input.mjs';
import {androidCommonSourceRecords} from './android-common-sources.mjs';
import {prepareAndroidNdk,writeAndroidNinjaLauncher} from './android-build-inputs.mjs';
import {prepareAndroidBuildTools} from './android-common-publisher-inputs.mjs';
import {buildPython} from './python-build-tools.mjs';
import {helperPackage} from './helper-package.mjs';
import {addLicenses,addCargoLicenses} from '../lib/licenses.mjs';
const root=path.resolve(import.meta.dirname,'..');
const read=(command,args,options={})=>execFileSync(command,args,{maxBuffer:Infinity,encoding:'utf8',...options}).trim();
const native='src/modules/android/native/hwui';

/** Original publisher tools used by the existing HWUI generators. */
export async function acquireHwuiTools(output){
 if(!path.isAbsolute(output||'')||fs.existsSync(output))throw Error('Choose a new absolute HWUI tool directory.');
 fs.mkdirSync(output,{recursive:true});
 const archive=await buildInput(profile.protoc),protoc=path.join(output,'protoc');fs.mkdirSync(protoc);
 run('/usr/bin/unzip',['-q',archive,'-d',protoc]);fs.accessSync(path.join(protoc,'bin/protoc'),fs.constants.X_OK);fs.accessSync(path.join(protoc,'include/google/protobuf/descriptor.proto'));
 return {protoc:path.join(protoc,'bin/protoc'),protocInclude:path.join(protoc,'include'),hidlGen:await acquireHidl(output)};
}

/** Use the shared toolchain flags and an owned Cargo cache for original HWUI. */
export function artHwuiBuildEnvironment({work,env=process.env}){
 return {...rustEnvironment({work,minimumMacOS:'13.0',env}),CARGO_BUILD_JOBS:'2'};
}

/** Stage the original host tool's declared templates and give it their owned working directory. */
export async function prepareStatsGenerator({producer,compile,executable,blueprintParser}){
 const source=path.join(compile,'module/source/proto_logging/stats/stats_log_api_gen');
 const {parseBlueprint}=await import(pathToFileURL(path.join(producer,'src/modules/android/native/upstream/blueprint.mjs')));
 const file=path.join(source,'Android.bp'),modules=parseBlueprint(fs.readFileSync(file,'utf8'),{file,parser:blueprintParser}).modules;
 const choose=name=>{const found=modules.filter(row=>row.properties.name===name);if(found.length!==1)throw Error('Missing original stats generator module: '+name);return found[0].properties;};
 const patterns=(values,seen=new Set())=>values.flatMap(value=>{
  if(typeof value!=='string')throw Error('Invalid original stats generator source.');
  if(!value.startsWith(':'))return [value];
  const name=value.slice(1);if(seen.has(name))throw Error('Circular stats generator source group.');return patterns(choose(name).srcs,new Set([...seen,name]));
 });
 const files=[];
 for(const name of choose('stats-log-api-gen').required||[]){
  const module=choose(name),relative=module.sub_dir;
  if(typeof relative!=='string'||path.isAbsolute(relative)||relative.split('/').includes('..'))throw Error('Invalid original stats generator data directory.');
  const destination=path.join(compile,'tools/out/etc',relative);fs.mkdirSync(destination,{recursive:true});
  for(const pattern of patterns(module.srcs)){
   if(path.isAbsolute(pattern)||pattern.split('/').includes('..'))throw Error('Invalid original stats generator data source.');
   const matched=fs.globSync(pattern,{cwd:source});if(!matched.length)throw Error('Missing original stats generator data: '+pattern);
   for(const relativeFile of matched){const input=path.join(source,relativeFile);if(!fs.lstatSync(input).isFile())throw Error('Stats generator data must be an original regular file.');const output=path.join(destination,path.basename(relativeFile));fs.copyFileSync(input,output);files.push({input,output});}
  }
 }
 if(!files.length)throw Error('The original stats generator declares no runtime data.');
 const launcher=path.join(compile,'tools/stats-log-api-gen.mjs');
 fs.writeFileSync(launcher,'#!/usr/bin/env node\nimport {spawnSync} from "node:child_process";\nconst result=spawnSync('+JSON.stringify(executable)+',process.argv.slice(2),{cwd:'+JSON.stringify(compile)+',stdio:"inherit"});\nif(result.error)throw result.error;process.exitCode=result.status??1;\n',{mode:0o755});
 return {executable:launcher,files};
}

/** Prepare original host generators and a locked Cargo workspace before native HWUI compilation. */
async function prepareArtHwui({android,sources,tools:host,image,ndk,work}){
 fs.mkdirSync(work,{recursive:true});
 const producer=path.join(work,'producer'),archive=path.join(work,'producer.tar');fs.mkdirSync(producer);
 run('git',['-C',android,'archive','--format=tar','--output='+archive,androidSource().revision,'--','src']);
 run('/usr/bin/tar',['-xf',archive,'-C',producer]);fs.rmSync(archive);
 run('git',['apply',path.join(root,profile.buildOverlay)],{cwd:producer,env:{...process.env,GIT_CEILING_DIRECTORIES:path.dirname(producer)}});
 const original=await acquireHwuiTools(path.join(work,'publisher-tools'));
 const foundationHost=await hostFoundation({android,sources,tools:host,work});
 const hostProtobufRoot=path.join(work,'host-protobuf');
 const maps=['-ffile-prefix-map='+work+'=/android-hwui-build','-fdebug-prefix-map='+work+'=/android-hwui-build'].join(' ');
 run('cmake',['-S',sources.protobuf,'-B',hostProtobufRoot,'-G','Ninja','-DCMAKE_BUILD_TYPE=Release','-DCMAKE_OSX_DEPLOYMENT_TARGET=13.0','-DCMAKE_POLICY_VERSION_MINIMUM=3.12','-DCMAKE_CXX_FLAGS='+maps+' -I'+path.join(sources.protobuf,'android'),'-Dprotobuf_BUILD_TESTS=OFF','-Dprotobuf_BUILD_CONFORMANCE=OFF','-Dprotobuf_BUILD_EXAMPLES=OFF','-Dprotobuf_BUILD_PROTOC_BINARIES=OFF','-Dprotobuf_BUILD_LIBPROTOC=ON','-Dprotobuf_BUILD_SHARED_LIBS=OFF']);
 run('cmake',['--build',hostProtobufRoot,'--parallel','2','--target','libprotobuf','libprotoc']);
 const buildEnvironment=artHwuiBuildEnvironment({work}),bin=path.join(ndk,'toolchains/llvm/prebuilt/darwin-x86_64/bin'),compile=path.join(work,'compile'),cargoHome=buildEnvironment.CARGO_HOME;fs.mkdirSync(cargoHome,{recursive:true});
 const tools={...original,clangxx:path.join(bin,'clang++'),...host,rustc:read('which',['rustc']),cargo:read('which',['cargo']),cargoHome,
  libclang:path.resolve(bin,'../lib'),foundationHost,hostProtobufRoot};
 const {prepareHwuiInputs}=await import(pathToFileURL(path.join(producer,native,'inputs.mjs')));
 const ctx=await prepareHwuiInputs({work:compile,sources,tools,image});ctx.buildEnvironment=buildEnvironment;
 const {prepareHostGenerators}=await import(pathToFileURL(path.join(producer,native,'prepareHostGenerators.mjs')));
 const {preparePerfettoTools}=await import(pathToFileURL(path.join(producer,native,'preparePerfettoTools.mjs')));
 await prepareHostGenerators(ctx);await preparePerfettoTools(ctx);
 for(const group of ['generators','perfetto-generators']){
  const output=path.join(compile,'tools',group+'-build');
  run('cmake',['-S',path.join(compile,'tools',group),'-B',output,'-G','Ninja','-DCMAKE_BUILD_TYPE=Release','-DCMAKE_OSX_DEPLOYMENT_TARGET=13.0','-DCMAKE_CXX_FLAGS='+maps]);
  run('cmake',['--build',output,'--parallel','2']);
 }
 const stats=await prepareStatsGenerator({producer,compile,executable:path.join(compile,'tools/generators-build/stats-log-api-gen'),blueprintParser:tools.blueprintParser});
 Object.assign(tools,{syspropCpp:path.join(compile,'tools/generators-build/sysprop_cpp'),statsLogApiGen:stats.executable,
  perfettoPlugins:Object.fromEntries(['perfetto_src_protozero_protoc_plugin_cppgen_plugin','protozero_plugin','ipc_plugin'].map(name=>[name,path.join(compile,'tools/perfetto-generators-build',name)]))});
 Object.assign(ctx.tools,tools);
 const {buildAvif}=await import(pathToFileURL(path.join(producer,native,'buildAvif.mjs')));
 const prepared=await buildAvif({...ctx,prepareOnly:true});
 run(tools.cargo,['fetch','--locked','--target','aarch64-linux-android','--manifest-path',path.join(prepared.workspace,'Cargo.toml')],{env:{...prepared.env,CARGO_BUILD_JOBS:'2'}});

 return {producer,options:{work:compile,sources,tools,image,buildEnvironment}};
}

/** Build the same host foundation that the Android generators link in the common producer. */
async function hostFoundation({android,sources,tools,work}){
 const checkouts={libbase:sources.base,fmt:sources.fmt,core:sources.core,logging:sources.logging,libhardware:sources.libhardware};
 for(const record of await androidCommonSourceRecords(android)){
  if(!['keymaster-source','libcppbor-source'].includes(record.option))continue;
  const key=record.option.slice(0,-'-source'.length);
  checkouts[key]=checkoutSource({...record,destination:path.join(work,key)});
 }
 const {buildKeyMintFoundation}=await import(pathToFileURL(path.join(android,native,'../keystore/keymint-foundation.mjs')));
 const previous=process.env.ANDROID_BLUEPRINT_PARSER;
 try{
  process.env.ANDROID_BLUEPRINT_PARSER=tools.blueprintParser;
  const result=await buildKeyMintFoundation({sources:checkouts,bionic:sources.bionic,boringssl:{include:path.join(sources.boringssl,'src/include')},
   output:path.join(work,'foundation'),ninja:tools.ninja,python:tools.python});
  return result.archive;
 }finally{if(previous===undefined)delete process.env.ANDROID_BLUEPRINT_PARSER;else process.env.ANDROID_BLUEPRINT_PARSER=previous;}
}

/** Restore just the original ABI reference and link inputs from the verified image. */
function hwuiImage({inputs,manifest,output}){
 const parts=Object.entries(inputs).filter(([key])=>key.startsWith('image')).map(([,input])=>path.dirname(input.root));
 const {profile,transport,objects}=readImageDataInputs(parts);
 const files=transport.records.filter(row=>row.kind==='file');
 const byDigest=new Map(files.map(row=>[row.sha256,row]));
 const reference='system/lib64/libhwui.so';
 const original=files.find(row=>Buffer.from(row.path).toString()===reference);
 if(!original)throw Error('The original HWUI ABI reference is missing.');
 fs.mkdirSync(path.join(output,'system/lib64'),{recursive:true});
 for(const entry of [...manifest.imageFiles,{path:reference,sha256:original.sha256}]){
  const file=byDigest.get(entry.sha256);
  if(!file||!/^system\/lib64\/[^/]+\.so$/.test(entry.path))throw Error('Missing pinned HWUI image library: '+entry.path);
  const destination=path.join(output,entry.path);
  const members=file.chunks?.length?file.chunks:[file];
  for(const chunk of members)fs.appendFileSync(destination,fs.readFileSync(objects.get(chunk.data).file));
 }
 return {root:output,contentSha256:profile.content.sha256};
}

export async function compile({project,version,arch,work,output}){
 if(project!==profile.id||version!==profile.version||arch!=='arm64'||process.platform!=='darwin'||process.arch!=='arm64'||[work,output].some(dir=>!path.isAbsolute(dir||'')||fs.existsSync(dir)))throw Error('Select the declared Android HWUI build on Apple Silicon with new work and output directories.');
 fs.mkdirSync(work,{recursive:true});
 const inputs=await resolveAndroidSignedInputs({work:path.join(work,'inputs'),requirements:androidComponentInputs(project)});
 const identity=hwuiIdentity(inputs),android=acquireArtProducer({source:androidSource(),work});
 const {sources,manifest}=acquireHwuiSources({android,work:path.join(work,'sources')});
 const image=hwuiImage({inputs,manifest,output:path.join(work,'image')});
 const ndk=await prepareAndroidNdk({work,sdk:path.join(work,'sdk')});
 const {aidl}=await prepareAndroidBuildTools(work);
 const tools={aidl,blueprintParser:path.join(inputs.blueprint.root,'bin/android-blueprint-parser'),aconfig:path.join(inputs.aconfig.root,'files/bin/aconfig'),
  python:await buildPython(work),ninja:writeAndroidNinjaLauncher({output:path.join(work,'ninja.mjs'),ninja:read('which',['ninja'])})};
 const prepared=await prepareArtHwui({android,sources,image,tools,ndk,work:path.join(work,'hwui')});
 const {buildHwui}=await import(pathToFileURL(path.join(prepared.producer,native,'build.mjs')));
 const result=await buildHwui(prepared.options);
 // Compilation projects only selected source paths. Original notices often live above them.
 const notices=path.join(work,'notices');
 for(const [component,directory] of Object.entries(sources))addLicenses(notices,component,directory);
 addCargoLicenses(notices,project,path.join(prepared.producer,native),prepared.options.buildEnvironment);
 return {identity,result,notices,module:path.join(prepared.options.work,'module')};
}

/** Only the library, guest headers, source identities and notices cross the build boundary. */
export async function assemble({project,version,arch,output,compiled:{identity,result,notices,module}}){
 const payload=path.join(output,'payload');fs.mkdirSync(payload,{recursive:true});
 fs.copyFileSync(result.path,path.join(payload,'libhwui.so'));
 fs.copyFileSync(path.join(result.sourceRecords,'SOURCES.json'),path.join(payload,'SOURCES.json'));
 fs.cpSync(path.join(notices,'licenses'),path.join(payload,'licenses'),{recursive:true,mode:fs.constants.COPYFILE_FICLONE});
 for(const [from,to] of [['gen/include','include'],['gen/aconfig/gui/include','gui/include']]){
  fs.cpSync(path.join(module,from),path.join(payload,to),{recursive:true,mode:fs.constants.COPYFILE_FICLONE});
 }
 const {exports,needed,pageAlignment,minimumAndroidAPI}=result;
 return helperPackage({id:project,version,arch,output,minimumMacOS:'13.0',sourceSha256:identity,manifestRelative:'input.json',
  record:{androidSource:androidSource(),exports,needed,pageAlignment,minimumAndroidAPI}});
}
recipeMain(import.meta,{compile,assemble});
