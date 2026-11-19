package main

import (
	"fmt"
	"sync"
	"syscall"
	"unsafe"
)

// ── Status ──

type ConnectionStatus int

const (
	StatusDisconnected ConnectionStatus = iota
	StatusConnecting
	StatusConnected
	StatusPrinting
	StatusPairingRequired
)

func (s ConnectionStatus) String() string {
	switch s {
	case StatusDisconnected:
		return "DISCONNECTED"
	case StatusConnecting:
		return "CONNECTING..."
	case StatusConnected:
		return "CONNECTED - READY"
	case StatusPrinting:
		return "PRINTING..."
	case StatusPairingRequired:
		return "PAIRING REQUIRED"
	default:
		return "UNKNOWN"
	}
}

func (s ConnectionStatus) Color() uint32 {
	switch s {
	case StatusConnected:
		return 0x0000AA00 // green (BGR)
	case StatusPrinting:
		return 0x00FFAA00 // cyan-ish
	case StatusConnecting:
		return 0x0000AAFF // orange
	default:
		return 0x000000FF // red
	}
}

// ── Win32 API ──

var (
	user32   = syscall.NewLazyDLL("user32.dll")
	kernel32 = syscall.NewLazyDLL("kernel32.dll")
	gdi32    = syscall.NewLazyDLL("gdi32.dll")
	shell32  = syscall.NewLazyDLL("shell32.dll")

	registerClassExW     = user32.NewProc("RegisterClassExW")
	createWindowExW      = user32.NewProc("CreateWindowExW")
	showWindow           = user32.NewProc("ShowWindow")
	updateWindow         = user32.NewProc("UpdateWindow")
	getMessageW          = user32.NewProc("GetMessageW")
	translateMessage     = user32.NewProc("TranslateMessage")
	dispatchMessageW     = user32.NewProc("DispatchMessageW")
	defWindowProcW       = user32.NewProc("DefWindowProcW")
	postQuitMessage      = user32.NewProc("PostQuitMessage")
	invalidateRect       = user32.NewProc("InvalidateRect")
	beginPaint           = user32.NewProc("BeginPaint")
	endPaint             = user32.NewProc("EndPaint")
	fillRect             = user32.NewProc("FillRect")
	setTextColor         = gdi32.NewProc("SetTextColor")
	setBkMode            = gdi32.NewProc("SetBkMode")
	selectObject         = gdi32.NewProc("SelectObject")
	deleteObject         = gdi32.NewProc("DeleteObject")
	drawTextW            = user32.NewProc("DrawTextW")
	getClientRect        = user32.NewProc("GetClientRect")
	createSolidBrush     = gdi32.NewProc("CreateSolidBrush")
	loadCursorW          = user32.NewProc("LoadCursorW")
	postMessageW         = user32.NewProc("PostMessageW")
	setScrollInfo        = user32.NewProc("SetScrollInfo")
	getScrollInfo        = user32.NewProc("GetScrollInfo")
	getModuleHandleW     = kernel32.NewProc("GetModuleHandleW")
	createFontIndW       = gdi32.NewProc("CreateFontW")
	setForegroundWindow  = user32.NewProc("SetForegroundWindow")
	isWindowVisible      = user32.NewProc("IsWindowVisible")
	createPopupMenu      = user32.NewProc("CreatePopupMenu")
	appendMenuW          = user32.NewProc("AppendMenuW")
	trackPopupMenu       = user32.NewProc("TrackPopupMenu")
	getCursorPos         = user32.NewProc("GetCursorPos")
	destroyMenu          = user32.NewProc("DestroyMenu")
	shellNotifyIconW     = shell32.NewProc("Shell_NotifyIconW")
	createIconW          = user32.NewProc("CreateIcon")
	destroyIcon          = user32.NewProc("DestroyIcon")
	loadIconW            = user32.NewProc("LoadIconW")
)

