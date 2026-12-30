import assert from "node:assert/strict";
import { model, ARG_STRING, ARG_INT } from "./benchmarks/model.mjs";
import { compare } from "./benchmarks/runtime.mjs";

const chunks = [];
function emitU32(v) {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(v >>> 0, 0);
  chunks.push(b);
}
function emitBytes(buf) {
  emitU32(buf.length);
  if (buf.length > 0) chunks.push(Buffer.from(buf));
}

const m = model();
const {
  api,
  bytes,
  write,
  poBuf,
  poCapacity,
  outBuf,
  outCapacity,
  locBuf,
  ctxBuf,
  idBuf,
  patBuf,
  argBuf,
  argPoolBuf,
  runsBuf,
  runStride,
  maxRuns,
} = m;

const ukPo =
  'msgid ""\n' +
  'msgstr ""\n' +
  '"Language: uk\\n"\n\n' +
  'msgid "greeting"\n' +
  'msgstr "Привіт, {name}!"\n\n' +
  'msgctxt "git"\n' +
  'msgid "files"\n' +
  'msgstr "{count, plural, one {# файл} few {# файли} many {# файлів} other {# файлу}}"\n\n' +
  'msgid "rich_tip"\n' +
  'msgstr "<1/> Гілка <0>{branch}</0> готова"\n';

const enPo =
  'msgid ""\n' +
  'msgstr ""\n' +
  '"Language: en\\n"\n\n' +
  'msgid "only_en"\n' +
  "msgstr \"Fallback '{branch}' has {count, plural, one {# item} other {# items}}\"\n";

