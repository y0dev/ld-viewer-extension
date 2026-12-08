/**
 * Minimal, read-only ELF header reader. A linker script alone can't say how
 * much of a region .text/.data/.bss occupy -- that depends on the compiled
 * objects -- so the Studio view reads the sizes from the build's ELF output.
 *
 * Only what's needed for region occupancy is decoded: allocated section
 * headers (name, VMA, size, NOBITS) and PT_LOAD program headers, from which
 * each section's load address (LMA) is derived. Works on ELF32/ELF64 in
 * either byte order. No vscode/Node imports (see model.ts), so it runs in the
 * host and in tests alike.
 */

export interface ElfSection {
  name: string;
  /** Run-time (virtual) address. */
  vma: number;
  /** Load address: differs from vma for sections placed `> ram AT> rom`. Equal to vma when no PT_LOAD segment maps it. */
  lma: number;
  size: number;
  /** SHT_NOBITS (.bss, .stack, .heap): takes space at its VMA but none in the load image. */
  noBits: boolean;
}

export interface ElfImage {
  is64: boolean;
  sections: ElfSection[];
}

export class ElfParseError extends Error {}

const SHT_NOBITS = 8;
const SHF_ALLOC = 0x2;
const PT_LOAD = 1;

interface Segment {
  vaddr: number;
  paddr: number;
  memsz: number;
}

/** Parses the allocated sections of an ELF file. Throws ElfParseError for anything that isn't a well-formed ELF. */
export function parseElf(bytes: Uint8Array): ElfImage {
  if (bytes.length < 52 || bytes[0] !== 0x7f || bytes[1] !== 0x45 || bytes[2] !== 0x4c || bytes[3] !== 0x46) {
    throw new ElfParseError("Not an ELF file.");
  }
  const cls = bytes[4];
  const dataEnc = bytes[5];
  if (cls !== 1 && cls !== 2) throw new ElfParseError("Unsupported ELF class.");
  if (dataEnc !== 1 && dataEnc !== 2) throw new ElfParseError("Unsupported ELF byte order.");
  const is64 = cls === 2;
  const le = dataEnc === 1;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  const check = (offset: number, length: number) => {
    if (offset < 0 || offset + length > bytes.length) throw new ElfParseError("ELF file is truncated.");
  };
  const u16 = (o: number) => (check(o, 2), view.getUint16(o, le));
  const u32 = (o: number) => (check(o, 4), view.getUint32(o, le));
  const addr = (o: number) => {
    if (!is64) return u32(o);
    check(o, 8);
    const v = view.getBigUint64(o, le);
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new ElfParseError("ELF address is out of range.");
    return Number(v);
  };

  const phoff = is64 ? addr(0x20) : u32(0x1c);
  const shoff = is64 ? addr(0x28) : u32(0x20);
  const phentsize = u16(is64 ? 0x36 : 0x2a);
  const phnum = u16(is64 ? 0x38 : 0x2c);
  const shentsize = u16(is64 ? 0x3a : 0x2e);
  const shnum = u16(is64 ? 0x3c : 0x30);
  const shstrndx = u16(is64 ? 0x3e : 0x32);
  if (shnum === 0 || shoff === 0) throw new ElfParseError("ELF file has no section headers.");

  const segments: Segment[] = [];
  for (let i = 0; i < phnum; i++) {
    const p = phoff + i * phentsize;
    if (u32(p) !== PT_LOAD) continue;
    segments.push(is64
      ? { vaddr: addr(p + 0x10), paddr: addr(p + 0x18), memsz: addr(p + 0x28) }
      : { vaddr: u32(p + 0x08), paddr: u32(p + 0x0c), memsz: u32(p + 0x14) });
  }

  interface RawSection { nameOff: number; type: number; flags: number; addr: number; size: number }
  const raw: RawSection[] = [];
  for (let i = 0; i < shnum; i++) {
    const s = shoff + i * shentsize;
    raw.push(is64
      ? { nameOff: u32(s), type: u32(s + 4), flags: addr(s + 8), addr: addr(s + 0x10), size: addr(s + 0x20) }
      : { nameOff: u32(s), type: u32(s + 4), flags: u32(s + 8), addr: u32(s + 0x0c), size: u32(s + 0x14) });
  }

  const strtab = raw[shstrndx];
  if (!strtab) throw new ElfParseError("ELF section name table is missing.");
  const strtabOffset = is64 ? addr(shoff + shstrndx * shentsize + 0x18) : u32(shoff + shstrndx * shentsize + 0x10);
  const nameAt = (off: number) => {
    let end = strtabOffset + off;
    check(end, 1);
    while (end < bytes.length && bytes[end] !== 0) end++;
    return String.fromCharCode(...bytes.subarray(strtabOffset + off, end));
  };

  const sections: ElfSection[] = [];
  for (const s of raw) {
    if ((s.flags & SHF_ALLOC) === 0 || s.size === 0) continue;
    const noBits = s.type === SHT_NOBITS;
    const seg = segments.find((g) => s.addr >= g.vaddr && s.addr < g.vaddr + g.memsz);
    const lma = seg && !noBits ? seg.paddr + (s.addr - seg.vaddr) : s.addr;
    sections.push({ name: nameAt(s.nameOff), vma: s.addr, lma, size: s.size, noBits });
  }
  return { is64, sections };
}
