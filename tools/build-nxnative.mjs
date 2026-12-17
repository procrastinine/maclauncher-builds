import './producer-environment.mjs';
import path from 'node:path';
import {resolveProject,buildRecord} from '../lib/projects.mjs';
import {recipeMain} from './build-source.mjs';
import {buildNxNative} from '../producers/nxnative/build.mjs';
import {packageNxNative} from '../producers/nxnative/package.mjs';
const root=path.resolve(import.meta.dirname,'..');
/** Compile nxnative with the runner's Xcode, which build-host.mjs checks against lib/hosted-runners.mjs. */
export async function compile({project,work}){
 const record=buildRecord(resolveProject(project,root)),native=path.join(work,'native');
 await buildNxNative({work:path.join(work,'build'),output:native,jobs:6,version:record.version});
 return {native};
}
/** Package the compiled nxnative tools. */
export async function assemble({project,arch,output,work,compiled:{native}}){
 return packageNxNative({input:native,outputDirectory:path.join(work,'package'),buildOutput:output});
}
recipeMain(import.meta,{compile,assemble});
