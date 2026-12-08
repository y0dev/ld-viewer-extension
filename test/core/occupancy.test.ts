import * as assert from "assert";
import * as fs from "fs";
import * as path from "path";
import { parseLinkerScript } from "../../src/core/parser";
import { applyTextEdits } from "../../src/core/serializer";
import { ElfParseError, parseElf } from "../../src/core/elf";
import { computeRegionOccupancy } from "../../src/core/occupancy";
import { detectStackHeap, updateStackHeapSize } from "../../src/core/stackHeap";

// Fixtures were linked from fixtures/elf/app.c: mpfs-lim.elf with
// riscv64-unknown-elf-gcc against examples/mpfs-lim.ld, arm.elf with
// arm-none-eabi-gcc against fixtures/elf/arm.ld. Expected values below come
// from each toolchain's `objdump -h`.
const ROOT = path.join(__dirname, "..", "..");
const read = (p: string) => fs.readFileSync(path.join(ROOT, p));

describe("ELF section reader", () => {
  it("reads ELF64 (RISC-V) allocated sections with VMA, LMA and NOBITS", () => {
    const elf = parseElf(read("fixtures/elf/mpfs-lim.elf"));
    assert.strictEqual(elf.is64, true);
    const byName = new Map(elf.sections.map((s) => [s.name, s]));
    assert.deepStrictEqual(byName.get(".text"), { name: ".text", vma: 0x08000000, lma: 0x08000000, size: 0xbf0, noBits: false });
    assert.deepStrictEqual(byName.get(".ram_code"), { name: ".ram_code", vma: 0x01001c00, lma: 0x08000bf0, size: 0x10, noBits: false });
    assert.deepStrictEqual(byName.get(".stack"), { name: ".stack", vma: 0x08004000, lma: 0x08004000, size: 0xa000, noBits: true });
    // Non-allocated and empty sections are skipped.
    assert.ok(!byName.has(".comment"));
    assert.ok(!byName.has(".data"));
  });

  it("reads ELF32 (ARM) and derives the LMA of `> ram AT> rom` sections", () => {
    const elf = parseElf(read("fixtures/elf/arm.elf"));
    assert.strictEqual(elf.is64, false);
    const data = elf.sections.find((s) => s.name === ".data")!;
    assert.strictEqual(data.vma, 0x20000000);
    assert.strictEqual(data.lma, 0x08000be8);
    const bss = elf.sections.find((s) => s.name === ".bss")!;
    assert.strictEqual(bss.noBits, true);
    assert.strictEqual(bss.lma, bss.vma);
  });

  it("rejects non-ELF and truncated input", () => {
    assert.throws(() => parseElf(new TextEncoder().encode("MEMORY { }".padEnd(64))), ElfParseError);
    assert.throws(() => parseElf(read("fixtures/elf/arm.elf").subarray(0, 100)), ElfParseError);
  });
});

describe("region occupancy and stack/heap headroom", () => {
  const mpfsScript = () => parseLinkerScript(fs.readFileSync(path.join(ROOT, "examples/mpfs-lim.ld"), "utf8")).script;
  const mpfsElf = () => parseElf(read("fixtures/elf/mpfs-lim.elf")).sections;

  it("mpfs-lim l2lim: counts code/data, load images and alignment gaps", () => {
    const occ = computeRegionOccupancy(mpfsScript(), "l2lim", mpfsElf())!;
    assert.strictEqual(occ.builtStackBytes, 0xa000);
    assert.strictEqual(occ.builtHeapBytes, 0x2000);
    // .text + .ram_code load image + .sdata + .bss + .app_hart_common
    assert.strictEqual(occ.codeDataBytes, 0xbf0 + 0x10 + 0x10 + 0x5e0 + 0x1000);
    assert.strictEqual(occ.builtEnd, 0x0800f000);
    assert.strictEqual(occ.headroom, 0x08040000 - 0x0800f000);
    assert.strictEqual(occ.draftDiffersFromBuild, false);
  });

  it("counts a section's run-time copy in its VMA region", () => {
    const occ = computeRegionOccupancy(mpfsScript(), "switch_code_dtim", mpfsElf())!;
    assert.deepStrictEqual(occ.occupants.map((o) => [o.name, o.loadImage]), [[".ram_code", false]]);
    assert.strictEqual(occ.headroom, 1024 - 0x10);
  });

  it("adjusts headroom for unsaved stack/heap edits", () => {
    const script = mpfsScript();
    const heap = detectStackHeap(script).heap[0];
    const edited = parseLinkerScript(applyTextEdits(script.sourceText, updateStackHeapSize(script, heap, "24k"))).script;
    const occ = computeRegionOccupancy(edited, "l2lim", mpfsElf())!;
    assert.strictEqual(occ.scriptHeapBytes, 24 * 1024);
    assert.strictEqual(occ.headroom, 0x08040000 - 0x0800f000 - 16 * 1024);
    assert.strictEqual(occ.draftDiffersFromBuild, true);
  });

  it("ARM: ram holds .data/.bss/.heap/.stack, rom holds .text plus .data's load image", () => {
    const script = parseLinkerScript(read("fixtures/elf/arm.ld").toString("utf8")).script;
    const sections = parseElf(read("fixtures/elf/arm.elf")).sections;
    const ram = computeRegionOccupancy(script, "ram", sections)!;
    assert.strictEqual(ram.codeDataBytes, 4 + 0x5dc);
    assert.strictEqual(ram.builtHeapBytes, 0x800);
    assert.strictEqual(ram.builtStackBytes, 0x1000);
    assert.strictEqual(ram.headroom, 16 * 1024 - (0x20000de0 + 0x1000 - 0x20000000));
    const rom = computeRegionOccupancy(script, "rom", sections)!;
    assert.ok(rom.occupants.some((o) => o.name === ".data" && o.loadImage));
    assert.strictEqual(rom.headroom, 64 * 1024 - 0xbec);
  });

  it("is undefined for an unknown region", () => {
    assert.strictEqual(computeRegionOccupancy(mpfsScript(), "nope", mpfsElf()), undefined);
  });
});
