package main

import (
	"errors"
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
	abortPrinter     = winspoolDll.NewProc("AbortPrinter")
	startPagePrinter = winspoolDll.NewProc("StartPagePrinter")
	endPagePrinter   = winspoolDll.NewProc("EndPagePrinter")
	writePrinter     = winspoolDll.NewProc("WritePrinter")
)

type docInfo1 struct {
	pDocName    *uint16
	pOutputFile *uint16
	pDatatype   *uint16
}

func listPrinters() ([]string, error) {
	cmd := exec.Command("powershell", "-NoProfile", "-NonInteractive", "-Command",
		"$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); Get-Printer | Select-Object -ExpandProperty Name")
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	out, err := cmd.Output()
	if err != nil {
		return nil, fmt.Errorf("Get-Printer failed: %w", err)
	}

	var printers []string
	for _, line := range strings.Split(string(out), "\n") {
		name := strings.TrimSpace(line)
		if name != "" {
			printers = append(printers, name)
		}
	}
	return printers, nil
}

// printRaw hands ESC/POS bytes to the Windows print queue.
func printRaw(printerName string, data []byte) error {
	if len(data) == 0 {
		return errors.New("empty print data")
	}
	pName, err := syscall.UTF16PtrFromString(printerName)
	if err != nil {
		return fmt.Errorf("invalid printer name: %w", err)
	}

	var printer uintptr
	result, _, err := openPrinterW.Call(
		uintptr(unsafe.Pointer(pName)),
		uintptr(unsafe.Pointer(&printer)),
		0,
	)
	if result == 0 {
		return fmt.Errorf("OpenPrinter failed: %w", err)
	}
	defer closePrinter.Call(printer)

	docName, _ := syscall.UTF16PtrFromString("Print Agent Job")
	dataType, _ := syscall.UTF16PtrFromString("RAW")
	info := docInfo1{pDocName: docName, pDatatype: dataType}
	if result, _, err := startDocPrinterW.Call(printer, 1, uintptr(unsafe.Pointer(&info))); result == 0 {
		return fmt.Errorf("StartDocPrinter failed: %w", err)
	}
	completed := false
	defer func() {
		if !completed {
			abortPrinter.Call(printer)
		}
	}()

	if result, _, err := startPagePrinter.Call(printer); result == 0 {
		return fmt.Errorf("StartPagePrinter failed: %w", err)
	}

	var written uint32
	result, _, err = writePrinter.Call(
		printer,
		uintptr(unsafe.Pointer(&data[0])),
		uintptr(len(data)),
		uintptr(unsafe.Pointer(&written)),
	)
	if result == 0 {
		return fmt.Errorf("WritePrinter failed: %w", err)
	}
	if int(written) != len(data) {
		return fmt.Errorf("WritePrinter accepted %d of %d bytes", written, len(data))
	}

	if result, _, err := endPagePrinter.Call(printer); result == 0 {
		return fmt.Errorf("EndPagePrinter failed: %w", err)
	}
	if result, _, err := endDocPrinter.Call(printer); result == 0 {
		return fmt.Errorf("EndDocPrinter failed: %w", err)
	}
	completed = true
	return nil
}

func printText(printerName, text string) error {
	// ESC @ initializes the printer. GS V 1 requests a partial cut.
	data := []byte{0x1B, 0x40}
	data = append(data, text...)
	data = append(data, '\n', '\n', '\n', '\n', 0x1D, 0x56, 0x01)
	return printRaw(printerName, data)
}
