import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import crypto from 'node:crypto';import os from 'node:os';import path from 'node:path';import {execFileSync} from 'node:child_process';
import {darwinToolSelection,requirementBlocks,installBuildTools} from '../tools/build-tools.mjs';
import {runtimeBuildEnvironment} from '../tools/runtime-build-environment.mjs';
const root=path.resolve(import.meta.dirname,'..');
const requirements=name=>fs.readFileSync(path.join(root,'tools',name),'utf8');
const script=(file,body)=>{fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,'#!/bin/sh\n'+body+'\n',{mode:0o755});};

test('macOS takes Python-packaged build tools from the locked host set, and Intel hosts take no unbottled formula from Homebrew',()=>{
 const tools=['cmake','ninja','meson','pkgconf','flex','bison','uv','git-lfs','go','python@3.14','sdl2'];
 assert.deepEqual(darwinToolSelection(tools,'x64'),{wheels:['cmake','ninja','meson','pkgconf','uv'],python:['python@3.14'],archives:['git-lfs','go'],xcode:['flex'],brew:['bison','sdl2'],commands:['cmake','ctest','cpack','ninja','meson','pkgconf','pkg-config','uv','uvx','python3','git-lfs','go','gofmt']});
 assert.deepEqual(darwinToolSelection(tools,'arm64'),{wheels:['cmake','ninja','meson','uv'],python:[],archives:[],xcode:[],brew:['pkgconf','flex','bison','git-lfs','go','python@3.14','sdl2'],commands:['cmake','ctest','cpack','ninja','meson','uv','uvx']});
 assert.deepEqual(darwinToolSelection(['sdl2'],'x64'),{wheels:[],python:[],archives:[],xcode:[],brew:['sdl2'],commands:[]});
 assert.throws(()=>darwinToolSelection('cmake','x64'),/declared build-tool names/);
});

