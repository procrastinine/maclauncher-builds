import sys
sys.dont_write_bytecode = True

import argparse
import hashlib
import importlib.util
import inspect
import tempfile
import json
import os
from pathlib import Path
import platform
import re
import shutil
import struct
import subprocess

sys.path.insert(0, str(Path(__file__).resolve().parent))
from keyless_input import inspect_keyless, generation
ROOT = Path(__file__).resolve().parents[1]
CONTAINERS = {'.nsp', '.nsz', '.xci', '.xcz'}

REQUIRED_SOURCE_FILES = (
    'scripts/build_ipa_from_nsp.py', 'dm/games/game.py',
    'dm/tools/nso2elf.py', 'dm/tools/nso.py', 'dm/tools/patch_nso.py', 'dm/tools/nacp.py', 'dm/tools/make_ext_font.py', 'dm/tools/make_shared_fonts.py',
    'dm/gfx/tools/dmsh_chain.py', 'dm/gfx/tools/dmsh_chain.lock', 'dm/gfx/tools/dmsh_build.py', 'dm/gfx/tools/own_compilers.py', 'dm/gfx/tools/tool_lock.py',
    'dm/gfx/nvn/dmsh_chain.h',
)
# Upstream commits these universal executables; a source archive may not keep their mode
EXECUTABLES = ('dm/tools/nx_extract_bin/nx_extract', 'dm/gfx/tools/dmsh_xlate_bin/dmsh_xlate', 'dm/gfx/tools/spirv_cross_bin/spirv-cross')
SOURCE_DIRECTORIES = ('scripts', 'dm/games', 'dm/tools', 'dm/gfx/tools', 'dm/host')
PROFILE_LINE = re.compile(r'#define (DM_GAME_\w+) (.*)$')
C_STRING = re.compile(r'"(?:[^"\\]|\\.)*"')
C_INTEGER = re.compile(r'(0x[0-9a-fA-F]+|\d+)(ull)?')


def tools_config():
    return json.loads((ROOT / 'runtime.json').read_text())


def source_snapshot():
    config = tools_config()
    if not config.get('sourceRequirement'):
        raise ValueError('These native tools do not describe their upstream source.')
    value, revision = (os.environ.get(name, '') for name in ('NXNATIVE_SOURCE_ROOT', 'NXNATIVE_SOURCE_REVISION'))
    if not Path(value).is_absolute() or not re.fullmatch(r'(?:[0-9a-f]{40}|[0-9a-f]{64})', revision):
        raise ValueError('Select an installed upstream nxnative source version in Runtimes.')
    root = Path(value).resolve(strict=True)
    for relative in REQUIRED_SOURCE_FILES + EXECUTABLES:
        if not (root / relative).is_file(): raise ValueError('The selected nxnative source is missing ' + relative)
    for relative in SOURCE_DIRECTORIES:
        if not (root / relative).is_dir(): raise ValueError('The selected nxnative source is missing ' + relative)
    return {'root': root, 'revision': revision, 'kind': 'github-commit' if len(revision) == 40 else 'local-source',
            'committedAt': os.environ.get('NXNATIVE_SOURCE_COMMITTED_AT') or None if len(revision) == 40 else None}


