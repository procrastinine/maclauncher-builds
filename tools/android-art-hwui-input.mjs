import {archiveInput} from '../lib/pins.mjs';
import './producer-environment.mjs';
import {androidSource,ndkSource} from '../lib/android-source.mjs';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {checkoutSource} from './build-source.mjs';
import {buildInput} from './build-input.mjs';
import {reportDigest} from '../lib/canonical-report.mjs';
import {androidComponentInputs} from './android-signed-inputs.mjs';
import {LOCKED_ENVIRONMENT} from './build-locks.mjs';
import {RUST_TOOLCHAIN} from './rust-build.mjs';

const root=path.resolve(import.meta.dirname,'..');
export const profile=JSON.parse(fs.readFileSync(new URL('../producers/android-art-inputs/hwui.json',import.meta.url)));
const read=(command,args,options={})=>execFileSync(command,args,{maxBuffer:Infinity,encoding:'utf8',...options}).trim();
const sha=bytes=>crypto.createHash('sha256').update(bytes).digest('hex');
const native='src/modules/android/native/hwui';

/** HIDL is shared by HWUI and the guest. Only HWUI needs protoc. */
export async function acquireHidl(output){
 fs.mkdirSync(output,{recursive:true});
 const encoded=await buildInput(archiveInput(profile.hidlGen)),bytes=Buffer.from(fs.readFileSync(encoded,'utf8'),'base64');
 const gitBlob=crypto.createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex');
 if(bytes.length!==profile.hidlGen.bytes||sha(bytes)!==profile.hidlGen.sha256||gitBlob!==profile.hidlGen.gitBlob)throw Error('The original HIDL generator differs from its pinned Git object.');
 const hidlGen=path.join(output,'hidl-gen');fs.writeFileSync(hidlGen,bytes,{mode:0o755,flag:'wx'});
 return hidlGen;
}

/** Reuse exact common source checkouts and acquire only the remaining HWUI profiles. */
export function acquireHwuiSources({android,common={},work}){
 const manifest=JSON.parse(fs.readFileSync(path.join(android,profile.sourceManifest))),sources={};
 const candidates=new Map();
 for(const directory of new Set(Object.values(common.sources||{}).filter(value=>typeof value==='string'))){
  try{const revision=read('git',['-C',directory,'rev-parse','HEAD']);if(!read('git',['-C',directory,'status','--porcelain','--untracked-files=no']))candidates.set(revision,directory);}catch{}
 }
 fs.mkdirSync(work,{recursive:true});
 for(const record of manifest.sources){
  const existing=candidates.get(record.revision);
  sources[record.key]=existing||checkoutSource({repository:record.repository,revision:record.revision,destination:path.join(work,record.key)});
  candidates.set(record.revision,sources[record.key]);
 }
 return {sources,manifest};
}

/** Bind reuse to the graphics sources, tools and immutable input manifests.
 * The Android repository revision as a whole also changes for Java and host-only fixes. */
export function hwuiIdentity(inputs){
 const android=androidSource(),directory=path.join(root,android.directory);
 const files=['hwui','upstream/blueprint.mjs','upstream/licenses.mjs','keystore/keymint-foundation.mjs','keystore/property-sources.mjs'].map(name=>path.join(path.dirname(native),name));
 const sources=Object.fromEntries(files.map(file=>[file,read('git',['-C',directory,'rev-parse',android.revision+':'+file])]));
 const manifests=Object.fromEntries(androidComponentInputs(profile.id).map(({key,id})=>[id,inputs[key].declaration.manifestSha256]));
 const tools=JSON.parse(fs.readFileSync(path.join(root,'producers/android-inputs/common-publishers.json'))).buildTools;
 const recipe=sha(fs.readFileSync(new URL('./build-android-art-hwui.mjs',import.meta.url)));
 return reportDigest({sources,manifests,recipe,tools,profile,ndk:ndkSource(),rust:RUST_TOOLCHAIN,overlay:sha(fs.readFileSync(path.join(root,profile.buildOverlay)))});
}

/** Reuse the signed product. The source archive still uses the original checkouts and locked crates. */
export function verifyArtHwuiInput(inputs){
 const {root:payload,declaration}=inputs.hwui;
 const record=JSON.parse(fs.readFileSync(path.join(payload,declaration.manifestRelative)));
 if(record.sourceSha256!==hwuiIdentity(inputs))throw Error('Android graphics sources or inputs changed. Build and release a new '+profile.id+' input with Android.');
 return payload;
}

export async function readArtHwuiInput({common,payload,work}){
 const android=path.join(root,androidSource().directory);
 const {sources}=acquireHwuiSources({android,common,work:path.join(work,'sources')});
 const hidlGen=await acquireHidl(path.join(work,'publisher-tools'));
 return {path:path.join(payload,'libhwui.so'),include:path.join(payload,'include'),guiFlags:path.join(payload,'gui/include'),
  sources,sourceRecords:payload,tools:{hidlGen,cargoHome:LOCKED_ENVIRONMENT.cargo().CARGO_HOME}};
}
