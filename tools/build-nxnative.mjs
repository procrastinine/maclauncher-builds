import './producer-environment.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {resolveProject,buildRecord} from '../lib/projects.mjs';
import {recipeMain} from './build-source.mjs';
import {buildNxNative} from '../producers/nxnative/build.mjs';
import {packageNxNative} from '../producers/nxnative/package.mjs';
const root=path.resolve(import.meta.dirname,'..');
/** Compile nxnative with the declared macOS SDK. */
export async function compile({project,work}){
 const record=buildRecord(resolveProject(project,root)),native=path.join(work,'native');
 const pin=JSON.parse(fs.readFileSync(path.join(root,'producers/nxnative/source.json')));
 if(execFileSync('/usr/bin/xcrun',['--show-sdk-version'],{maxBuffer:Infinity,encoding:'utf8'}).trim()!==pin.tools.macOSSDK)throw Error('The selected macOS SDK differs from the recipe.');
 await buildNxNative({work:path.join(work,'build'),output:native,jobs:6,version:record.version});
 return {native};
}
/** Package the compiled nxnative tools. */
export async function assemble({project,arch,output,work,compiled:{native}}){
 return packageNxNative({input:native,outputDirectory:path.join(work,'package'),buildOutput:output});
}
recipeMain(import.meta,{compile,assemble});