def materialize_source(snapshot, repo, env):
    """A writable copy of the selected source for this preparation (APFS clones where the volume has them)."""
    stamp = repo / '.nxnative-source'
    if stamp.is_file() and stamp.read_text().strip() == snapshot['revision']: return
    repo.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='source-', dir=repo.parent) as temporary:
        copy = Path(temporary) / 'source'
        if subprocess.run(['/bin/cp', '-cR', str(snapshot['root']), str(copy)], capture_output=True).returncode:
            shutil.rmtree(copy, ignore_errors=True)
            shutil.copytree(snapshot['root'], copy, symlinks=True)
        for relative in EXECUTABLES: (copy / relative).chmod(0o755)
        chain = subprocess.run([sys.executable, '-I', '-B', str(copy / 'dm/gfx/tools/dmsh_chain.py')], env=env, capture_output=True, text=True)
        if chain.returncode or not re.fullmatch(r'[0-9a-f]{12}', chain.stdout.strip()):
            raise ValueError('The selected source cannot describe its shader chain: ' + (chain.stderr or chain.stdout).strip()[-1000:])
        if f'"{chain.stdout.strip()}"' not in (copy / 'dm/gfx/nvn/dmsh_chain.h').read_text():
            raise ValueError('The selected source does not hold the header of its own shader chain.')
        wanted = tools_config()['sourceRequirement'].get('shaderChain')
        if chain.stdout.strip() != wanted and not env.get('NXNATIVE_UPSTREAM_HOST_CACHE'):
            raise ValueError('The selected upstream source has a different shader format. Matching native tools are required.')
        (copy / '.nxnative-source').write_text(snapshot['revision'] + '\n')
        if repo.exists(): shutil.rmtree(repo)
        os.rename(copy, repo)


def validate_pipeline(pipeline):
    for name in ('cli', 'find_repo', 'check_prereqs', 'build_mac_host', 'mac_host', 'toolchain', 'mac_run', 'write_mac_programs'):
        if not callable(getattr(pipeline, name, None)):
            raise ValueError('The selected upstream source requires a newer adapter: ' + name)
    if not {'work', 'game', 'patched', 'msl', 'gfx', 'lang', 'env', 'g', 'parts', 'program_index'}.issubset(inspect.signature(pipeline.mac_run).parameters):
        raise ValueError('The selected upstream source uses an unsupported native launch interface.')
    if not {'repo', 'out', 'env', 'logs', 'g'}.issubset(inspect.signature(pipeline.build_mac_host).parameters):
        raise ValueError('The selected upstream source uses an unsupported native host interface.')


def escape(value):
    return value.replace('\\', '\\\\').replace('\t', '\\t').replace('\n', '\\n')


def c_string(value):
    return re.sub(r'\\(.)', lambda match: match[1], value[1:-1])


def profile_row(key, spec, value):
    """One row of the host's profile file from a value header_one writes as C"""
    wrong = ValueError(f'The selected source writes the game profile value {key} in a form these native tools do not read. Select the source paired with the tools.')
    if spec['kind'] == 'l':
        items = C_STRING.findall(value)
        if C_STRING.sub('', value).strip(' \t{},0') or len(items) > spec['capacity'] or len(items) % spec.get('group', 1): raise wrong
        return [key, *(escape(c_string(item)) for item in items)]
    if spec['kind'] == 's':
        if not C_STRING.fullmatch(value): raise wrong
        return [key, escape(c_string(value))]
    match = C_INTEGER.fullmatch(value)
    if not match or (spec['kind'] == 'u') != bool(match[2]): raise wrong
    return [key, str(int(match[1], 0))]


def write_profile(path, programs):
    """The host's game profile (hle_nxnative_profile.c): what upstream's per-game header holds, from game.py header_one of each program"""
    import game as gamemod
    keys = json.loads((ROOT / tools_config()['runtimeFiles']['profileKeys']).read_text())['keys']
    lines = ['nxnative-profile\t1']
    for index, profile in programs:
        try: text = gamemod.header_one(profile)
        except SystemExit as error: raise ValueError(f'The game profile {profile.id} is invalid: {error}') from None
        values = {match[1]: match[2] for match in map(PROFILE_LINE.match, text.splitlines()) if match}
        unknown = [key for key in values if key not in keys]
        if unknown: raise ValueError('The selected source sets game profile values these native tools do not know: ' + ', '.join(unknown) + '. Select the source paired with the tools.')
        missing = [key for key, spec in keys.items() if not spec['optional'] and key not in values]
        if missing: raise ValueError('The selected source does not set game profile values the native tools need: ' + ', '.join(missing) + '.')
        lines.append(f'program\t{index}')
        lines += ['\t'.join(profile_row(key, keys[key], value)) for key, value in values.items()]
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + '.partial'); temporary.write_text('\n'.join(lines) + '\n'); os.replace(temporary, path)
    return path


