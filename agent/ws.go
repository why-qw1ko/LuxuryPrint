package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

const (
	initialReconnectDelay = 2 * time.Second
	maxReconnectDelay     = 60 * time.Second
	pingInterval          = 20 * time.Second
	pongTimeout           = 10 * time.Second
	authTimeout           = 10 * time.Second
	writeTimeout          = 8 * time.Second
	maxMessageBytes       = 1024 * 1024
)

type ServerMessage struct {
	Type string          `json:"type"`
	ID   string          `json:"id,omitempty"`
	Data json.RawMessage `json:"data,omitempty"`
}

type PrintJob struct {
	ID      string `json:"id"`
	Content string `json:"content"`
	RawData string `json:"raw_data,omitempty"`
}

type AgentMessage struct {
	Type        string `json:"type"`
	ID          string `json:"id,omitempty"`
	Status      string `json:"status,omitempty"`
	Error       string `json:"error,omitempty"`
	Printer     string `json:"printer,omitempty"`
	Version     string `json:"version,omitempty"`
	DeviceID    string `json:"device_id,omitempty"`
	DeviceToken string `json:"device_token,omitempty"`
}

type WSClient struct {
	cfg    *Config
	logger *Logger
	gui    *GUI
	ctx    context.Context
	cancel context.CancelFunc

	mu   sync.Mutex
	conn *websocket.Conn
}

func NewWSClient(cfg *Config, logger *Logger, gui *GUI) *WSClient {
	ctx, cancel := context.WithCancel(context.Background())
	return &WSClient{
		cfg:    cfg,
		logger: logger,
		gui:    gui,
		ctx:    ctx,
		cancel: cancel,
	}
}

func (ws *WSClient) Connect() {
	dialer := *websocket.DefaultDialer
	dialer.HandshakeTimeout = authTimeout
	delay := initialReconnectDelay
	for ws.ctx.Err() == nil {
		ws.logger.Info("Connecting to %s ...", ws.cfg.ServerURL)
		ws.gui.SetStatus(StatusConnecting)
		conn, response, err := dialer.DialContext(ws.ctx, ws.cfg.ServerURL, nil)
		if err != nil && response != nil {
			response.Body.Close()
		}
		if err == nil {
			ws.mu.Lock()
			if ws.ctx.Err() != nil {
				ws.mu.Unlock()
				conn.Close()
				return
			}
			ws.conn = conn
			ws.mu.Unlock()

			var authenticated bool
			authenticated, err = ws.serve(conn)
			conn.Close()
			ws.mu.Lock()
			ws.conn = nil
			ws.mu.Unlock()
			if authenticated {
				delay = initialReconnectDelay
			}
		}
		if ws.ctx.Err() != nil {
			return
		}

		var closed *websocket.CloseError
		if errors.As(err, &closed) {
			if closed.Code == 4001 || closed.Code == 4003 {
				ws.gui.SetStatus(StatusPairingRequired)
				ws.logger.Error("Device credentials are no longer valid. Ask for a new pairing code, quit the tray app, and run PrintAgent.exe -setup.")
				return
			}
			if closed.Code == 4000 {
				ws.gui.SetStatus(StatusDisconnected)
				ws.logger.Error("Another client connected with this device credential. Check the device before restarting Print Agent.")
				return
			}
			ws.logger.Warn("Connection closed (code %d)", closed.Code)
		} else if err != nil {
			ws.logger.Warn("Connection interrupted: %v", err)
		}
		ws.gui.SetStatus(StatusDisconnected)
		ws.logger.Info("Retrying in %s", delay)
		timer := time.NewTimer(delay)
		select {
		case <-timer.C:
		case <-ws.ctx.Done():
			timer.Stop()
			return
		}
		delay = min(delay*2, maxReconnectDelay)
	}
}

