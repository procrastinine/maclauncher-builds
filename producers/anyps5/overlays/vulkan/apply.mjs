import fs from 'node:fs';
import path from 'node:path';

const driver = 'core/libs/prx/libSceAgcDriver/Execution/src/VulkanDevice.cpp';
const display = 'core/libs/prx/libSceVideoOut/src/DisplayWindow.cpp';
const header = 'core/libs/prx/libSceAgcDriver/Execution/include/VulkanLibrary.hpp';
const include = '#include "prx/libSceAgcDriver/Execution/include/VulkanLibrary.hpp"\n';

function replaceOnce(text, before, after, file) {
    if (text.indexOf(before) < 0 || text.indexOf(before) !== text.lastIndexOf(before)) {
        throw Error('AnyPS5 Vulkan overlay does not match ' + file);
    }
    return text.replace(before, after);
}

export function adaptVulkanSources(sourceRoot) {
    let device = fs.readFileSync(path.join(sourceRoot, driver), 'utf8');
    device = include + device;
    // The device and the resident driver instance load the library selected for the process.
    device = replaceOnce(device, `#ifdef _WIN32
constexpr const char* VulkanLoaderName = "vulkan-1.dll";
#elif defined(__APPLE__)
constexpr const char* VulkanLoaderName = "libvulkan.1.dylib";
#else
constexpr const char* VulkanLoaderName = "libvulkan.so.1";
#endif

`, '', driver);
    device = replaceOnce(device, '    void* const library = SDL_LoadObject(VulkanLoaderName);',
        '    void* const library = SDL_LoadObject(AnyPS5VulkanLibraryPath());', driver);
    device = replaceOnce(device, '    state->library = SDL_LoadObject(VulkanLoaderName);',
        '    state->library = SDL_LoadObject(AnyPS5VulkanLibraryPath());', driver);
    // The resident instance requests portability enumeration only when the selected library reports it.
    device = replaceOnce(device, `#ifdef __APPLE__
    const char* const portability = VK_KHR_PORTABILITY_ENUMERATION_EXTENSION_NAME;
    create.flags |= VK_INSTANCE_CREATE_ENUMERATE_PORTABILITY_BIT_KHR;
    create.enabledExtensionCount = 1;
    create.ppEnabledExtensionNames = &portability;
#endif
`, `    const char* const portability = VK_KHR_PORTABILITY_ENUMERATION_EXTENSION_NAME;
    const auto enumerateResidentExtensions = instanceProc == nullptr ? nullptr : reinterpret_cast<PFN_vkEnumerateInstanceExtensionProperties>(instanceProc(VK_NULL_HANDLE, "vkEnumerateInstanceExtensionProperties"));
    std::uint32_t residentExtensionCount = 0;
    std::vector<VkExtensionProperties> residentExtensions;
    if (enumerateResidentExtensions != nullptr && enumerateResidentExtensions(nullptr, &residentExtensionCount, nullptr) == VK_SUCCESS) {
        residentExtensions.resize(residentExtensionCount);
        if (enumerateResidentExtensions(nullptr, &residentExtensionCount, residentExtensions.data()) != VK_SUCCESS) residentExtensionCount = 0;
        residentExtensions.resize(residentExtensionCount);
    }
    if (std::any_of(residentExtensions.begin(), residentExtensions.end(), [&](const auto& item) { return std::strcmp(item.extensionName, portability) == 0; })) {
        create.flags |= VK_INSTANCE_CREATE_ENUMERATE_PORTABILITY_BIT_KHR;
        create.enabledExtensionCount = 1;
        create.ppEnabledExtensionNames = &portability;
    }
`, driver);
    const enumeration = `        std::uint32_t availableCount = 0;
        const auto enumerateExtensions = state->InstanceFunction<PFN_vkEnumerateInstanceExtensionProperties>("vkEnumerateInstanceExtensionProperties");
        check(enumerateExtensions(nullptr, &availableCount, nullptr), "vkEnumerateInstanceExtensionProperties");
        std::vector<VkExtensionProperties> available(availableCount);
        check(enumerateExtensions(nullptr, &availableCount, available.data()), "vkEnumerateInstanceExtensionProperties");
`;
    device = replaceOnce(device, enumeration, '', driver);
    device = replaceOnce(device, '    std::vector<const char*> instanceExtensions;\n',
        '    std::vector<const char*> instanceExtensions;\n' + enumeration.replace(/^    /gm, ''), driver);
    const instanceStart = device.indexOf('    std::vector<const char*> instanceExtensions;');
    const instanceEnd = device.indexOf('    const VkResult instanceResult = state->InstanceFunction<PFN_vkCreateInstance>');
    device = device.slice(0, instanceStart) + device.slice(instanceStart, instanceEnd).replace(/\bavailableCount\b/g, 'availableInstanceExtensionCount').replace(/\bavailable\b/g, 'availableInstanceExtensions') + device.slice(instanceEnd);
    // Portability enumeration is requested only when the selected library reports it.
    device = replaceOnce(device, `#ifdef __APPLE__
    instanceExtensions.push_back(VK_KHR_PORTABILITY_ENUMERATION_EXTENSION_NAME);
    create.flags |= VK_INSTANCE_CREATE_ENUMERATE_PORTABILITY_BIT_KHR;
#endif
`, `    if (std::any_of(availableInstanceExtensions.begin(), availableInstanceExtensions.end(), [](const auto& item) { return std::strcmp(item.extensionName, VK_KHR_PORTABILITY_ENUMERATION_EXTENSION_NAME) == 0; })) {
        instanceExtensions.push_back(VK_KHR_PORTABILITY_ENUMERATION_EXTENSION_NAME);
        create.flags |= VK_INSTANCE_CREATE_ENUMERATE_PORTABILITY_BIT_KHR;
    }
`, driver);

    let window = include + fs.readFileSync(path.join(sourceRoot, display), 'utf8');
    window = replaceOnce(window, '    AgcDriverLockVulkanLoader_nid_postfix();', `    const char* vulkanLibrary = AnyPS5VulkanLibraryPath();
    AgcDriverLockVulkanLoader_nid_postfix();
    if (SDL_Vulkan_LoadLibrary(vulkanLibrary) != 0) {
        const std::string error = SDL_GetError();
        AgcDriverUnlockVulkanLoader_nid_postfix();
        throw std::runtime_error("Vulkan loader: " + error);
    }
`, display);
    window = replaceOnce(window, '    AgcDriverUnlockVulkanLoader_nid_postfix();\n    require(window != nullptr, SDL_GetError());',
        '    SDL_Vulkan_UnloadLibrary();\n    AgcDriverUnlockVulkanLoader_nid_postfix();\n    require(window != nullptr, SDL_GetError());', display);
    return {
        [driver]: device,
        [display]: window,
        [header]: fs.readFileSync(new URL('./VulkanLibrary.hpp', import.meta.url), 'utf8'),
    };
}

export function applyVulkanOverlay(projectionRoot) {
    const sources = adaptVulkanSources(projectionRoot);
    for (const [relative, content] of Object.entries(sources)) {
        const file = path.join(projectionRoot, relative);
        fs.mkdirSync(path.dirname(file), {recursive: true});
        fs.writeFileSync(file, content);
    }
    return Object.keys(sources);
}