def event(**value):
    print(json.dumps(value, ensure_ascii=False), flush=True)


def environment():
    env = dict(os.environ)
    env['PATH'] = os.pathsep.join([str(ROOT / 'bin'), str(Path(sys.executable).parent), '/usr/bin', '/bin', '/usr/sbin', '/sbin'])
    for name in ('SPIRV_CROSS', 'XLATE', 'DM_GAMES_DIR', 'DM_GAMES_FIRST'): env.pop(name, None)
    env['PYTHONDONTWRITEBYTECODE'] = '1'
    env.setdefault('J', str(os.cpu_count() or 8))
    return env


def pfs_metadata(file):
    with file.open('rb') as stream:
        header = stream.read(16)
        if len(header) != 16 or header[:4] != b'PFS0': raise ValueError('Invalid PFS0 header.')
        count, size = struct.unpack_from('<II', header, 4)
        if count > 65536 or size > 8 * 1024 * 1024: raise ValueError('PFS0 directory exceeds its metadata limit.')
        table = stream.read(count * 24)
        names = stream.read(size)
        if len(table) != count * 24 or len(names) != size: raise ValueError('Truncated PFS0 directory.')
        data_offset = 16 + count * 24 + size
        files, encrypted = [], False
        for i in range(count):
            offset, length, start = struct.unpack_from('<QQI', table, i * 24)
            if start >= len(names): raise ValueError('Invalid PFS0 filename.')
            end = names.find(b'\0', start)
            if end < 0 or data_offset + offset + length > file.stat().st_size: raise ValueError('Invalid PFS0 member.')
            name = names[start:end].decode('utf-8', errors='replace')
            files.append({'name':name, 'bytes':length})
            if name.lower().endswith('.nca'):
                stream.seek(data_offset + offset + 0x200)
                if stream.read(4) not in (b'NCA0', b'NCA2', b'NCA3'): encrypted = True
        title = next((item['name'][:16].upper() for item in files if re.fullmatch(r'[0-9a-fA-F]{32}\.tik', item['name'])), None)
        return {'format':'nsz' if file.suffix.lower() == '.nsz' else 'nsp', 'titleId':title, 'encrypted':encrypted, 'files':files}


def inspect_input(value):
    file = Path(value).expanduser().resolve()
    with file.open('rb') if file.is_file() else open(os.devnull, 'rb') as stream: is_nup = stream.read(4) == b'NUP\x01'
    if file.is_dir() or is_nup or file.suffix.lower() == '.nup':
        keyless = inspect_keyless(file, source_snapshot()['root'])
        if keyless:
            return {'schemaVersion': 1, **keyless}
    if file.is_dir():
        launch = file / 'launch.json'
        if launch.is_file():
            metadata = json.loads(launch.read_text())
            return {'schemaVersion':1, 'format':'prepared', 'launchFile':str(launch), 'titleId':metadata.get('titleId')}
        if (file / 'ExeFS/main').is_file() and (file / 'RomFS').is_dir(): return {'schemaVersion':1,'format':'extracted','encrypted':False}
        files = sorted(p for p in file.iterdir() if p.is_file() and p.suffix.lower() in CONTAINERS)
        if not files: raise ValueError('No Switch application container was found.')
        if len(files) > 4096: raise ValueError('The application folder has too many containers.')
        rows = [inspect_input(p) for p in files]
        titles = list(dict.fromkeys(row.get('titleId') for row in rows if row.get('titleId')))
        return {'schemaVersion':1,'format':'switch-folder','titleId':titles[0] if titles else None,'encrypted':any(row.get('encrypted') for row in rows),'files':[p.name for p in files]}
    with file.open('rb') as stream: header = stream.read(0x400)
    result = {'schemaVersion':1, 'bytes':file.stat().st_size}
    if header[:4] == b'PFS0': result.update(pfs_metadata(file))
    elif header[0x100:0x104] == b'HEAD': result.update(format='xcz' if file.suffix.lower() == '.xcz' else 'xci', encrypted=True)
    elif header[:4] == b'NSO0':
        if len(header) < 0x70: raise ValueError('Truncated NSO header.')
        result.update(format='nso', architecture='arm64', buildId=header[0x40:0x60].hex(), encrypted=False)
    elif header[0x10:0x14] == b'NRO0': result.update(format='nro', architecture='arm64', encrypted=False)
    elif header[:4] == b'HFS0': result.update(format='hfs0', encrypted=True)
    else: raise ValueError('The file is not a supported Switch application format.')
    if not result.get('titleId'):
        match = re.search(r'\[([0-9A-Fa-f]{16})\]', file.name)
        if match: result['titleId'] = match.group(1).upper()
    return result


