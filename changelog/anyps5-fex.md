# AnyPS5 FEX

## MCLv16

Updates AnyPS5 to v0.1.6 on FEX-2612.1, with the AnyPS5 changes described for AnyPS5 MCLv14. The arm64 host takes libc, libkernel and the other PS5 libraries it serves from the sources AnyPS5's own build lists for them, compiled for arm64 (including v0.1.6's math, conversion and locale sources, SSE vector algorithms and half-precision conversion), and links the parts it uses. Guest threads, modules and signals stay with the host, which serves the thread, module and signal calls these libraries make from its own records.

## MCLv15

Updates FEX to FEX-2612.1; the AnyPS5 revision is unchanged from MCLv13. The FEX update includes an allocator fix, BSF and BSR with a REPNE prefix, MMX unpack instructions with memory operands, SHA1 and SHUFPS code generation and CPUID corrections. The start host still leaves translated code at HLT instructions and receives guest faults as host signals.
