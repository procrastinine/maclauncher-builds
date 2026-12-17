import fs from 'node:fs/promises';
import {replace} from './common.mjs';
export async function applyProvokingCompatibility(edit) {
    const graphics = 'core/libs/prx/libSceAgcDriver/Graphics/';
    await edit(graphics + 'include/Pipeline.hpp', source => replace(source,
        'void ValidateProvokingVertex(const Context& context, const State& state, std::span<const CompiledShader> shaders = {});',
        'bool ObservesProvokingVertex(std::span<const CompiledShader> shaders);\nvoid ValidateProvokingVertex(const Context& context, const State& state, std::span<const CompiledShader> shaders = {});'));
    await edit(graphics + 'src/Pipeline.cpp', source => {
        const declaration = 'void ValidateProvokingVertex(const Context& context, const State& state, std::span<const CompiledShader> shaders) {';
        const observation = `std::any_of(shaders.begin(), shaders.end(), [&](const CompiledShader& shader) {
        if (shader.stage == ShaderRecompiler::ShaderStage::Fragment) return shader.program == nullptr || ReadsProvokingVertex(*shader.program);
        return shader.program != nullptr && WritesProvokingVertexBuiltIn(*shader.program);
    });`;
        source = replace(source, '    const bool observed = ' + observation, '    const bool observed = ObservesProvokingVertex(shaders);');
        return replace(source, declaration, 'bool ObservesProvokingVertex(std::span<const CompiledShader> shaders) {\n    return ' + observation + '\n}\n\n' + declaration);
    });
    await edit(graphics + 'include/VertexInput.hpp', async source => replace(source,
        'inline std::vector<std::size_t> SoloZeroPaddedFetchIndices',
        await fs.readFile(new URL('./LastVertexFirstList.inc', import.meta.url), 'utf8') + '\ninline std::vector<std::size_t> SoloZeroPaddedFetchIndices'));
    await edit(graphics + 'src/Draw.cpp', async source => {
        const inputs = 'struct DrawInputs {';
        source = replace(source, inputs, await fs.readFile(new URL('./ProvokingVertex.inc', import.meta.url), 'utf8') + '\n' + inputs);
        const signature = 'DrawInputs prepareDrawInputs(const Context& context, const State& state, const Pm4::DrawParameters& draw, std::span<const CompiledShader> shaders, const DrawPlan& drawPlan, DrawTimer& timer, PerformanceTimer& timing, const std::function<bool()>& deviceCurrent';
        source = replace(source, signature + ') {', signature + ', const ProvokingRewrite* rewrite = nullptr) {');
        source = replace(source,
            '    if (draw.indexed) GuestMemory::CheckRange(reinterpret_cast<const void*>(draw.indexAddress), static_cast<std::size_t>(indexBytes), draw.indexSize);',
            '    if (draw.indexed && rewrite == nullptr) GuestMemory::CheckRange(reinterpret_cast<const void*>(draw.indexAddress), static_cast<std::size_t>(indexBytes), draw.indexSize);');
        const start = '    inputs.maxIndex = draw.indexed ? 0u : draw.firstVertex + draw.indexCount - 1u;\n    inputs.minIndex = draw.indexed ? 0u : draw.firstVertex;\n    if (state.quadList || StripPatches(state, shaders)) {';
        source = replace(source, start, `    inputs.maxIndex = draw.indexed ? 0u : draw.firstVertex + draw.indexCount - 1u;
    inputs.minIndex = draw.indexed ? 0u : draw.firstVertex;
    if (rewrite != nullptr) {
        if (rewrite->indices == nullptr) {
            inputs.nothing = true;
            return inputs;
        }
        Require(rewrite->highest <= context.limits.maxDrawIndexedIndexValue, "index exceeds the device's indexed draw limit");
        inputs.maxIndex = rewrite->highest;
        inputs.minIndex = rewrite->lowest;
        inputs.indices = rewrite->indices;
        inputs.indexHandle = inputs.indices->Handle();
    } else if (state.quadList || StripPatches(state, shaders)) {`);
        source = replace(source, '    explicit DrawWork(bool profile) : timer(profile) {}', '    explicit DrawWork(bool profile) : timer(profile) {}\n    const ProvokingRewrite* provoking = nullptr;');
        source = replace(source, '    inputs = prepareDrawInputs(context, state, draw, shaders, plan, timer, timing, deviceCurrent);', '    inputs = prepareDrawInputs(context, state, draw, shaders, plan, timer, timing, deviceCurrent, prepared.provoking);');
        const parameters = 'const Context& context, const State& state, const Pm4::DrawParameters& draw, std::span<const CompiledShader> shaders, std::span<const GuestMemorySnapshot> snapshots, std::shared_ptr<const DrawRecipe>* recipeOut, const DrawTraceContext* trace, std::uint64_t shape, const PreparedDraw* preparedDraw, const std::function<bool()>& deviceCurrent';
        const declaration = `DrawResult Draw(${parameters}) {`;
        source = replace(source, declaration, `static DrawResult drawWithProvoking(${parameters}, const ProvokingRewrite* rewrite) {`);
        source = replace(source, '    prepared.recipeOut = recipeOut;', '    prepared.recipeOut = recipeOut;\n    prepared.provoking = rewrite;');
        return replace(source, '\nDrawRecipeOutcome DrawWithRecipe(', `
${declaration}
#ifdef __APPLE__
    if (const auto rewrite = rewriteLastProvokingVertex(context, state, draw, shaders))
        return drawWithProvoking(context, rewrite->state, rewrite->draw, shaders, snapshots, nullptr, trace, shape, nullptr, deviceCurrent, &*rewrite);
#endif
    return drawWithProvoking(context, state, draw, shaders, snapshots, recipeOut, trace, shape, preparedDraw, deviceCurrent, nullptr);
}

DrawRecipeOutcome DrawWithRecipe(`);
    });
}

/*
 * Portions adapted from AnyPS5-ARM (GPL-2.0-only).
 * last-provoking-vertex index reordering:
 * https://github.com/AnyTogether/AnyPS5-ARM/commit/8ebc654e624ba82ae5378dc83439e75452d872b1
 */
