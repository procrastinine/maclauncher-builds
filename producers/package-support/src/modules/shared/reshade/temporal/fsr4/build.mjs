import {sourceRevision} from '../../../../../../../../lib/pins.mjs';
const revision=sourceRevision({gitlink:'producers/package-support/src/external/fsr4-metal'});
import {addLicenses} from '../../../../../../../../lib/licenses.mjs';
import {fsr4SourceCommits} from './provenance.mjs';
import {appPath} from '../../../../../../../../tools/app-source.mjs';
// Copyright (c) MacLauncher contributors. MIT license.
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

const here = import.meta.dirname, app = appPath('src/modules/shared/reshade/temporal/fsr4'),
      {adaptHelpers, adaptRuntime, adaptLiteSession, adaptReducedGrid} = await import(pathToFileURL(path.join(app, 'adapt-runtime.mjs')).href),
      pin = JSON.parse(await fs.readFile(path.join(app, 'source.json'))),
      lite2 = JSON.parse(await fs.readFile(path.join(here, 'lite2.json'))),
      graphicsInputs = JSON.parse(await fs.readFile(path.join(here, '../../../../../../scripts/graphics-runtime.json'))).inputs,
      [ sourceArg, destinationArg, ...flags ] = process.argv.slice(2);
if (!sourceArg || !destinationArg)
  throw Error(
      'Usage: build.mjs SOURCE OUTPUT --tools DIR --lite2-weights FILE [--phase compile|assemble]');
const source = path.resolve(sourceArg),
      destination = path.resolve(destinationArg), options = {};
let phase = null;
for (let i = 0; i < flags.length; i++) {
  if (flags[i] === '--phase' && !phase &&
      [ 'compile', 'assemble' ].includes(flags[i + 1])) {
    phase = flags[++i];
    continue;
  }
  if (!['--tools', '--lite2-weights', '--lossy412-archive']
           .includes(flags[i]) ||
      !flags[i + 1] || options[flags[i]])
    throw Error('Unknown or repeated build option.');
  options[flags[i]] = path.resolve(flags[++i]);
}
for (const name of ['--tools', '--lite2-weights', '--lossy412-archive'])
  if (!options[name])
    throw Error('Missing ' + name);
const hash = b => createHash('sha256').update(b).digest('hex'),
      run = (command, args, extra = {}) => new Promise((resolve, reject) => {
        const child = spawn(command, args, {stdio : 'inherit', ...extra});
        child.on('error', reject);
        child.on('close',
                 code => code === 0
                             ? resolve()
                             : reject(Error(command + ' exited ' + code)));
      });
const work = path.join(destination, 'source'),
      payload = path.join(destination, 'payload');

