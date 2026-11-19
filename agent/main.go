package main

import (
	"bufio"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"unsafe"
)

const (
	AppName    = "Print Agent"
	AppVersion = "2.1.0"
	ConfigFile = "config.json"
	LogFile    = "print-agent.log"
)

const (
	errorAlreadyExists syscall.Errno = 183
	enableEchoInput                  = 0x0004
)

var (
	procCreateMutexW   = kernel32.NewProc("CreateMutexW")
	allocConsole       = kernel32.NewProc("AllocConsole")
	freeConsole        = kernel32.NewProc("FreeConsole")
	setConsoleTitleW   = kernel32.NewProc("SetConsoleTitleW")
	setConsoleOutputCP = kernel32.NewProc("SetConsoleOutputCP")
	setConsoleCP       = kernel32.NewProc("SetConsoleCP")
	setConsoleMode     = kernel32.NewProc("SetConsoleMode")
	messageBoxW        = user32.NewProc("MessageBoxW")
)

func main() {
	if len(os.Args) == 3 && os.Args[1] == spoolWorkerFlag {
		os.Exit(runSpoolWorker(os.Args[2], os.Stdin))
	}
	reconfigure := flag.Bool("setup", false, "Select a printer and pair with a new code")
	flag.Parse()

	mutexName, _ := syscall.UTF16PtrFromString("Global\\PrintAgent_100glasses")
	handle, _, err := procCreateMutexW.Call(0, 0, uintptr(unsafe.Pointer(mutexName)))
	if handle == 0 {
		showError("Could not start Print Agent.")
		return
	}
	defer syscall.CloseHandle(syscall.Handle(handle))
	if err == errorAlreadyExists {
		if *reconfigure {
			showError("Quit Print Agent from its tray menu, then run PrintAgent.exe -setup again.")
		}
		return
	}

	exePath, err := os.Executable()
	if err != nil {
		showError("Could not locate the running executable.")
		return
	}
	configDir, err := userConfigDir()
	if err != nil {
		showError("Could not open the Print Agent folder in your Windows profile.")
		return
	}

	logger := NewLogger(filepath.Join(configDir, LogFile))
	defer logger.Close()
	logger.Info("%s v%s starting", AppName, AppVersion)

	configPath := filepath.Join(configDir, ConfigFile)
	legacyPath := filepath.Join(filepath.Dir(exePath), ConfigFile)
	cfg, err := prepareConfig(configPath, legacyPath, *reconfigure, logger)
	if err != nil {
		if !errors.Is(err, errSetupCancelled) {
			logger.Error("Setup failed: %v", err)
			showError(err.Error())
		}
		return
	}

	logger.Info("Printer: %s", cfg.PrinterName)
	logger.Info("Server:  %s", cfg.ServerURL)

	journal, err := openReceiptJournal(configDir, cfg)
	if err != nil {
		logger.Error("Could not open the local print receipt: %v", err)
		showError("The local print receipt cannot be read. Check the Print Agent folder in your Windows profile.")
		return
	}
	gui := NewGUI(logger)
	go gui.Run()
	ws := NewWSClient(cfg, logger, gui, journal, exePath)
	connectionDone := make(chan struct{})
	go func() {
		defer close(connectionDone)
		ws.Connect()
	}()

	signals := make(chan os.Signal, 1)
	signal.Notify(signals, syscall.SIGINT, syscall.SIGTERM)
	defer signal.Stop(signals)
	select {
	case sig := <-signals:
		logger.Info("Received signal %v, shutting down", sig)
	case <-gui.Done():
		logger.Info("Window closed, shutting down")
	}
	ws.Close()
	<-connectionDone
}

func showError(text string) {
	title, _ := syscall.UTF16PtrFromString(AppName)
	message, _ := syscall.UTF16PtrFromString(text)
	messageBoxW.Call(0, uintptr(unsafe.Pointer(message)), uintptr(unsafe.Pointer(title)), 0x10)
}

var errSetupCancelled = errors.New("setup cancelled")

