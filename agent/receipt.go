package main

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
)

const (
	ackOK        = "ok"
	ackError     = "error"
	ackRetry     = "retry"
	ackUncertain = "uncertain"
)

type PrintReceipt struct {
	ID     string `json:"id"`
	Status string `json:"status"`
	Error  string `json:"error,omitempty"`
}

// The server dispatches one job per device at a time. Keep its last local
// receipt so a lost reply or an interrupted submission can be reconciled.
type receiptJournal struct {
	path string
	last *PrintReceipt
}

func openReceiptJournal(dir string, cfg *Config) (*receiptJournal, error) {
	scope := sha256.Sum256([]byte(cfg.ServerURL + "\n" + cfg.DeviceID))
	journal := &receiptJournal{path: filepath.Join(dir, fmt.Sprintf("receipt-%x.json", scope))}
	file, err := os.Open(journal.path)
	if errors.Is(err, os.ErrNotExist) {
		return journal, nil
	}
	if err != nil {
		return nil, err
	}
	defer file.Close()
	const maxReceiptBytes = 4096
	data, err := io.ReadAll(io.LimitReader(file, maxReceiptBytes+1))
	if err != nil {
		return nil, err
	}
	var receipt PrintReceipt
	if len(data) > maxReceiptBytes || json.Unmarshal(data, &receipt) != nil || !validJobID(receipt.ID) {
		return nil, errors.New("invalid local print receipt")
	}
	switch receipt.Status {
	case ackOK, ackError, ackRetry, ackUncertain:
		journal.last = &receipt
		return journal, nil
	default:
		return nil, errors.New("invalid local print receipt status")
	}
}

func (journal *receiptJournal) save(receipt PrintReceipt) error {
	data, err := json.Marshal(receipt)
	if err != nil {
		return err
	}
	if err := writeStateFile(journal.path, data); err != nil {
		return err
	}
	journal.last = &receipt
	return nil
}

func (journal *receiptJournal) resume() *PrintReceipt {
	if journal.last == nil {
		return nil
	}
	receipt := *journal.last
	if receipt.Status == ackRetry {
		// A lost retry reply can safely resolve an interrupted attempt as a
		// pre-write failure. A scheduled retry on the server stays queued.
		receipt.Status = ackError
	}
	return &receipt
}

func (journal *receiptJournal) submit(id string, spool func() (status, reason string)) PrintReceipt {
	if journal.last != nil && journal.last.ID == id && journal.last.Status != ackRetry {
		return *journal.last
	}
	// Record the risk before invoking the Windows spooler. A restart after
	// this write can replay the receipt even if the print outcome is unknown.
	inProgress := PrintReceipt{ID: id, Status: ackUncertain, Error: "spool_uncertain"}
	if err := journal.save(inProgress); err != nil {
		return PrintReceipt{ID: id, Status: ackRetry, Error: "journal_unavailable"}
	}
	status, reason := spool()
	receipt := PrintReceipt{ID: id, Status: status, Error: reason}
	if err := journal.save(receipt); err != nil {
		return PrintReceipt{ID: id, Status: ackUncertain, Error: "journal_unavailable"}
	}
	return receipt
}

func validJobID(id string) bool {
	return id != "" && len(id) <= 128
}
