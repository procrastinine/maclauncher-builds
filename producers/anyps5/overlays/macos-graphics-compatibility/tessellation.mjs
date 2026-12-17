import {replace, apple} from './common.mjs';
export async function applyTessellationCompatibility(edit) {
    const recompiler = 'core/shader/recompiler/';
    await edit(recompiler + 'SpirvBackend/src/RectListShaders.cpp', source => {
        const level = '        const auto level = result(spv::OpSelect, floatType, culled, constant(floatType, 0), floatOne);';
        source = replace(source, level, apple(level, `        const auto x0 = result(spv::OpCompositeExtract, floatType, positions[0], 0u);
        const auto y0 = result(spv::OpCompositeExtract, floatType, positions[0], 1u);
        const auto cross = result(spv::OpFSub, floatType,
            result(spv::OpFMul, floatType, result(spv::OpFSub, floatType, result(spv::OpCompositeExtract, floatType, positions[1], 0u), x0), result(spv::OpFSub, floatType, result(spv::OpCompositeExtract, floatType, positions[2], 1u), y0)),
            result(spv::OpFMul, floatType, result(spv::OpFSub, floatType, result(spv::OpCompositeExtract, floatType, positions[1], 1u), y0), result(spv::OpFSub, floatType, result(spv::OpCompositeExtract, floatType, positions[2], 0u), x0)));
        const auto empty = result(spv::OpFOrdEqual, boolType, cross, constant(floatType, 0));
        const auto level = result(spv::OpSelect, floatType, result(spv::OpLogicalOr, boolType, culled, empty), constant(floatType, 0), floatOne);`));
        const before = '        rejectInvalidRectangle(valid);';
        return replace(source, before, apple(before, '        rejectInvalidRectangle(result(spv::OpLogicalOr, boolType, valid, empty));'));
    });
}

/*
 * Portions adapted from AnyPS5-ARM (GPL-2.0-only).
 * zero-area rectangle handling:
 * https://github.com/AnyTogether/AnyPS5-ARM/commit/140bdd3d4b99f353bd47808fa533876a0b3e20ce
 */
