# AnyPS5 FEX

## MCLv15

Updates FEX to FEX-2612.1; the AnyPS5 revision is unchanged from MCLv13. The FEX update includes an allocator fix, BSF and BSR with a REPNE prefix, MMX unpack instructions with memory operands, SHA1 and SHUFPS code generation and CPUID corrections. The start host still leaves translated code at HLT instructions and receives guest faults as host signals.