def game_module(value):
    file = Path(value).expanduser().resolve()
    if file.is_dir() and (file / 'launch.json').is_file():
        launch = json.loads((file / 'launch.json').read_text())
        file = Path(launch['env']['DM_ROMFS']).parent / 'ExeFS/main'
    elif file.is_dir():
        file = file / 'ExeFS/main' if (file / 'ExeFS/main').is_file() else file / 'main'
    if inspect_input(file)['format'] != 'nso': raise ValueError('ELF export requires an NSO application module.')
    return file


def export_elf(value, output):
    source = game_module(value); output = Path(output).expanduser().resolve()
    if source == output: raise ValueError('ELF export must use another file.')
    output.parent.mkdir(parents=True, exist_ok=True)
    result = subprocess.run([sys.executable, '-I', '-B', str(source_snapshot()['root'] / 'dm/tools/nso2elf.py'), str(source), str(output)], env=environment(), capture_output=True, text=True)
    if result.returncode: raise ValueError((result.stderr or result.stdout).strip())
    with output.open('rb') as stream: header = stream.read(20)
    if header[:4] != b'\x7fELF' or struct.unpack_from('<H', header, 18)[0] != 183: raise ValueError('NSO conversion did not produce an ARM64 ELF.')
    return str(output)


def copy_file(source, target):
    shutil.copy2(source, target)
    return target


