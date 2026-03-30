package main

import (
	"fmt"
	"os"
	"sync"
	"time"
)

type LogLevel string

const (
	LevelInfo  LogLevel = "INFO"
	LevelWarn  LogLevel = "WARN"
	LevelError LogLevel = "ERROR"
)

type LogEntry struct {
	Time    time.Time
	Level   LogLevel
	Message string
}

type LogListener func(entry LogEntry)

type Logger struct {
	mu        sync.Mutex
	file      *os.File
	listeners []LogListener
	entries   []LogEntry
}

func NewLogger(filePath string) *Logger {
	f, err := os.OpenFile(filePath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0644)
	if err != nil {
		fmt.Fprintf(os.Stderr, "Warning: could not open log file %s: %v\n", filePath, err)
	}
	return &Logger{file: f}
}

func (l *Logger) Close() {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.file != nil {
		l.file.Close()
	}
}

func (l *Logger) AddListener(fn LogListener) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.listeners = append(l.listeners, fn)
}

func (l *Logger) GetEntries() []LogEntry {
	l.mu.Lock()
	defer l.mu.Unlock()
	cp := make([]LogEntry, len(l.entries))
	copy(cp, l.entries)
	return cp
}

func (l *Logger) log(level LogLevel, format string, args ...any) {
	msg := fmt.Sprintf(format, args...)
	now := time.Now()

	entry := LogEntry{Time: now, Level: level, Message: msg}

	l.mu.Lock()
	l.entries = append(l.entries, entry)
	// Keep last 500 entries in memory
	if len(l.entries) > 500 {
		l.entries = l.entries[len(l.entries)-500:]
	}
	listeners := make([]LogListener, len(l.listeners))
	copy(listeners, l.listeners)
	l.mu.Unlock()

	// Format: [14:32:05] INFO  Connected to server
	line := fmt.Sprintf("[%s] %-5s %s\n", now.Format("15:04:05"), level, msg)

	// Console
	fmt.Print(line)

	// File
	l.mu.Lock()
	if l.file != nil {
		// File gets date too: [2026-03-30 14:32:05]
		fileLine := fmt.Sprintf("[%s] %-5s %s\n", now.Format("2006-01-02 15:04:05"), level, msg)
		l.file.WriteString(fileLine)
	}
	l.mu.Unlock()

	// Notify GUI listeners
	for _, fn := range listeners {
		fn(entry)
	}
}

func (l *Logger) Info(format string, args ...any) {
	l.log(LevelInfo, format, args...)
}

func (l *Logger) Warn(format string, args ...any) {
	l.log(LevelWarn, format, args...)
}

func (l *Logger) Error(format string, args ...any) {
	l.log(LevelError, format, args...)
}
