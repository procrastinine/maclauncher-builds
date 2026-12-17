const { upstreamRevision } = require("../../../../../../lib/projects.mjs");
const {addLicense,addLicenses} = require('../../../../../../lib/licenses.mjs');
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Native = require('../../../../../../lib/package-format.cjs');
const Source = require("../../shared/runtime/pinned-native-build");
const BuildTools = require("../../shared/runtime/native-build-tools");
// SDL3 is the shared release archive declared once for every Builds recipe.
const sdl3 = require("../../../../../dependencies/sdl3.json");
// The compiler and reference packages are declared build inputs (the fna build record's archives).
const archives = require("./archives.json");
const { throwIfAborted } = require('../../../../../../lib/abort.cjs');

const PROFILE = "26.12-MCLv9";
const FNA_REVISION = upstreamRevision("fna", "fna");
const FNA3D_REVISION = upstreamRevision("fna", "fna3d");
const DOTNET_VERSION = "8.0.32";
// originalGamePaths: the host requires MACLAUNCHER_FNA_GAME_ROOT, honors
// _ASSEMBLY_ROOT and _USE_RUNTIME_FRAMEWORK and presents the game as the entry
// assembly. Its records carry launcher contract 2 (projects/downloadable.json).
const CAPABILITIES = Object.freeze({ originalGamePaths: true });
const PACKAGES = Object.freeze({
  compiler: archives.compiler,
  references: archives.references,
  sdl: { filename: path.basename(sdl3.url), url: sdl3.url, sha256: sdl3.sha256 },
  ...BuildTools.PACKAGES
});