def prepare(args):
    if platform.machine() != 'arm64': raise ValueError('nxnative requires an Apple Silicon Mac.')
    source = Path(args.input).expanduser().resolve(); output = Path(args.output).expanduser().resolve()
    if source == output or source.is_dir() and output.is_relative_to(source): raise ValueError('Preparation output must be outside the original game folder.')
    metadata = inspect_input(source)
    if not args.keys and metadata.get('encrypted'):
        event(ev='error',code='keys-required',message='This package requires a prod.keys file.'); return 78
    if metadata['format'] in ('nso', 'nro', 'hfs0', 'prepared', 'extracted'): raise ValueError('Preparation requires an NSP, XCI, NSZ or XCZ application container.')
    package = getattr(args, 'package', None) or metadata.get('selectedUpdate')
    if package and package not in metadata.get('versions', []): raise ValueError('The selected game update is unavailable.')
    keyless = metadata.get('keyRequirement') == 'none'
    tools = json.loads((ROOT / 'runtime.json').read_text())
    if tools.get('requirements', {}).get('metalCompiler', {}).get('required'):
        compiler = subprocess.run([str(ROOT / 'bin/xcrun'), '--check-native-metal'], capture_output=True, text=True)
        if compiler.returncode:
            raise ValueError((compiler.stderr or compiler.stdout).strip() or 'The Apple Metal compiler required by the selected source is unavailable.')
    output.mkdir(parents=True, exist_ok=True)
    inputs = output / 'inputs'; inputs.mkdir(exist_ok=True)
    originals = [] if keyless else [source] if source.is_file() else sorted(p for p in source.iterdir() if p.is_file() and p.suffix.lower() in CONTAINERS)
    for original in originals:
        target = inputs / (original.stem + original.suffix.lower())
        if target.is_symlink():
            if target.resolve() == original: continue
            target.unlink()
        if target.exists(): raise ValueError('A preparation input already uses this filename.')
        target.symlink_to(original)
    keys = None if keyless else Path(args.keys).expanduser().resolve() if args.keys else output / 'empty.keys'
    if not keyless:
        if not args.keys: keys.write_text(''); keys.chmod(0o600)
        if not keys.is_file(): raise ValueError('The selected keys file is unavailable.')
    identity = tools['version']
    snapshot = source_snapshot()
    repo = output / 'pipeline' / identity / snapshot['revision']
    env = environment(); os.environ.clear(); os.environ.update(env)
    materialize_source(snapshot, repo, env)
    spec = importlib.util.spec_from_file_location('nxnative_pipeline', repo / 'scripts/build_ipa_from_nsp.py')
    pipeline = importlib.util.module_from_spec(spec); spec.loader.exec_module(pipeline)
    validate_pipeline(pipeline)
    pipeline.find_repo = lambda _: repo
    pipeline.TOOL_PATHS = []
    pipeline.apple_silicon = lambda: platform.machine() == 'arm64'
    spirv_cross = repo / 'dm/gfx/tools/spirv_cross_bin/spirv-cross'

    def check_prereqs(_env, xlate, mac=False):
        """Upstream's checks without Xcode, xcodebuild or Homebrew: the tools package carries zstd, glslang and the Metal entry point"""
        if not mac: raise ValueError('This runtime prepares macOS applications.')
        for name in ('lz4.block', 'capstone', 'fontTools', 'zbic'): __import__(name)
        try: __import__('compression.zstd')
        except ImportError: __import__('backports.zstd')
        if callable(getattr(pipeline, 'check_capstone', None)): pipeline.check_capstone()
        for name in ('xcrun', 'zstd', 'glslangValidator'):
            if not shutil.which(name, path=_env['PATH']): raise ValueError('The runtime tool is unavailable: ' + name)
        metal = subprocess.run(['xcrun', '-sdk', 'macosx', 'metal', '--version'], capture_output=True, text=True, env=_env)
        if metal.returncode or not metal.stdout.startswith('Apple metal version'):
            raise ValueError('The Apple Metal compiler does not run: ' + ((metal.stderr or metal.stdout).strip().splitlines() or ['no output'])[-1])
        if callable(getattr(pipeline, 'check_translator', None)): pipeline.check_translator(xlate, _env)
        elif not Path(xlate).is_file(): raise ValueError('The shader translator is missing from the selected source.')
        if not os.access(spirv_cross, os.X_OK): raise ValueError('SPIRV-Cross is missing from the selected source.')
    pipeline.check_prereqs = check_prereqs
    pipeline.toolchain = lambda *_args, **_kwargs: (('files', [spirv_cross]), *(('tool', ['xcrun', '-sdk', 'macosx', *query])
        for query in (['metal', '--version'], ['metallib', '--version'], ['--show-sdk-version'], ['--show-sdk-build-version'])))
    arm32 = tools.get('arm32Translator', {}).get('sources', {})
    upstream_arm32 = getattr(pipeline, 'ensure_arm32_xlate', None)

    def ensure_arm32_xlate(source_repo, destination, logs):
        """The packaged translator when its sources are the selected source's; otherwise upstream's own build"""
        packaged = ROOT / tools['runtimeFiles'].get('arm32Translator', 'bin/nxnative-arm32-xlate')
        same = arm32 and all((Path(source_repo) / name).is_file() and hashlib.sha256((Path(source_repo) / name).read_bytes()).hexdigest() == digest for name, digest in arm32.items())
        if not (same and packaged.is_file()): return upstream_arm32(source_repo, destination, logs)
        destination.mkdir(parents=True, exist_ok=True)
        return packaged
    if callable(upstream_arm32): pipeline.ensure_arm32_xlate = ensure_arm32_xlate
    host = ROOT / 'bin/nxnative-host'
    upstream_host = pipeline.build_mac_host
    profiles = output / 'profiles'

    def programs_of(game):
        """The programs header() puts in a host's table: the profile, then those its programs key names"""
        import game as gamemod
        return [(0, game)] + [(int(index), gamemod.load(name)) for index, name in game.pairs('programs')] if game.get('programs', '') else [(0, game)]

    def prepare_host(_repo, destination, host_env, _logs, game):
        nonlocal host
        host = ROOT / 'bin/nxnative-host'
        host_env['NXNATIVE_PROFILE'] = str(game.table('game.tsv'))   # the upstream profile, which MacLauncher's game settings read
        host_env['DM_NXNATIVE_PROFILE'] = str(write_profile(profiles / (game.id + '.tsv'), programs_of(game)))
        cache = os.environ.get('NXNATIVE_UPSTREAM_HOST_CACHE')
        if cache and (not host.is_file() or tools.get('nativeSourceRevision') != snapshot['revision']):
            try:
                subprocess.run(['/usr/bin/xcode-select', '-p'], capture_output=True, check=True)
                for tool in ('clang', 'make'): subprocess.run(['/usr/bin/xcrun', '--find', tool], capture_output=True, check=True)
                built = Path(cache) / snapshot['revision'] / game.id / 'dmhost'
                built.parent.mkdir(parents=True, exist_ok=True)
                upstream_env = dict(host_env); upstream_env.pop('DM_NXNATIVE_PROFILE', None)
                upstream_env['PATH'] = os.pathsep.join(part for part in upstream_env['PATH'].split(os.pathsep) if Path(part) != ROOT / 'bin')
                host = upstream_host(_repo, built, upstream_env, _logs, game)
                return host
            except Exception as error:
                event(ev='say', msg='Upstream host build warning; using the packaged host: ' + str(error))
        destination.parent.mkdir(parents=True, exist_ok=True)
        if not destination.is_file() or destination.stat().st_size != host.stat().st_size:
            destination.unlink(missing_ok=True)
            if subprocess.run(['/bin/cp', '-c', str(host), str(destination)], capture_output=True).returncode: shutil.copy2(host, destination)
        return destination
    pipeline.build_mac_host = prepare_host
    original_run, original_programs = pipeline.mac_run, pipeline.write_mac_programs
    run_signature = inspect.signature(original_run)
    launched, base = {}, {}

    def mac_run(*values, **keywords):
        bound = run_signature.bind(*values, **keywords); bound.apply_defaults()
        game, index = bound.arguments['g'], bound.arguments['program_index']
        if index is None or 'profile' not in base:
            profile = write_profile(profiles / (game.id + '.tsv'), programs_of(game))
            if index is None: base['profile'] = profile
        else: profile = base['profile']
        bound.arguments['env'].update(NXNATIVE_PROFILE=str(game.table('game.tsv')), DM_NXNATIVE_PROFILE=str(profile))   # the pipeline prebuild inside mac_run starts the host with this environment
        parts = bound.arguments['parts'] if bound.arguments['parts'] is not None else {}
        bound.arguments['parts'] = parts
        command = original_run(*bound.args, **bound.kwargs)
        parts['env'].update(NXNATIVE_PROFILE=game.table('game.tsv'), DM_NXNATIVE_PROFILE=profile)
        if index is not None: return command
        facts = {key: metadata.get(key) for key in ('format', 'titleId', 'versions', 'selectedUpdate', 'keyRequirement', 'generation')}
        facts['keyRequirement'] = 'none' if keyless else 'encrypted' if metadata.get('encrypted') else 'unknown'
        facts['titleId'] = game.id
        facts['generation'] = generation(bound.arguments['game'], getattr(pipeline, 'pg', None))
        facts['selectedUpdate'] = package or metadata.get('selectedUpdate')
        launched.update(inputFacts=facts, schemaVersion=1, titleId=game.id, sourceRevision=snapshot['revision'], sourceKind=snapshot['kind'], sourceCommittedAt=snapshot.get('committedAt'),
                        nativeToolsVersion=identity, nativeSourceRevision=tools.get('nativeSourceRevision'), nativeSourceCommittedAt=tools.get('nativeSourceCommittedAt'),
                        command=str(host), args=[str(parts['arg'])], cwd=str(parts['cwd']), env={key: str(value) for key, value in parts['env'].items()})
        return command
    pipeline.mac_run = mac_run

    def write_mac_programs(first, runs):
        """programs.tsv without DM_SAVE and DM_TEMP rows: every program keeps the save and temporary folders the launcher gives the first"""
        table = original_programs(first, runs)
        if not table: return table
        lines = Path(table).read_text().splitlines()
        Path(table).write_text('\n'.join(line if line.startswith('#') else '\t'.join(field for field in line.split('\t') if not field.startswith(('DM_SAVE=', 'DM_TEMP=')))
                                         for line in lines) + '\n')
        launched.setdefault('env', {})['DM_PROGRAMS'] = str(table)
        return table
    pipeline.write_mac_programs = write_mac_programs
    argv = [str(source if keyless else inputs), '--platform', 'mac', '--progress', args.progress, '--work-dir', str(output / 'work')]
    if keys: argv += ['--keys', str(keys)]
    if package: argv += ['--package', package]
    if args.language: argv += ['--language', args.language]
    status = pipeline.cli(argv)
    if status: return status
    if not launched.get('command'): raise ValueError('Preparation finished without a launch description.')
    (output / 'launch.json').write_text(json.dumps(launched, ensure_ascii=False, indent=2) + '\n')
    event(ev='prepared',launchFile=str(output / 'launch.json'),titleId=launched['titleId'])
    return 0