const (
	WS_OVERLAPPEDWINDOW = 0x00CF0000
	WS_VISIBLE          = 0x10000000
	WS_VSCROLL          = 0x00200000
	WM_DESTROY          = 0x0002
	WM_CLOSE            = 0x0010
	WM_PAINT            = 0x000F
	WM_SIZE             = 0x0005
	WM_VSCROLL          = 0x0115
	WM_MOUSEWHEEL       = 0x020A
	WM_COMMAND          = 0x0111
	WM_USER             = 0x0400
	WM_APP_LOG          = WM_USER + 1
	WM_APP_STATUS       = WM_USER + 2
	WM_TRAYICON         = WM_USER + 3
	CW_USEDEFAULT       = ^0x7FFFFFFF
	SW_SHOW             = 5
	SW_HIDE             = 0
	SW_RESTORE          = 9
	CS_HREDRAW          = 0x0002
	CS_VREDRAW          = 0x0001
	IDC_ARROW           = 32512
	DT_LEFT             = 0x0000
	DT_NOPREFIX         = 0x0800
	TRANSPARENT         = 1
	SB_VERT             = 1
	SIF_ALL             = 0x17
	SIF_POS             = 0x4
	SB_THUMBTRACK       = 5
	SB_LINEUP           = 0
	SB_LINEDOWN         = 1
	SB_PAGEUP           = 2
	SB_PAGEDOWN         = 3

	// Tray icon
	NIM_ADD    = 0x00000000
	NIM_MODIFY = 0x00000001
	NIM_DELETE = 0x00000002
	NIF_ICON   = 0x00000002
	NIF_TIP    = 0x00000004
	NIF_MESSAGE = 0x00000001

	// Mouse messages (for tray)
	WM_LBUTTONDBLCLK = 0x0203
	WM_RBUTTONUP     = 0x0205

	// Menu
	MF_STRING = 0x0000
	TPM_BOTTOMALIGN = 0x0020
	TPM_LEFTALIGN   = 0x0000

	// Menu IDs
	IDM_SHOW = 1001
	IDM_EXIT = 1002

	// Icon
	IDI_APPLICATION = 32512
)

// NOTIFYICONDATAW — simplified (up to szTip)
type NOTIFYICONDATAW struct {
	CbSize           uint32
	HWnd             uintptr
	UID              uint32
	UFlags           uint32
	UCallbackMessage uint32
	HIcon            uintptr
	SzTip            [128]uint16
}

type WNDCLASSEXW struct {
	CbSize        uint32
	Style         uint32
	LpfnWndProc   uintptr
	CbClsExtra    int32
	CbWndExtra    int32
	HInstance     uintptr
	HIcon         uintptr
	HCursor       uintptr
	HbrBackground uintptr
	LpszMenuName  *uint16
	LpszClassName *uint16
	HIconSm       uintptr
}

type MSG struct {
	Hwnd    uintptr
	Message uint32
	WParam  uintptr
	LParam  uintptr
	Time    uint32
	Pt      struct{ X, Y int32 }
}

type PAINTSTRUCT struct {
	Hdc         uintptr
	FErase      int32
	RcPaint     RECT
	FRestore    int32
	FIncUpdate  int32
	RgbReserved [32]byte
}

type RECT struct {
	Left, Top, Right, Bottom int32
}

type SCROLLINFO struct {
	CbSize    uint32
	FMask     uint32
	NMin      int32
	NMax      int32
	NPage     uint32
	NPos      int32
	NTrackPos int32
}

type POINT struct {
	X, Y int32
}

// ── GUI ──

type GUI struct {
	logger    *Logger
	hwnd      uintptr
	done      chan struct{}
	mu        sync.Mutex
	status    ConnectionStatus
	lines     []guiLine
	font      uintptr
	trayAdded bool
	trayIcon  uintptr
}

type guiLine struct {
	text  string
	color uint32
}

var guiInstance *GUI // global for wndproc callback

func NewGUI(logger *Logger) *GUI {
	g := &GUI{
		logger: logger,
		done:   make(chan struct{}),
		status: StatusDisconnected,
	}
	guiInstance = g

	// Replay existing log entries
	for _, entry := range logger.GetEntries() {
		g.addLine(entry)
	}

	// Listen for new entries
	logger.AddListener(func(entry LogEntry) {
		g.addLine(entry)
		if g.hwnd != 0 {
			postMessageW.Call(g.hwnd, WM_APP_LOG, 0, 0)
		}
	})

	return g
}

func (g *GUI) Done() <-chan struct{} {
	return g.done
}

func (g *GUI) SetStatus(s ConnectionStatus) {
	g.mu.Lock()
	g.status = s
	g.mu.Unlock()
	if g.hwnd != 0 {
		postMessageW.Call(g.hwnd, WM_APP_STATUS, 0, 0)
	}
}

func (g *GUI) addLine(entry LogEntry) {
	color := uint32(0x00CCCCCC) // light gray default
	switch entry.Level {
	case LevelError:
		color = 0x006666FF // light red (BGR)
	case LevelWarn:
		color = 0x0066CCFF // orange (BGR)
	case LevelInfo:
		color = 0x00CCCCCC // light gray
	}

	line := fmt.Sprintf("[%s] %s", entry.Time.Format("15:04:05"), entry.Message)

	g.mu.Lock()
	g.lines = append(g.lines, guiLine{text: line, color: color})
	if len(g.lines) > 500 {
		g.lines = g.lines[len(g.lines)-500:]
	}
	g.mu.Unlock()
}

