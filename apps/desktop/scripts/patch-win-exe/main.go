//go:build windows

package main

import (
	"bytes"
	"encoding/binary"
	"flag"
	"fmt"
	"os"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"unicode/utf16"
	"unsafe"
)

const (
	rtIcon      uintptr = 3
	rtGroupIcon uintptr = 14
	rtVersion   uintptr = 16

	loadLibraryAsDatafile uintptr = 0x00000002
	langEnglishUS         uint16  = 0x0409
	codePageUnicode       uint16  = 0x04B0
)

var (
	kernel32                    = syscall.NewLazyDLL("kernel32.dll")
	procLoadLibraryExW          = kernel32.NewProc("LoadLibraryExW")
	procFreeLibrary             = kernel32.NewProc("FreeLibrary")
	procEnumResourceNamesW      = kernel32.NewProc("EnumResourceNamesW")
	procEnumResourceLanguagesW  = kernel32.NewProc("EnumResourceLanguagesW")
	procBeginUpdateResourceW    = kernel32.NewProc("BeginUpdateResourceW")
	procUpdateResourceW         = kernel32.NewProc("UpdateResourceW")
	procEndUpdateResourceW      = kernel32.NewProc("EndUpdateResourceW")
)

type existingResource struct {
	typeID    uintptr
	nameIsStr bool
	nameID    uintptr
	nameStr   string
	lang      uint16
}

var (
	enumMu        sync.Mutex
	collectedRes  []existingResource
	enumNamesCb   = syscall.NewCallback(enumResNamesProc)
	enumLangsCb   = syscall.NewCallback(enumResLangsProc)
)

func utf16PtrToString(p uintptr) string {
	if p == 0 {
		return ""
	}
	var u []uint16
	for i := uintptr(0); ; i += 2 {
		ch := *(*uint16)(unsafe.Pointer(p + i))
		if ch == 0 {
			break
		}
		u = append(u, ch)
	}
	return string(utf16.Decode(u))
}

func enumResLangsProc(_ uintptr, resType, resName uintptr, wLang uint16, _ uintptr) uintptr {
	item := existingResource{
		typeID: resType,
		lang:   wLang,
	}
	if resName>>16 == 0 {
		item.nameID = resName
	} else {
		item.nameIsStr = true
		item.nameStr = utf16PtrToString(resName)
	}
	collectedRes = append(collectedRes, item)
	return 1
}

func enumResNamesProc(hMod, resType, resName, _ uintptr) uintptr {
	_, _, _ = procEnumResourceLanguagesW.Call(hMod, resType, resName, enumLangsCb, 0)
	return 1
}

func enumerateResources(exePath string, typeIDs ...uintptr) ([]existingResource, error) {
	enumMu.Lock()
	defer enumMu.Unlock()

	exePtr, err := syscall.UTF16PtrFromString(exePath)
	if err != nil {
		return nil, err
	}
	hMod, _, callErr := procLoadLibraryExW.Call(uintptr(unsafe.Pointer(exePtr)), 0, loadLibraryAsDatafile)
	if hMod == 0 {
		return nil, fmt.Errorf("LoadLibraryExW failed: %w", callErr)
	}
	defer procFreeLibrary.Call(hMod)

	collectedRes = nil
	for _, tid := range typeIDs {
		_, _, _ = procEnumResourceNamesW.Call(hMod, tid, enumNamesCb, 0)
	}
	out := make([]existingResource, len(collectedRes))
	copy(out, collectedRes)
	collectedRes = nil
	return out, nil
}

type iconEntry struct {
	id   uint16
	data []byte
}