function frameworkFiles(root) {
  const project = fs.readFileSync(path.join(root, "FNA.Core.csproj"), "utf8");
  const files = [...project.matchAll(/<Compile Include="([^"]+)"/g)].map(match => {
    const relative = match[1].replace(/\\/g, "/");
    if (path.isAbsolute(relative) || relative.split("/").some(part => part === "..")) throw new Error("Unsafe FNA compile input.");
    const file = path.join(root, relative);
    if (!fs.statSync(file).isFile()) throw new Error("Pinned FNA compile input is missing.");
    return file;
  });
  if (!files.length) throw new Error("Invalid FNA compile inventory.");
  return files;
}
function frameworkResources(root) {
  const project = fs.readFileSync(path.join(root, "FNA.Core.csproj"), "utf8");
  const names = new Set();
  const resources = [...project.matchAll(/<EmbeddedResource Include="([^"]+)">\s*<LogicalName>([^<]+)<\/LogicalName>\s*<\/EmbeddedResource>/g)].map(match => {
    const relative = match[1].replace(/\\/g, "/"), name = match[2];
    if (path.isAbsolute(relative) || relative.split("/").some(part => part === "..") ||
        !/^[A-Za-z_][A-Za-z0-9_.]*$/.test(name) || names.has(name)) throw new Error("Unsafe or duplicate FNA resource input.");
    names.add(name);
    const file = path.join(root, relative);
    if (!fs.statSync(file).isFile()) throw new Error("Pinned FNA shader resource is missing.");
    return { file, name };
  });
  if (!resources.length) throw new Error("Invalid FNA embedded resource inventory.");
  return resources;
}
// Release versions as each pinned source declares them.
function sourceVersions(root) {
  const declared = (file, pattern) => {
    const match = pattern.exec(fs.readFileSync(path.join(root, file), "utf8"));
    if (!match) throw new Error("Pinned source " + file + " has no version declaration.");
    return match[1];
  };
  const header = (file, prefix) => ["MAJOR", "MINOR"].map(part => declared(file, new RegExp("#define " + prefix + "_" + part + "_VERSION\\s+(\\d+)"))).join(".");
  return { framework: declared("src/Properties/AssemblyInfo.cs", /\[assembly: AssemblyVersion\("(\d+(?:\.\d+){1,3})"\)\]/),
    fna3d: header("lib/FNA3D/include/FNA3D.h", "FNA3D"), faudio: header("lib/FAudio/include/FAudio.h", "FAUDIO") };
}
function applyOpenGLPolicy(root) {
  const file = path.join(root, "lib", "FNA3D", "src", "FNA3D_Driver_OpenGL.c");
  const original = fs.readFileSync(file, "utf8");
  const needle = "SDL_GL_SetAttribute(SDL_GL_ACCELERATED_VISUAL, 1);";
  if (original.split(needle).length !== 2) throw new Error("Pinned FNA3D software OpenGL overlay no longer matches its source.");
  fs.writeFileSync(file, original.replace(needle,
    'SDL_GL_SetAttribute(SDL_GL_ACCELERATED_VISUAL, SDL_getenv("MACLAUNCHER_ALLOW_SOFTWARE_OPENGL") && SDL_strcmp(SDL_getenv("MACLAUNCHER_ALLOW_SOFTWARE_OPENGL"), "1") == 0 ? 0 : 1);'));
}
function applyGameIdentity(root) {
  const file = path.join(root, "src/FNAPlatform/SDL3_FNAPlatform.cs");
  let text = fs.readFileSync(file, "utf8");
  const replace = (before, after) => {
    if (text.split(before).length !== 2) throw new Error("Pinned FNA game identity boundary changed.");
    text = text.replace(before, after);
  };
  replace("// This _should_ be the first real SDL call we make...", 'string gameName = Environment.GetEnvironmentVariable("MACLAUNCHER_GAME_NAME");\n\t\t\tif (!String.IsNullOrEmpty(gameName)) SDL.SDL_SetAppMetadataProperty("SDL.app.metadata.name", gameName);\n\t\t\t// This _should_ be the first real SDL call we make...');
  replace("string title = MonoGame.Utilities.AssemblyHelper.GetDefaultWindowTitle();", 'string gameTitle = Environment.GetEnvironmentVariable("MACLAUNCHER_GAME_NAME");\n\t\t\tstring title = String.IsNullOrEmpty(gameTitle) ? MonoGame.Utilities.AssemblyHelper.GetDefaultWindowTitle() : gameTitle;');
  replace("INTERNAL_SetIcon(sdlWindow, title);", "INTERNAL_SetIcon(sdlWindow, MonoGame.Utilities.AssemblyHelper.GetDefaultWindowTitle());");
  fs.writeFileSync(file, text);
}
function applyNativeIdentity(root) {
  const file=path.join(root,"src/video/cocoa/SDL_cocoaevents.m"),text=fs.readFileSync(file,"utf8"),anchor="        if (NSApp == nil) {";
  if(text.split(anchor).length!==2)throw new Error("Pinned FNA Cocoa startup boundary changed.");
  let patched=text.replace(anchor,'        const char *game_name = SDL_getenv("MACLAUNCHER_GAME_NAME");\n        if (game_name && *game_name) {\n            NSString *name = [NSString stringWithUTF8String:game_name];\n            if (name.length) NSProcessInfo.processInfo.processName = name;\n        }\n'+anchor);
  if (patched.split('[SDL3Application sharedApplication];').length !== 2) throw new Error('Pinned FNA Cocoa application creation boundary changed.');
  patched=patched.replace('[SDL3Application sharedApplication];','[SDL3Application sharedApplication];\n            const char *artwork = SDL_getenv("MACLAUNCHER_GAME_ICON");\n            NSImage *image = artwork && *artwork ? [[NSImage alloc] initWithContentsOfFile:[NSString stringWithUTF8String:artwork]] : nil;\n            if (image) NSApp.applicationIconImage = image;');
  fs.writeFileSync(file,patched);
  const iconFile=path.join(root,"src/video/cocoa/SDL_cocoawindow.m"),icons=fs.readFileSync(iconFile,"utf8"),iconAnchor="NSImage *nsimage = Cocoa_CreateImage(icon);";
  if(icons.split(iconAnchor).length!==2)throw new Error("Pinned FNA Cocoa icon boundary changed.");
  fs.writeFileSync(iconFile,icons.replace(iconAnchor,'const char *artwork = SDL_getenv("MACLAUNCHER_GAME_ICON");\n        NSImage *nsimage = artwork && *artwork ? [[NSImage alloc] initWithContentsOfFile:[NSString stringWithUTF8String:artwork]] : nil;\n        if (!nsimage) nsimage = Cocoa_CreateImage(icon);'));
}
function writeCompilerResponse(file, { sources, references, resources = [], output, target = "library", unsafe = false, define = "" }) {
  // Roslyn response files have their own quote syntax; never pass shell commands.
  if ([...sources, ...references, ...resources.map(resource => resource.file), output].some(value => /[\r\n"]/.test(value)) ||
      resources.some(resource => !/^[A-Za-z_][A-Za-z0-9_.]*$/.test(resource.name))) throw new Error("Compiler paths contain unsupported characters.");
  const quote = value => '"' + value + '"';
  const lines = ["/nologo", `/target:${target}`, "/langversion:9", "/nullable:enable", "/nostdlib+", `/out:${quote(output)}`,
    ...(unsafe ? ["/unsafe+"] : []), ...(define ? [`/define:${define}`] : []),
    ...references.map(reference => `/reference:${quote(reference)}`),
    ...resources.map(resource => `/resource:${quote(resource.file)},${resource.name}`), ...sources.map(quote)];
  fs.writeFileSync(file, lines.join("\n") + "\n");
}
function runtimeConfig() {
  return { runtimeOptions: { tfm: "net8.0", framework: { name: "Microsoft.NETCore.App", version: DOTNET_VERSION }, rollForward: "Disable" } };
}
function hostDependencies() {
  // Without a deps file the CLR trusts every DLL beside the host and binds this
  // package's FNA.dll before the host can select a game's own framework.
  const target = ".NETCoreApp,Version=v8.0", host = "MacLauncherFnaHost/1.0.0";
  return { runtimeTarget: { name: target }, targets: { [target]: { [host]: { runtime: { "MacLauncherFnaHost.dll": {} } } } },
    libraries: { [host]: { type: "project", serviceable: false, sha512: "" } } };
}
function stageAbiSource(source, destination) {
  const original = fs.readFileSync(source, "utf8");
  // Current FNA intentionally has no Xbox Live services. The upstream Game
  // facade still forwards GamerServicesComponent; omit this unsupported type
  // only in the private build input. Games using those services are rejected.
  const filtered = original.replace(/^\[assembly: TypeForwardedToAttribute\(typeof\(Microsoft\.Xna\.Framework\.GamerServices\.GamerServicesComponent\)\)\]\r?\n/gm, "");
  fs.writeFileSync(destination, filtered);
}
const { resolveBuildTool } = BuildTools;

/** Compile FNA, its managed host and native libraries into the unpacked runtime. */
async function compileRuntime({ unpacked, pin, logger, signal, sourcePath, fna3dSourcePath, dependencies = {} }) {
  if (pin.version !== PROFILE || process.arch !== "arm64" || process.platform !== "darwin") throw new Error("This FNA runtime requires an Apple Silicon Mac.");
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "maclauncher-fna-build-"));
  const logRoot = path.join(path.dirname(path.dirname(unpacked)), "build-logs");
  fs.mkdirSync(logRoot, { recursive: true });
  const logPath = path.join(logRoot, PROFILE + "-" + Date.now() + ".log");
  const run = dependencies.runBuildCommand || Source.runBuildCommand;
  const download = dependencies.downloadToFile;
  fs.writeFileSync(logPath, `FNA ${FNA_REVISION}\nProfile ${PROFILE}\n`);
  try {
    async function packageArchive(key, destination) {
      const item = PACKAGES[key], archive = path.join(temporary, item.filename);
      logger?.info?.(`[fna] downloading ${item.filename}`);
      await download(item.url, archive, { signal });
      throwIfAborted(signal);
      if (Native.hashFile(archive) !== item.sha256) throw new Error(`${item.filename} failed its SHA-256 check.`);
      fs.mkdirSync(destination, { recursive: true });
      await run(item.filename.endsWith(".zip") ? "/usr/bin/ditto" : "/usr/bin/tar",
        item.filename.endsWith(".zip") ? ["-x", "-k", archive, destination] : ["-xzf", archive, "-C", destination], { logPath, signal });
    }
    // Compiler installation is owned by macOS; probe it before any auxiliary
    // downloads. CMake/Ninja have portable publisher releases when absent.
    await run("/usr/bin/xcrun", ["--find", "clang"], { logPath, signal });
    await run("/usr/bin/xcrun", ["--show-sdk-path"], { logPath, signal });
    const toolOptions = { findBuildTool: dependencies.findBuildTool || Source.findBuildTool, packageArchive, temporary };
    const cmake = await resolveBuildTool("cmake", toolOptions);
    const ninja = await resolveBuildTool("ninja", toolOptions);
    const framework = path.join(temporary, "framework");
    const checkout = sourcePath || path.resolve(__dirname, "../../../external/FNA");
    const source = await Source.pinnedFiles(checkout, FNA_REVISION, { signal });
    Source.stagePinnedFiles(checkout, source.files, framework);
    const fna3dCheckout = fna3dSourcePath || path.resolve(__dirname, "../../../external/source-revisions/fna3d");
    const fna3d = await Source.pinnedFiles(fna3dCheckout, FNA3D_REVISION, { signal });
    fs.rmSync(path.join(framework, "lib/FNA3D"), { recursive: true, force: true });
    Source.stagePinnedFiles(fna3dCheckout, fna3d.files, path.join(framework, "lib/FNA3D"));
    const compiler = path.join(temporary, "compiler"), referencePack = path.join(temporary, "reference-pack"), sdlSource = path.join(temporary, "sdl-source");
    await packageArchive("compiler", compiler);
    await packageArchive("references", referencePack);
    await packageArchive("sdl", sdlSource);
    const referenceRoot = path.join(referencePack, "ref", "net8.0");
    const references = fs.readdirSync(referenceRoot).filter(name => name.endsWith(".dll")).map(name => path.join(referenceRoot, name));
    const configPath = path.join(temporary, "compiler.runtimeconfig.json");
    fs.writeFileSync(configPath, JSON.stringify(runtimeConfig()));
    const dotnet = path.join(unpacked, "dotnet"), csc = path.join(compiler, "tasks", "netcore", "bincore", "csc.dll");
    async function compile(sources, output, extra = {}) {
      const response = path.join(temporary, path.basename(output) + ".rsp");
      writeCompilerResponse(response, { sources, references, output, ...extra });
      await run(dotnet, ["exec", "--runtimeconfig", configPath, csc, "@" + response], { logPath, signal });
    }
    applyGameIdentity(framework);
    const embeddedResources = frameworkResources(framework);
    await compile(frameworkFiles(framework), path.join(unpacked, "FNA.dll"), { unsafe: true, define: "NET;NET8_0;NETCOREAPP", resources: embeddedResources });
    const hostSource = path.resolve(__dirname, "../overlays/ManagedHost.cs");
    const stagedHost = path.join(temporary, "ManagedHost.cs");
    fs.copyFileSync(hostSource, stagedHost);
    await compile([stagedHost], path.join(unpacked, "MacLauncherFnaHost.dll"), { target: "exe" });
    fs.writeFileSync(path.join(unpacked, "MacLauncherFnaHost.runtimeconfig.json"), JSON.stringify(runtimeConfig()));
    fs.writeFileSync(path.join(unpacked, "MacLauncherFnaHost.deps.json"), JSON.stringify(hostDependencies()));
    const abiRoot = path.join(unpacked, "abi"); fs.mkdirSync(abiRoot);
    const supportedAbi = ["Microsoft.Xna.Framework.cs", "Microsoft.Xna.Framework.Game.cs", "Microsoft.Xna.Framework.Graphics.cs",
      "Microsoft.Xna.Framework.Video.cs", "Microsoft.Xna.Framework.Xact.cs", "Microsoft.Xna.Framework.Input.Touch.cs", "Microsoft.Xna.Framework.Storage.cs"];
    for (const name of supportedAbi) {
      const file = path.join(temporary, name + ".rsp"), output = path.join(abiRoot, name.replace(/\.cs$/, ".dll"));
      const stagedSource = path.join(temporary, name);
      stageAbiSource(path.join(framework, "abi", name), stagedSource);
      writeCompilerResponse(file, { sources: [stagedSource], references: [...references, path.join(unpacked, "FNA.dll")], output });
      await run(dotnet, ["exec", "--runtimeconfig", configPath, csc, "@" + file], { logPath, signal });
    }
    applyOpenGLPolicy(framework);
    const nativePrefix = path.join(temporary, "native");
    const env = { ...process.env, PATH: [path.dirname(cmake), path.dirname(ninja), process.env.PATH || ""].join(path.delimiter) };
    async function cmakeLibrary(source, name, extra = []) {
      const output = path.join(temporary, "build-" + name);
      await run(cmake, ["-S", source, "-B", output, "-G", "Ninja", "-DCMAKE_BUILD_TYPE=Release",
        "-DCMAKE_MAKE_PROGRAM=" + ninja,
        "-DCMAKE_POLICY_VERSION_MINIMUM=3.5", "-DCMAKE_OSX_DEPLOYMENT_TARGET=13.0",
        "-DCMAKE_INSTALL_PREFIX=" + nativePrefix, "-DCMAKE_PREFIX_PATH=" + nativePrefix,
        "-DCMAKE_INSTALL_RPATH=@loader_path", ...extra], { logPath, signal, env });
      await run(cmake, ["--build", output, "--parallel", "4"], { logPath, signal, env });
      await run(cmake, ["--install", output], { logPath, signal, env });
    }
    const sdlRoot = path.join(sdlSource, "SDL3-3.4.18"), fna3dRoot = path.join(framework, "lib", "FNA3D"), faudioRoot = path.join(framework, "lib", "FAudio");
    applyNativeIdentity(sdlRoot);
    await cmakeLibrary(sdlRoot, "sdl", ["-DSDL_SHARED=ON", "-DSDL_STATIC=OFF", "-DSDL_TESTS=OFF", "-DSDL_TEST_LIBRARY=OFF", "-DSDL_EXAMPLES=OFF"]);
    await cmakeLibrary(fna3dRoot, "fna3d", ["-DBUILD_SDL3=ON", "-DBUILD_TESTS=OFF"]);
    await cmakeLibrary(faudioRoot, "faudio", ["-DBUILD_SDL3=ON", "-DBUILD_TESTS=OFF", "-DBUILD_UTILS=OFF"]);
    const nativeRoot = path.join(unpacked, "native", "lib"); fs.mkdirSync(nativeRoot, { recursive: true });
    for (const name of fs.readdirSync(path.join(nativePrefix, "lib")).filter(name => name.endsWith(".dylib"))) {
      const from = path.join(nativePrefix, "lib", name), to = path.join(nativeRoot, name);
      fs.copyFileSync(from, to);
      await run("/usr/bin/codesign", ["--force", "--sign", "-", to], { logPath, signal });
    }
    return { unpacked, temporary, framework, fna3dRoot, faudioRoot, sdlRoot, embeddedResources };
  } catch (error) { fs.rmSync(temporary, { recursive: true, force: true }); throw error; }
}