func (g *GUI) Run() {
	hInstance, _, _ := getModuleHandleW.Call(0)
	className, _ := syscall.UTF16PtrFromString("PrintAgentWindow")
	cursor, _, _ := loadCursorW.Call(0, uintptr(IDC_ARROW))

	bgBrush, _, _ := createSolidBrush.Call(0x00222222) // dark background

	wc := WNDCLASSEXW{
		CbSize:        uint32(unsafe.Sizeof(WNDCLASSEXW{})),
		Style:         CS_HREDRAW | CS_VREDRAW,
		LpfnWndProc:   syscall.NewCallback(wndProc),
		HInstance:     hInstance,
		HCursor:       cursor,
		HbrBackground: bgBrush,
		LpszClassName: className,
	}
	registerClassExW.Call(uintptr(unsafe.Pointer(&wc)))

	title, _ := syscall.UTF16PtrFromString(AppName + " v" + AppVersion)
	hwnd, _, _ := createWindowExW.Call(
		0,
		uintptr(unsafe.Pointer(className)),
		uintptr(unsafe.Pointer(title)),
		WS_OVERLAPPEDWINDOW|WS_VSCROLL,
		200, 100, // x, y
		700, 500, // width, height
		0, 0, hInstance, 0,
	)
	g.hwnd = hwnd

	// Create font — large, monospace, easy to read in photos
	g.font = createFont("Consolas", 16)

	// Add system tray icon
	g.addTrayIcon()

	// Show window
	showWindow.Call(hwnd, SW_SHOW)
	updateWindow.Call(hwnd)

	var msg MSG
	for {
		ret, _, _ := getMessageW.Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0)
		if ret == 0 || int32(ret) == -1 {
			break
		}
		translateMessage.Call(uintptr(unsafe.Pointer(&msg)))
		dispatchMessageW.Call(uintptr(unsafe.Pointer(&msg)))
	}

	close(g.done)
}

// ── Tray icon ──

func (g *GUI) addTrayIcon() {
	// Use default application icon
	icon, _, _ := loadIconW.Call(0, uintptr(IDI_APPLICATION))
	g.trayIcon = icon

	nid := NOTIFYICONDATAW{
		CbSize:           uint32(unsafe.Sizeof(NOTIFYICONDATAW{})),
		HWnd:             g.hwnd,
		UID:              1,
		UFlags:           NIF_ICON | NIF_TIP | NIF_MESSAGE,
		UCallbackMessage: WM_TRAYICON,
		HIcon:            icon,
	}
	copy(nid.SzTip[:], utf16From(AppName+" - "+g.status.String()))
	shellNotifyIconW.Call(NIM_ADD, uintptr(unsafe.Pointer(&nid)))
	g.trayAdded = true
}

func (g *GUI) updateTrayTip() {
	if !g.trayAdded {
		return
	}
	g.mu.Lock()
	status := g.status
	g.mu.Unlock()

	nid := NOTIFYICONDATAW{
		CbSize: uint32(unsafe.Sizeof(NOTIFYICONDATAW{})),
		HWnd:   g.hwnd,
		UID:    1,
		UFlags: NIF_TIP,
	}
	copy(nid.SzTip[:], utf16From(AppName+" - "+status.String()))
	shellNotifyIconW.Call(NIM_MODIFY, uintptr(unsafe.Pointer(&nid)))
}

func (g *GUI) removeTrayIcon() {
	if !g.trayAdded {
		return
	}
	nid := NOTIFYICONDATAW{
		CbSize: uint32(unsafe.Sizeof(NOTIFYICONDATAW{})),
		HWnd:   g.hwnd,
		UID:    1,
	}
	shellNotifyIconW.Call(NIM_DELETE, uintptr(unsafe.Pointer(&nid)))
	g.trayAdded = false
}