func parseIco(icoBuf []byte) ([]byte, []iconEntry, error) {
	if len(icoBuf) < 6 {
		return nil, nil, fmt.Errorf("invalid ICO file: too small")
	}
	reserved := binary.LittleEndian.Uint16(icoBuf[0:2])
	typ := binary.LittleEndian.Uint16(icoBuf[2:4])
	count := int(binary.LittleEndian.Uint16(icoBuf[4:6]))
	if reserved != 0 || typ != 1 || count <= 0 {
		return nil, nil, fmt.Errorf("invalid ICO header (reserved=%d type=%d count=%d)", reserved, typ, count)
	}
	dirBytes := 6 + count*16
	if len(icoBuf) < dirBytes {
		return nil, nil, fmt.Errorf("invalid ICO file: truncated directory")
	}

	grpDir := make([]byte, 6+count*14)
	binary.LittleEndian.PutUint16(grpDir[0:2], 0)
	binary.LittleEndian.PutUint16(grpDir[2:4], 1)
	binary.LittleEndian.PutUint16(grpDir[4:6], uint16(count))

	entries := make([]iconEntry, 0, count)
	for i := 0; i < count; i++ {
		entryOff := 6 + i*16
		size := int(binary.LittleEndian.Uint32(icoBuf[entryOff+8 : entryOff+12]))
		offset := int(binary.LittleEndian.Uint32(icoBuf[entryOff+12 : entryOff+16]))
		if size <= 0 || offset < dirBytes || offset+size > len(icoBuf) {
			return nil, nil, fmt.Errorf("invalid ICO image slice at index %d", i)
		}
		id := uint16(i + 1)
		grpOff := 6 + i*14
		copy(grpDir[grpOff:grpOff+12], icoBuf[entryOff:entryOff+12])
		binary.LittleEndian.PutUint16(grpDir[grpOff+12:grpOff+14], id)

		img := make([]byte, size)
		copy(img, icoBuf[offset:offset+size])
		entries = append(entries, iconEntry{id: id, data: img})
	}
	return grpDir, entries, nil
}

func parseVersionTuple(ver string) [4]uint16 {
	clean := strings.TrimPrefix(strings.TrimSpace(ver), "v")
	if idx := strings.IndexAny(clean, "-+"); idx >= 0 {
		clean = clean[:idx]
	}
	parts := strings.Split(clean, ".")
	var nums [4]uint16
	for i := 0; i < 4 && i < len(parts); i++ {
		n, err := strconv.Atoi(strings.TrimSpace(parts[i]))
		if err == nil && n >= 0 && n <= 65535 {
			nums[i] = uint16(n)
		}
	}
	return nums
}

func pad4(buf *bytes.Buffer) {
	for buf.Len()%4 != 0 {
		buf.WriteByte(0)
	}
}

func writeUtf16Z(buf *bytes.Buffer, s string) int {
	units := utf16.Encode([]rune(s))
	units = append(units, 0)
	for _, u := range units {
		_ = binary.Write(buf, binary.LittleEndian, u)
	}
	return len(units)
}

func wrapVersionNode(key string, valLen, wType uint16, valueBytes []byte, children [][]byte) []byte {
	var b bytes.Buffer
	_ = binary.Write(&b, binary.LittleEndian, uint16(0)) // placeholder wLength
	_ = binary.Write(&b, binary.LittleEndian, valLen)
	_ = binary.Write(&b, binary.LittleEndian, wType)
	writeUtf16Z(&b, key)
	if len(valueBytes) > 0 || len(children) > 0 {
		pad4(&b)
	}
	if len(valueBytes) > 0 {
		b.Write(valueBytes)
	}
	for _, ch := range children {
		pad4(&b)
		b.Write(ch)
	}
	out := b.Bytes()
	binary.LittleEndian.PutUint16(out[0:2], uint16(len(out)))
	return out
}

func buildStringNode(key, val string) []byte {
	var valBuf bytes.Buffer
	wordCount := writeUtf16Z(&valBuf, val)
	return wrapVersionNode(key, uint16(wordCount), 1, valBuf.Bytes(), nil)
}

type versionMeta struct {
	CompanyName      string
	FileDescription  string
	ProductName      string
	OriginalFilename string
	InternalName     string
	Version          string
}

