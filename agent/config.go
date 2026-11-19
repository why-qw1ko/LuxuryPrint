package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"
	"unsafe"
)

type Config struct {
	ServerURL      string `json:"server_url"`
	PrinterName    string `json:"printer_name"`
	DeviceID       string `json:"device_id,omitempty"`
	DeviceToken    string `json:"-"`
	ProtectedToken string `json:"device_token_protected,omitempty"`
}

func userConfigDir() (string, error) {
	dir := os.Getenv("LOCALAPPDATA")
	if dir == "" {
		var err error
		dir, err = os.UserConfigDir()
		if err != nil {
			return "", err
		}
	}
	dir = filepath.Join(dir, AppName)
	return dir, os.MkdirAll(dir, 0700)
}

func loadConfig(path string) (*Config, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var cfg Config
	if err := json.Unmarshal(data, &cfg); err != nil {
		return nil, err
	}
	if cfg.ProtectedToken != "" {
		ciphertext, err := base64.StdEncoding.DecodeString(cfg.ProtectedToken)
		if err != nil {
			return &cfg, err
		}
		token, err := transformToken(ciphertext, unprotectData)
		if err != nil {
			return &cfg, err
		}
		cfg.DeviceToken = string(token)
	}
	return &cfg, nil
}

func saveConfig(path string, cfg *Config) error {
	copy := *cfg
	ciphertext, err := transformToken([]byte(copy.DeviceToken), protectData)
	if err != nil {
		return err
	}
	copy.ProtectedToken = base64.StdEncoding.EncodeToString(ciphertext)
	data, err := json.MarshalIndent(copy, "", "  ")
	if err != nil {
		return err
	}
	return writeStateFile(path, data)
}

var moveFileExW = kernel32.NewProc("MoveFileExW")

func writeStateFile(path string, data []byte) error {
	tmp, err := os.CreateTemp(filepath.Dir(path), "print-state-*.tmp")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	from, err := syscall.UTF16PtrFromString(tmp.Name())
	if err != nil {
		return err
	}
	to, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		return err
	}
	const replaceExistingAndWriteThrough = 0x01 | 0x08
	ret, _, err := moveFileExW.Call(uintptr(unsafe.Pointer(from)), uintptr(unsafe.Pointer(to)), replaceExistingAndWriteThrough)
	if ret == 0 {
		return err
	}
	return nil
}

type dataBlob struct {
	size uint32
	data *byte
}

var (
	crypt32       = syscall.NewLazyDLL("crypt32.dll")
	protectData   = crypt32.NewProc("CryptProtectData")
	unprotectData = crypt32.NewProc("CryptUnprotectData")
	localFree     = kernel32.NewProc("LocalFree")
)

func transformToken(input []byte, proc *syscall.LazyProc) ([]byte, error) {
	if len(input) == 0 || len(input) > 16*1024 {
		return nil, errors.New("invalid credential data")
	}
	source := dataBlob{size: uint32(len(input)), data: &input[0]}
	var output dataBlob
	const noUI = 1 // CRYPTPROTECT_UI_FORBIDDEN
	ret, _, err := proc.Call(
		uintptr(unsafe.Pointer(&source)), 0, 0, 0, 0, noUI,
		uintptr(unsafe.Pointer(&output)),
	)
	runtime.KeepAlive(input)
	if ret == 0 {
		return nil, fmt.Errorf("Windows credential protection failed: %w", err)
	}
	defer localFree.Call(uintptr(unsafe.Pointer(output.data)))
	return bytes.Clone(unsafe.Slice(output.data, output.size)), nil
}

func serverEndpoints(value string) (string, string, error) {
	u, err := url.Parse(value)
	if err != nil || u.Hostname() == "" || u.User != nil ||
		u.ForceQuery || u.RawQuery != "" || u.Fragment != "" || u.RawPath != "" ||
		(u.Path != "" && u.Path != "/" && u.Path != "/ws" && u.Path != "/ws/") {
		return "", "", errors.New("Enter the server origin, optionally ending in /ws.")
	}

	websocketScheme, httpScheme := "wss", "https"
	switch u.Scheme {
	case "https", "wss":
	case "http", "ws":
		host := u.Hostname()
		if !strings.EqualFold(host, "localhost") && !net.ParseIP(host).IsLoopback() {
			return "", "", errors.New("A remote print server must use HTTPS or WSS.")
		}
		websocketScheme, httpScheme = "ws", "http"
	default:
		return "", "", errors.New("Enter an HTTPS server URL, for example https://print.example.com.")
	}

	websocketURL := url.URL{Scheme: websocketScheme, Host: u.Host, Path: "/ws"}
	pairURL := url.URL{Scheme: httpScheme, Host: u.Host, Path: "/api/device/pair"}
	return websocketURL.String(), pairURL.String(), nil
}

func pairDevice(endpoint, code string) (string, string, error) {
	if len(code) < 8 || len(code) > 128 {
		return "", "", errors.New("The pairing code is invalid. Copy the full code from the dashboard.")
	}
	body, err := json.Marshal(struct {
		Code string `json:"code"`
	}{Code: code})
	if err != nil {
		return "", "", err
	}
	client := &http.Client{
		Timeout: 10 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	response, err := client.Post(endpoint, "application/json", bytes.NewReader(body))
	if err != nil {
		return "", "", fmt.Errorf("Could not reach the pairing server: %w", err)
	}
	defer response.Body.Close()

	switch response.StatusCode {
	case http.StatusOK, http.StatusCreated:
	case http.StatusTooManyRequests:
		return "", "", errors.New("Too many pairing attempts. Try again later.")
	case http.StatusBadRequest, http.StatusUnauthorized, http.StatusForbidden, http.StatusNotFound,
		http.StatusConflict, http.StatusGone, http.StatusUnprocessableEntity:
		return "", "", errors.New("Pairing was rejected. Check the server address and ask the administrator for a fresh code.")
	default:
		return "", "", fmt.Errorf("The server could not pair this device (HTTP %d). Check the server address and try again.", response.StatusCode)
	}

	var credentials struct {
		DeviceID    string `json:"device_id"`
		DeviceToken string `json:"device_token"`
	}
	decoder := json.NewDecoder(io.LimitReader(response.Body, 4096))
	err = decoder.Decode(&credentials)
	if err != nil || credentials.DeviceID == "" || len(credentials.DeviceID) > 128 ||
		len(credentials.DeviceToken) < 32 || len(credentials.DeviceToken) > 256 {
		return "", "", errors.New("The print server returned invalid device credentials.")
	}
	return credentials.DeviceID, credentials.DeviceToken, nil
}