func (g *GUI) showTrayMenu() {
	menu, _, _ := createPopupMenu.Call()
	showText, _ := syscall.UTF16PtrFromString("Show Log Window")
	exitText, _ := syscall.UTF16PtrFromString("Exit")
	appendMenuW.Call(menu, MF_STRING, IDM_SHOW, uintptr(unsafe.Pointer(showText)))
	appendMenuW.Call(menu, MF_STRING, IDM_EXIT, uintptr(unsafe.Pointer(exitText)))

	var pt POINT
	getCursorPos.Call(uintptr(unsafe.Pointer(&pt)))

	// Required for menu to dismiss properly
	setForegroundWindow.Call(g.hwnd)
	trackPopupMenu.Call(menu, TPM_LEFTALIGN|TPM_BOTTOMALIGN, uintptr(pt.X), uintptr(pt.Y), 0, g.hwnd, 0)
	destroyMenu.Call(menu)
}

func (g *GUI) toggleWindow() {
	visible, _, _ := isWindowVisible.Call(g.hwnd)
	if visible != 0 {
		showWindow.Call(g.hwnd, SW_HIDE)
	} else {
		showWindow.Call(g.hwnd, SW_RESTORE)
		setForegroundWindow.Call(g.hwnd)
	}
}

// ── Font ──

func createFont(name string, size int) uintptr {
	fontName, _ := syscall.UTF16PtrFromString(name)
	h, _, _ := createFontIndW.Call(
		uintptr(uint32(0xFFFFFFFF-uint32(size)+1)), // negative height = point size
		0, 0, 0,
		400, // weight (normal)
		0, 0, 0, // italic, underline, strikeout
		1,    // charset (DEFAULT)
		0, 0, 0, 0,
		uintptr(unsafe.Pointer(fontName)),
	)
	return h
}

// ── Window procedure ──

func wndProc(hwnd, msg, wParam, lParam uintptr) uintptr {
	g := guiInstance
	if g == nil {
		ret, _, _ := defWindowProcW.Call(hwnd, msg, wParam, lParam)
		return ret
	}

	switch msg {
	case WM_PAINT:
		g.paint(hwnd)
		return 0

	case WM_APP_LOG:
		g.scrollToBottom(hwnd)
		invalidateRect.Call(hwnd, 0, 1)
		return 0

	case WM_APP_STATUS:
		g.updateTrayTip()
		g.scrollToBottom(hwnd)
		invalidateRect.Call(hwnd, 0, 1)
		return 0

	case WM_CLOSE:
		// Minimize to tray instead of quitting
		showWindow.Call(hwnd, SW_HIDE)
		return 0

	case WM_TRAYICON:
		switch lParam {
		case WM_LBUTTONDBLCLK:
			g.toggleWindow()
		case WM_RBUTTONUP:
			g.showTrayMenu()
		}
		return 0

	case WM_COMMAND:
		switch wParam & 0xFFFF {
		case IDM_SHOW:
			showWindow.Call(hwnd, SW_RESTORE)
			setForegroundWindow.Call(hwnd)
		case IDM_EXIT:
			g.removeTrayIcon()
			if g.font != 0 {
				deleteObject.Call(g.font)
			}
			postQuitMessage.Call(0)
		}
		return 0

	case WM_VSCROLL:
		g.handleScroll(hwnd, wParam)
		return 0

	case WM_MOUSEWHEEL:
		delta := int16(wParam >> 16)
		if delta > 0 {
			g.handleScroll(hwnd, SB_LINEUP)
			g.handleScroll(hwnd, SB_LINEUP)
			g.handleScroll(hwnd, SB_LINEUP)
		} else {
			g.handleScroll(hwnd, SB_LINEDOWN)
			g.handleScroll(hwnd, SB_LINEDOWN)
			g.handleScroll(hwnd, SB_LINEDOWN)
		}
		return 0

	case WM_SIZE:
		g.scrollToBottom(hwnd)
		invalidateRect.Call(hwnd, 0, 1)
		return 0

	case WM_DESTROY:
		g.removeTrayIcon()
		if g.font != 0 {
			deleteObject.Call(g.font)
		}
		postQuitMessage.Call(0)
		return 0
	}

	ret, _, _ := defWindowProcW.Call(hwnd, msg, wParam, lParam)
	return ret
}

// ── Painting ──

