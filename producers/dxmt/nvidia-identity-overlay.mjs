import fs from 'node:fs';
import path from 'node:path';

// With DXMT_ENABLE_NVEXT=1 DXMT presents every adapter with NVIDIA's PCI vendor id, so that NVAPI and NGX
// callers accept it. Applications that accept an NVIDIA adapter also check its driver against their own
// minimums and known-defect lists, and read the version in three places: NvAPI, the user-mode driver
// version from IDXGIAdapter::CheckInterfaceSupport, and the adapter's display driver key in the
// Windows registry, where Wine records a version for the Mac GPU's own vendor. Upstream DXMT answers
// NvAPI with 99999, CheckInterfaceSupport with ~0 and leaves the registry to Wine; Unreal Engine then
// reports an NVIDIA driver with known issues. This overlay makes all three report one NVIDIA release
// driver while NVEXT is enabled. The registry values are the session's only: Wine's own DriverVersion is
// kept beside them and put back, and the NVIDIA ProviderName removed, when the last NVEXT process in the
// Wine session ends, and again when DXGI starts with NVEXT off.
// The adapted files remain under DXMT's LGPL-2.1 terms.
export const NVIDIA_DRIVER={release:'581.29',branch:'r580_00'};

export function nvidiaDriverIdentity({release,branch}=NVIDIA_DRIVER){
  const match=/^([1-9][0-9]{2})\.([0-9]{2})$/.exec(release);
  if(!match)throw Error('NVIDIA release driver versions have the form NNN.NN: '+release);
  const digits=match[1]+match[2];
  // Windows driver packages end in the last five digits of the release version: 581.29 is 32.0.15.8129.
  const parts=[32,0,10+Number(digits[0]),Number(digits.slice(1))];
  return {release,branch,nvapi:Number(digits),windows:parts.join('.'),parts};
}

function edit(root,file,before,after,count=1){
  const full=path.join(root,file),text=fs.readFileSync(full,'utf8');
  if(text.split(before).length!==count+1)throw Error('DXMT NVIDIA identity source anchor changed: '+file);
  fs.writeFileSync(full,text.replaceAll(before,after));
}

function header(identity){
  const [a,b,c,d]=identity.parts;
  return `#pragma once
// NVIDIA driver identity reported while DXMT_ENABLE_NVEXT=1: NVIDIA ${identity.release}.
#include <cstdint>

namespace dxmt::nvidia_identity {
constexpr uint32_t nvapi_driver_version = ${identity.nvapi};
constexpr char branch[] = "${identity.branch}";
constexpr wchar_t driver_version[] = L"${identity.windows}";
constexpr uint64_t umd_version = (${a}ull << 48) | (${b}ull << 32) | (${c}ull << 16) | ${d}ull;
constexpr wchar_t provider_name[] = L"NVIDIA";
} // namespace dxmt::nvidia_identity
`;
}

const registry=`// Applications find an adapter's driver key through EnumDisplayDevices, or by matching DriverDesc in the
// display adapter class key, and read its DriverVersion and ProviderName.
static const WCHAR kWineDriverVersion[] = L"DXMTWineDriverVersion";

static bool ReadDriverString(HKEY key, const WCHAR *name, WCHAR (&value)[64]) {
  DWORD type = 0, size = sizeof(value) - sizeof(WCHAR);
  memset(value, 0, sizeof(value));
  return !RegQueryValueExW(key, name, nullptr, &type, (BYTE *)value, &size) && type == REG_SZ;
}

static void WriteDriverString(HKEY key, const WCHAR *name, const WCHAR *value) {
  RegSetValueExW(key, name, 0, REG_SZ, (const BYTE *)value, (DWORD)((wcslen(value) + 1) * sizeof(WCHAR)));
}

static void RecordNvidiaDriverKey(HKEY parent, const WCHAR *path, bool enabled) {
  HKEY key = nullptr;
  if (RegOpenKeyExW(parent, path, 0, KEY_QUERY_VALUE | KEY_SET_VALUE, &key))
    return;
  WCHAR value[64], wine[64];
  if (!RegQueryValueExW(key, L"DriverDesc", nullptr, nullptr, nullptr, nullptr)) {
    if (enabled) {
      if (ReadDriverString(key, L"DriverVersion", value) && wcscmp(value, nvidia_identity::driver_version))
        WriteDriverString(key, kWineDriverVersion, value);
      WriteDriverString(key, L"DriverVersion", nvidia_identity::driver_version);
      WriteDriverString(key, L"ProviderName", nvidia_identity::provider_name);
    } else {
      if (ReadDriverString(key, L"ProviderName", value) && !wcscmp(value, nvidia_identity::provider_name))
        RegDeleteValueW(key, L"ProviderName");
      if (ReadDriverString(key, kWineDriverVersion, wine)) {
        if (ReadDriverString(key, L"DriverVersion", value) && !wcscmp(value, nvidia_identity::driver_version))
          WriteDriverString(key, L"DriverVersion", wine);
        RegDeleteValueW(key, kWineDriverVersion);
      }
    }
  }
  RegCloseKey(key);
}

void RecordNvidiaDriverIdentity(bool enabled) {
  if (enabled) {
    // Wine's desktop process records the display adapters when it starts; the NVIDIA values follow it.
    GetDesktopWindow();
    DISPLAY_DEVICEW device = {sizeof(device)};
    static const WCHAR machine[] = L"\\\\Registry\\\\Machine\\\\";
    for (DWORD i = 0; EnumDisplayDevicesW(nullptr, i, &device, 0); i++, device.cb = sizeof(device)) {
      if (!_wcsnicmp(device.DeviceKey, machine, ARRAYSIZE(machine) - 1))
        RecordNvidiaDriverKey(HKEY_LOCAL_MACHINE, device.DeviceKey + ARRAYSIZE(machine) - 1, true);
    }
  }
  HKEY adapters = nullptr;
  if (RegOpenKeyExW(HKEY_LOCAL_MACHINE,
                    L"SYSTEM\\\\CurrentControlSet\\\\Control\\\\Class\\\\{4d36e968-e325-11ce-bfc1-08002be10318}", 0,
                    KEY_ENUMERATE_SUB_KEYS, &adapters))
    return;
  WCHAR name[64];
  DWORD size = ARRAYSIZE(name);
  for (DWORD i = 0; !RegEnumKeyExW(adapters, i, name, &size, nullptr, nullptr, nullptr, nullptr);
       i++, size = ARRAYSIZE(name))
    RecordNvidiaDriverKey(adapters, name, enabled);
  RegCloseKey(adapters);
}

// Every process that reports the NVIDIA identity holds one count of a semaphore named in the Wine session;
// the process that releases the last count puts Wine's own values back.
static std::once_flag identity_user_once;
static HANDLE identity_users = nullptr;

void HoldNvidiaDriverIdentity() {
  std::call_once(identity_user_once, [] {
    identity_users = CreateSemaphoreW(nullptr, 0, 0x7fffffff, L"dxmt-nvidia-driver-identity");
    if (identity_users)
      ReleaseSemaphore(identity_users, 1, nullptr);
  });
  RecordNvidiaDriverIdentity(true);
}

static void ReleaseNvidiaDriverIdentity() {
  if (!identity_users)
    return;
  LONG others = 0;
  WaitForSingleObject(identity_users, 0);
  if (ReleaseSemaphore(identity_users, 1, &others))
    WaitForSingleObject(identity_users, 0);
  if (!others)
    RecordNvidiaDriverIdentity(false);
  CloseHandle(identity_users);
  identity_users = nullptr;
}

static void InitializeVendorExtensionNV() {`;

