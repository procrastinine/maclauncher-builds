import './producer-environment.mjs';
import path from 'node:path';
import fs from 'node:fs';
import {pathToFileURL} from 'node:url';
import {createRequire} from 'node:module';
import {retryNetwork} from './download.mjs';
import {appNestedFiles,checkoutGitlinkFiles,runGit} from './app-source.mjs';
const root=path.resolve(import.meta.dirname,'..'),require=createRequire(import.meta.url);
// This tool runs before any source exists; the project registry it reads names no file inside a source.
/** Initialize only declared Gitlink paths, including nested production sources. */
const appSource=directory=>JSON.parse(fs.readFileSync(path.join(directory,'producers/package-support/app-source.json'),'utf8'));
/** Sources the publication and index tools read: the pinned app source. */
const toolPaths=directory=>[appSource(directory).gitlink];
const APP_SOURCE='producers/package-support/app-source.json';
/** Only a project that declares app-source.json reads the app. */
const readsApp=project=>(project.producer?.entries||[]).includes(APP_SOURCE);
/** A declared app file that is a symlink into one of the app's own gitlinks is that gitlink's
 * file at the commit the app records, so the gitlink is a source of the project declaring it. */
const nestedAppPaths=(projects,directory)=>{const entries=projects.flatMap(project=>project.producer?.appEntries||[]);return entries.length?[...new Set(appNestedFiles(entries,directory).map(row=>row.gitlink))]:[];};
// One entry's state: the gitlinks it initialized (path and recursion) and each superproject's
// gitlinks, listed once.
const sourceState=()=>({done:new Set(),listed:new Map()});
const gitlinks=(directory,run,state=sourceState())=>{
 if(!state.listed.has(directory))state.listed.set(directory,String(run(['ls-files','--stage'],directory)).split('\n').flatMap(line=>{const match=line.match(/^160000 [a-f0-9]{40} 0\t(.+)$/);return match?[match[1]]:[];}));
 return state.listed.get(directory);
};
/** The gitlinks of a checkout that its own tracked symlinks point into, read through `run` by the
 * shared symlink reader. A checkout that is not initialized lists none; an incomplete read of its
 * symlinks is an error, never an empty list. */
const symlinkedGitlinks=(checkout,run)=>{let rows;try{rows=checkoutGitlinkFiles(checkout,undefined,run);}catch(error){if(error.code==='INCOMPLETE_BATCH')throw error;return [];}return [...new Set(rows.map(row=>row.gitlink))];};
const registry=directory=>require('../lib/projects.mjs').readProjects(directory,{resolvePins:false}).projects;
// Parallel clones within one submodule update.
const CLONE_JOBS='8';
/** Initialize the declared gitlink paths, level by level: one `submodule update` per superproject
 * and recursion group, then the gitlinks inside them. The result lists each newly initialized
 * gitlink once, in the order of the paths that name it. */
export function initializeGitlinks({paths,directory,run,allowRecursive=false,state=sourceState(),wait}){
 const items=paths.map(selected=>({selected,current:directory,remaining:selected,chain:[]})),fresh=new Set();
 for(let level=items;level.length;){
  const groups=new Map(),next=[];
  for(const item of level){
   const link=gitlinks(item.current,run,state).find(name=>item.remaining===name||item.remaining.startsWith(name+'/'));
   if(!link)throw Error('Declared source is not a registered Gitlink: '+item.selected);
   const recursive=allowRecursive&&item.remaining===link&&!toolPaths(directory).includes(link),key=path.join(item.current,link)+'/'+recursive;
   item.chain.push({key,path:path.relative(directory,path.join(item.current,link)).split(path.sep).join('/'),recursive});
   if(!state.done.has(key)&&!fresh.has(key)){
    fresh.add(key);const group=item.current+'\0'+recursive;
    if(!groups.has(group))groups.set(group,{current:item.current,recursive,links:[]});
    groups.get(group).links.push(link);
   }
   if(item.remaining!==link)next.push(Object.assign(item,{current:path.join(item.current,link),remaining:item.remaining.slice(link.length+1)}));
  }
  for(const {current,recursive,links} of groups.values()){
   // A retry checks every submodule out again: a failed clone stops Git before any checkout, and on the
   // next update Git skips the checkout of a submodule whose clone already sits at the pinned commit.
   let attempt=0;
   retryNetwork(()=>{
    const args=['submodule','update','--init',...(attempt++?['--force']:[]),'--jobs',CLONE_JOBS];
    try{run([...args,'--depth','1',...(recursive?['--recursive']:[]),'--',...links],current);}
    catch(error){
     if(!/dumb http transport does not support shallow capabilities/i.test(String(error.stderr||error.message)))throw error;
     // The pinned commits are unchanged; older Git servers need a full fetch.
     run([...args,...(recursive?['--recursive']:[]),'--',...links],current);
    }
   },wait?{wait}:undefined);
  }
  level=next;
 }
 const initialized=[];
 for(const row of items.flatMap(item=>item.chain))if(fresh.delete(row.key)){state.done.add(row.key);initialized.push({path:row.path,recursive:row.recursive});}
 return initialized;
}
export function initializeToolSources({directory=root,run=runGit}={}){return initializeGitlinks({paths:toolPaths(directory),directory,run});}
const buildInputFiles=build=>[...(build.archives||[]),...(build.locks||[])].map(pin=>pin.file);
/** A file can live inside a nested source checkout even when no symlink points to it. */
function initializeFileSources({named,directory,run,state,extra=[]}){
 // A gitlink pin inside a gitlink (Mesa in the KosmicKrisp source) needs the containing checkout, not its own.
 const holding=(superproject,prefix)=>gitlinks(superproject,run,state).map(link=>prefix+link).filter(link=>named.some(name=>name.startsWith(link+'/')));
 const initialized=[];
 // A gitlink inside an initialized gitlink is listed from that checkout, one level at a time.
 for(let level=holding(directory,''),first=true;level.length||first;first=false){
  initialized.push(...initializeGitlinks({paths:[...(first?extra:[]),...level],directory,run,state}));
  level=level.flatMap(link=>holding(path.join(directory,link),link+'/'));
 }
 return initialized;
}
/** Sources the planner reads to describe every package: each gitlink, at any depth, holding a file a
 * project names by path (an entry, a source record file or a build input), and the app with its
 * declared nested gitlinks when any project reads the app. */
