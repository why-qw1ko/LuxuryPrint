package main

import (
	"fmt"
	"os/exec"
	"strings"
	"syscall"
	"unsafe"
)

var (
	winspoolDll      = syscall.NewLazyDLL("winspool.drv")
	openPrinterW     = winspoolDll.NewProc("OpenPrinterW")
	closePrinter     = winspoolDll.NewProc("ClosePrinter")
	startDocPrinterW = winspoolDll.NewProc("StartDocPrinterW")
	endDocPrinter    = winspoolDll.NewProc("EndDocPrinter")
	startPagePrinter = winspoolDll.NewProc("StartPagePrinter")
	endPagePrinter   = winspoolDll.NewProc("EndPagePrinter")
	writePrinter     = winspoolDll.NewProc("WritePrinter")
)

type docInfo1 struct {
	pDocName    *uint16
	pOutputFile *uint16
	pDatatype   *uint16
}

// listPrinters uses PowerShell to reliably enumerate installed printers
func listPrinters() ([]string, error) {
	cmd := exec.Command("powershell", "-NoProfile", "-Command",
		"Get-Printer | Select-Object -ExpandProperty Name")
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	out, err := cmd.Output()
	if err != nil {
		return nil, fmt.Errorf("Get-Printer failed: %w", err)
	}

	var printers []string
	for _, line := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		name := strings.TrimSpace(line)
		if name != "" {
			printers = append(printers, name)
		}
	}
	return printers, nil
}

// printerExists checks if a printer with the given name is installed
func printerExists(name string) bool {
	printers, err := listPrinters()
	if err != nil {
		return false
	}
	for _, p := range printers {
		if strings.EqualFold(p, name) {
			return true
		}
	}
	return false
}

// printRaw sends raw data (ESC/POS or plain text) to a printer via Windows Spooler API
func printRaw(printerName string, data []byte, logger *Logger) error {
	pName, err := syscall.UTF16PtrFromString(printerName)
	if err != nil {
		return fmt.Errorf("invalid printer name: %w", err)
	}

	var hPrinter uintptr
	ret, _, _ := openPrinterW.Call(
		uintptr(unsafe.Pointer(pName)),
		uintptr(unsafe.Pointer(&hPrinter)),
		0,
	)
	if ret == 0 {
		return fmt.Errorf("OpenPrinter failed for %q — is the printer connected and turned on?", printerName)
	}
	defer closePrinter.Call(hPrinter)

	docName, _ := syscall.UTF16PtrFromString("Print Agent Job")
	dataType, _ := syscall.UTF16PtrFromString("RAW")
	doc := docInfo1{
		pDocName:    docName,
		pOutputFile: nil,
		pDatatype:   dataType,
	}

	ret, _, _ = startDocPrinterW.Call(hPrinter, 1, uintptr(unsafe.Pointer(&doc)))
	if ret == 0 {
		return fmt.Errorf("StartDocPrinter failed — printer may be busy or offline")
	}
	defer endDocPrinter.Call(hPrinter)

	ret, _, _ = startPagePrinter.Call(hPrinter)
	if ret == 0 {
		return fmt.Errorf("StartPagePrinter failed")
	}
	defer endPagePrinter.Call(hPrinter)

	var written uint32
	ret, _, _ = writePrinter.Call(
		hPrinter,
		uintptr(unsafe.Pointer(&data[0])),
		uintptr(len(data)),
		uintptr(unsafe.Pointer(&written)),
	)
	if ret == 0 {
		return fmt.Errorf("WritePrinter failed — sent 0/%d bytes", len(data))
	}

	if int(written) != len(data) {
		logger.Warn("Partial write: sent %d/%d bytes", written, len(data))
	}

	return nil
}

// printText wraps plain text in basic ESC/POS commands for thermal printers
func printText(printerName string, text string, logger *Logger) error {
	var buf []byte

	// ESC @ — Initialize printer
	buf = append(buf, 0x1B, 0x40)
	// Text content
	buf = append(buf, []byte(text)...)
	// Feed lines + partial cut
	buf = append(buf, '\n', '\n', '\n', '\n')
	// GS V 1 — Partial cut (if supported)
	buf = append(buf, 0x1D, 0x56, 0x01)

	return printRaw(printerName, buf, logger)
}