test('the Python build tool lock holds every macOS host tool with a wheel for each CPU, and Linux selects uv from its requirements',()=>{
 const lock=JSON.parse(requirements('python-build-tools.json'));
 assert.deepEqual(lock.sets.host,['cmake','ninja','meson','pkgconf','uv']);
 for(const name of lock.sets.host)for(const tag of ['x86_64','arm64']){
  const rows=lock.wheels.filter(row=>row.name===name&&(/-none-any\.whl$|_universal2\.whl$/.test(row.url)||row.url.endsWith('_'+tag+'.whl')));
  assert.ok(rows.length,name+' '+tag);
  for(const row of rows){assert.match(row.url,/^https:\/\/files\.pythonhosted\.org\//);assert.match(row.sha256,/^[0-9a-f]{64}$/);assert.ok(Number.isSafeInteger(row.bytes));}
 }
 assert.deepEqual(lock.interpreters.map(row=>row.platform).sort(),['aarch64-apple-darwin','x86_64-apple-darwin']);
 assert.match(requirementBlocks(requirements('linux-build-requirements.txt'),['uv']),/^uv==0\.\d+\.\d+ \\\n/);
 assert.throws(()=>requirementBlocks(requirements('linux-build-requirements.txt'),['uv','scons']),/do not lock every selected tool/);
});

test('a macOS Intel build installs the locked interpreter and wheels by digest, and only bottled formulae through Homebrew',t=>{
 const temp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'darwin-tools-')));t.after(()=>fs.rmSync(temp,{recursive:true,force:true}));
 const H=text=>crypto.createHash('sha256').update(text).digest('hex'),url=name=>'https://files.pythonhosted.org/packages/'+name;
 const lock={python:'3.13.11',interpreters:[{platform:'x86_64-apple-darwin',url:'https://example.invalid/cpython-x86_64.tar.gz',sha256:H('python'),bytes:6}],sets:{host:['cmake','pkgconf']},
  wheels:[{name:'cmake',version:'4.5.1',url:url('cmake-4.5.1-py3-none-macosx_10_10_universal2.whl'),sha256:H('cmake')},{name:'pkgconf',version:'3.0.7.post0',url:url('pkgconf-3.0.7.post0-py3-none-macosx_10_9_x86_64.whl'),sha256:H('pkgconf')},
   {name:'pkgconf',version:'3.0.7.post0',url:url('pkgconf-3.0.7.post0-py3-none-macosx_11_0_arm64.whl'),sha256:H('other')}]};
 const contents={[lock.interpreters[0].url]:'python',[lock.wheels[0].url]:'cmake',[lock.wheels[1].url]:'pkgconf',[lock.wheels[2].url]:'other'};
 const fetched=[],download=(from,output)=>{fetched.push(from);fs.writeFileSync(output,contents[from]);};
 const installed=path.join(temp,'runtime-installed-tools'),home=path.join(installed,'python-3.13.11-x64'),venv=path.join(installed,'python-tools'),wheels=path.join(installed,'python-tool-wheels');
 const pkgconf=path.join(venv,'lib/python3.13/site-packages/pkgconf/.bin/pkgconf'),calls=[],githubPath=path.join(temp,'github-path');
 const execute=(command,args)=>{calls.push([command,...args]);if(args.includes('pip'))fs.mkdirSync(path.dirname(pkgconf),{recursive:true});};
 const result=installBuildTools(['cmake','flex','pkgconf','python@3.14','sdl2'],{platform:'darwin',cpu:'x64',environment:{RUNNER_TEMP:temp,GITHUB_PATH:githubPath},python:lock,download,execute});
 assert.deepEqual(result,{tools:['cmake','flex','pkgconf','python@3.14','sdl2'],platform:'darwin',wheels:['cmake','pkgconf'],python:['python@3.14'],archives:[],brew:['sdl2']});
 assert.deepEqual(fetched,[lock.interpreters[0].url,lock.wheels[0].url,lock.wheels[1].url]);
 assert.deepEqual(calls,[['/usr/bin/tar','-xf',path.join(installed,'cpython-x86_64.tar.gz'),'-C',home],[path.join(home,'python/bin/python3'),'-m','venv',venv],
  [path.join(venv,'bin/python'),'-m','pip','install','--disable-pip-version-check','--no-index','--find-links',wheels,'--only-binary=:all:','--no-deps','cmake==4.5.1','pkgconf==3.0.7.post0'],['brew','install','sdl2']]);
 assert.deepEqual(fs.readdirSync(wheels).sort(),['cmake-4.5.1-py3-none-macosx_10_10_universal2.whl','pkgconf-3.0.7.post0-py3-none-macosx_10_9_x86_64.whl']);
 for(const command of ['cmake','ctest','cpack'])assert.equal(fs.readlinkSync(path.join(installed,'bin',command)),path.join(venv,'bin',command));
 for(const command of ['pkgconf','pkg-config'])assert.equal(fs.readlinkSync(path.join(installed,'bin',command)),pkgconf);
 assert.equal(fs.readlinkSync(path.join(installed,'bin/python3')),path.join(home,'python/bin/python3'));
 assert.equal(fs.readFileSync(githubPath,'utf8'),path.join(installed,'bin')+'\n');
 contents[lock.wheels[0].url]='tampered';
 assert.throws(()=>installBuildTools(['cmake'],{platform:'darwin',cpu:'x64',environment:{RUNNER_TEMP:temp},python:lock,download,execute:()=>{}}),/cmake-4\.5\.1-py3-none-macosx_10_10_universal2\.whl does not match its locked digest/);
 assert.throws(()=>installBuildTools(['ninja'],{platform:'darwin',cpu:'x64',environment:{RUNNER_TEMP:temp},python:lock,download,execute:()=>{}}),/does not hold every selected host tool/);
 calls.length=0;installBuildTools(['pkgconf','flex','python@3.14'],{platform:'darwin',cpu:'arm64',environment:{RUNNER_TEMP:temp},python:lock,download,execute:(command,args)=>{calls.push([command,...args]);}});
 assert.deepEqual(calls,[['brew','install','pkgconf','flex','python@3.14']]);
});

test('the official git-lfs and go release archives are locked per CPU, and an Intel build installs them by digest',t=>{
 const locks=JSON.parse(fs.readFileSync(path.join(root,'tools/darwin-build-archives.json'),'utf8'));
 assert.deepEqual(Object.keys(locks),['git-lfs','go']);
 for(const lock of Object.values(locks))for(const cpu of ['x64','arm64']){assert.match(lock[cpu].url,/^https:\/\/(github\.com\/git-lfs\/git-lfs\/releases\/download|go\.dev\/dl)\//);assert.match(lock[cpu].sha256,/^[0-9a-f]{64}$/);assert.ok(lock[cpu].url.includes(lock.version));}
 const temp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'darwin-archives-')));t.after(()=>fs.rmSync(temp,{recursive:true,force:true}));
 const content='archive bytes',lock={demo:{version:'1.0',commands:{demo:'demo-1.0/demo'},x64:{url:'https://example.invalid/demo.zip',sha256:crypto.createHash('sha256').update(content).digest('hex')}}};
 const calls=[],fetched=[],download=(url,output)=>{fetched.push(url);fs.writeFileSync(output,content);};
 const result=installBuildTools(['demo','sdl2'],{platform:'darwin',cpu:'x64',environment:{RUNNER_TEMP:temp},archives:lock,download,execute:(command,args)=>{calls.push([command,...args]);}});
 const installed=path.join(temp,'runtime-installed-tools'),tree=path.join(installed,'demo-1.0-x64');
 assert.deepEqual(result,{tools:['demo','sdl2'],platform:'darwin',wheels:[],python:[],archives:['demo'],brew:['sdl2']});
 assert.deepEqual(fetched,['https://example.invalid/demo.zip']);
 assert.deepEqual(calls,[['/usr/bin/tar','-xf',path.join(installed,'demo-1.0-x64.zip'),'-C',tree],['brew','install','sdl2']]);
 assert.equal(fs.readlinkSync(path.join(installed,'bin/demo')),path.join(tree,'demo-1.0/demo'));
 assert.ok(!fs.existsSync(path.join(installed,'demo-1.0-x64.zip')));
 assert.throws(()=>installBuildTools(['demo'],{platform:'darwin',cpu:'x64',environment:{RUNNER_TEMP:temp},archives:lock,download:(url,output)=>fs.writeFileSync(output,'other'),execute:()=>{}}),/does not match its locked digest/);
 calls.length=0;installBuildTools(['demo'],{platform:'darwin',cpu:'arm64',environment:{RUNNER_TEMP:temp},archives:lock,download,execute:(command,args)=>{calls.push([command,...args]);}});
 assert.deepEqual(calls,[['brew','install','demo']]);
});