export function initializeMetadataSources({directory=root,run=runGit,state=sourceState()}={}){
 const projects=registry(directory),appProjects=projects.filter(readsApp);
 const named=projects.flatMap(project=>[...(project.producer?.entries||[]),...(project.upstreams||[]).flatMap(upstream=>typeof upstream.pin?.file==='string'?[upstream.pin.file]:typeof upstream.pin?.gitlink==='string'?[upstream.pin.gitlink]:[]),
  ...(project.build?require('../lib/projects.mjs').buildRecords(project):[]).flatMap(buildInputFiles)]);
 const initialized=initializeFileSources({named,directory,run,state,extra:appProjects.length?toolPaths(directory):[]});
 return [...initialized,...initializeGitlinks({paths:nestedAppPaths(appProjects,directory),directory,run,state})];
}
/** Sources npm test reads: the planner's sources, every pinned source repository and the
 * gitlinks each of those repositories' own symlinks point into. */
export function initializeCheckSources({directory=root,run=runGit}={}){
 const state=sourceState(),repositories=gitlinks(directory,run,state).filter(link=>/^sources\/[^/]+$/.test(link));
 const initialized=[...initializeMetadataSources({directory,run,state}),...initializeGitlinks({paths:repositories,directory,run,state})];
 const linked=repositories.flatMap(repository=>symlinkedGitlinks(path.join(directory,repository),run).map(link=>repository+'/'+link));
 return [...initialized,...initializeGitlinks({paths:[...new Set(linked)],directory,run,state})];
}
/** One build initializes only its declared sources: its build submodules with the gitlinks their
 * own symlinks point into, the checkouts holding archive pins and lock files, and, when it
 * declares app-source.json, the app and the app gitlinks its declared files lie in. */
export function initializeSources({project:id,version,directory=root,run=runGit}){
 const {resolveProject,buildRecord}=require('../lib/projects.mjs'),project=resolveProject(id,directory,{resolvePins:false}),build=buildRecord(project,version);
 // Recursion applies only to the build's own sources; the app and its gitlinks are never recursive.
 const state=sourceState(),app=readsApp(project)?[...initializeGitlinks({paths:toolPaths(directory),directory,run,state})]:[];
 if(readsApp(project))app.push(...initializeGitlinks({paths:nestedAppPaths([project],directory),directory,run,state}));
 const declared=initializeGitlinks({paths:build.submodules||[],directory,run,allowRecursive:build.recursiveSubmodules===true,state});
 // A declared source's symlink into one of its own gitlinks (a helper or pinned shared source)
 // reads that gitlink's file, so the gitlink is a source of the build too.
 const linked=declared.filter(row=>!row.recursive).flatMap(row=>symlinkedGitlinks(path.join(directory,row.path),run).map(link=>row.path+'/'+link));
 const linkedSources=initializeGitlinks({paths:[...new Set(linked)],directory,run,state});
 const inputs=initializeFileSources({named:buildInputFiles(build),directory,run,state});
 return {project:id,version:build.version,initialized:[...app,...declared,...linkedSources,...inputs]};
}
/** The one source preparation entry for every job: no arguments for the
 * publication and index tools, --metadata for planning, --checks for npm test,
 * or --project (and --version) for one build. */
export function main(args){if(!args.length)return initializeToolSources();if(args.length===1&&args[0]==='--metadata')return initializeMetadataSources();if(args.length===1&&args[0]==='--checks')return initializeCheckSources();const options={};for(let i=0;i<args.length;i+=2){const key=args[i]?.slice(2);if(!['project','version'].includes(key)||!args[i+1]||Object.hasOwn(options,key))throw Error('Use --project and --version.');options[key]=args[i+1];}return initializeSources(options);}
if(process.argv[1]&&pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url)try{console.log(JSON.stringify(main(process.argv.slice(2))));}catch(error){console.error(error.message);process.exitCode=1;}
