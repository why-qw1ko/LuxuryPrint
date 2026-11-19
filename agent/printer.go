package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"strings"
	"syscall"
	"time"
	"unsafe"
)

const (
	spoolWorkerFlag  = "-spool-job"
	spoolTimeout     = 45 * time.Second
	spoolOK          = 0
	spoolUnavailable = 10
	spoolUncertain   = 11
	spoolInvalid     = 12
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

// Winspool calls may block inside the driver. A bounded worker process keeps
// the Agent recoverable even when Windows does not return from a print call.
func submitSpool(ctx context.Context, executable, printerName string, data []byte) (status, reason string) {
	ctx, cancel := context.WithTimeout(ctx, spoolTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, executable, spoolWorkerFlag, printerName)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	cmd.Stdin = bytes.NewReader(data)
	if err := cmd.Run(); err != nil {
		var exit *exec.ExitError
		if errors.As(err, &exit) {
			switch exit.ExitCode() {
			case spoolUnavailable:
				return ackRetry, "spool_unavailable"
			case spoolInvalid:
				return ackError, "invalid_job"
			}
		}
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return ackUncertain, "spool_timeout"
		}
		return ackUncertain, "spool_uncertain"
	}
	return ackOK, ""
}

func runSpoolWorker(printerName string, input io.Reader) int {
	data, err := io.ReadAll(io.LimitReader(input, maxMessageBytes+1))
	if err != nil || len(data) == 0 || len(data) > maxMessageBytes || printerName == "" {
		return spoolInvalid
	}
	return printRaw(printerName, data)
}

// printRaw reports the first attempt to send bytes as the boundary beyond
// which replay risks printing a second copy.
func printRaw(printerName string, data []byte) int {
	pName, err := syscall.UTF16PtrFromString(printerName)
	if err != nil {
		return spoolInvalid
	}

	var printer uintptr
	result, _, _ := openPrinterW.Call(
		uintptr(unsafe.Pointer(pName)),
		uintptr(unsafe.Pointer(&printer)),
		0,
	)
	if result == 0 {
		return spoolUnavailable
	}
	defer closePrinter.Call(printer)

	docName, _ := syscall.UTF16PtrFromString("Print Agent Job")
	dataType, _ := syscall.UTF16PtrFromString("RAW")
	info := docInfo1{pDocName: docName, pDatatype: dataType}
	if result, _, _ := startDocPrinterW.Call(printer, 1, uintptr(unsafe.Pointer(&info))); result == 0 {
		return spoolUnavailable
	}
	completed := false
	defer func() {
		if !completed {
			abortPrinter.Call(printer)
		}
	}()

	if result, _, _ := startPagePrinter.Call(printer); result == 0 {
		return spoolUnavailable
	}

	var written uint32
	result, _, _ = writePrinter.Call(
		printer,
		uintptr(unsafe.Pointer(&data[0])),
		uintptr(len(data)),
		uintptr(unsafe.Pointer(&written)),
	)
	if result == 0 || int(written) != len(data) {
		return spoolUncertain
	}

	if result, _, _ := endPagePrinter.Call(printer); result == 0 {
		return spoolUncertain
	}
	if result, _, _ := endDocPrinter.Call(printer); result == 0 {
		return spoolUncertain
	}
	completed = true
	return spoolOK
}

func textPrintData(text string) []byte {
	// ESC @ initializes the printer. GS V 1 requests a partial cut.
	data := []byte{0x1B, 0x40}
	data = append(data, text...)
	data = append(data, '\n', '\n', '\n', '\n', 0x1D, 0x56, 0x01)
	return data
}