/** Add the notices and the fna-runtime.json profile the app reads to a compiled runtime. */
function describeRuntime({ unpacked, temporary, framework, fna3dRoot, faudioRoot, sdlRoot, embeddedResources }) {
  try {
    const files = Native.fileInventory(unpacked);

    addLicenses(unpacked, "FNA", framework);
    addLicenses(unpacked, "FNA3D", fna3dRoot);
    addLicenses(unpacked, "FAudio", faudioRoot);
    addLicenses(unpacked, "SDL3", sdlRoot);
    addLicense(unpacked, ".NET runtime", path.join(unpacked, "LICENSE.txt"));
    addLicense(unpacked, ".NET runtime third-party notices", path.join(unpacked, "ThirdPartyNotices.txt"));
    addLicenses(unpacked, "FAudio C#", path.join(framework, "lib/FAudio/csharp"));
    addLicenses(unpacked, "MojoShader", path.join(fna3dRoot, "MojoShader"));
    addLicenses(unpacked, "SDL2-CS", path.join(framework, "lib/SDL2-CS"));
    addLicenses(unpacked, "SDL3-CS", path.join(framework, "lib/SDL3-CS"));
    addLicenses(unpacked, "Theorafile C#", path.join(framework, "lib/Theorafile/csharp"));
    addLicenses(unpacked, "dav1dfile", path.join(framework, "lib/dav1dfile"));
    addLicenses(unpacked, "FNA stock effects", path.join(framework, "src/Graphics/Effect/StockEffects"));
    addLicenses(unpacked, "SDL3 HIDAPI", path.join(sdlRoot, "src/hidapi"));
    addLicense(unpacked, "SDL3 HIDAPI authors", path.join(sdlRoot, "src/hidapi/AUTHORS.txt"));
    addLicenses(unpacked, "SDL3 yuv2rgb", path.join(sdlRoot, "src/video/yuv2rgb"));
    addLicense(unpacked, "SDL3 libm e_log", path.join(sdlRoot, "src/libm/e_log.c"));
    addLicense(unpacked, "SDL3 libm", path.join(sdlRoot, "src/libm/math_libm.h"));
    addLicense(unpacked, "FNA3D stb_image", path.join(__dirname, "licenses/LICENSE-FNA3D-stb-image.txt"));
    addLicense(unpacked, "FNA3D stb_image_write", path.join(__dirname, "licenses/LICENSE-FNA3D-stb-image-write.txt"));
    addLicense(unpacked, "FAudio stb", path.join(__dirname, "licenses/LICENSE-FAudio-stb.txt"));
    addLicense(unpacked, "FAudio stb_vorbis", path.join(__dirname, "licenses/LICENSE-FAudio-stb-vorbis.txt"));
    const versions = sourceVersions(framework);
    fs.writeFileSync(path.join(unpacked, "fna-runtime.json"), JSON.stringify({ profile: PROFILE, frameworkVersion: versions.framework,
      dotnetVersion: DOTNET_VERSION, upstreamRevision: FNA_REVISION, architecture: "arm64",
      capabilities: CAPABILITIES,
      nativeVersions: { sdl: "3.4.18", fna3d: versions.fna3d, faudio: versions.faudio },
      nativeSources: { fna3d: { revision: FNA3D_REVISION } },
      embeddedResources: embeddedResources.map(resource => ({ name: resource.name, sha256: Native.hashFile(resource.file) })),
      videoSupport: false, files: Object.fromEntries([...new Set(files)].map(file => [file, Native.hashFile(path.join(unpacked, file))])) }, null, 2));
  } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
}


module.exports = { PROFILE, FNA_REVISION, FNA3D_REVISION, DOTNET_VERSION, PACKAGES, compileRuntime, describeRuntime,
  __test: { sourceVersions, applyNativeIdentity, applyGameIdentity, frameworkFiles, frameworkResources, applyOpenGLPolicy, stageAbiSource, resolveBuildTool, writeCompilerResponse, runtimeConfig, hostDependencies, CAPABILITIES } };