func (ws *WSClient) serve(conn *websocket.Conn) (bool, error) {
	conn.SetReadLimit(maxMessageBytes)
	conn.SetReadDeadline(time.Now().Add(authTimeout))
	if err := sendMessage(conn, AgentMessage{
		Type:        "hello",
		Printer:     ws.cfg.PrinterName,
		Version:     AppVersion,
		DeviceID:    ws.cfg.DeviceID,
		DeviceToken: ws.cfg.DeviceToken,
	}); err != nil {
		return false, err
	}

	_, message, err := conn.ReadMessage()
	if err != nil {
		return false, err
	}
	var hello ServerMessage
	if err := json.Unmarshal(message, &hello); err != nil {
		return false, errors.New("invalid authentication response")
	}
	if hello.Type == "error" {
		// Rejected agents receive an error frame followed by a close code.
		_, _, err := conn.ReadMessage()
		if err != nil {
			return false, err
		}
	}
	if hello.Type != "welcome" {
		return false, errors.New("server did not acknowledge device authentication")
	}

	ws.logger.Info("Device authenticated")
	ws.gui.SetStatus(StatusConnected)
	extendReadDeadline := func() error {
		return conn.SetReadDeadline(time.Now().Add(pingInterval + pongTimeout))
	}
	conn.SetPongHandler(func(string) error { return extendReadDeadline() })

	pingDone := make(chan struct{})
	defer close(pingDone)
	go ws.ping(conn, pingDone)

	for {
		if err := extendReadDeadline(); err != nil {
			return true, err
		}
		_, message, err := conn.ReadMessage()
		if err != nil {
			return true, err
		}
		var msg ServerMessage
		if err := json.Unmarshal(message, &msg); err != nil {
			ws.logger.Warn("Ignored invalid message from server")
			continue
		}
		if err := ws.handleMessage(conn, msg); err != nil {
			return true, err
		}
	}
}

func (ws *WSClient) ping(conn *websocket.Conn, done <-chan struct{}) {
	ticker := time.NewTicker(pingInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ticker.C:
			if err := conn.WriteControl(websocket.PingMessage, nil, time.Now().Add(writeTimeout)); err != nil {
				return
			}
		case <-done:
			return
		case <-ws.ctx.Done():
			return
		}
	}
}

func (ws *WSClient) handleMessage(conn *websocket.Conn, msg ServerMessage) error {
	switch msg.Type {
	case "print":
		var job PrintJob
		if msg.ID == "" || len(msg.ID) > 128 {
			return errors.New("server sent a print job without a valid ID")
		}
		if err := json.Unmarshal(msg.Data, &job); err != nil || job.ID != msg.ID {
			ws.logger.Warn("Rejected invalid print job")
			return sendMessage(conn, AgentMessage{Type: "ack", ID: msg.ID, Status: "error", Error: "invalid job data"})
		}
		return ws.handlePrintJob(conn, job)
	case "ping":
		return sendMessage(conn, AgentMessage{Type: "pong"})
	case "status":
		return sendMessage(conn, AgentMessage{
			Type:    "status",
			Printer: ws.cfg.PrinterName,
			Status:  "ready",
			Version: AppVersion,
		})
	default:
		ws.logger.Warn("Ignored unexpected server message")
		return nil
	}
}

func (ws *WSClient) handlePrintJob(conn *websocket.Conn, job PrintJob) error {
	ws.logger.Info("Received print job %q", job.ID)
	ws.gui.SetStatus(StatusPrinting)
	defer ws.gui.SetStatus(StatusConnected)

	var err error
	switch {
	case job.RawData != "":
		data, decodeErr := decodeBase64(job.RawData)
		if decodeErr != nil {
			err = errors.New("invalid ESC/POS data")
		} else {
			err = printRaw(ws.cfg.PrinterName, data)
		}
	case job.Content != "":
		err = printText(ws.cfg.PrinterName, job.Content)
	default:
		err = errors.New("empty print job")
	}

	ack := AgentMessage{Type: "ack", ID: job.ID, Status: "ok"}
	if err != nil {
		ws.logger.Error("Print submission failed: %v", err)
		ack.Status, ack.Error = "error", err.Error()
	} else {
		ws.logger.Info("Windows print queue accepted job %q", job.ID)
	}
	if err := sendMessage(conn, ack); err != nil {
		return fmt.Errorf("could not report print result: %w", err)
	}
	return nil
}

func sendMessage(conn *websocket.Conn, message AgentMessage) error {
	if err := conn.SetWriteDeadline(time.Now().Add(writeTimeout)); err != nil {
		return err
	}
	return conn.WriteJSON(message)
}

func (ws *WSClient) Close() {
	ws.cancel()
	ws.mu.Lock()
	defer ws.mu.Unlock()
	if ws.conn != nil {
		ws.conn.WriteControl(
			websocket.CloseMessage,
			websocket.FormatCloseMessage(websocket.CloseNormalClosure, ""),
			time.Now().Add(500*time.Millisecond),
		)
		ws.conn.Close()
	}
}