test('Linux keeps installing only uv from its locked wheel',t=>{
 const temp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'linux-tools-')));t.after(()=>fs.rmSync(temp,{recursive:true,force:true}));
 const calls=[];installBuildTools(['uv','cmake'],{platform:'linux',rootUser:true,environment:{RUNNER_TEMP:temp},execute:(command,args)=>{calls.push([command,...args]);}});
 const installed=path.join(temp,'runtime-installed-tools');
 assert.deepEqual(calls.map(call=>call.slice(0,2)),[['apt-get','update'],['apt-get','install'],['python3','-m'],[path.join(installed,'uv/bin/python'),'-m']]);
 assert.equal(fs.readFileSync(path.join(installed,'uv-requirements.txt'),'utf8'),requirements('linux-build-requirements.txt').trim()+'\n');
 assert.equal(fs.readlinkSync(path.join(installed,'bin/uv')),path.join(installed,'uv/bin/uv'));
});

test('a macOS build command finds wheel tools on its search path and asks Homebrew only for formulae',{skip:process.platform!=='darwin'},t=>{
 const temp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'darwin-tool-path-')));t.after(()=>fs.rmSync(temp,{recursive:true,force:true}));
 const asked=path.join(temp,'asked');
 script(path.join(temp,'host/brew'),`printf '%s\\n' "$*" >> '${asked}'; case "$1" in deps) ;; --prefix) printf '%s\\n' "${temp}/prefix/$2" ;; *) exit 1 ;; esac`);
 script(path.join(temp,'prefix/sdl2/bin/sdl2-config'),'printf formula');
 for(const command of ['cmake','ctest','cpack','ninja','pkgconf','pkg-config','python3'])script(path.join(temp,'runner/runtime-installed-tools/bin',command),'printf wheel-'+command);
 const context=runtimeBuildEnvironment({tools:['cmake','ninja','pkgconf','flex','python@3.14','sdl2']},{environment:{...process.env,RUNNER_TEMP:path.join(temp,'runner'),PATH:[path.join(temp,'host'),'/usr/bin','/bin'].join(path.delimiter)},platform:'darwin',cpu:'x64'});
 t.after(()=>context.dispose());
 const run=name=>execFileSync('/usr/bin/env',[name],{env:{PATH:context.env.PATH},encoding:'utf8'});
 assert.equal(run('cmake'),'wheel-cmake');assert.equal(run('pkg-config'),'wheel-pkg-config');assert.equal(run('python3'),'wheel-python3');assert.equal(run('sdl2-config'),'formula');
 const xcode=path.dirname(execFileSync('/usr/bin/xcrun',['--find','clang'],{encoding:'utf8'}).trim());
 assert.equal(execFileSync('/usr/bin/which',['flex'],{env:{PATH:context.env.PATH},encoding:'utf8'}).trim(),path.join(xcode,'flex'));
 assert.deepEqual(fs.readFileSync(asked,'utf8').trim().split('\n'),['deps --installed --union sdl2','--prefix sdl2']);
 assert.deepEqual(context.formulae,['sdl2']);
 assert.throws(()=>runtimeBuildEnvironment({tools:['meson']},{environment:{...process.env,RUNNER_TEMP:path.join(temp,'runner'),PATH:path.join(temp,'host')},platform:'darwin',cpu:'x64'}),/not installed: meson/);
});
