package store

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"fmt"
	"time"
)

// SaveNodeInventory stores a new snapshot only when its content fingerprint
// changes, and retains the five most recent distinct hardware snapshots.
func (s *Store) SaveNodeInventory(ctx context.Context, workerID string, collectedAt time.Time, inventory []byte, fingerprint string) error {
	if len(inventory) == 0 || len(inventory) > 256*1024 {
		return fmt.Errorf("node inventory payload must be between 1 byte and 256 KiB")
	}
	if fingerprint == "" {
		sum := sha256.Sum256(inventory)
		fingerprint = hex.EncodeToString(sum[:])
	}
	if collectedAt.IsZero() {
		collectedAt = time.Now().UTC()
	}
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil { return fmt.Errorf("begin node inventory snapshot: %w", err) }
	defer tx.Rollback()

	var previous string
	err = tx.QueryRowContext(ctx, "SELECT inventory_hash FROM node_inventory_snapshots WHERE worker_id=? ORDER BY id DESC LIMIT 1", workerID).Scan(&previous)
	if err != nil && err != sql.ErrNoRows {
		return fmt.Errorf("read previous node inventory: %w", err)
	}
	if previous == fingerprint {
		return tx.Commit()
	}
	if _, err := tx.ExecContext(ctx,
		"INSERT INTO node_inventory_snapshots(worker_id,collected_at,inventory_json,inventory_hash) VALUES(?,?,?,?)",
		workerID,collectedAt.UTC().Format(time.RFC3339Nano),string(inventory),fingerprint); err != nil {
		return fmt.Errorf("store node inventory: %w", err)
	}
	if _, err := tx.ExecContext(ctx,
		"DELETE FROM node_inventory_snapshots WHERE worker_id=? AND id NOT IN (SELECT id FROM node_inventory_snapshots WHERE worker_id=? ORDER BY id DESC LIMIT 5)",
		workerID,workerID); err != nil {
		return fmt.Errorf("prune node inventory history: %w", err)
	}
	return tx.Commit()
}

// SaveNodeTelemetry appends one time-series sample and bounds retention by both
// age and row count so a noisy or long-lived Worker cannot grow the DB forever.
func (s *Store) SaveNodeTelemetry(ctx context.Context, workerID string, sampledAt, receivedAt time.Time, telemetry []byte) error {
	if len(telemetry) == 0 || len(telemetry) > 64*1024 {
		return fmt.Errorf("node telemetry payload must be between 1 byte and 64 KiB")
	}
	if sampledAt.IsZero() { sampledAt = receivedAt }
	if receivedAt.IsZero() { receivedAt = time.Now().UTC() }
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil { return fmt.Errorf("begin node telemetry sample: %w", err) }
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx,
		"INSERT INTO node_telemetry(worker_id,sampled_at,received_at,telemetry_json) VALUES(?,?,?,?)",
		workerID,sampledAt.UTC().Format(time.RFC3339Nano),receivedAt.UTC().Format(time.RFC3339Nano),string(telemetry)); err != nil {
		return fmt.Errorf("store node telemetry: %w", err)
	}
	cutoff := receivedAt.UTC().Add(-7*24*time.Hour).Format(time.RFC3339Nano)
	if _, err := tx.ExecContext(ctx,
		"DELETE FROM node_telemetry WHERE worker_id=? AND id NOT IN (SELECT id FROM node_telemetry WHERE worker_id=? ORDER BY id DESC LIMIT 10000)",
		workerID,workerID); err != nil {
		return fmt.Errorf("prune node telemetry count: %w", err)
	}
	if _, err := tx.ExecContext(ctx,
		"DELETE FROM node_telemetry WHERE worker_id=? AND received_at<?",
		workerID,cutoff); err != nil {
		return fmt.Errorf("prune old node telemetry: %w", err)
	}
	return tx.Commit()
}
