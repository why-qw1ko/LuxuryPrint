package main

import (
	"encoding/json"
	"fmt"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"unsafe"
)

const (
	AppName    = "Print Agent"
	AppVersion = "1.1.0"
	ConfigFile = "config.json"
	LogFile    = "print-agent.log"
)

type Config struct {
	ServerURL   string `json:"server_url"`
	PrinterName string `json:"printer_name"`
	Secret      string `json:"secret"`
}

const ERROR_ALREADY_EXISTS syscall.Errno = 183

var (
	procCreateMutexW   = kernel32.NewProc("CreateMutexW")
	allocConsole       = kernel32.NewProc("AllocConsole")
	freeConsole        = kernel32.NewProc("FreeConsole")
	setConsoleTitleW   = kernel32.NewProc("SetConsoleTitleW")
	setConsoleOutputCP = kernel32.NewProc("SetConsoleOutputCP")
	setConsoleCP       = kernel32.NewProc("SetConsoleCP")
)

func main() {
	// ── Singleton check — only one instance allowed ──
	mutexName, _ := syscall.UTF16PtrFromString("Global\\PrintAgent_100glasses")
	handle, _, err := procCreateMutexW.Call(0, 0, uintptr(unsafe.Pointer(mutexName)))
	if handle == 0 {
		os.Exit(1)
	}
	defer syscall.CloseHandle(syscall.Handle(handle))
	if err.(syscall.Errno) == ERROR_ALREADY_EXISTS {
		// Another instance is running — exit silently
		os.Exit(0)
	}

	exePath, err2 := os.Executable()
	if err2 != nil {
		os.Exit(1)
	}
	appDir := filepath.Dir(exePath)

	// ── Logger ──
	logger := NewLogger(filepath.Join(appDir, LogFile))
	defer logger.Close()

	logger.Info("─────────────────────────────────────────")
	logger.Info("%s v%s starting", AppName, AppVersion)
	logger.Info("─────────────────────────────────────────")

	// ── Config ──
	configPath := filepath.Join(appDir, ConfigFile)
	cfg, err := loadConfig(configPath)
	if err != nil {
		logger.Info("No config found, running first-time setup")
		cfg = &Config{}
	}

	// ── First-run setup (needs console for user input) ──
	needsSetup := cfg.ServerURL == "" || cfg.PrinterName == "" || cfg.Secret == "" || !printerExists(cfg.PrinterName)
	if needsSetup {
		// Allocate a console window for interactive setup (since we build with -H windowsgui)
		allocConsole.Call()
		setConsoleOutputCP.Call(65001) // UTF-8
		setConsoleCP.Call(65001)
		// Reopen stdin/stdout/stderr to the new console
		reopenConsoleIO()
		title, _ := syscall.UTF16PtrFromString(AppName + " — Setup")
		setConsoleTitleW.Call(uintptr(unsafe.Pointer(title)))

		if cfg.PrinterName == "" || !printerExists(cfg.PrinterName) {
			if cfg.PrinterName != "" {
				logger.Warn("Saved printer %q not found, please select again", cfg.PrinterName)
				fmt.Printf("\nPreviously selected printer %q was not found.\n", cfg.PrinterName)
			}
			printers, err := listPrinters()
			if err != nil {
				logger.Error("Failed to list printers: %v", err)
				fmt.Printf("\nERROR: Could not list printers: %v\n", err)
				fmt.Println("Make sure a printer is connected and try again.")
				waitForEnter()
				os.Exit(1)
			}
			if len(printers) == 0 {
				logger.Error("No printers found")
				fmt.Println("\nERROR: No printers found. Connect your printer and try again.")
				waitForEnter()
				os.Exit(1)
			}

			logger.Info("Found %d printer(s)", len(printers))
			selected := promptPrinterSelection(printers)
			cfg.PrinterName = selected
			logger.Info("Selected printer: %s", selected)
		}

		if cfg.ServerURL == "" {
			cfg.ServerURL = promptServerURL()
			logger.Info("Server URL: %s", cfg.ServerURL)
		}

		if cfg.Secret == "" {
			cfg.Secret = promptSecret()
			logger.Info("Secret configured")
		}

		// Save and close console
		if err := saveConfig(configPath, cfg); err != nil {
			logger.Error("Failed to save config: %v", err)
		} else {
			logger.Info("Config saved")
		}

		fmt.Println("\nSetup complete! The print agent will now start.")
		fmt.Println("You can close this window — the agent runs in the system tray.")
		freeConsole.Call()
	}

	logger.Info("Printer: %s", cfg.PrinterName)
	logger.Info("Server:  %s", cfg.ServerURL)

	// ── Start GUI (status window + tray icon) ──
	gui := NewGUI(logger)
	go gui.Run()

	// ── Start WebSocket client ──
	ws := NewWSClient(cfg, logger, gui)
	go ws.Connect()

	// ── Wait for shutdown ──
	sigChan := make(chan os.Signal, 1)
	signal.Notify(sigChan, syscall.SIGINT, syscall.SIGTERM)

	select {
	case sig := <-sigChan:
		logger.Info("Received signal %v, shutting down", sig)
	case <-gui.Done():
		logger.Info("Window closed, shutting down")
	}

	ws.Close()
	logger.Info("Goodbye")
}

// reopenConsoleIO reconnects stdin/stdout/stderr to the allocated console
func reopenConsoleIO() {
	// After AllocConsole, we need to reopen the standard handles
	conin, _ := os.OpenFile("CONIN$", os.O_RDONLY, 0)
	conout, _ := os.OpenFile("CONOUT$", os.O_WRONLY, 0)
	if conin != nil {
		os.Stdin = conin
	}
	if conout != nil {
		os.Stdout = conout
		os.Stderr = conout
	}
}

// ── Config helpers ──

func loadConfig(path string) (*Config, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var cfg Config
	if err := json.Unmarshal(data, &cfg); err != nil {
		return nil, err
	}
	return &cfg, nil
}

func saveConfig(path string, cfg *Config) error {
	data, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(path, data, 0644)
}

func waitForEnter() {
	fmt.Println("\nPress Enter to exit...")
	fmt.Scanln()
}

func promptPrinterSelection(printers []string) string {
	fmt.Println()
	fmt.Println("+---------------------------------------+")
	fmt.Println("|        Print Agent Setup               |")
	fmt.Println("+---------------------------------------+")
	fmt.Println("|  Select your printer:                  |")
	fmt.Println("+---------------------------------------+")
	for i, p := range printers {
		fmt.Printf("  [%d] %s\n", i+1, p)
	}
	fmt.Println()

	for {
		fmt.Printf("Enter number (1-%d): ", len(printers))
		var choice int
		_, err := fmt.Scanln(&choice)
		if err != nil || choice < 1 || choice > len(printers) {
			fmt.Println("Invalid choice, try again.")
			continue
		}
		return printers[choice-1]
	}
}

func promptServerURL() string {
	fmt.Println("\nEnter print server URL (e.g. wss://print.example.com/ws):")
	fmt.Print("> ")
	var url string
	fmt.Scanln(&url)
	if url == "" {
		url = "wss://print.example.com/ws"
		fmt.Printf("Using default: %s\n", url)
	}
	return url
}

func promptSecret() string {
	fmt.Println("\nEnter the connection secret (provided by the server admin):")
	fmt.Print("> ")
	var secret string
	fmt.Scanln(&secret)
	if secret == "" {
		fmt.Println("WARNING: No secret entered. The server will reject this connection.")
	}
	return secret
}