func buildVersionInfo(meta versionMeta) []byte {
	v := parseVersionTuple(meta.Version)
	verStr := fmt.Sprintf("%d.%d.%d.%d", v[0], v[1], v[2], v[3])

	// VS_FIXEDFILEINFO (52 bytes)
	var fixed bytes.Buffer
	_ = binary.Write(&fixed, binary.LittleEndian, uint32(0xFEEF04BD))             // dwSignature
	_ = binary.Write(&fixed, binary.LittleEndian, uint32(0x00010000))             // dwStrucVersion
	_ = binary.Write(&fixed, binary.LittleEndian, uint32(v[0])<<16|uint32(v[1]))  // dwFileVersionMS
	_ = binary.Write(&fixed, binary.LittleEndian, uint32(v[2])<<16|uint32(v[3]))  // dwFileVersionLS
	_ = binary.Write(&fixed, binary.LittleEndian, uint32(v[0])<<16|uint32(v[1]))  // dwProductVersionMS
	_ = binary.Write(&fixed, binary.LittleEndian, uint32(v[2])<<16|uint32(v[3]))  // dwProductVersionLS
	_ = binary.Write(&fixed, binary.LittleEndian, uint32(0x3F))                   // dwFileFlagsMask
	_ = binary.Write(&fixed, binary.LittleEndian, uint32(0))                      // dwFileFlags
	_ = binary.Write(&fixed, binary.LittleEndian, uint32(0x00040004))             // dwFileOS (VOS_NT_WINDOWS32)
	_ = binary.Write(&fixed, binary.LittleEndian, uint32(1))                      // dwFileType (VFT_APP)
	_ = binary.Write(&fixed, binary.LittleEndian, uint32(0))                      // dwFileSubtype
	_ = binary.Write(&fixed, binary.LittleEndian, uint32(0))                      // dwFileDateMS
	_ = binary.Write(&fixed, binary.LittleEndian, uint32(0))                      // dwFileDateLS

	strNodes := [][]byte{
		buildStringNode("CompanyName", meta.CompanyName),
		buildStringNode("FileDescription", meta.FileDescription),
		buildStringNode("FileVersion", verStr),
		buildStringNode("InternalName", meta.InternalName),
		buildStringNode("OriginalFilename", meta.OriginalFilename),
		buildStringNode("ProductName", meta.ProductName),
		buildStringNode("ProductVersion", verStr),
	}
	strTable := wrapVersionNode("040904B0", 0, 1, nil, strNodes)
	strFileInfo := wrapVersionNode("StringFileInfo", 0, 1, nil, [][]byte{strTable})

	var trans bytes.Buffer
	_ = binary.Write(&trans, binary.LittleEndian, langEnglishUS)
	_ = binary.Write(&trans, binary.LittleEndian, codePageUnicode)
	varNode := wrapVersionNode("Translation", uint16(trans.Len()), 0, trans.Bytes(), nil)
	varFileInfo := wrapVersionNode("VarFileInfo", 0, 1, nil, [][]byte{varNode})

	fixedBytes := fixed.Bytes()
	return wrapVersionNode("VS_VERSION_INFO", uint16(len(fixedBytes)), 0, fixedBytes, [][]byte{strFileInfo, varFileInfo})
}

