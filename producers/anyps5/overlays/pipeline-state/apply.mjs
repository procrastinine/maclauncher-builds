import fs from 'node:fs/promises';
import path from 'node:path';
import { applyPipelineStateCompatibility } from './compatibility.mjs';

function replace(source, before, after) {
  if (source.indexOf(before) < 0 || source.indexOf(before) !== source.lastIndexOf(before))
    throw Error('AnyPS5 dynamic pipeline boundary changed: ' + before.slice(0, 80));
  return source.replace(before, after);
}
export async function applyPipelineStateOverlay(root) {
  const base = path.join(root, 'core/libs/prx/libSceAgcDriver/Graphics');
  const edit = async (relative, transform) => {
    const file = path.join(base, relative);
    await fs.writeFile(file, transform(await fs.readFile(file, 'utf8')));
  };
  await edit('include/Context.hpp', source => replace(source,
    '    TrackedFunction<PFN_vkCmdSetScissor> cmdSetScissor;',
    '    TrackedFunction<PFN_vkCmdSetScissor> cmdSetScissor;\n    TrackedFunction<PFN_vkCmdSetBlendConstants> cmdSetBlendConstants;'));
  await edit('src/Resources.cpp', source => replace(source,
    '    functions.cmdSetScissor = context.lookup<PFN_vkCmdSetScissor>("vkCmdSetScissor");',
    '    functions.cmdSetScissor = context.lookup<PFN_vkCmdSetScissor>("vkCmdSetScissor");\n    functions.cmdSetBlendConstants = context.lookup<PFN_vkCmdSetBlendConstants>("vkCmdSetBlendConstants");'));
  // The command tracker follows the blend constants like the other dynamic state: a pipeline that declares them
  // keeps the recorded value across binds, and any other pipeline makes the next draw set them again.
  await edit('include/Recorder.hpp', source => {
    source = replace(source, '        DepthBiasEnable,\n        SlotCount', '        DepthBiasEnable,\n        BlendConstants,\n        SlotCount');
    source = replace(source, '    void SetDepthBiasEnable(const Context& context, VkBool32 enable);\n',
      '    void SetDepthBiasEnable(const Context& context, VkBool32 enable);\n    void SetBlendConstants(const Context& context, const std::array<float, 4>& constants);\n');
    return replace(source, '    VkBool32 depthBiasEnable = 0;\n};', '    VkBool32 depthBiasEnable = 0;\n    std::array<float, 4> blendConstants{};\n};');
  });
  await edit('src/Recorder.cpp', source => {
    source = replace(source, '        case VK_DYNAMIC_STATE_DEPTH_BIAS_ENABLE: slots |= Mask(DepthBiasEnable); break;\n',
      '        case VK_DYNAMIC_STATE_DEPTH_BIAS_ENABLE: slots |= Mask(DepthBiasEnable); break;\n        case VK_DYNAMIC_STATE_BLEND_CONSTANTS: slots |= Mask(BlendConstants); break;\n');
    return replace(source, `void CommandState::SetDepthBiasEnable(const Context& context, VkBool32 enable) {
    apply(DepthBiasEnable, &CommandState::depthBiasEnable, enable, std::equal_to<>{}, [&] { context.tracked(&DeviceFunctions::cmdSetDepthBiasEnable, "vkCmdSetDepthBiasEnableEXT")(commands, enable); });
}
`, `void CommandState::SetDepthBiasEnable(const Context& context, VkBool32 enable) {
    apply(DepthBiasEnable, &CommandState::depthBiasEnable, enable, std::equal_to<>{}, [&] { context.tracked(&DeviceFunctions::cmdSetDepthBiasEnable, "vkCmdSetDepthBiasEnableEXT")(commands, enable); });
}

void CommandState::SetBlendConstants(const Context& context, const std::array<float, 4>& constants) {
    apply(BlendConstants, &CommandState::blendConstants, constants, [](const auto& left, const auto& right) { return sameBits(left, right); }, [&] { context.tracked(&DeviceFunctions::cmdSetBlendConstants, "vkCmdSetBlendConstants")(commands, constants.data()); });
}
`);
  });
  await edit('src/PipelineLibrary.cpp', source => {
    source = replace(source, 'constexpr std::array<VkDynamicState, 15> dynamicStates{', 'constexpr std::array<VkDynamicState, 16> dynamicStates{');
    return replace(source, '    VK_DYNAMIC_STATE_SCISSOR,\n    VK_DYNAMIC_STATE_DEPTH_BIAS,', '    VK_DYNAMIC_STATE_SCISSOR,\n    VK_DYNAMIC_STATE_BLEND_CONSTANTS,\n    VK_DYNAMIC_STATE_DEPTH_BIAS,');
  });
  await edit('src/Pipeline.cpp', source => {
    source = replace(source, '        std::vector<VkDynamicState> dynamicStates{VK_DYNAMIC_STATE_VIEWPORT, VK_DYNAMIC_STATE_SCISSOR};',
      '        std::vector<VkDynamicState> dynamicStates{VK_DYNAMIC_STATE_VIEWPORT, VK_DYNAMIC_STATE_SCISSOR, VK_DYNAMIC_STATE_BLEND_CONSTANTS};');
    source = replace(source, '        std::copy(state.blendConstants.begin(), state.blendConstants.end(), blend.blendConstants);\n', '');
    source = replace(source, '    for (const auto value : state.blendConstants) appendKey(keys.fragmentOutput, value);\n', '');
    source = replace(source, '    key.PutBytes(state.blendConstants.data(), sizeof(state.blendConstants));\n', '');
    // Ordinary continuation and back-face continuation both set the viewports; the blend constants follow them.
    // The alternate-channel bind keeps these dynamic values in the same command buffer.
    const viewports = '    setViewports(recording, state);\n';
    if (source.split(viewports).length !== 3) throw Error('Unexpected AnyPS5 dynamic draw-state callers');
    return source.replaceAll(viewports, viewports + '    recording.SetBlendConstants(context, state.blendConstants);\n');
  });
  await edit('include/Pipeline.hpp', source => replace(source,
    '// scissor, depth bounds and depth bias are dynamic state set at Begin, so pipelines are shared by draws that differ only there',
    '// scissor, blend constants, depth bounds and depth bias are dynamic state set at Begin, so pipelines are shared by draws that differ only there'));
  await applyPipelineJournalStateOverlay(root);
  await applyPipelineStateCompatibility(root);
}

export async function applyPipelineJournalStateOverlay(root) {
  const file = path.join(root, 'core/libs/prx/libSceAgcDriver/Graphics/src/PipelineJournal.cpp');
  let source = await fs.readFile(file, 'utf8');
  // The canonical state leaves out the dynamic blend constants, and the journal format version changes with it.
  source = replace(source, 'constexpr std::uint32_t FileFormat = 22u;', 'constexpr std::uint32_t FileFormat = 23u;');
  source = replace(source, '    canonical.blendConstants = state.blendConstants;', '    canonical.blendConstants = {};');
  await fs.writeFile(file, source);
}
