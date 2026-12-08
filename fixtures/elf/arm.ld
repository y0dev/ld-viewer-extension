MEMORY { rom (rx) : ORIGIN = 0x08000000, LENGTH = 64K
         ram (rwx) : ORIGIN = 0x20000000, LENGTH = 16K }
_HEAP_SIZE = 0x800; _STACK_SIZE = 0x1000;
SECTIONS {
  .text : { *(.text*) *(.rodata*) } > rom
  .data : { *(.data*) } > ram AT> rom
  .bss : { *(.bss*) *(COMMON) } > ram
  .heap (NOLOAD) : { . = ALIGN(8); . += _HEAP_SIZE; } > ram
  .stack (NOLOAD) : { . = ALIGN(8); . += _STACK_SIZE; } > ram
}
