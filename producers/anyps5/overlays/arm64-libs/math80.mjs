// SPDX-License-Identifier: GPL-2.0-only
// libc's math sources for arm64, where long double is double: the guest's 80-bit value reaches these functions
// already converted (the System V thunks convert x87 arguments and results), so the x87 storage helpers convert between
// that double and the x87 parts, x87-only instructions become their IEEE equivalents, and the x87 layout assertions
// apply to x86-64 hosts only.
import fs from 'node:fs';
import path from 'node:path';

export function applyArm64MathOverlay(root) {
    const edit = (relative, transform) => {
        const file = path.join(root, relative);
        let source = fs.readFileSync(file, 'utf8');
        const replace = (before, after) => {
            if (source.indexOf(before) < 0 || source.indexOf(before) !== source.lastIndexOf(before))
                throw Error('AnyPS5 arm64 math boundary changed: ' + relative + ': ' + before.slice(0, 72));
            source = source.replace(before, after);
        };
        transform(replace);
        fs.writeFileSync(file, source);
    };
    const base = 'core/libs/prx/libc/src/';
    edit(base + 'Math.cpp', replace => {
        replace('static_assert(std::numeric_limits<long double>::digits == 64, "guest long double is the x87 80-bit format");\n',
            '#if defined(__x86_64__)\nstatic_assert(std::numeric_limits<long double>::digits == 64, "guest long double is the x87 80-bit format");\n#endif\n');
        replace('ExtendedParts SplitExtended(long double value) {\n',
            '#if defined(__aarch64__)\n' +
            'ExtendedParts SplitExtended(long double value) {\n' +
            '    const auto bits = std::bit_cast<std::uint64_t>(static_cast<double>(value));\n' +
            '    const auto sign = static_cast<std::uint16_t>((bits >> 48) & 0x8000);\n' +
            '    const unsigned field = static_cast<unsigned>((bits >> 52) & 0x7ff);\n' +
            '    std::uint64_t fraction = bits & 0xfffffffffffffull;\n' +
            '    if (field == 0x7ff) return {(fraction << 11) | 0x8000000000000000ull, static_cast<std::uint16_t>(sign | 0x7fff)};\n' +
            '    if (field == 0 && fraction == 0) return {0, sign};\n' +
            '    int exponent;\n' +
            '    if (field != 0) {\n' +
            '        fraction |= 0x10000000000000ull;\n' +
            '        exponent = static_cast<int>(field) - 1023;\n' +
            '    } else {\n' +
            '        const int shift = std::countl_zero(fraction) - 11;\n' +
            '        fraction <<= shift;\n' +
            '        exponent = -1022 - shift;\n' +
            '    }\n' +
            '    return {fraction << 11, static_cast<std::uint16_t>(sign | (exponent + 16383))};\n' +
            '}\n\n' +
            'long double JoinExtended(std::uint64_t mantissa, std::uint16_t signExponent) {\n' +
            '    const int exponent = signExponent & 0x7fff;\n' +
            '    double result;\n' +
            '    if (exponent == 0x7fff) result = (mantissa << 1) != 0 ? std::numeric_limits<double>::quiet_NaN() : std::numeric_limits<double>::infinity();\n' +
            '    else result = std::ldexp(static_cast<double>(mantissa), (exponent != 0 ? exponent : 1) - 16383 - 63);\n' +
            '    return (signExponent & 0x8000) ? -result : result;\n' +
            '}\n\n' +
            'long double ClearLowMantissaWord(long double value) {\n' +
            '    const ExtendedParts parts = SplitExtended(value);\n' +
            '    return JoinExtended(parts.mantissa & ~std::uint64_t{0xffffffff}, parts.signExponent);\n' +
            '}\n' +
            '#else\n' +
            'ExtendedParts SplitExtended(long double value) {\n');
        replace('\nlong double SumAtCallerPrecision(long double high, long double low) {',
            '\n#endif\n\nlong double SumAtCallerPrecision(long double high, long double low) {');
        replace('static long double PartialRemainder(long double x, long double y, std::uint16_t* status) {\n    long double remainder;\n',
            'static long double PartialRemainder(long double x, long double y, std::uint16_t* status) {\n' +
            '#if defined(__aarch64__)\n' +
            '    // FPREM1 status: C0, C3 and C1 (bits 8, 14 and 9) hold the low three quotient bits.\n' +
            '    int quotient = 0;\n' +
            '    const long double remainder = std::remquo(x, y, &quotient);\n' +
            '    const unsigned low = static_cast<unsigned>(quotient < 0 ? -quotient : quotient) & 7;\n' +
            '    *status = static_cast<std::uint16_t>(((low >> 2) & 1) << 8 | ((low >> 1) & 1) << 14 | (low & 1) << 9);\n' +
            '    return remainder;\n' +
            '#else\n' +
            '    long double remainder;\n');
        replace('"=t"(remainder), "=a"(*status) : "0"(x), "u"(y));\n    return remainder;\n}',
            '"=t"(remainder), "=a"(*status) : "0"(x), "u"(y));\n    return remainder;\n#endif\n}');
        replace('    static_assert(sizeof(long double) == 16, "guest long double requires x87 extended precision storage");\n',
            '#if defined(__x86_64__)\n    static_assert(sizeof(long double) == 16, "guest long double requires x87 extended precision storage");\n#endif\n');
        replace('int APS5_VABI __isfinitel_nid_postfix(long double x) {\n',
            'int APS5_VABI __isfinitel_nid_postfix(long double x) {\n#if defined(__aarch64__)\n    return std::isfinite(x);\n#else\n');
        replace('    return (exponent & 0x7fffu) != 0x7fffu;\n}',
            '    return (exponent & 0x7fffu) != 0x7fffu;\n#endif\n}');
    });
    // Sum and Product round each operation on its own (ADDSD/MULSD and the single-precision forms); on arm64 the
    // operation is followed by a register barrier, so it is not contracted into a fused multiply-add.
    edit('core/libs/prx/libc/include/ExtendedPrecisionParts.hpp', replace => {
        for (const [double, single, operator] of [['addsd', 'addss', '+'], ['mulsd', 'mulss', '*']]) {
            replace('    else if constexpr (std::is_same_v<T, double>) asm volatile("' + double + ' %1, %0" : "+x"(left) : "x"(right));\n' +
                '    else asm volatile("' + single + ' %1, %0" : "+x"(left) : "x"(right));\n',
                '#if defined(__aarch64__)\n' +
                '    else {\n        left = left ' + operator + ' right;\n        asm volatile("" : "+w"(left));\n    }\n' +
                '#else\n' +
                '    else if constexpr (std::is_same_v<T, double>) asm volatile("' + double + ' %1, %0" : "+x"(left) : "x"(right));\n' +
                '    else asm volatile("' + single + ' %1, %0" : "+x"(left) : "x"(right));\n' +
                '#endif\n');
        }
    });
    // FloatBuiltins.cpp runs each operation under the default MXCSR (round to nearest, no flushing) or rounding toward
    // zero, with SSE instructions. On arm64 the same operation runs under an FPCR with that rounding mode and flushing
    // off, and the caller's FPCR is restored.
    edit(base + 'FloatBuiltins.cpp', replace => {
        replace('double AddDouble(double a, double b) {\n',
            '#if defined(__aarch64__)\n' +
            'template<typename TFloat, typename TOperation>\n' +
            'TFloat UnderFpcrRounding(std::uint64_t rounding, TOperation operation) {\n' +
            '    std::uint64_t saved;\n' +
            '    asm volatile("mrs %0, fpcr" : "=r"(saved));\n' +
            '    // RMode (bits 23:22), FZ (24), FZ16 (19) and the FEAT_AFP controls AH, FIZ and NEP (bits 1, 0 and 2).\n' +
            '    const std::uint64_t controlled = (3ull << 22) | (1ull << 24) | (1ull << 19) | 7ull;\n' +
            '    asm volatile("msr fpcr, %0" : : "r"((saved & ~controlled) | (rounding << 22)) : "memory");\n' +
            '    const TFloat result = operation();\n' +
            '    asm volatile("msr fpcr, %0" : : "r"(saved) : "memory");\n' +
            '    return result;\n' +
            '}\n' +
            'constexpr std::uint64_t FpcrNearest = 0, FpcrTowardZero = 3;\n' +
            '#define APS5_FPCR_BINARY(name, type, instruction, width, rounding) \\\n' +
            'type name(type a, type b) { \\\n' +
            '    return UnderFpcrRounding<type>(rounding, [&] { type r; asm volatile(instruction " %" width "0, %" width "1, %" width "2" : "=w"(r) : "w"(a), "w"(b)); return r; }); \\\n' +
            '}\n' +
            'APS5_FPCR_BINARY(AddDouble, double, "fadd", "d", FpcrNearest)\n' +
            'APS5_FPCR_BINARY(MultiplyDouble, double, "fmul", "d", FpcrNearest)\n' +
            'APS5_FPCR_BINARY(DivideDouble, double, "fdiv", "d", FpcrNearest)\n' +
            'APS5_FPCR_BINARY(AddFloat, float, "fadd", "s", FpcrNearest)\n' +
            'APS5_FPCR_BINARY(MultiplyFloat, float, "fmul", "s", FpcrNearest)\n' +
            'APS5_FPCR_BINARY(DivideFloat, float, "fdiv", "s", FpcrNearest)\n' +
            'APS5_FPCR_BINARY(DivideDoubleTowardZero, double, "fdiv", "d", FpcrTowardZero)\n' +
            'APS5_FPCR_BINARY(DivideFloatTowardZero, float, "fdiv", "s", FpcrTowardZero)\n' +
            '#undef APS5_FPCR_BINARY\n' +
            '#else\n' +
            'double AddDouble(double a, double b) {\n');
        replace('float DivideFloatTowardZero(float a, float b) {\n',
            '#endif\n' +
            '#if !defined(__aarch64__)\n' +
            'float DivideFloatTowardZero(float a, float b) {\n');
        replace('                 : [a] "+x"(a), [saved] "+m"(saved) : [b] "x"(b), [standard] "m"(TowardZeroMxcsr));\n    return a;\n}\n\ntemplate<typename TFloat>\nTFloat FlushSubnormalQuotient',
            '                 : [a] "+x"(a), [saved] "+m"(saved) : [b] "x"(b), [standard] "m"(TowardZeroMxcsr));\n    return a;\n}\n#endif\n\ntemplate<typename TFloat>\nTFloat FlushSubnormalQuotient');
        replace('float TruncateDouble(double value) {\n',
            'float TruncateDouble(double value) {\n' +
            '#if defined(__aarch64__)\n' +
            '    return UnderFpcrRounding<float>(FpcrNearest, [&] { float r; asm volatile("fcvt %s0, %d1" : "=w"(r) : "w"(value)); return r; });\n' +
            '#else\n');
        replace('                 : [result] "=x"(result), [saved] "+m"(saved) : [value] "x"(value), [standard] "m"(DefaultMxcsr));\n    return result;\n}\n',
            '                 : [result] "=x"(result), [saved] "+m"(saved) : [value] "x"(value), [standard] "m"(DefaultMxcsr));\n    return result;\n#endif\n}\n');
    });
    edit(base + 'MathExact.cpp', replace => {
        replace('#include <emmintrin.h>\n', '#include "prx/libSceLibcInternal/Sse2Arm64.inc"\n');
    });
    edit(base + 'DinkumwareInternals.cpp', replace => {
        replace('long double APS5_VABI _LLog_nid_postfix(long double x, int base) {\n',
            'long double APS5_VABI _LLog_nid_postfix(long double x, int base) {\n' +
            '#if defined(__aarch64__)\n' +
            '    if (base > 0) return log10_nid_postfix(static_cast<double>(x));\n' +
            '    return base == 0 ? log_nid_postfix(static_cast<double>(x)) : log2_nid_postfix(static_cast<double>(x));\n' +
            '#else\n');
        replace('    return ((q * -0xb8aa3b295c17f0bcp-63L + 0xa5705fc2eefa1ffbp-89L * y) + y * 0x1.715476p+0f) + e;\n}',
            '    return ((q * -0xb8aa3b295c17f0bcp-63L + 0xa5705fc2eefa1ffbp-89L * y) + y * 0x1.715476p+0f) + e;\n#endif\n}');
    });
}