/** Translate the shaders and models and build the universal provider library. */
async function compile() {
  await fs.mkdir(work, {recursive : true});
  await fs.mkdir(payload, {recursive : true});

  // The provider and the headers it includes compile from one owned directory.
  await fs.mkdir(path.join(work, 'owned'), {recursive : true});
  for (const name of ['provider.mm', '../frame.h', '../payload-files.hpp'])
    await fs.writeFile(path.join(work, 'owned', name),
                       await fs.readFile(path.join(app, name)));

  for (const name of ['src', 'tools', 'third_party'])
    await fs.cp(path.join(source, name), path.join(work, name),
                {recursive : true});
  for (const name of ['dxc', 'spirv-cross', 'spirv-val']) {
    const bytes = await fs.readFile(path.join(options['--tools'], name));
    await fs.mkdir(path.join(work, 'tools/bin'), {recursive : true});
    await fs.writeFile(path.join(work, 'tools/bin', name), bytes, {mode : 0o755});
  }
  // Generated MSL is compiled by Metal during resource preparation
  // (compile_fsr411.py --source-only). The legacy Lite 2 graph keeps its
  // original POST.
  const compilerFile = path.join(work, 'tools/fsr411/compile_fsr411.py');
  const compiler = await fs.readFile(compilerFile, 'utf8');
  if (compiler.split('speck=args.profile == "lossy2"').length !== 2)
    throw Error('FSR4 compiler adaptation changed.');
  await fs.writeFile(compilerFile, compiler.replace('speck=args.profile == "lossy2"', 'speck=args.profile == "lossy2" and __import__("os").environ.get("MACLAUNCHER_LEGACY_LOSSY2") != "1"'));
  const runtimeSource = path.join(work, 'src/fsr41x');
  await fs.writeFile(path.join(runtimeSource, 'fsr412_session.inc'), adaptLiteSession(await fs.readFile(path.join(runtimeSource, 'fsr412_session.inc'), 'utf8')));
  await fs.writeFile(path.join(runtimeSource, 'fsr41x_reduced_grid.h'), adaptReducedGrid(await fs.readFile(path.join(runtimeSource, 'fsr41x_reduced_grid.h'), 'utf8')));
  const runtime = adaptRuntime(
      await fs.readFile(path.join(runtimeSource, 'fsr411_runtime.h'), 'utf8'));
  await fs.writeFile(path.join(runtimeSource, 'fsr411_runtime.h'), runtime.source);
  await fs.writeFile(path.join(runtimeSource, 'shaders/fsr411_helpers.metal'),
                     adaptHelpers(await fs.readFile(
                         path.join(source, 'src/fsr41x/shaders/fsr411_helpers.metal'), 'utf8')));
  await fs.writeFile(
      path.join(work, 'src/common/fsr4_log.h'),
      '#pragma once\nstatic inline void fsr4_logf(const char*,...){}\n');
  const build = path.join(work, 'build');
  await fs.mkdir(build, {recursive : true});
  // The translation tools use only the standard library; a cache inside the
  // output directory keeps uv from writing outside the build.
  const python = (script, args, environment = {}) => run(
      'uv',
      [
        'run', '--offline', '--python', process.env.MACLAUNCHER_GRAPHICS_PYTHON || '3.12', '--no-project',
        path.join(work, script), ...args
      ],
      {
        env : {
          ...process.env,
          UV_CACHE_DIR : path.join(destination, 'uv-cache'),
          FSR4_LOSSY2_WEIGHTS : options['--lite2-weights'], ...environment
        }
      });
  const lossy412Weights=path.join(work,'build/fsr411_lossy2/weights_lossy2.npz');
  await python('tools/fsr411/fetch_lossy2_weights.py',['--archive',options['--lossy412-archive'],'--out',lossy412Weights]);
  for (const tier of [ 1080, 2160, 4320 ])
    for (const ultra of [ 0, 1 ])
      // Reduced-grid profiles reuse their base profile's graphs.
      for (const profile of pin.profiles.filter(p=>!p.userData&&!p.reducedGrid)) {
        const legacy=profile.id==='lite2', profileBuild=legacy?path.join(build,'legacy-lite2'):build;
        const weights=profile.id==='lossy2-412'?lossy412Weights:options['--lite2-weights'];
        const environment={FSR4_LOSSY2_WEIGHTS:weights,MACLAUNCHER_LEGACY_LOSSY2:legacy?'1':'0'};
        const suffix = ultra ? '_ultraperformance' : '',
              profileSuffix = profile.id === 'exact-fast'
                                  ? ''
                                  : '_' + profile.upstreamProfile,
              native = path.join(
                  profileBuild, `fsr411_native_${tier}${suffix}${profileSuffix}`);
        await python('tools/fsr411/gen_fsr411_native.py', [
          '--tier', String(tier), '--profile', profile.nativeProfile,
          '--preset', ultra ? 'ultraperformance' : 'normal', '--lossy2-weights',
          weights, '--outdir', native
        ], environment);
        for (const depth of [ 0, 1 ])
          for (const low of [ 0, 1 ])
            for (const jitter of [ 0, 1 ])
              for (const exposure of [ 0, 1 ])
                await python('tools/fsr411/compile_fsr411.py', [
                  '--root',
                  work,
                  '--builddir',
                  profileBuild,
                  '--res',
                  String(tier),
                  '--profile',
                  profile.upstreamProfile,
                  '--optimize',
                  '1',
                  '--external-post-cnb',
                  '1',
                  '--post-cnb-alias',
                  '1',
                  '--depth-inverted',
                  String(depth),
                  '--low-res-mv',
                  String(low),
                  '--jittered-mv',
                  String(jitter),
                  '--auto-exposure',
                  String(exposure),
                  '--ultra-performance',
                  String(ultra),
                  '--source-only'
                ], environment);
      }
  // The Full reduced-grid heads come from the MIT 4.1.1 tables; Lite heads
  // are written during user-side preparation of the 4.1.2 Lite data.
  if (pin.profiles.some(p=>p.reducedGrid&&!p.userData))
    for (const preset of ['normal', 'ultraperformance'])
      await python('tools/fsr412/rg_heads_weights.py', ['--model', 'full', '--preset', preset,
        '--root', work, '--output', path.join(build, `rg_heads_full_${preset}.bin`)]);
  await fs.mkdir(path.join(payload, 'build/libraries'), {recursive : true});
  for (const file of await fs.readdir(build))
    if (/^rg_heads_full_\w+\.bin$/.test(file))
      await fs.copyFile(path.join(build, file), path.join(payload, 'build', file));
  const copied = new Set();
  for (const namespace of ['', 'legacy-lite2']) {
  const sourceBuild=path.join(build,namespace);
  for (const dir of await fs.readdir(sourceBuild)) {
    if (!/^fsr411_\d|^fsr411_native_/.test(dir))
      continue;
    const to = path.join(payload, 'build', namespace, dir);
    await fs.mkdir(to, {recursive : true});
    if (/^fsr411_\d/.test(dir)) {
      const manifest =
          JSON.parse(await fs.readFile(path.join(sourceBuild, dir, 'bindings.json')));
      for (const entry of Object.values(manifest.kernels))
        for (const property of ['library', 'literal_tables']) {
          if (!entry[property])
            continue;
          const bytes =
              await fs.readFile(path.resolve(sourceBuild, dir, entry[property])),
                name = hash(bytes) + path.extname(entry[property]);
          if (!copied.has(name)) {
            await fs.writeFile(path.join(payload, 'build/libraries', name),
                               bytes);
            copied.add(name);
          }
          entry[property] = (namespace?'../../':'../')+'libraries/' + name;
        }
      await fs.writeFile(path.join(to, 'bindings.json'),
                         JSON.stringify(manifest) + '\n');
    } else
      for (const file of await fs.readdir(path.join(sourceBuild, dir)))
        if (/\.bin$|^fsr411_native_manifest\.json$/.test(file))
          await fs.copyFile(path.join(sourceBuild, dir, file), path.join(to, file));
  }
  }
  // The runtime compiles the model headers and Metal sources from the
  // upstream source layout; the Lite preparation tools keep theirs.
  for (const name of await fs.readdir(runtimeSource, {recursive : true}))
    if (/\.h$|^shaders\/[^/]+\.metal$/.test(name)) {
      await fs.mkdir(path.dirname(path.join(payload, 'src/fsr41x', name)), {recursive : true});
      await fs.copyFile(path.join(runtimeSource, name), path.join(payload, 'src/fsr41x', name));
    }
  for (const name of ['fsr412', 'common'])
    await fs.cp(path.join(work, 'tools', name), path.join(payload, 'preparation', name),
                {recursive : true, filter : file => !file.split(path.sep).includes('__pycache__')});
  await fs.copyFile(path.join(app,'prepare-model.py'),path.join(payload,'preparation/prepare-model.py'));
  await fs.mkdir(path.join(payload, 'third_party/fsr411'), {recursive : true});
  await fs.rm(path.join(payload, 'third_party/fsr411/weights_lossy2.npz'),
              {force : true});
  for (const file of ['initializers.bin', 'initializers-ultraperformance.bin'])
    await fs.copyFile(path.join(work, 'third_party/fsr411', file),
                      path.join(payload, 'third_party/fsr411', file));
  await fs.mkdir(path.join(destination, 'source-inputs'), {recursive : true});
  await fs.copyFile(options['--lite2-weights'],
                    path.join(destination, 'source-inputs/weights_lossy2.npz'));
  await fs.copyFile(lossy412Weights,path.join(destination,'source-inputs/weights_lossy412.npz'));
  await fs.copyFile(options['--lossy412-archive'],path.join(destination,'source-inputs/lossy412-release.zip'));
  for (const arch of ['arm64', 'x86_64'])
    await run('xcrun', [
      'clang++',
      '-std=c++17',
      '-O2',
      '-fobjc-arc',
      '-fvisibility=hidden',
      '-dynamiclib',
      '-arch',
      arch,
      '-mmacosx-version-min=13.0',
      '-Werror=unguarded-availability',
      '-I',
      runtimeSource,
      '-I',
      path.join(work, 'src/common'),
      path.join(work, 'owned/provider.mm'),
      '-framework',
      'Foundation',
      '-framework',
      'Metal',
      '-install_name',
      '@rpath/libmaclauncher-fsr4.dylib',
      '-o',
      path.join(destination, `fsr4-${arch}.dylib`)
    ]);
  await run('xcrun', [
    'lipo', '-create', path.join(destination, 'fsr4-arm64.dylib'),
    path.join(destination, 'fsr4-x86_64.dylib'), '-output',
    path.join(payload, 'libmaclauncher-fsr4.dylib')
  ]);
  await run('codesign', [
    '--force', '--sign', '-', path.join(payload, 'libmaclauncher-fsr4.dylib')
  ]);
}