def main():
    parser = argparse.ArgumentParser(prog='nxnative')
    parser.add_argument('--version',action='store_true')
    actions = parser.add_subparsers(dest='action')
    inspect = actions.add_parser('inspect'); inspect.add_argument('--input',required=True); inspect.add_argument('--export-elf')
    prep = actions.add_parser('prepare'); prep.add_argument('--input',required=True); prep.add_argument('--output',required=True); prep.add_argument('--keys'); prep.add_argument('--language'); prep.add_argument('--package'); prep.add_argument('--progress',choices=('json','lines','off'),default='json')
    run = actions.add_parser('run'); run.add_argument('--prepared',required=True)
    args = parser.parse_args()
    if args.version:
        print(json.loads((ROOT / 'runtime.json').read_text())['version']); return 0
    if args.action == 'inspect':
        result = inspect_input(args.input)
        if args.export_elf: result['elfPath'] = export_elf(args.input,args.export_elf)
        event(**result); return 0
    if args.action == 'prepare': return prepare(args)
    if args.action == 'run':
        value = json.loads((Path(args.prepared).expanduser().resolve() / 'launch.json').read_text())
        host = ROOT / 'bin/nxnative-host'
        if Path(value['command']).resolve() != host.resolve(): raise ValueError('The prepared host belongs to another runtime.')
        env = environment(); env.update(value['env']); os.chdir(value['cwd']); os.execve(str(host),[str(host),*value['args']],env)
    parser.print_help(); return 0


if __name__ == '__main__':
    try: sys.exit(main())
    except (OSError, ValueError, KeyError) as error:
        event(ev='error',code='preparation-failed',message=str(error)); sys.exit(1)
