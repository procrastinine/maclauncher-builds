// SPDX-License-Identifier: GPL-2.0-only
// The SSE and SSE2 operations VectorAlgorithms.cpp and libc's MathExact.cpp use, with their x86 lane semantics, for the arm64 build:
// MINPS/MAXPS return the second operand when either is NaN, CMPLTPS/CMPEQPS are ordered, CMPNLESS is true when
// unordered, UCOMISS is false when unordered, and the scalar forms keep the upper lanes of the first operand.
#pragma once
#include <bit>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <limits>

#include "SceTypes.hpp"

// SceTypes.hpp defines __m128 as a vector of four floats; __m128d is the matching vector of two doubles.
typedef double __m128d __attribute__((__vector_size__(16), __aligned__(16)));

namespace Sse2Arm64 {
inline float Mask32(bool set) { return std::bit_cast<float>(set ? 0xffffffffu : 0u); }
inline double Mask64(bool set) { return std::bit_cast<double>(set ? ~std::uint64_t{0} : std::uint64_t{0}); }
template<typename T, typename U, typename F>
inline T Bits(const T& a, const T& b, F op) {
    T result;
    for (unsigned i = 0; i < sizeof(T) / sizeof(U); ++i) {
        U x, y;
        std::memcpy(&x, reinterpret_cast<const char*>(&a) + i * sizeof(U), sizeof(U));
        std::memcpy(&y, reinterpret_cast<const char*>(&b) + i * sizeof(U), sizeof(U));
        const U z = op(x, y);
        std::memcpy(reinterpret_cast<char*>(&result) + i * sizeof(U), &z, sizeof(U));
    }
    return result;
}
}

inline __m128 _mm_set_ss(float value) { return __m128{value, 0.0f, 0.0f, 0.0f}; }
inline __m128d _mm_set_sd(double value) { return __m128d{value, 0.0}; }
inline __m128 _mm_load_ss(const float* address) { float value; std::memcpy(&value, address, sizeof(value)); return _mm_set_ss(value); }
inline __m128d _mm_load_sd(const double* address) { double value; std::memcpy(&value, address, sizeof(value)); return _mm_set_sd(value); }
inline __m128 _mm_loadu_ps(const float* address) { __m128 value; std::memcpy(&value, address, sizeof(value)); return value; }
inline __m128d _mm_loadu_pd(const double* address) { __m128d value; std::memcpy(&value, address, sizeof(value)); return value; }
inline float _mm_cvtss_f32(__m128 value) { return value[0]; }
inline double _mm_cvtsd_f64(__m128d value) { return value[0]; }

inline __m128 _mm_min_ps(__m128 a, __m128 b) { __m128 r; for (int i = 0; i < 4; ++i) r[i] = a[i] < b[i] ? a[i] : b[i]; return r; }
inline __m128 _mm_max_ps(__m128 a, __m128 b) { __m128 r; for (int i = 0; i < 4; ++i) r[i] = a[i] > b[i] ? a[i] : b[i]; return r; }
inline __m128d _mm_min_pd(__m128d a, __m128d b) { __m128d r; for (int i = 0; i < 2; ++i) r[i] = a[i] < b[i] ? a[i] : b[i]; return r; }
inline __m128d _mm_max_pd(__m128d a, __m128d b) { __m128d r; for (int i = 0; i < 2; ++i) r[i] = a[i] > b[i] ? a[i] : b[i]; return r; }
inline __m128 _mm_min_ss(__m128 a, __m128 b) { a[0] = a[0] < b[0] ? a[0] : b[0]; return a; }
inline __m128 _mm_max_ss(__m128 a, __m128 b) { a[0] = a[0] > b[0] ? a[0] : b[0]; return a; }
inline __m128d _mm_min_sd(__m128d a, __m128d b) { a[0] = a[0] < b[0] ? a[0] : b[0]; return a; }
inline __m128d _mm_max_sd(__m128d a, __m128d b) { a[0] = a[0] > b[0] ? a[0] : b[0]; return a; }

inline __m128 _mm_cmplt_ps(__m128 a, __m128 b) { __m128 r; for (int i = 0; i < 4; ++i) r[i] = Sse2Arm64::Mask32(a[i] < b[i]); return r; }
inline __m128 _mm_cmpeq_ps(__m128 a, __m128 b) { __m128 r; for (int i = 0; i < 4; ++i) r[i] = Sse2Arm64::Mask32(a[i] == b[i]); return r; }
inline __m128d _mm_cmplt_pd(__m128d a, __m128d b) { __m128d r; for (int i = 0; i < 2; ++i) r[i] = Sse2Arm64::Mask64(a[i] < b[i]); return r; }
inline __m128d _mm_cmpeq_pd(__m128d a, __m128d b) { __m128d r; for (int i = 0; i < 2; ++i) r[i] = Sse2Arm64::Mask64(a[i] == b[i]); return r; }
inline __m128 _mm_cmpnle_ss(__m128 a, __m128 b) { a[0] = Sse2Arm64::Mask32(!(a[0] <= b[0])); return a; }
inline __m128d _mm_cmpnle_sd(__m128d a, __m128d b) { a[0] = Sse2Arm64::Mask64(!(a[0] <= b[0])); return a; }
inline int _mm_ucomigt_ss(__m128 a, __m128 b) { return a[0] > b[0]; }
inline int _mm_ucomige_ss(__m128 a, __m128 b) { return a[0] >= b[0]; }
inline int _mm_ucomigt_sd(__m128d a, __m128d b) { return a[0] > b[0]; }
inline int _mm_ucomige_sd(__m128d a, __m128d b) { return a[0] >= b[0]; }

