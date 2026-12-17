# nxnative native tools

[nxnative](https://github.com/seedds/nxnative) is the runtime that MacLauncher uses for Nintendo Switch games. The `nxnative-tools` package built in this repository holds its native parts: an ARM64 native host that serves every game profile, the 32-bit ARM translator, Zstandard and glslang tools, Python dependencies at fixed versions, a Metal tool entry point and the launcher adapters. It requires Apple Silicon and macOS 26 or later, and it contains no Python interpreter or standard library, because MacLauncher provides a compatible CPython in a private environment. MacLauncher's [Nintendo Switch](https://github.com/procrastinine/maclauncher/blob/master/docs/game-types/SWITCH.md) page describes how games use the runtime.

## Upstream source

The upstream nxnative scripts, game profiles, source data and committed tool executables (`nx_extract`, the `dmsh_xlate` shader translator and SPIRV-Cross) are not part of this package. MacLauncher downloads the selected upstream commit separately, or uses a local source directory instead, and the source is passed to the tools as described under [Preparation](#preparation). Each native-tools version records the commit and commit date of the source it was built from in `runtime.json` (`sourceRequirement.nativeSourceRevision`, `nativeSourceCommittedAt`), together with that source's shader chain version.

Earlier self-contained packages, which included source snapshots, were published under the project ID `nxnative`; the current producer publishes only `nxnative-tools`.

## Preparation

When a game is first played, the tools prepare it from its NSP, XCI, NSZ or XCZ application container. Encrypted content needs a local keys file, which is selected separately, and rewritten modules, shader data, generated fonts, logs and saves go in a separate working directory for each application.

A decrypted NUP file or a decrypted dump folder is prepared without a keys file when the selected source provides the upstream `pack_nup.py` and `pack_dump.py` scripts. Each game input is one NUP or one dump, with no other containers beside it. Inspection reads only bounded NUP and dump metadata and reports the title ID, the available update versions and the key requirement; `prepare --package VERSION` selects one of those updates. The package's `runtime.json` declares these routes as the capabilities `keylessInputs` (`nup`, `dump`) and `packageSelection`. The launch record lists the input format, title ID, versions, selected update, key requirement and the Switch generation derived from the source's SDK facts.

MacLauncher passes the selected interpreter and source to the tools in environment variables:

| Variable | Value |
| --- | --- |
| `NXNATIVE_PYTHON` | Resolved isolated Python interpreter |
| `NXNATIVE_SOURCE_ROOT` | Selected source directory |
| `NXNATIVE_SOURCE_REVISION` | Selected source revision |
| `NXNATIVE_SOURCE_COMMITTED_AT` | Commit date of the selected source (optional) |

A downloaded source is identified by its exact upstream commit, and a local source directory by its path and content rather than a Git commit. Inspecting program metadata alone does not need a source.

The package's command adapter checks the layout of the selected source, copies it into a writable workspace keyed by the tools version and the source (as APFS clones where the volume supports them), marks the committed tool executables executable and then runs the upstream script for a Mac build. The selected source tree is not modified. The adapter replaces the script's prerequisite check with one that needs no Xcode, `xcodebuild` or Homebrew: the Python modules, the package's Zstandard and glslang tools, a running Apple Metal compiler, the source's shader translator (`--source-sha`) and its SPIRV-Cross. A multi-program application's `programs.tsv` keeps the save and temporary folders that MacLauncher gives the first program.

### Game profiles

Upstream builds one host for each game from the profile constants that `dm/games/game.py` (`header_one`) writes into `game_profile.h`. The package's host serves every game instead. At build time, `overlays/profile.py` collects the values `header_one` writes for every profile of the pinned source and declares them as one table in upstream's multi-program form (`DM_GAME_MULTI`, `dm_games`, `dm_game_cur()`); values only some profiles set get a presence flag, and the host's preprocessor tests of them become run-time tests. `overlays/profile.c`, compiled into the host, fills the table at start from the file that `DM_NXNATIVE_PROFILE` names and stops with an error on an unknown value or a missing required value. `runtime/profile-keys.json` lists the values, their forms and list capacities.

During preparation the adapter writes that file for the game, and for each program of a multi-program application, from the selected source's `header_one`, and passes it to every host start, including the pipeline prebuild and the program table. A source that writes values the host does not know needs native tools built from a source with those values.

### Shader chain

The host loads only the shader libraries of its own chain version. Before extraction, preparation computes the selected source's chain version with its committed `dmsh_chain.lock`, checks that the source's `dmsh_chain.h` holds it and compares it with the version recorded in `runtime.json`; a different version needs matching native tools. Compatibility is therefore decided by the actual interfaces and the format version, not by a list of allowed source commits. The source's own `own_compilers.py` decides which Metal compiler versions may build the libraries.

### Metal compilation

Every Metal compile runs Apple's Metal compiler with the arguments the upstream tools give it. The package's `bin/xcrun` comes first on the preparation's `PATH` and serves only the macOS SDK. Without `MCL_APPLE_METAL_TOOLCHAIN_ROOT` it passes each request to the system `xcrun`. MacLauncher sets that variable to the root of a verified `Metal.xctoolchain`, downloaded separately from Apple and not part of this package, when no system compiler is available. `xcrun -f metal` and `-f metallib` then name `libexec/metal` and `libexec/metallib`, which run the toolchain's tools; `--show-sdk-path` names a placeholder that those entry points remove, and a compile without an SDK receives the target SDK version declared in `runtime.json` (`requirements.metalCompiler.targetSDKVersion`). The package checks the compiler before preparation.

## Producer

This repository includes the native source as the submodule `sources/nxnative`, fixed at an exact commit, and keeps its own recipes and platform adapters in `producers/nxnative`, where `source.json` and `dependencies.json` select the native inputs. The recipes never modify the submodule checkout, and its source is not included in the runtime release.

Building requires Node 24 or later and the Xcode of the `xcode-27` runner declared in `lib/hosted-runners.mjs`. The host is built with the source's own Makefile for one registered profile, with the generated profile table ahead of that profile's header on the include path. When the build machine has the Apple Metal toolchain, the host's own shaders are embedded compiled; otherwise the host compiles them at run time, as upstream's `host_msl.py` provides. Output archives use the standard [package format](PACKAGES.md#package-tools), under the project `nxnative-tools`.

| Script | Purpose |
| --- | --- |
| `build.mjs` | Creates the full build output, built with Python binaries at fixed versions |
| `package.mjs` | Selects the native runtime files, without the build's Python interpreter or the upstream source tree |
| `refresh-runtime.mjs` | Reuses a verified, compatible native output for adapter changes |

A refresh requires a new version and leaves earlier packages unchanged. It reuses the base runtime only when the base matches the current source pin, platform and native producer inputs; otherwise it runs the full build into the same output.

## GitHub build

The shared [Runtime build workflow](../.github/workflows/runtime-build.yml) uses [build-nxnative.mjs](../tools/build-nxnative.mjs) for the ARM64 tools package. Its registry entry selects the upstream source and the exact glslang and Zstandard sources. CMake and Ninja are declared Homebrew build tools. The build host check compares the runner's Xcode and macOS SDK with that declaration.

```sh
node tools/init-runtime-sources.mjs --project nxnative-tools --version MCLv10
node tools/build-runtime.mjs --project nxnative-tools --arch arm64 \
  --version MCLv10 --work /absolute/path/to/new-work \
  --output /absolute/path/to/new-output
```

The output contains the package declaration and runtime payload. The Python interpreter used to prepare the package and the upstream source stay outside that payload. [Verifying MacLauncher Builds](../VERIFYING.md) describes archive checks and rebuild comparisons.
