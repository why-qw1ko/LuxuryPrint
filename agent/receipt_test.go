package main

import (
	"path/filepath"
	"strings"
	"testing"
)

func TestReceiptSurvivesRestart(t *testing.T) {
	dir := t.TempDir()
	cfg := &Config{ServerURL: "ws://127.0.0.1:9100/ws", DeviceID: "device-1"}
	journal, err := openReceiptJournal(dir, cfg)
	if err != nil {
		t.Fatal(err)
	}
	receipt := journal.submit("job-1", func() (string, string) {
		// A crash during the spool call leaves an ambiguous, durable receipt.
		interrupted, err := openReceiptJournal(dir, cfg)
		if err != nil {
			t.Fatal(err)
		}
		if got := interrupted.resume(); got == nil || got.Status != ackUncertain {
			t.Fatalf("receipt while submitting = %+v", got)
		}
		return ackOK, ""
	})
	restarted, err := openReceiptJournal(dir, cfg)
	if err != nil {
		t.Fatal(err)
	}
	if got := restarted.resume(); got == nil || *got != receipt || got.Status != ackOK {
		t.Fatalf("receipt after restart = %+v, want %+v", got, receipt)
	}
	if got := restarted.submit("job-1", func() (string, string) {
		t.Fatal("a previously submitted job was sent to the spooler again")
		return "", ""
	}); got != receipt {
		t.Fatalf("replayed receipt = %+v, want %+v", got, receipt)
	}
}

func TestOnlyPreWriteFailureCanBeRetried(t *testing.T) {
	journal := &receiptJournal{path: filepath.Join(t.TempDir(), "receipt.json")}
	first := journal.submit("job-1", func() (string, string) { return ackRetry, "spool_unavailable" })
	if first.Status != ackRetry || journal.resume().Status != ackError {
		t.Fatalf("retry receipt = %+v, resume receipt = %+v", first, journal.resume())
	}
	second := journal.submit("job-1", func() (string, string) { return ackUncertain, "spool_timeout" })
	if second.Status != ackUncertain {
		t.Fatalf("second attempt = %+v", second)
	}
	if got := journal.submit("job-1", func() (string, string) {
		t.Fatal("an ambiguous job was sent to the spooler again")
		return "", ""
	}); got != second {
		t.Fatalf("replayed receipt = %+v, want %+v", got, second)
	}
}

func TestJournalWriteFailurePreventsSubmission(t *testing.T) {
	journal := &receiptJournal{path: filepath.Join(t.TempDir(), "missing", "receipt.json")}
	receipt := journal.submit("job-1", func() (string, string) {
		t.Fatal("job was sent to the spooler without a durable receipt")
		return "", ""
	})
	if receipt.Status != ackRetry || receipt.Error != "journal_unavailable" {
		t.Fatalf("receipt = %+v", receipt)
	}
}

func TestSpoolWorkerRejectsInvalidInputWithoutPrinter(t *testing.T) {
	for _, input := range []string{"", strings.Repeat("x", maxMessageBytes+1)} {
		if status := runSpoolWorker("printer", strings.NewReader(input)); status != spoolInvalid {
			t.Fatalf("input size %d returned exit status %d", len(input), status)
		}
	}
}
