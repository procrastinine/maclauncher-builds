import fs from 'node:fs/promises';
import path from 'node:path';

function replace(source, before, after) {
    if (source.indexOf(before) < 0 || source.indexOf(before) !== source.lastIndexOf(before))
        throw Error('AnyPS5 validation cache source changed: ' + before.slice(0, 100));
    return source.replace(before, after);
}

export async function applyValidationCacheOverlay(root) {
    const base = path.join(root, 'core/libs/prx/libSceAgcDriver/Graphics');
    await fs.copyFile(new URL('./ShaderValidationKey.hpp', import.meta.url), path.join(base, 'include/ShaderValidationKey.hpp'));
    const vertexFile = path.join(base, 'include/VertexInput.hpp');
    let vertex = await fs.readFile(vertexFile, 'utf8');
    vertex = replace(vertex, '    return fields[0] == 0 && fields[1] == 0 && fields[2] == 0 && fields[3] == 0;', `#ifdef __APPLE__
    if (((fields[3] >> 12u) & 0x7fu) == 0x7fu) return true;
#endif
    return fields[0] == 0 && fields[1] == 0 && fields[2] == 0 && fields[3] == 0;`);
    await fs.writeFile(vertexFile, vertex);
    const file = path.join(base, 'src/Draw.cpp');
    let source = await fs.readFile(file, 'utf8');
    // Expanded quad-list and strip-patch indices are clamped at the first zero-fetch vertex like the
    // other indexed paths; a draw without vertex attributes keeps its indices, as on those paths.
    source = replace(source, '            expand(readIndex);', `            expand(readIndex);
#ifdef __APPLE__
            if (const auto zeroFrom = shaders.front().program->vertexAttributes.empty() ? std::nullopt : ZeroFetchVertex(shaders.front().program->vertexAttributes)) {
                const auto limit = static_cast<std::uint32_t>(std::clamp<std::int64_t>(static_cast<std::int64_t>(*zeroFrom) - static_cast<std::int32_t>(draw.firstVertex), 0, std::numeric_limits<std::uint32_t>::max()));
                if (maxIdx > limit) {
                    const auto clamped = ClampDrawIndices(indexCopy->Bytes().first(expandedIndexBytes), sizeof(std::uint32_t), false, limit);
                    maxIdx = clamped ? clamped->highest : 0u;
                    if (clamped) minIdx = clamped->lowest;
                }
            }
#endif`);
    // Without the slack, any index past the first zero-fetch vertex is clamped on Apple devices.
    source = replace(source, '            if (bounds->highest >= limit && bounds->highest - limit >= ZeroFetchSlack) bounds = ClampDrawIndices(kept, draw.indexSize, restartLeft, limit);', `            if (bounds->highest > limit
#ifndef __APPLE__
                && bounds->highest - limit >= ZeroFetchSlack
#endif
            ) bounds = ClampDrawIndices(kept, draw.indexSize, restartLeft, limit);`);
    source = replace(source, '            if (*highest >= limit && *highest - limit >= ZeroFetchSlack) {', `            if (*highest > limit
#ifndef __APPLE__
                && *highest - limit >= ZeroFetchSlack
#endif
            ) {`);
    const start = source.indexOf('// ValidateShaders decodes every SPIR-V instruction');
    const end = source.indexOf('// The resource cache key of a recorded draw:', start);
    if (start < 0 || end < 0) throw Error('AnyPS5 validation cache boundaries changed');
    let block = source.slice(start, end);
    const functionAt = block.indexOf('bool ValidationKey(');
    block = `// Validation results are scoped to exact module words, compiled variants,
// checked metadata, pipeline state and enabled device capabilities. Generated
// geometry and patch stages have no variant id; their retained module holders
// distinguish their actual SPIR-V without decoding it on every draw. A new key
// still runs the complete validator. APS5_NO_VALIDATE_CACHE disables reuse.
` + block.slice(functionAt);
    block = block.replaceAll('std::vector<std::uint64_t>', 'ShaderValidationKey');
    block = replace(block, '        add(shaders.size());', '        add(shaders.size());\n        key.modules.reserve(shaders.size());');
    block = replace(block, '            add(generated ? std::uint64_t{0} : program.PipelineVariantId());', `            add(program.PipelineVariantId());
            key.modules.push_back(program.spirv);`);
    block = replace(block, '            add(program.bdaAbiVersion);', `            add(program.bdaAbiVersion);
            add(program.readsDepthRemapPush);
            add(program.specialization.size());
            // Validation checks supplied IDs, not their dynamic values.
            for (const auto& constant : program.specialization) add(constant.id);
            add(program.bindings.size());
            for (const auto& binding : program.bindings) {
                add(binding.kind); add(binding.role); add(binding.descriptorSet);
                add(binding.binding); add(binding.count); add(binding.readOnly);
                add(binding.guestDescriptor.empty());
            }
            const auto& emulation = program.barycentricEmulation;
            add(emulation.active); add(emulation.smooth);
            add(emulation.linear); add(emulation.smoothOffset);
            add(program.fragmentParameters.size());
            for (const auto& parameter : program.fragmentParameters) {
                add(parameter.location); add(parameter.sourceLocation);
                add(parameter.flat); add(parameter.perVertex); add(parameter.custom);
                add(parameter.flatP10); add(parameter.vertexOrder); add(parameter.flatP20);
            }`);
    block = replace(block, '        add(state.blends.size());', `        add(state.blends.size());
        add(state.colors.size());
        for (const auto& color : state.colors) {
            add(color.exportIndex); add(color.uintExport); add(color.packing);
        }
        add(state.dualSourceBlend); add(state.reversedBlend);
        add(state.rasterizerDiscard); add(state.tessellationCapture != nullptr);
        add(state.stages.vertexWaveSize);`);
    block = replace(block, '                add(attribute.formatComponents);', `                add(attribute.formatComponents);
                const auto& fields = attribute.resource.fields;
                add(fields[0] == 0 && fields[1] == 0 && fields[2] == 0 && fields[3] == 0);`);
    block = replace(block, '        add(context.fragmentShaderBarycentric);', `        add(context.fragmentShaderBarycentric);
        add(context.descriptorIndexing); add(context.imageInt64Atomics);
        add(context.geometryShader); add(context.sampleRateShading);
        add(context.bufferInt64Atomics); add(context.runtimeDescriptorArray);
        add(context.demoteToHelperInvocation); add(context.meshShader);`);
    source = '#include "prx/libSceAgcDriver/Graphics/include/ShaderValidationKey.hpp"\n' + source.slice(0, start) + block + source.slice(end);
    await fs.writeFile(file, source);
}

/*
 * Portions adapted from AnyPS5-ARM (GPL-2.0-only).
 * null vertex format:
 * https://github.com/AnyTogether/AnyPS5-ARM/commit/85b1b9cd960784fb646b8631dd8ccc8ccce7230d
 * adapted oversized-index zero-fetch handling:
 * https://github.com/AnyTogether/AnyPS5-ARM/commit/ce4de94c1b11bf5ae07aa705c8f31d0e5c14be7a
 */