func prepareConfig(configPath, legacyPath string, reconfigure bool, logger *Logger) (*Config, error) {
	cfg, err := loadConfig(configPath)
	if errors.Is(err, os.ErrNotExist) && legacyPath != configPath {
		legacy, legacyErr := loadConfig(legacyPath)
		if legacyErr == nil {
			// Keep the printer and URL from the portable version. Never reuse
			// its shared secret or any credential saved beside the executable.
			cfg = &Config{PrinterName: legacy.PrinterName, ServerURL: legacy.ServerURL}
			err = nil
			logger.Info("Found settings from the portable version")
		}
	}
	if err != nil && !errors.Is(err, os.ErrNotExist) && !reconfigure {
		return nil, errors.New("Could not read the saved configuration. Quit and run PrintAgent.exe -setup to pair again.")
	}
	if cfg == nil {
		cfg = &Config{}
	}

	serverURL, pairURL, urlErr := serverEndpoints(cfg.ServerURL)
	if !reconfigure && urlErr == nil && cfg.PrinterName != "" && cfg.DeviceID != "" && cfg.DeviceToken != "" {
		cfg.ServerURL = serverURL
		return cfg, nil
	}

	allocConsole.Call()
	defer freeConsole.Call()
	setConsoleOutputCP.Call(65001)
	setConsoleCP.Call(65001)
	defer reopenConsoleIO()()
	title, _ := syscall.UTF16PtrFromString(AppName + " Setup")
	setConsoleTitleW.Call(uintptr(unsafe.Pointer(title)))

	fmt.Println("Print Agent Setup")
	fmt.Println("Pair this computer with a device created in the print server dashboard.")
	input := bufio.NewScanner(os.Stdin)

	printers, err := listPrinters()
	if err != nil {
		return nil, fmt.Errorf("Could not list installed printers: %w", err)
	}
	if len(printers) == 0 {
		return nil, errors.New("No printers are installed in Windows. Add your printer and start Print Agent again.")
	}
	savedPrinter := selectedPrinter(printers, cfg.PrinterName)
	if reconfigure || savedPrinter == "" {
		cfg.PrinterName, err = promptPrinter(input, printers, savedPrinter)
		if err != nil {
			return nil, err
		}
	} else {
		cfg.PrinterName = savedPrinter
		fmt.Printf("Using the saved printer: %s\n", savedPrinter)
	}

	if reconfigure || urlErr != nil {
		serverURL, pairURL, err = promptServer(input, serverURL)
		if err != nil {
			return nil, err
		}
	}
	cfg.ServerURL = serverURL

	fmt.Printf("Server: %s\n", serverURL)
	fmt.Println("Enter the one-time pairing code from the dashboard.")
	fmt.Print("> ")
	restoreEcho := hideConsoleInput()
	entered := input.Scan()
	restoreEcho()
	fmt.Println()
	if !entered || strings.TrimSpace(input.Text()) == "" {
		return nil, errSetupCancelled
	}
	fmt.Println("Pairing with the print server...")
	cfg.DeviceID, cfg.DeviceToken, err = pairDevice(pairURL, strings.TrimSpace(input.Text()))
	if err != nil {
		return nil, err
	}
	if err := saveConfig(configPath, cfg); err != nil {
		logger.Error("Could not save the new device configuration: %v", err)
		return nil, errors.New("Pairing succeeded, but the profile could not save the credentials. Ask the administrator to issue a new code after fixing profile access.")
	}

	logger.Info("Device paired and configuration saved")
	return cfg, nil
}

func reopenConsoleIO() func() {
	stdin, stdout, stderr := os.Stdin, os.Stdout, os.Stderr
	conin, _ := os.OpenFile("CONIN$", os.O_RDONLY, 0)
	conout, _ := os.OpenFile("CONOUT$", os.O_WRONLY, 0)
	if conin != nil {
		os.Stdin = conin
	}
	if conout != nil {
		os.Stdout = conout
		os.Stderr = conout
	}
	return func() {
		os.Stdin, os.Stdout, os.Stderr = stdin, stdout, stderr
		if conin != nil {
			conin.Close()
		}
		if conout != nil {
			conout.Close()
		}
	}
}

func hideConsoleInput() func() {
	handle := syscall.Handle(os.Stdin.Fd())
	var mode uint32
	if syscall.GetConsoleMode(handle, &mode) != nil {
		return func() {}
	}
	setConsoleMode.Call(uintptr(handle), uintptr(mode&^enableEchoInput))
	return func() { setConsoleMode.Call(uintptr(handle), uintptr(mode)) }
}

func selectedPrinter(printers []string, name string) string {
	for _, printer := range printers {
		if strings.EqualFold(printer, name) {
			return printer
		}
	}
	return ""
}

func promptPrinter(input *bufio.Scanner, printers []string, previous string) (string, error) {
	fmt.Println("Select an installed printer:")
	for index, printer := range printers {
		fmt.Printf("  [%d] %s\n", index+1, printer)
	}
	if previous != "" {
		fmt.Printf("Press Enter to keep %s.\n", previous)
	}
	for {
		fmt.Print("> ")
		if !input.Scan() {
			return "", errSetupCancelled
		}
		value := strings.TrimSpace(input.Text())
		if value == "" && previous != "" {
			return previous, nil
		}
		choice, err := strconv.Atoi(value)
		if err == nil && choice >= 1 && choice <= len(printers) {
			return printers[choice-1], nil
		}
		fmt.Printf("Enter a number from 1 to %d.\n", len(printers))
	}
}

func promptServer(input *bufio.Scanner, previous string) (string, string, error) {
	fmt.Println("Enter the server URL (for example, https://print.example.com).")
	if previous != "" {
		fmt.Printf("Press Enter to keep %s.\n", previous)
	}
	for {
		fmt.Print("> ")
		if !input.Scan() {
			return "", "", errSetupCancelled
		}
		value := strings.TrimSpace(input.Text())
		if value == "" {
			value = previous
		}
		wsURL, pairURL, err := serverEndpoints(value)
		if err == nil {
			return wsURL, pairURL, nil
		}
		fmt.Println(err)
	}
}