func (g *GUI) paint(hwnd uintptr) {
	var ps PAINTSTRUCT
	hdc, _, _ := beginPaint.Call(hwnd, uintptr(unsafe.Pointer(&ps)))
	defer endPaint.Call(hwnd, uintptr(unsafe.Pointer(&ps)))

	var cr RECT
	getClientRect.Call(hwnd, uintptr(unsafe.Pointer(&cr)))

	// Dark background
	bgBrush, _, _ := createSolidBrush.Call(0x00222222)
	fillRect.Call(hdc, uintptr(unsafe.Pointer(&cr)), bgBrush)
	deleteObject.Call(bgBrush)

	setBkMode.Call(hdc, TRANSPARENT)

	if g.font != 0 {
		selectObject.Call(hdc, g.font)
	}

	// ── Status bar at top ──
	g.mu.Lock()
	status := g.status
	g.mu.Unlock()

	statusRect := RECT{Left: 10, Top: 8, Right: cr.Right - 10, Bottom: 35}

	statusBg, _, _ := createSolidBrush.Call(0x00333333)
	bgRect := RECT{Left: 0, Top: 0, Right: cr.Right, Bottom: 40}
	fillRect.Call(hdc, uintptr(unsafe.Pointer(&bgRect)), statusBg)
	deleteObject.Call(statusBg)

	statusColor := status.Color()
	setTextColor.Call(hdc, uintptr(statusColor))
	statusText := fmt.Sprintf("● %s", status.String())
	drawText(hdc, statusText, &statusRect)

	// ── Log lines ──
	g.mu.Lock()
	lines := make([]guiLine, len(g.lines))
	copy(lines, g.lines)
	g.mu.Unlock()

	var si SCROLLINFO
	si.CbSize = uint32(unsafe.Sizeof(si))
	si.FMask = SIF_ALL
	getScrollInfo.Call(hwnd, SB_VERT, uintptr(unsafe.Pointer(&si)))

	lineHeight := int32(20)
	visibleLines := (cr.Bottom - 45) / lineHeight
	totalLines := int32(len(lines))

	si.NMin = 0
	si.NMax = totalLines - 1
	si.NPage = uint32(visibleLines)
	si.FMask = SIF_ALL
	setScrollInfo.Call(hwnd, SB_VERT, uintptr(unsafe.Pointer(&si)), 1)

	startLine := si.NPos
	y := int32(45)

	for i := startLine; i < totalLines && y < cr.Bottom; i++ {
		if i < 0 {
			continue
		}
		line := lines[i]
		setTextColor.Call(hdc, uintptr(line.color))

		rect := RECT{Left: 10, Top: y, Right: cr.Right - 10, Bottom: y + lineHeight}
		drawText(hdc, line.text, &rect)
		y += lineHeight
	}
}

func drawText(hdc uintptr, text string, rect *RECT) {
	t, _ := syscall.UTF16FromString(text)
	drawTextW.Call(hdc, uintptr(unsafe.Pointer(&t[0])), uintptr(len(t)-1),
		uintptr(unsafe.Pointer(rect)), DT_LEFT|DT_NOPREFIX)
}

// ── Scrolling ──

func (g *GUI) scrollToBottom(hwnd uintptr) {
	g.mu.Lock()
	totalLines := int32(len(g.lines))
	g.mu.Unlock()

	var cr RECT
	getClientRect.Call(hwnd, uintptr(unsafe.Pointer(&cr)))
	lineHeight := int32(20)
	visibleLines := (cr.Bottom - 45) / lineHeight

	pos := totalLines - visibleLines
	if pos < 0 {
		pos = 0
	}

	var si SCROLLINFO
	si.CbSize = uint32(unsafe.Sizeof(si))
	si.FMask = SIF_POS
	si.NPos = pos
	setScrollInfo.Call(hwnd, SB_VERT, uintptr(unsafe.Pointer(&si)), 1)
}

func (g *GUI) handleScroll(hwnd, wParam uintptr) {
	var si SCROLLINFO
	si.CbSize = uint32(unsafe.Sizeof(si))
	si.FMask = SIF_ALL
	getScrollInfo.Call(hwnd, SB_VERT, uintptr(unsafe.Pointer(&si)))

	pos := si.NPos
	action := int(wParam) & 0xFFFF

	switch action {
	case SB_LINEUP:
		pos--
	case SB_LINEDOWN:
		pos++
	case SB_PAGEUP:
		pos -= int32(si.NPage)
	case SB_PAGEDOWN:
		pos += int32(si.NPage)
	case SB_THUMBTRACK:
		pos = si.NTrackPos
	}

	if pos < si.NMin {
		pos = si.NMin
	}
	max := si.NMax - int32(si.NPage) + 1
	if max < 0 {
		max = 0
	}
	if pos > max {
		pos = max
	}

	si.FMask = SIF_POS
	si.NPos = pos
	setScrollInfo.Call(hwnd, SB_VERT, uintptr(unsafe.Pointer(&si)), 1)
	invalidateRect.Call(hwnd, 0, 1)
}

// ── Helpers ──

func utf16From(s string) []uint16 {
	r, _ := syscall.UTF16FromString(s)
	return r
}