func patchExe(exePath, icoPath string, meta versionMeta) error {
	icoBuf, err := os.ReadFile(icoPath)
	if err != nil {
		return fmt.Errorf("read ico: %w", err)
	}
	grpDir, icons, err := parseIco(icoBuf)
	if err != nil {
		return err
	}
	verBuf := buildVersionInfo(meta)

	existing, err := enumerateResources(exePath, rtIcon, rtGroupIcon, rtVersion)
	if err != nil {
		return err
	}

	exePtr, err := syscall.UTF16PtrFromString(exePath)
	if err != nil {
		return err
	}
	hUpdate, _, beginErr := procBeginUpdateResourceW.Call(uintptr(unsafe.Pointer(exePtr)), 0)
	if hUpdate == 0 {
		return fmt.Errorf("BeginUpdateResourceW failed: %w", beginErr)
	}

	committed := false
	defer func() {
		if !committed {
			_, _, _ = procEndUpdateResourceW.Call(hUpdate, 1)
		}
	}()

	kept := make([][]byte, 0, len(icons)+2)
	var strPtrs []*uint16

	for _, item := range existing {
		nameArg := item.nameID
		if item.nameIsStr {
			u16, err := syscall.UTF16PtrFromString(item.nameStr)
			if err != nil {
				return err
			}
			strPtrs = append(strPtrs, u16)
			nameArg = uintptr(unsafe.Pointer(u16))
		}
		ok, _, delErr := procUpdateResourceW.Call(hUpdate, item.typeID, nameArg, uintptr(item.lang), 0, 0)
		if ok == 0 {
			return fmt.Errorf("delete old resource type=%d lang=0x%x failed: %w", item.typeID, item.lang, delErr)
		}
	}

	for _, ic := range icons {
		kept = append(kept, ic.data)
		ok, _, addErr := procUpdateResourceW.Call(
			hUpdate,
			rtIcon,
			uintptr(ic.id),
			uintptr(langEnglishUS),
			uintptr(unsafe.Pointer(&ic.data[0])),
			uintptr(len(ic.data)),
		)
		if ok == 0 {
			return fmt.Errorf("write RT_ICON #%d failed: %w", ic.id, addErr)
		}
	}

	kept = append(kept, grpDir, verBuf)
	ok, _, grpErr := procUpdateResourceW.Call(
		hUpdate,
		rtGroupIcon,
		1,
		uintptr(langEnglishUS),
		uintptr(unsafe.Pointer(&grpDir[0])),
		uintptr(len(grpDir)),
	)
	if ok == 0 {
		return fmt.Errorf("write RT_GROUP_ICON #1 failed: %w", grpErr)
	}

	ok, _, verErr := procUpdateResourceW.Call(
		hUpdate,
		rtVersion,
		1,
		uintptr(langEnglishUS),
		uintptr(unsafe.Pointer(&verBuf[0])),
		uintptr(len(verBuf)),
	)
	if ok == 0 {
		return fmt.Errorf("write RT_VERSION #1 failed: %w", verErr)
	}

	endOk, _, endErr := procEndUpdateResourceW.Call(hUpdate, 0)
	runtime.KeepAlive(kept)
	runtime.KeepAlive(strPtrs)
	if endOk == 0 {
		return fmt.Errorf("EndUpdateResourceW failed: %w", endErr)
	}
	committed = true
	return nil
}

func main() {
	exePath := flag.String("exe", "", "Target PE executable path")
	icoPath := flag.String("ico", "", "Source ICO file path")
	product := flag.String("product", "RemoteDeck", "ProductName")
	description := flag.String("description", "RemoteDeck", "FileDescription")
	company := flag.String("company", "RemoteDeck", "CompanyName")
	original := flag.String("original", "RemoteDeck.exe", "OriginalFilename")
	version := flag.String("version", "1.0.0", "File/Product version")
	flag.Parse()

	if strings.TrimSpace(*exePath) == "" || strings.TrimSpace(*icoPath) == "" {
		fmt.Fprintln(os.Stderr, "patch-win-exe: -exe and -ico are required")
		os.Exit(2)
	}

	meta := versionMeta{
		CompanyName:      *company,
		FileDescription:  *description,
		ProductName:      *product,
		OriginalFilename: *original,
		InternalName:     strings.TrimSuffix(*original, ".exe"),
		Version:          *version,
	}
	if err := patchExe(*exePath, *icoPath, meta); err != nil {
		fmt.Fprintf(os.Stderr, "patch-win-exe failed: %v\n", err)
		os.Exit(1)
	}
}
