package main

import (
	"encoding/json"
	"fmt"
	"math"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

const (
	InitialReconnectDelay = 2 * time.Second
	MaxReconnectDelay     = 60 * time.Second
	PingInterval          = 30 * time.Second
	PongTimeout           = 10 * time.Second
)

// ── Messages ──

type ServerMessage struct {
	Type    string          `json:"type"`
	ID      string          `json:"id,omitempty"`
	Message string          `json:"message,omitempty"` // error messages
	Data    json.RawMessage `json:"data,omitempty"`
}

type PrintJob struct {
	ID       string `json:"id"`
	Content  string `json:"content"`           // text to print
	RawData  string `json:"raw_data,omitempty"` // base64 ESC/POS (if provided, takes priority)
}

type AgentMessage struct {
	Type    string `json:"type"`
	ID      string `json:"id,omitempty"`
	Status  string `json:"status,omitempty"`
	Error   string `json:"error,omitempty"`
	Printer string `json:"printer,omitempty"`
	Version string `json:"version,omitempty"`
	Secret  string `json:"secret,omitempty"`
}

// ── WebSocket Client ──

type WSClient struct {
	cfg      *Config
	logger   *Logger
	gui      *GUI
	conn     *websocket.Conn
	mu       sync.Mutex
	done     chan struct{}
	closed   bool
	attempts int
}

func NewWSClient(cfg *Config, logger *Logger, gui *GUI) *WSClient {
	return &WSClient{
		cfg:    cfg,
		logger: logger,
		gui:    gui,
		done:   make(chan struct{}),
	}
}

func (ws *WSClient) Connect() {
	for {
		select {
		case <-ws.done:
			return
		default:
		}

		ws.logger.Info("Connecting to %s ...", ws.cfg.ServerURL)
		ws.gui.SetStatus(StatusConnecting)

		conn, _, err := websocket.DefaultDialer.Dial(ws.cfg.ServerURL, nil)
		if err != nil {
			ws.attempts++
			delay := ws.backoffDelay()
			ws.logger.Error("Connection failed: %v", err)
			ws.logger.Info("Retrying in %s (attempt %d)", delay.Round(time.Second), ws.attempts)
			ws.gui.SetStatus(StatusDisconnected)

			select {
			case <-time.After(delay):
				continue
			case <-ws.done:
				return
			}
		}

		ws.mu.Lock()
		ws.conn = conn
		ws.attempts = 0
		ws.mu.Unlock()

		ws.logger.Info("Connected to server")
		ws.gui.SetStatus(StatusConnected)

		// Send hello with auth
		ws.send(AgentMessage{
			Type:    "hello",
			Printer: ws.cfg.PrinterName,
			Version: AppVersion,
			Secret:  ws.cfg.Secret,
		})

		// Read loop (blocks until disconnect)
		ws.readLoop(conn)

		// Disconnected
		ws.logger.Warn("Disconnected from server")
		ws.gui.SetStatus(StatusDisconnected)

		ws.mu.Lock()
		ws.conn = nil
		ws.mu.Unlock()

		// Brief pause before reconnect
		select {
		case <-time.After(InitialReconnectDelay):
		case <-ws.done:
			return
		}
	}
}

func (ws *WSClient) readLoop(conn *websocket.Conn) {
	// Set up ping/pong
	conn.SetPongHandler(func(string) error {
		conn.SetReadDeadline(time.Now().Add(PingInterval + PongTimeout))
		return nil
	})
	conn.SetReadDeadline(time.Now().Add(PingInterval + PongTimeout))

	// Ping ticker
	pingDone := make(chan struct{})
	go func() {
		ticker := time.NewTicker(PingInterval)
		defer ticker.Stop()
		for {
			select {
			case <-ticker.C:
				ws.mu.Lock()
				c := ws.conn
				ws.mu.Unlock()
				if c != nil {
					if err := c.WriteControl(websocket.PingMessage, nil, time.Now().Add(5*time.Second)); err != nil {
						return
					}
				}
			case <-pingDone:
				return
			case <-ws.done:
				return
			}
		}
	}()
	defer close(pingDone)

	for {
		_, message, err := conn.ReadMessage()
		if err != nil {
			if !websocket.IsCloseError(err, websocket.CloseNormalClosure) {
				ws.logger.Error("Read error: %v", err)
			}
			return
		}

		var msg ServerMessage
		if err := json.Unmarshal(message, &msg); err != nil {
			ws.logger.Error("Invalid message from server: %v", err)
			continue
		}

		ws.handleMessage(msg)
	}
}

func (ws *WSClient) handleMessage(msg ServerMessage) {
	switch msg.Type {
	case "welcome":
		ws.logger.Info("Server accepted connection")

	case "error":
		ws.logger.Error("Server error: %s", msg.Message)
		if msg.Message == "invalid secret" {
			ws.logger.Error("The connection secret is wrong. Delete config.json and restart to reconfigure.")
		}

	case "print":
		var job PrintJob
		if err := json.Unmarshal(msg.Data, &job); err != nil {
			ws.logger.Error("Invalid print job: %v", err)
			ws.sendAck(msg.ID, "error", "invalid job data")
			return
		}
		ws.handlePrintJob(job)

	case "ping":
		ws.send(AgentMessage{Type: "pong"})

	case "status":
		ws.logger.Info("Server requested status check")
		ws.send(AgentMessage{
			Type:    "status",
			Printer: ws.cfg.PrinterName,
			Status:  "ready",
			Version: AppVersion,
		})

	default:
		ws.logger.Warn("Unknown message type: %s", msg.Type)
	}
}

func (ws *WSClient) handlePrintJob(job PrintJob) {
	ws.logger.Info("Received print job: %s", job.ID)
	ws.gui.SetStatus(StatusPrinting)

	var err error
	if job.RawData != "" {
		// Base64 encoded raw ESC/POS data
		ws.logger.Info("Printing raw data (%d bytes encoded)", len(job.RawData))
		decoded, decErr := decodeBase64(job.RawData)
		if decErr != nil {
			ws.logger.Error("Failed to decode raw data: %v", decErr)
			ws.sendAck(job.ID, "error", fmt.Sprintf("decode error: %v", decErr))
			ws.gui.SetStatus(StatusConnected)
			return
		}
		err = printRaw(ws.cfg.PrinterName, decoded, ws.logger)
	} else if job.Content != "" {
		ws.logger.Info("Printing text (%d chars)", len(job.Content))
		err = printText(ws.cfg.PrinterName, job.Content, ws.logger)
	} else {
		ws.logger.Warn("Empty print job, skipping")
		ws.sendAck(job.ID, "error", "empty job")
		ws.gui.SetStatus(StatusConnected)
		return
	}

	if err != nil {
		ws.logger.Error("Print failed: %v", err)
		ws.sendAck(job.ID, "error", err.Error())
	} else {
		ws.logger.Info("Print job %s completed", job.ID)
		ws.sendAck(job.ID, "ok", "")
	}

	ws.gui.SetStatus(StatusConnected)
}

func (ws *WSClient) sendAck(jobID, status, errMsg string) {
	ws.send(AgentMessage{
		Type:   "ack",
		ID:     jobID,
		Status: status,
		Error:  errMsg,
	})
}

func (ws *WSClient) send(msg AgentMessage) {
	ws.mu.Lock()
	defer ws.mu.Unlock()
	if ws.conn == nil {
		return
	}
	if err := ws.conn.WriteJSON(msg); err != nil {
		ws.logger.Error("Send failed: %v", err)
	}
}

func (ws *WSClient) Close() {
	ws.mu.Lock()
	defer ws.mu.Unlock()
	if ws.closed {
		return
	}
	ws.closed = true
	close(ws.done)
	if ws.conn != nil {
		ws.conn.WriteMessage(
			websocket.CloseMessage,
			websocket.FormatCloseMessage(websocket.CloseNormalClosure, ""),
		)
		ws.conn.Close()
	}
}

func (ws *WSClient) backoffDelay() time.Duration {
	delay := float64(InitialReconnectDelay) * math.Pow(2, float64(ws.attempts-1))
	if delay > float64(MaxReconnectDelay) {
		delay = float64(MaxReconnectDelay)
	}
	return time.Duration(delay)
}