export function applyNvidiaIdentityOverlay(root,driver=NVIDIA_DRIVER){
  const identity=nvidiaDriverIdentity(driver);
  fs.writeFileSync(path.join(root,'include/dxmt_nvidia_identity.h'),header(identity));
  edit(root,'src/dxgi/dxgi_interfaces.h','extern VendorExtension g_extension_enabled;\n',
    'extern VendorExtension g_extension_enabled;\n#ifdef _WIN32\nvoid HoldNvidiaDriverIdentity();\n#endif\n');
  edit(root,'src/dxgi/dxgi.cpp','#include "winemetal.h"\n','#include "winemetal.h"\n#include "dxmt_nvidia_identity.h"\n#include <cstring>\n#include <wchar.h>\n');
  edit(root,'src/dxgi/dxgi.cpp','static void InitializeVendorExtensionNV() {',registry);
  edit(root,'src/dxgi/dxgi.cpp','    RegDeleteValueW(key3, name2);\n','    RegDeleteValueW(key3, name2);\n    RecordNvidiaDriverIdentity(false);\n');
  edit(root,'src/dxgi/dxgi.cpp',`  if (reason != DLL_PROCESS_ATTACH)
    return TRUE;
`,`  if (reason == DLL_PROCESS_DETACH)
    ReleaseNvidiaDriverIdentity();
  if (reason != DLL_PROCESS_ATTACH)
    return TRUE;
`);
  edit(root,'src/dxgi/dxgi_factory.cpp',`                                                void **ppFactory) {
  try {
`,`                                                void **ppFactory) {
  try {
#ifdef _WIN32
    if (g_extension_enabled == VendorExtension::Nvidia)
      HoldNvidiaDriverIdentity();
#endif
`);
  edit(root,'src/dxgi/dxgi_adapter.cpp','#include "dxgi_options.hpp"\n','#include "dxgi_options.hpp"\n#include "dxmt_nvidia_identity.h"\n');
  edit(root,'src/dxgi/dxgi_adapter.cpp','      umd_version->QuadPart = ~0ull;',
    '      umd_version->QuadPart = g_extension_enabled == VendorExtension::Nvidia ? nvidia_identity::umd_version : ~0ull;');
  edit(root,'src/nvapi/nvapi.cpp','#include "nvapi_lite_common.h"\n','#include "nvapi_lite_common.h"\n#include "dxmt_nvidia_identity.h"\n');
  edit(root,'src/nvapi/nvapi.cpp','std::string build_str = std::format("r{}_000", NVAPI_SDK_VERSION);','std::string build_str = nvidia_identity::branch;',2);
  edit(root,'src/nvapi/nvapi.cpp','  *pDriverVersion = 99999;','  *pDriverVersion = nvidia_identity::nvapi_driver_version;');
  edit(root,'src/nvapi/nvapi.cpp','  pVersion->drvVersion = 99999;','  pVersion->drvVersion = nvidia_identity::nvapi_driver_version;');
  return identity;
}
