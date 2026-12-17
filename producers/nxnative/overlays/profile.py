"""Generic game-profile header for the nxnative tools host.

Upstream builds one host per game: dm/games/game.py header_one writes that game's profile values
into game_profile.h as constants. The tools host serves every game, so this generator collects the
values header_one writes for all profiles of the source and declares them as fields of one table
(upstream's multi-program form, DM_GAME_MULTI) that the host fills at start from the file
DM_NXNATIVE_PROFILE names. A value that only some profiles set is tested by the host's preprocessor
(#ifdef DM_GAME_<key>); those tests become run-time tests of NXNATIVE_HAS_<key>.

usage: profile.py <source root> <output directory>
writes game_profile.h, nxnative_profile_fields.h and profile-keys.json into the output directory and
adapts the host sources under <source root>/dm in place.
"""
import contextlib
import io
import json
import re
import sys
from pathlib import Path

PROGRAMS = 16
LISTS = {'DM_GAME_MODULES': 1, 'DM_GAME_BUILD_MODULES': 2, 'DM_GAME_DISPLAY_VERSIONS': 2}
STRING = re.compile(r'"(?:[^"\\]|\\.)*"')
INTEGER = re.compile(r'(0x[0-9a-fA-F]+|\d+)(ull)?')
DEFINE = re.compile(r'#define (DM_GAME_\w+) (.*)$')
CONDITION = re.compile(r'^\s*#\s*(ifdef|ifndef|if|elif|else|endif)\b\s*(\w*)')
SUFFIXES = {'.c', '.m', '.h', '.inc', '.cpp', '.mm'}


def kind(key, value):
    if key in LISTS:
        if STRING.sub('', value).strip(' \t{},0'): raise ValueError(f'{key}: unsupported list form {value!r}')
        return 'l'
    if STRING.fullmatch(value): return 's'
    match = INTEGER.fullmatch(value)
    if match: return 'u' if match[2] else 'i'
    raise ValueError(f'{key}: unsupported profile value form {value!r}')


def profiles(root):
    sys.path.insert(0, str(root / 'dm/games'))
    import game
    rows, single = {}, []
    for profile in game.all_games():
        quiet = io.StringIO()
        try:
            with contextlib.redirect_stderr(quiet): text = game.header_one(profile)
        except SystemExit as error:
            print(f'{profile.id}: not described by header_one: {error}', file=sys.stderr)
            continue
        rows[profile.id] = {match[1]: match[2] for match in map(DEFINE.match, text.splitlines()) if match}
        if not profile.get('programs', ''): single.append(profile.id)
    if not single: raise ValueError('The source has no game profiles.')
    return rows, min(single)


def describe(rows):
    keys = {}
    for values in rows.values():
        for key, value in values.items():
            spec = keys.setdefault(key, {'kind': kind(key, value), 'field': key[len('DM_GAME_'):].lower(), 'count': 0, 'size': 0})
            if spec['kind'] != kind(key, value): raise ValueError(f'{key}: profiles give it different forms')
            spec['count'] += 1
            if key in LISTS: spec['size'] = max(spec['size'], len(STRING.findall(value)))
    result = {}
    for key, spec in keys.items():
        entry = {'kind': spec['kind'], 'field': spec['field'], 'optional': spec['count'] < len(rows)}
        if key in LISTS:
            group = LISTS[key]
            entry.update(group=group, capacity=max(64 * group, 2 * spec['size'] + group - (2 * spec['size']) % group))
        result[key] = entry
    return result


def header(keys):
    fields = ['int program;']
    for key, spec in keys.items():
        name = spec['field']
        fields.append({'s': f'const char *{name};', 'u': f'uint64_t {name};', 'i': f'int {name};'}.get(spec['kind']) or f'const char *{name}[{spec["capacity"]}];')
        if spec['optional']: fields.append(f'int has_{name};')
    lines = ['// Generated from the nxnative game profiles: the host fills dm_games from DM_NXNATIVE_PROFILE at start', '#pragma once',
             '#include <stddef.h>', '#include <stdint.h>', '#define DM_GAME_MULTI 1', f'#define NXNATIVE_PROGRAMS {PROGRAMS}',
             'typedef struct { ' + ' '.join(fields) + ' } dm_game_t;', 'extern dm_game_t dm_games[NXNATIVE_PROGRAMS];', 'const dm_game_t *dm_game_cur(void);']
    for key, spec in keys.items():
        name = spec['field']
        if spec['kind'] != 'l': lines.append(f'#define {key} (dm_game_cur()->{name})')
        elif spec['group'] == 1: lines.append(f'#define {key} {{' + ', '.join(f'dm_game_cur()->{name}[{index}]' for index in range(spec['capacity'])) + '}')
        else:
            group = spec['group']
            lines.append(f'#define {key} ' + ', '.join('{' + ', '.join(f'dm_game_cur()->{name}[{start + offset}]' for offset in range(group)) + '}'
                                                      for start in range(0, spec['capacity'], group)))
        if spec['optional']: lines.append(f'#define NXNATIVE_HAS_{key[len("DM_GAME_"):]} (dm_game_cur()->has_{name})')
    return '\n'.join(lines) + '\n'


