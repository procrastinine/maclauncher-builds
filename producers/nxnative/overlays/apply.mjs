import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const owned = path.dirname(fileURLToPath(import.meta.url));

// The tools host serves every game: profile.py declares the profile values of all games as one table and
// turns the host's preprocessor tests of optional values into run-time tests; profile.c fills the table.
// The Makefile compiles dm/host/hle_*.c, and the generated directory precedes the per-game header on the
// include path.
export function applyOverlays(root, {python, generated}) {
    fs.rmSync(generated, {recursive:true, force:true});
    const env = {...process.env, PYTHONDONTWRITEBYTECODE:'1'};
    delete env.DM_GAMES_DIR; delete env.DM_GAMES_FIRST;
    const summary = JSON.parse(execFileSync(python, ['-I', '-B', path.join(owned, 'profile.py'), root, generated],
        {encoding:'utf8', env}).trim().split('\n').pop());
    fs.copyFileSync(path.join(owned, 'profile.c'), path.join(root, 'dm/host/hle_nxnative_profile.c'));
    return summary;
}