/** Add the notices and describe the compiled payload. */
async function assemble() {
  addLicenses(payload,'FSR4',path.join(source,'third_party/fsr411'));
  addLicenses(payload,'FSR4 provider',here);
  const tools = {};
  for (const name of ['dxc', 'spirv-cross', 'spirv-val'])
    tools[name] = hash(await fs.readFile(path.join(options['--tools'], name)));
  const files = [];
  for (const relative of (await fs.readdir(payload, {recursive : true})).sort()) {
    if (relative === 'provider.json')
      continue;
    const file = path.join(payload, relative), stat = await fs.stat(file);
    if (stat.isFile())
      files.push({
        path : relative,
        size : stat.size,
        sha256 : hash(await fs.readFile(file))
      });
  }
  const sourceCommits = fsr4SourceCommits(source);
  await fs.writeFile(path.join(payload, 'provider.json'), JSON.stringify({
    repository : pin.repository,
    commit : revision,
    model : pin.model,
    license : pin.license,
    minimumMacOS : pin.minimumMacOS,
    architectures : pin.architectures,
    sources : pin.sources.map((row, index) => ({
      ...row,
      commit : sourceCommits[index]
    })),
    supportedProfiles : pin.supportedProfiles,
    profiles : pin.profiles,
    providerABI : 1,
    complete : true,
    resourcePreparation : 1,
    profilesAPI : 1,
    loadMinimumMacOS : '13.0',
    profile : 'exact-fast',
    colorSpace : 'linear',
    maximumOutput : [ 7680, 4320 ],
    library : 'libmaclauncher-fsr4.dylib',
    resolvedPaths : [ 'build/fsr411_native_' ],
    sourceInputs : [ {path:'source-inputs/weights_lossy412.npz',sha256:hash(await fs.readFile(path.join(destination,'source-inputs/weights_lossy412.npz'))),license:'GPL-2.0-or-later'},
      {path:'source-inputs/lossy412-release.zip',sha256:hash(await fs.readFile(options['--lossy412-archive'])),url:graphicsInputs['lossy412-archive'].url,license:'GPL-2.0-or-later'}, {
      path : 'source-inputs/weights_lossy2.npz',
      size : (await fs.stat(options['--lite2-weights'])).size,
      sha256 : lite2.sha256,
      repository : lite2.repository,
      commit : sourceRevision(lite2),
      sourceUrl : lite2.repository + '/tree/' + sourceRevision(lite2)
    } ],
    tools,
    files
  },
                                                                         null,
                                                                         2) +
                                                              '\n');
  console.log(payload);
}
if (phase !== 'assemble')
  await compile();
if (phase !== 'compile')
  await assemble();