def fields(keys):
    lines = ['// Generated with game_profile.h: the profile values the host reads', '#pragma once', '#include <stddef.h>', '#include "game_profile.h"',
             'typedef struct { const char *key; char kind; size_t offset; long has; unsigned capacity; } nxnative_field;',
             'static const nxnative_field nxnative_fields[] = {']
    for key, spec in keys.items():
        name = spec['field']
        has = f'(long)offsetof(dm_game_t, has_{name})' if spec['optional'] else '-1'
        lines.append(f'    {{"{key}", \'{spec["kind"]}\', offsetof(dm_game_t, {name}), {has}, {spec.get("capacity", 0)}}},')
    return '\n'.join(lines + ['};', '']) + ''


def sources(root):
    return sorted(path for directory in ('dm/host', 'dm/gfx') for path in (root / directory).rglob('*')
                  if path.suffix in SUFFIXES and path.is_file() and 'tests' not in path.relative_to(root).parts)


def referenced(root):
    names = set()
    for path in sources(root): names.update(re.findall(r'\bDM_GAME_[A-Z0-9_]+\b', path.read_text(encoding='utf-8', errors='surrogateescape')))
    return names - {'DM_GAME_MULTI'}


def adapt(root, optional):
    changed = []
    for path in sources(root):
        text = path.read_text(encoding='utf-8', errors='surrogateescape')
        if not any(key in text for key in optional): continue
        out, stack = [], []
        for number, line in enumerate(text.splitlines(keepends=True), 1):
            ending = line[len(line.rstrip('\r\n')):]
            match = CONDITION.match(line)
            where = f'{path.relative_to(root)}:{number}'
            if not match:
                if any(stack) and re.match(r'^\s*#\s*define\b', line): raise ValueError(f'{where}: a definition depends on an optional profile value')
                out.append(line); continue
            directive, name = match[1], match[2]
            if directive in ('if', 'elif') and any(re.search(r'\b' + key + r'\b', line) for key in optional):
                raise ValueError(f'{where}: an expression tests an optional profile value')
            if directive in ('ifdef', 'ifndef') and name in optional:
                stack.append(True); out.append(('if (' + ('!' if directive == 'ifndef' else '') + f'NXNATIVE_HAS_{name[len("DM_GAME_"):]}) {{') + ending)
            elif directive in ('if', 'ifdef', 'ifndef'):
                stack.append(False); out.append(line)
            elif directive == 'elif':
                if not stack or stack[-1]: raise ValueError(f'{where}: an optional profile test has an #elif')
                out.append(line)
            elif directive == 'else':
                if not stack: raise ValueError(f'{where}: unbalanced #else')
                out.append('} else {' + ending if stack[-1] else line)
            else:
                if not stack: raise ValueError(f'{where}: unbalanced #endif')
                out.append('}' + ending if stack.pop() else line)
        if stack: raise ValueError(f'{path.relative_to(root)}: unbalanced conditional')
        result = ''.join(out)
        if result != text:
            path.write_text(result, encoding='utf-8', errors='surrogateescape'); changed.append(str(path.relative_to(root)))
    return changed


def main(argv):
    if len(argv) != 2: raise SystemExit(__doc__)
    root, output = Path(argv[0]).resolve(), Path(argv[1]).resolve()
    rows, build = profiles(root)
    keys = describe(rows)
    # A value no profile sets yet but the host reads under a preprocessor test: header_one writes these as integers (shared_font, device_api)
    for key in sorted(referenced(root) - set(keys)): keys[key] = {'kind': 'i', 'field': key[len('DM_GAME_'):].lower(), 'optional': True}
    optional = [key for key, spec in keys.items() if spec['optional']]
    changed = adapt(root, optional)
    output.mkdir(parents=True, exist_ok=True)
    (output / 'game_profile.h').write_text(header(keys))
    (output / 'nxnative_profile_fields.h').write_text(fields(keys))
    summary = {'schemaVersion': 1, 'programs': PROGRAMS,
               'keys': {key: {name: value for name, value in spec.items() if name != 'field'} for key, spec in keys.items()}}
    (output / 'profile-keys.json').write_text(json.dumps(summary, indent=2) + '\n')
    print(json.dumps({'buildProfile': build, 'keys': len(keys), 'optional': optional, 'adapted': changed}))


if __name__ == '__main__':
    main(sys.argv[1:])