inline int _mm_movemask_ps(__m128 a) {
    int mask = 0;
    for (int i = 0; i < 4; ++i) mask |= static_cast<int>(std::bit_cast<std::uint32_t>(a[i]) >> 31) << i;
    return mask;
}
inline int _mm_movemask_pd(__m128d a) {
    int mask = 0;
    for (int i = 0; i < 2; ++i) mask |= static_cast<int>(std::bit_cast<std::uint64_t>(a[i]) >> 63) << i;
    return mask;
}

inline __m128 _mm_and_ps(__m128 a, __m128 b) { return Sse2Arm64::Bits<__m128, std::uint32_t>(a, b, [](std::uint32_t x, std::uint32_t y) { return x & y; }); }
inline __m128 _mm_or_ps(__m128 a, __m128 b) { return Sse2Arm64::Bits<__m128, std::uint32_t>(a, b, [](std::uint32_t x, std::uint32_t y) { return x | y; }); }
inline __m128 _mm_andnot_ps(__m128 a, __m128 b) { return Sse2Arm64::Bits<__m128, std::uint32_t>(a, b, [](std::uint32_t x, std::uint32_t y) { return ~x & y; }); }
inline __m128d _mm_and_pd(__m128d a, __m128d b) { return Sse2Arm64::Bits<__m128d, std::uint64_t>(a, b, [](std::uint64_t x, std::uint64_t y) { return x & y; }); }
inline __m128d _mm_or_pd(__m128d a, __m128d b) { return Sse2Arm64::Bits<__m128d, std::uint64_t>(a, b, [](std::uint64_t x, std::uint64_t y) { return x | y; }); }
inline __m128d _mm_andnot_pd(__m128d a, __m128d b) { return Sse2Arm64::Bits<__m128d, std::uint64_t>(a, b, [](std::uint64_t x, std::uint64_t y) { return ~x & y; }); }

// SHUFPS takes lanes 0 and 1 from the first operand and lanes 2 and 3 from the second; SHUFPD lane 0 from the first,
// lane 1 from the second; UNPCKHPD the upper lanes of both.
inline __m128 Sse2Arm64Shuffle(__m128 a, __m128 b, int control) {
    return __m128{a[control & 3], a[(control >> 2) & 3], b[(control >> 4) & 3], b[(control >> 6) & 3]};
}
inline __m128d Sse2Arm64ShufflePd(__m128d a, __m128d b, int control) { return __m128d{a[control & 1], b[(control >> 1) & 1]}; }
#define _mm_shuffle_ps(a, b, control) Sse2Arm64Shuffle((a), (b), (control))
#define _mm_shuffle_pd(a, b, control) Sse2Arm64ShufflePd((a), (b), (control))
#ifndef _MM_SHUFFLE
#define _MM_SHUFFLE(z, y, x, w) (((z) << 6) | ((y) << 4) | ((x) << 2) | (w))
#endif
inline __m128d _mm_unpackhi_pd(__m128d a, __m128d b) { return __m128d{a[1], b[1]}; }
// CVTSD2SI and CVTSS2SI round in the current rounding mode, CVTTSD2SI and CVTTSS2SI truncate; a NaN or a value outside
// the integer's range gives the integer indefinite value, the most negative integer.
namespace Sse2Arm64 {
template<typename I, typename F>
inline I Convert(F value, bool truncate) {
    const F rounded = truncate ? std::trunc(value) : std::nearbyint(value);
    const F limit = std::ldexp(F(1), std::numeric_limits<I>::digits);
    if (!(rounded >= -limit && rounded < limit)) return std::numeric_limits<I>::min();
    return static_cast<I>(rounded);
}
}
inline long long _mm_cvtsd_si64(__m128d value) { return Sse2Arm64::Convert<long long>(value[0], false); }
inline long long _mm_cvtss_si64(__m128 value) { return Sse2Arm64::Convert<long long>(value[0], false); }
inline int _mm_cvttsd_si32(__m128d value) { return Sse2Arm64::Convert<int>(value[0], true); }
inline int _mm_cvtt_ss2si(__m128 value) { return Sse2Arm64::Convert<int>(value[0], true); }
