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
	pingInterval          = 30 * time.Second
	pongTimeout           = 15 * time.Second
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
	Type        string        `json:"type"`
	ID          string        `json:"id,omitempty"`
	Status      string        `json:"status,omitempty"`
	Error       string        `json:"error,omitempty"`
	Printer     string        `json:"printer,omitempty"`
	Version     string        `json:"version,omitempty"`
	DeviceID    string        `json:"device_id,omitempty"`
	DeviceToken string        `json:"device_token,omitempty"`
	ResumeAck   *PrintReceipt `json:"resume_ack,omitempty"`
}

type WSClient struct {
	cfg        *Config
	logger     *Logger
	gui        *GUI
	journal    *receiptJournal
	executable string
	ctx        context.Context
	cancel     context.CancelFunc

	mu   sync.Mutex
	conn *websocket.Conn
}

func NewWSClient(cfg *Config, logger *Logger, gui *GUI, journal *receiptJournal, executable string) *WSClient {
	ctx, cancel := context.WithCancel(context.Background())
	return &WSClient{
		cfg:        cfg,
		logger:     logger,
		gui:        gui,
		journal:    journal,
		executable: executable,
		ctx:        ctx,
		cancel:     cancel,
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
		ResumeAck:   ws.journal.resume(),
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
				conn.Close()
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
		if !validJobID(msg.ID) {
			return errors.New("server sent a print job without a valid ID")
		}
		if err := json.Unmarshal(msg.Data, &job); err != nil || job.ID != msg.ID {
			ws.logger.Warn("Rejected invalid print job")
			return sendMessage(conn, AgentMessage{Type: "ack", ID: msg.ID, Status: ackError, Error: "invalid_job"})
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
	ws.gui.SetStatus(StatusPrinting)
	defer ws.gui.SetStatus(StatusConnected)
	ws.logger.Info("event=job_received device_id=%q task_id=%q", ws.cfg.DeviceID, job.ID)
	receipt := ws.journal.submit(job.ID, func() (status, reason string) {
		var data []byte
		var err error
		switch {
		case job.RawData != "" && job.Content == "":
			data, err = decodeBase64(job.RawData)
		case job.Content != "" && job.RawData == "":
			data = textPrintData(job.Content)
		}
		if err != nil || len(data) == 0 || len(data) > maxMessageBytes {
			return ackError, "invalid_job"
		}
		return submitSpool(ws.ctx, ws.executable, ws.cfg.PrinterName, data)
	})
	ws.logger.Info("event=job_receipt device_id=%q task_id=%q status=%q reason=%q", ws.cfg.DeviceID, job.ID, receipt.Status, receipt.Error)
	if err := sendMessage(conn, AgentMessage{Type: "ack", ID: receipt.ID, Status: receipt.Status, Error: receipt.Error}); err != nil {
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
