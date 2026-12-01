/**
 * Minimal pure-Node PE COFF (.syso) builder for x86_64 Windows executables.
 * Embeds RT_ICON (3), RT_GROUP_ICON (14), and RT_MANIFEST (24) without windres/rc.exe.
 */
import fs from 'node:fs/promises';

function align4(n) {
  return (n + 3) & ~3;
}

function buildManifestXml(productName, version) {
  const cleanVer = String(version || '1.0.0').replace(/[^0-9.]/g, '').split('.').slice(0, 4);
  while (cleanVer.length < 4) cleanVer.push('0');
  const assemblyVersion = cleanVer.join('.');
  const safeName = String(productName || 'RemoteDeck Setup').replace(/[^A-Za-z0-9._-]/g, '');
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <assemblyIdentity version="${assemblyVersion}" processorArchitecture="amd64" name="${safeName || 'RemoteDeck.Setup'}" type="win32"/>
  <dependency>
    <dependentAssembly>
      <assemblyIdentity type="win32" name="Microsoft.Windows.Common-Controls" version="6.0.0.0" processorArchitecture="amd64" publicKeyToken="6595b64144ccf1df" language="*"/>
    </dependentAssembly>
  </dependency>
  <trustInfo xmlns="urn:schemas-microsoft-com:asm.v3">
    <security>
      <requestedPrivileges>
        <requestedExecutionLevel level="asInvoker" uiAccess="false"/>
      </requestedPrivileges>
    </security>
  </trustInfo>
  <application xmlns="urn:schemas-microsoft-com:asm.v3">
    <windowsSettings>
      <dpiAware xmlns="http://schemas.microsoft.com/SMI/2005/WindowsSettings">true/pm</dpiAware>
    </windowsSettings>
  </application>
</assembly>
`;
}

function parseIco(icoBuf) {
  if (icoBuf.length < 6) {
    throw new Error('Invalid ICO file: too small');
  }
  const reserved = icoBuf.readUInt16LE(0);
  const type = icoBuf.readUInt16LE(2);
  const count = icoBuf.readUInt16LE(4);
  if (reserved !== 0 || type !== 1 || count <= 0) {
    throw new Error(`Invalid ICO header (reserved=${reserved}, type=${type}, count=${count})`);
  }
  const dirBytes = 6 + count * 16;
  if (icoBuf.length < dirBytes) {
    throw new Error('Invalid ICO file: truncated directory');
  }

  const grpDir = Buffer.alloc(6 + count * 14);
  grpDir.writeUInt16LE(0, 0);
  grpDir.writeUInt16LE(1, 2);
  grpDir.writeUInt16LE(count, 4);

  const iconEntries = [];
  for (let i = 0; i < count; i += 1) {
    const entryOff = 6 + i * 16;
    const size = icoBuf.readUInt32LE(entryOff + 8);
    const offset = icoBuf.readUInt32LE(entryOff + 12);
    if (offset + size > icoBuf.length) {
      throw new Error(`Invalid ICO image slice for entry ${i}`);
    }
    const id = i + 1;
    // Copy first 12 bytes of ICONDIRENTRY into GRPICONDIRENTRY + 2-byte resource ID
    const grpOff = 6 + i * 14;
    icoBuf.copy(grpDir, grpOff, entryOff, entryOff + 12);
    grpDir.writeUInt16LE(id, grpOff + 12);

    iconEntries.push({
      id,
      data: icoBuf.subarray(offset, offset + size),
    });
  }

  return { grpDir, iconEntries };
}

/**
 * Build an x86_64 Windows COFF `.syso` resource object from an `.ico` + manifest.
 */
export async function buildWindowsSyso({ icoPath, outSysoPath, productName = 'RemoteDeck.Setup', version = '1.2.0' }) {
  const icoBuf = await fs.readFile(icoPath);
  const { grpDir, iconEntries } = parseIco(icoBuf);
  const manifestBuf = Buffer.from(buildManifestXml(productName, version), 'utf8');

  // Resource types sorted by ascending integer ID: 3 (RT_ICON), 14 (RT_GROUP_ICON), 24 (RT_MANIFEST)
  const types = [
    {
      typeId: 3,
      items: iconEntries.map((ic) => ({ id: ic.id, data: ic.data })),
    },
    {
      typeId: 14,
      items: [{ id: 1, data: grpDir }],
    },
    {
      typeId: 24,
      items: [{ id: 1, data: manifestBuf }],
    },
  ];
  for (const t of types) {
    t.items.sort((a, b) => a.id - b.id);
  }
  types.sort((a, b) => a.typeId - b.typeId);

  // Calculate exact .rsrc offsets:
  // [Level 1 Type Dir] + [Level 2 ID Dirs...] + [Level 3 Lang Dirs...] + [DataEntries...] + [Aligned Data...]
  let cursor = 16 + types.length * 8;

  for (const t of types) {
    t.dirOffset = cursor;
    cursor += 16 + t.items.length * 8;
  }

  const flatItems = [];
  for (const t of types) {
    for (const item of t.items) {
      item.langDirOffset = cursor;
      cursor += 16 + 8;
      flatItems.push(item);
    }
  }

  for (const item of flatItems) {
    item.dataEntryOffset = cursor;
    cursor += 16;
  }

  cursor = align4(cursor);
  for (const item of flatItems) {
    item.dataOffset = cursor;
    cursor += align4(item.data.length);
  }

  const rsrcSize = align4(cursor);
  const rsrcBuf = Buffer.alloc(rsrcSize);

  const writeDirHeader = (offset, idCount) => {
    rsrcBuf.writeUInt16LE(idCount, offset + 14);
  };
  const writeDirEntry = (offset, id, targetOffset, isSubdir) => {
    rsrcBuf.writeUInt32LE(id >>> 0, offset);
    rsrcBuf.writeUInt32LE(((isSubdir ? 0x80000000 : 0) | targetOffset) >>> 0, offset + 4);
  };

  // Level 1 Type Directory
  writeDirHeader(0, types.length);
  types.forEach((t, idx) => {
    writeDirEntry(16 + idx * 8, t.typeId, t.dirOffset, true);
  });

  // Level 2 ID Directories
  for (const t of types) {
    writeDirHeader(t.dirOffset, t.items.length);
    t.items.forEach((item, idx) => {
      writeDirEntry(t.dirOffset + 16 + idx * 8, item.id, item.langDirOffset, true);
    });
  }

  // Level 3 Language Directories (Lang 0x0409) & Data Entries & Raw Bytes
  const relocations = [];
  for (const item of flatItems) {
    writeDirHeader(item.langDirOffset, 1);
    writeDirEntry(item.langDirOffset + 16, 0x0409, item.dataEntryOffset, false);

    // IMAGE_RESOURCE_DATA_ENTRY (OffsetToData is patched by IMAGE_REL_AMD64_ADDR32NB)
    rsrcBuf.writeUInt32LE(item.dataOffset, item.dataEntryOffset);
    rsrcBuf.writeUInt32LE(item.data.length, item.dataEntryOffset + 4);
    rsrcBuf.writeUInt32LE(0, item.dataEntryOffset + 8);
    rsrcBuf.writeUInt32LE(0, item.dataEntryOffset + 12);
    relocations.push(item.dataEntryOffset);

    item.data.copy(rsrcBuf, item.dataOffset);
  }

  // Assemble x86_64 COFF container: FileHeader (20) + SectionHeader (40) + .rsrc + Relocs (10*N) + Symbol (18) + StringTable (4)
  const coffHeaderSize = 20;
  const sectionHeaderSize = 40;
  const rawDataOffset = coffHeaderSize + sectionHeaderSize; // 60
  const relocOffset = rawDataOffset + rsrcSize;
  const symOffset = relocOffset + relocations.length * 10;
  const strOffset = symOffset + 18;
  const totalSize = strOffset + 4;

  const out = Buffer.alloc(totalSize);

  // COFF File Header (IMAGE_FILE_MACHINE_AMD64 = 0x8664)
  out.writeUInt16LE(0x8664, 0);
  out.writeUInt16LE(1, 2); // NumberOfSections
  out.writeUInt32LE(0, 4); // TimeDateStamp
  out.writeUInt32LE(symOffset, 8); // PointerToSymbolTable
  out.writeUInt32LE(1, 12); // NumberOfSymbols
  out.writeUInt16LE(0, 16); // SizeOfOptionalHeader
  out.writeUInt16LE(0, 18); // Characteristics

  // Section Header ".rsrc"
  out.write('.rsrc', 20, 'ascii');
  out.writeUInt32LE(0, 28); // VirtualSize
  out.writeUInt32LE(0, 32); // VirtualAddress
  out.writeUInt32LE(rsrcSize, 36); // SizeOfRawData
  out.writeUInt32LE(rawDataOffset, 40); // PointerToRawData
  out.writeUInt32LE(relocOffset, 44); // PointerToRelocations
  out.writeUInt32LE(0, 48); // PointerToLinenumbers
  out.writeUInt16LE(relocations.length, 52); // NumberOfRelocations
  out.writeUInt16LE(0, 54); // NumberOfLinenumbers
  out.writeUInt32LE(0x40000040, 56); // IMAGE_SCN_CNT_INITIALIZED_DATA | IMAGE_SCN_MEM_READ

  // .rsrc data
  rsrcBuf.copy(out, rawDataOffset);

  // Relocation entries: IMAGE_REL_AMD64_ADDR32NB (0x0003) pointing to symbol 0
  relocations.forEach((va, idx) => {
    const rOff = relocOffset + idx * 10;
    out.writeUInt32LE(va, rOff);
    out.writeUInt32LE(0, rOff + 4);
    out.writeUInt16LE(0x0003, rOff + 8);
  });

  // 1 Symbol entry: ".rsrc", section 1, static storage class (3)
  out.write('.rsrc', symOffset, 'ascii');
  out.writeUInt32LE(0, symOffset + 8); // Value
  out.writeInt16LE(1, symOffset + 12); // SectionNumber
  out.writeUInt16LE(0, symOffset + 14); // Type
  out.writeUInt8(3, symOffset + 16); // IMAGE_SYM_CLASS_STATIC
  out.writeUInt8(0, symOffset + 17); // NumberOfAuxSymbols

  // String table (empty -> size 4)
  out.writeUInt32LE(4, strOffset);

  await fs.writeFile(outSysoPath, out);
  return { rsrcSize, relocations: relocations.length, iconCount: iconEntries.length };
}