try {
  const badUtf8 = [0xf0, 0x80, 0x80, 0x80];
  const badCat = [1, 2, 3, 4, 5];
  const badPtr = m.allocate(16);
  bytes(badPtr, 4).set(badUtf8);
  const badCatPtr = m.allocate(16);
  bytes(badCatPtr, 5).set(badCat);

  const outSlice = (n) => bytes(outBuf, n);
  const runsSlice = (n) => bytes(runsBuf, n * runStride);
  outSlice(1024).fill(0x77);
  runsSlice(32).fill(0x77);

  /* Refusals */
  assert.equal(api.poraintl_compile_po(badPtr, 4, outBuf, 1024), 0n);
  assert.equal(api.poraintl_catalog_count(badCatPtr, 5), 0);
  assert.equal(
    api.poraintl_lookup(badCatPtr, 5, 0, 0, idBuf, write(idBuf, 64, "a"), outBuf, 1024),
    0n,
  );
  assert.equal(api.poraintl_plural(badPtr, 4, 0, 1.0, 0) >>> 0, 0xffffffff);
  assert.equal(api.poraintl_plural(locBuf, write(locBuf, 256, "en"), 2, 1.0, 0) >>> 0, 0xffffffff);
  assert.equal(
    api.poraintl_plural(locBuf, write(locBuf, 256, "en"), 0, Number.NaN, 0) >>> 0,
    0xffffffff,
  );
  assert.equal(
    api.poraintl_plural(locBuf, write(locBuf, 256, "en"), 0, Number.POSITIVE_INFINITY, 0) >>> 0,
    0xffffffff,
  );
  assert.equal(
    api.poraintl_format(
      locBuf,
      write(locBuf, 256, "en"),
      patBuf,
      write(patBuf, 64, "{unclosed"),
      0,
      0,
      0,
      0,
      outBuf,
      1024,
    ),
    0n,
  );
  assert.equal(
    api.poraintl_format_rich(
      locBuf,
      write(locBuf, 256, "en"),
      badPtr,
      4,
      0,
      0,
      0,
      0,
      outBuf,
      1024,
      runsBuf,
      32,
    ),
    0n,
  );
  assert.equal(
    api.poraintl_resolve_format(
      badCatPtr,
      5,
      0,
      0,
      locBuf,
      write(locBuf, 256, "en"),
      0,
      0,
      idBuf,
      write(idBuf, 64, "x"),
      0,
      0,
      0,
      0,
      outBuf,
      1024,
    ),
    0n,
  );
  assert.equal(
    api.poraintl_format_number(locBuf, write(locBuf, 256, "en"), Number.NaN, 0, 0, 2, outBuf, 1024),
    0n,
  );
  assert.equal(
    api.poraintl_format_number(locBuf, write(locBuf, 256, "en"), 1.5, 9, 0, 2, outBuf, 1024),
    0n,
  );
  assert.equal(
    api.poraintl_format_number(locBuf, write(locBuf, 256, "en"), 1.5, 0, 3, 1, outBuf, 1024),
    0n,
  );
  assert.equal(api.poraintl_canonical_locale(badPtr, 4, outBuf, 1024), 0n);
  assert.ok(outSlice(1024).every((v) => v === 0x77));
  assert.ok(runsSlice(32).every((v) => v === 0x77));

  /* Compile .po with short-buffer non-mutation check */
  const ukPoLen = write(poBuf, poCapacity, ukPo);
  const ukNeed = Number(api.poraintl_compile_po(poBuf, ukPoLen, 0, 0));
  assert.ok(ukNeed > 32 && ukNeed < 4096);
  const ukCatPtr = m.allocate(4096);
  bytes(ukCatPtr, 4096).fill(0x77);
  assert.equal(Number(api.poraintl_compile_po(poBuf, ukPoLen, ukCatPtr, ukNeed - 1)), ukNeed);
  assert.ok(bytes(ukCatPtr, 4096).every((v) => v === 0x77));
  assert.equal(Number(api.poraintl_compile_po(poBuf, ukPoLen, ukCatPtr, ukNeed)), ukNeed);
  assert.equal(bytes(ukCatPtr, 4096)[ukNeed], 0x77);
  assert.equal(api.poraintl_catalog_count(ukCatPtr, ukNeed), 3);
  emitBytes(bytes(ukCatPtr, ukNeed));

  const enPoLen = write(poBuf, poCapacity, enPo);
  const enNeed = Number(api.poraintl_compile_po(poBuf, enPoLen, 0, 0));
  const enCatPtr = m.allocate(Math.max(1, enNeed));
  assert.equal(Number(api.poraintl_compile_po(poBuf, enPoLen, enCatPtr, enNeed)), enNeed);
  assert.equal(api.poraintl_catalog_count(enCatPtr, enNeed), 1);

  /* Lookup + short-buffer check */
  const ctxLen = write(ctxBuf, 4096, "git");
  const idLen = write(idBuf, 65536, "files");
  const lkNeed = api.poraintl_lookup(ukCatPtr, ukNeed, ctxBuf, ctxLen, idBuf, idLen, 0, 0);
  assert.ok(lkNeed > 1n);
  const lkLen = Number(lkNeed - 1n);
  outSlice(1024).fill(0x77);
  assert.equal(
    api.poraintl_lookup(ukCatPtr, ukNeed, ctxBuf, ctxLen, idBuf, idLen, outBuf, lkLen - 1),
    lkNeed,
  );
  assert.ok(outSlice(1024).every((v) => v === 0x77));
  assert.equal(
    api.poraintl_lookup(ukCatPtr, ukNeed, ctxBuf, ctxLen, idBuf, idLen, outBuf, lkLen),
    lkNeed,
  );
  assert.equal(outSlice(1024)[lkLen], 0x77);
  emitBytes(outSlice(lkLen));

  /* Corrupted PINT value UTF-8 must be cleanly refused */
  const corruptCatPtr = m.allocate(enNeed);
  bytes(corruptCatPtr, enNeed).set(bytes(enCatPtr, enNeed));
  bytes(corruptCatPtr, enNeed)[enNeed - 1] = 0xff;
  const onlyEnCheckLen = write(idBuf, 65536, "only_en");
  assert.equal(
    api.poraintl_lookup(corruptCatPtr, enNeed, 0, 0, idBuf, onlyEnCheckLen, outBuf, outCapacity),
    0n,
  );
  write(idBuf, 65536, "files");

  /* Stage args */
  const staged = m.stageArgs([
    { name: "name", kind: ARG_STRING, value: "Poracode" },
    { name: "count", kind: ARG_INT, value: 23 },
    { name: "branch", kind: ARG_STRING, value: "main" },
  ]);

  /* Format plain + short-buffer check */
  const ukLocLen = write(locBuf, 256, "uk");
  const greetPatLen = write(patBuf, 65536, "Привіт, {name}!");
  const fmtNeed = api.poraintl_format(
    locBuf,
    ukLocLen,
    patBuf,
    greetPatLen,
    argBuf,
    staged.count,
    argPoolBuf,
    staged.poolLen,
    0,
    0,
  );
  assert.ok(fmtNeed > 1n);
  const fmtLen = Number(fmtNeed - 1n);
  outSlice(1024).fill(0x77);
  assert.equal(
    api.poraintl_format(
      locBuf,
      ukLocLen,
      patBuf,
      greetPatLen,
      argBuf,
      staged.count,
      argPoolBuf,
      staged.poolLen,
      outBuf,
      fmtLen - 1,
    ),
    fmtNeed,
  );
  assert.ok(outSlice(1024).every((v) => v === 0x77));
  assert.equal(
    api.poraintl_format(
      locBuf,
      ukLocLen,
      patBuf,
      greetPatLen,
      argBuf,
      staged.count,
      argPoolBuf,
      staged.poolLen,
      outBuf,
      fmtLen,
    ),
    fmtNeed,
  );
  assert.equal(outSlice(1024)[fmtLen], 0x77);
  emitBytes(outSlice(fmtLen));

  /* Resolve + format across primary -> fallback */
  const rf1 = api.poraintl_resolve_format(
    ukCatPtr,
    ukNeed,
    enCatPtr,
    enNeed,
    locBuf,
    ukLocLen,
    ctxBuf,
    ctxLen,
    idBuf,
    idLen,
    argBuf,
    staged.count,
    argPoolBuf,
    staged.poolLen,
    outBuf,
    outCapacity,
  );
  assert.ok(rf1 > 1n);
  emitBytes(outSlice(Number(rf1 - 1n)));

  const enLocLen = write(locBuf, 256, "en");
  const onlyEnLen = write(idBuf, 65536, "only_en");
  const rf2Need = api.poraintl_resolve_format(
    ukCatPtr,
    ukNeed,
    enCatPtr,
    enNeed,
    locBuf,
    enLocLen,
    0,
    0,
    idBuf,
    onlyEnLen,
    argBuf,
    staged.count,
    argPoolBuf,
    staged.poolLen,
    0,
    0,
  );
  assert.ok(rf2Need > 1n);
  const rf2Len = Number(rf2Need - 1n);
  outSlice(1024).fill(0x77);
  assert.equal(
    api.poraintl_resolve_format(
      ukCatPtr,
      ukNeed,
      enCatPtr,
      enNeed,
      locBuf,
      enLocLen,
      0,
      0,
      idBuf,
      onlyEnLen,
      argBuf,
      staged.count,
      argPoolBuf,
      staged.poolLen,
      outBuf,
      rf2Len - 1,
    ),
    rf2Need,
  );
  assert.ok(outSlice(1024).every((v) => v === 0x77));
  assert.equal(
    api.poraintl_resolve_format(
      ukCatPtr,
      ukNeed,
      enCatPtr,
      enNeed,
      locBuf,
      enLocLen,
      0,
      0,
      idBuf,
      onlyEnLen,
      argBuf,
      staged.count,
      argPoolBuf,
      staged.poolLen,
      outBuf,
      rf2Len,
    ),
    rf2Need,
  );
  emitBytes(outSlice(rf2Len));

  /* Format rich with short text_out and short runs_out checks */
  const ukLocLen2 = write(locBuf, 256, "uk");
  const richPatLen = write(patBuf, 65536, "<1/> Гілка <0>{branch}</0> готова");
  const richNeed = api.poraintl_format_rich(
    locBuf,
    ukLocLen2,
    patBuf,
    richPatLen,
    argBuf,
    staged.count,
    argPoolBuf,
    staged.poolLen,
    0,
    0,
    0,
    0,
  );
  const richRuns = Number(richNeed >> 32n) - 1;
  const richText = Number(richNeed & 0xffffffffn);
  assert.ok(richNeed > 0n && richRuns >= 2 && richText > 0);
  outSlice(1024).fill(0x77);
  runsSlice(32).fill(0x77);
  assert.equal(
    api.poraintl_format_rich(
      locBuf,
      ukLocLen2,
      patBuf,
      richPatLen,
      argBuf,
      staged.count,
      argPoolBuf,
      staged.poolLen,
      outBuf,
      richText - 1,
      runsBuf,
      richRuns,
    ),
    richNeed,
  );
  assert.equal(
    api.poraintl_format_rich(
      locBuf,
      ukLocLen2,
      patBuf,
      richPatLen,
      argBuf,
      staged.count,
      argPoolBuf,
      staged.poolLen,
      outBuf,
      richText,
      runsBuf,
      richRuns - 1,
    ),
    richNeed,
  );
  assert.ok(outSlice(1024).every((v) => v === 0x77));
  assert.ok(runsSlice(32).every((v) => v === 0x77));
  assert.equal(
    api.poraintl_format_rich(
      locBuf,
      ukLocLen2,
      patBuf,
      richPatLen,
      argBuf,
      staged.count,
      argPoolBuf,
      staged.poolLen,
      outBuf,
      richText,
      runsBuf,
      richRuns,
    ),
    richNeed,
  );
  assert.equal(outSlice(1024)[richText], 0x77);
  emitBytes(outSlice(richText));
  emitBytes(runsSlice(richRuns));

  /* Plurals */
  emitU32(m.plural("en", 1.0, { ordinal: false }));
  emitU32(m.plural("en", 2.0, { ordinal: true }));
  emitU32(m.plural("en", 3.0, { ordinal: true }));
  emitU32(m.plural("uk", 21.0, { ordinal: false }));
  emitU32(m.plural("uk", 23.0, { ordinal: false }));
  emitU32(m.plural("uk", 25.0, { ordinal: false }));
  emitU32(m.plural("ja", 1.0, { ordinal: false }));

  /* Numbers with short-buffer check */
  const n1LocLen = write(locBuf, 256, "en");
  const n1 = api.poraintl_format_number(locBuf, n1LocLen, 12345.67, 0, 2, 2, 0, 0);
  assert.ok(n1 > 1n);
  const n1Len = Number(n1 - 1n);
  outSlice(1024).fill(0x77);
  assert.equal(
    api.poraintl_format_number(locBuf, n1LocLen, 12345.67, 0, 2, 2, outBuf, n1Len - 1),
    n1,
  );
  assert.ok(outSlice(1024).every((v) => v === 0x77));
  assert.equal(api.poraintl_format_number(locBuf, n1LocLen, 12345.67, 0, 2, 2, outBuf, n1Len), n1);
  emitBytes(outSlice(n1Len));

  const n2 = api.poraintl_format_number(
    locBuf,
    write(locBuf, 256, "de"),
    0.425,
    2,
    0,
    1,
    outBuf,
    outCapacity,
  );
  assert.ok(n2 > 1n);
  emitBytes(outSlice(Number(n2 - 1n)));

  const n3 = api.poraintl_format_number(
    locBuf,
    write(locBuf, 256, "en"),
    1500000.0,
    3,
    0,
    1,
    outBuf,
    outCapacity,
  );
  assert.ok(n3 > 1n);
  emitBytes(outSlice(Number(n3 - 1n)));

  /* Canonical locale with short-buffer check */
  const rawLocLen = write(locBuf, 256, "zh_hans_cn");
  const clNeed = api.poraintl_canonical_locale(locBuf, rawLocLen, 0, 0);
  assert.ok(clNeed > 1n);
  const clLen = Number(clNeed - 1n);
  outSlice(1024).fill(0x77);
  assert.equal(api.poraintl_canonical_locale(locBuf, rawLocLen, outBuf, clLen - 1), clNeed);
  assert.ok(outSlice(1024).every((v) => v === 0x77));
  assert.equal(api.poraintl_canonical_locale(locBuf, rawLocLen, outBuf, clLen), clNeed);
  emitBytes(outSlice(clLen));

  /* Zero-alloc hot path across 256 iterations */
  const ukLocHot = write(locBuf, 256, "uk");
  const filesIdHot = write(idBuf, 65536, "files");
  const greetPatPtr = m.allocate(64);
  const greetHotLen = write(greetPatPtr, 64, "Привіт, {name}!");
  const richPatPtr = m.allocate(128);
  const richHotLen = write(richPatPtr, 128, "<1/> Гілка <0>{branch}</0> готова");
  const enLocPtr = m.allocate(16);
  const enHotLen = write(enLocPtr, 16, "en");
  const rawLocPtr = m.allocate(32);
  const rawHotLen = write(rawLocPtr, 32, "zh_hans_cn");

  const allocsBefore = api.poraintl_allocs();
  for (let i = 0; i < 256; i++) {
    assert.equal(
      api.poraintl_lookup(ukCatPtr, ukNeed, ctxBuf, ctxLen, idBuf, filesIdHot, outBuf, outCapacity),
      lkNeed,
    );
    assert.ok(api.poraintl_plural(locBuf, ukLocHot, 0, i, 0) >>> 0 <= 5);
    assert.equal(
      api.poraintl_format(
        locBuf,
        ukLocHot,
        greetPatPtr,
        greetHotLen,
        argBuf,
        staged.count,
        argPoolBuf,
        staged.poolLen,
        outBuf,
        outCapacity,
      ),
      fmtNeed,
    );
    assert.equal(
      api.poraintl_format_rich(
        locBuf,
        ukLocHot,
        richPatPtr,
        richHotLen,
        argBuf,
        staged.count,
        argPoolBuf,
        staged.poolLen,
        outBuf,
        outCapacity,
        runsBuf,
        maxRuns,
      ),
      richNeed,
    );
    assert.equal(
      api.poraintl_resolve_format(
        ukCatPtr,
        ukNeed,
        enCatPtr,
        enNeed,
        locBuf,
        ukLocHot,
        ctxBuf,
        ctxLen,
        idBuf,
        filesIdHot,
        argBuf,
        staged.count,
        argPoolBuf,
        staged.poolLen,
        outBuf,
        outCapacity,
      ),
      rf1,
    );
    assert.equal(
      api.poraintl_format_number(enLocPtr, enHotLen, 12345.67, 0, 2, 2, outBuf, outCapacity),
      n1,
    );
    assert.equal(api.poraintl_canonical_locale(rawLocPtr, rawHotLen, outBuf, outCapacity), clNeed);
  }
  assert.equal(api.poraintl_allocs(), allocsBefore);

  compare(Buffer.concat(chunks));
} finally {
  m.close();
}
