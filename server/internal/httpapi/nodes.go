package httpapi

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/2kfi/harness/server/internal/domain"
)

func (s *Server) recordNodeObservation(ctx context.Context, workerID string, inventory *domain.NodeInventory, telemetry *domain.NodeTelemetry) error {
	var nodeID string
	if err := s.db.DB.QueryRowContext(ctx,"SELECT id FROM nodes WHERE worker_id=?",workerID).Scan(&nodeID); err != nil {
		return err
	}
	if inventory != nil {
		if err := validateNodeInventory(*inventory); err != nil { return err }
		snapshot := *inventory
		if snapshot.CollectedAt.IsZero() { snapshot.CollectedAt = time.Now().UTC() }
		payload, err := json.Marshal(snapshot)
		if err != nil { return err }
		fingerprintView := snapshot
		fingerprintView.CollectedAt = time.Time{}
		fingerprintPayload, err := json.Marshal(fingerprintView)
		if err != nil { return err }
		if err := s.db.SaveNodeInventory(ctx,workerID,snapshot.CollectedAt,payload,hashBytes(fingerprintPayload)); err != nil {
			return err
		}
	}
	if err := validateNodeTelemetry(telemetry); err != nil { return err }
	if telemetry != nil {
		sample := *telemetry
		sample.NodeID = domain.ID(nodeID)
		if sample.SampledAt.IsZero() { sample.SampledAt = time.Now().UTC() }
		if sample.WorkerHealth == "" { sample.WorkerHealth = "unknown" }
		payload, err := json.Marshal(sample)
		if err != nil { return err }
		if err := s.db.SaveNodeTelemetry(ctx,workerID,sample.SampledAt,time.Now().UTC(),payload); err != nil {
			return err
		}
	}
	return nil
}


func validateNodeTelemetry(telemetry *domain.NodeTelemetry) error {
	if telemetry == nil { return nil }
	if len(telemetry.WorkerHealth) > 64 || len(telemetry.GPUs) > 16 || len(telemetry.LoadAverage) > 16 {
		return domainError("telemetry fields exceed their bounds")
	}
	if telemetry.SampleIntervalMS > 24*60*60*1000 {
		return domainError("sample_interval_ms exceeds 24 hours")
	}
	if telemetry.CPUUtilization != nil && (*telemetry.CPUUtilization < 0 || *telemetry.CPUUtilization > 100 || math.IsNaN(*telemetry.CPUUtilization) || math.IsInf(*telemetry.CPUUtilization,0)) {
		return domainError("cpu_utilization must be between 0 and 100")
	}
	for _, value := range telemetry.LoadAverage {
		if value < 0 || math.IsNaN(value) || math.IsInf(value,0) || value > 1_000_000 {
			return domainError("load_average contains an invalid value")
		}
	}
	for _, gpu := range telemetry.GPUs {
		if gpu.Index < 0 || gpu.Index > 255 {
			return domainError("GPU index is outside the supported range")
		}
		if gpu.Utilization != nil && (*gpu.Utilization < 0 || *gpu.Utilization > 100 || math.IsNaN(*gpu.Utilization) || math.IsInf(*gpu.Utilization,0)) {
			return domainError("GPU utilization must be between 0 and 100")
		}
	}
	return nil
}

func validateNodeInventory(inventory domain.NodeInventory) error {
	if len(inventory.GPUs) > 16 || len(inventory.Storage) > 128 || len(inventory.Runtimes) > 128 || len(inventory.Capabilities) > 256 {
		return domainError("node inventory contains too many entries")
	}
	if inventory.CPU.PhysicalCores > 4096 || inventory.CPU.LogicalCores > 4096 || inventory.CPU.PhysicalCores < 0 || inventory.CPU.LogicalCores < 0 {
		return domainError("CPU core counts are outside the supported range")
	}
	if len(inventory.CPU.Features) > 256 {
		return domainError("CPU feature list is too large")
	}
	for _, value := range []string{inventory.OS.Name,inventory.OS.Distribution,inventory.OS.Version,inventory.OS.Kernel,inventory.OS.Architecture,inventory.CPU.Model,inventory.CPU.Architecture} {
		if len(value) > 256 { return domainError("inventory string field is too long") }
	}
	for _, gpu := range inventory.GPUs {
		if gpu.Count < 0 || gpu.Count > 16 || len(gpu.Model) > 256 || len(gpu.Vendor) > 128 { return domainError("GPU inventory entry is outside the supported range") }
	}
	for _, drive := range inventory.Storage {
		if drive.TotalBytes > 1<<63-1 || drive.AvailableBytes > 1<<63-1 || len(drive.Device) > 256 || len(drive.Filesystem) > 128 {
			return domainError("storage inventory entry is outside the supported range")
		}
		if drive.AvailableBytes > drive.TotalBytes { return domainError("storage available capacity cannot exceed total capacity") }
	}
	return nil
}

func (s *Server) listNodes(w http.ResponseWriter,r *http.Request) {
	limit:=100
	if raw:=r.URL.Query().Get("limit"); raw!="" {
		value,err:=strconv.Atoi(raw)
		if err!=nil || value<1 || value>500 { writeError(w,400,"invalid_limit","limit must be between 1 and 500.",false); return }
		limit=value
	}
	rows,err:=s.db.DB.QueryContext(r.Context(),
		"SELECT n.id FROM nodes n JOIN workers w ON w.id=n.worker_id ORDER BY n.name COLLATE NOCASE,n.id LIMIT ?",limit)
	if err!=nil { writeError(w,500,"internal_error","Could not list Nodes.",true); return }
	defer rows.Close()
	ids:=[]string{}
	for rows.Next() { var id string; if rows.Scan(&id)==nil { ids=append(ids,id) } }
	if err:=rows.Err(); err!=nil { writeError(w,500,"internal_error","Could not read Node list.",true); return }
	if err:=rows.Close(); err!=nil { writeError(w,500,"internal_error","Could not close Node list query.",true); return }
	nodes:=make([]map[string]any,0,len(ids))
	for _,id:=range ids {
		item,err:=s.loadNodeView(r.Context(),id)
		if err!=nil { writeError(w,500,"internal_error","Could not read Node details.",true); return }
		nodes=append(nodes,item)
	}
	writeJSON(w,200,map[string]any{"nodes":nodes})
}

func (s *Server) getNode(w http.ResponseWriter,r *http.Request) {
	item,err:=s.loadNodeView(r.Context(),r.PathValue("id"))
	if err==sql.ErrNoRows { writeError(w,404,"node_not_found","Node was not found.",false); return }
	if err!=nil { writeError(w,500,"internal_error","Could not read Node details.",true); return }
	writeJSON(w,200,item)
}

func (s *Server) loadNodeView(ctx context.Context,nodeID string) (map[string]any,error) {
	var workerID,name,workerStatus,syncStatus,syncError,created,updated string
	var lastSeen sql.NullString
	err:=s.db.DB.QueryRowContext(ctx,
		"SELECT n.worker_id,n.name,w.status,w.sync_status,w.sync_error,n.created_at,n.updated_at,w.last_seen_at FROM nodes n JOIN workers w ON w.id=n.worker_id WHERE n.id=?",
		nodeID).Scan(&workerID,&name,&workerStatus,&syncStatus,&syncError,&created,&updated,&lastSeen)
	if err!=nil { return nil,err }
	cutoff:=time.Now().Add(-time.Duration(s.cfg.WorkerOfflineSecs)*time.Second)
	online:=false
	if lastSeen.Valid { if parsed,e:=time.Parse(time.RFC3339Nano,lastSeen.String); e==nil && parsed.After(cutoff) && workerStatus=="active" { online=true } }
	displayStatus:=workerStatus
	if workerStatus=="active" && !online { displayStatus="offline" }

	var inventory any
	var inventoryCollected any
	var inventoryJSON,inventoryAt string
	err=s.db.DB.QueryRowContext(ctx,
		"SELECT inventory_json,collected_at FROM node_inventory_snapshots WHERE worker_id=? ORDER BY id DESC LIMIT 1",workerID).Scan(&inventoryJSON,&inventoryAt)
	if err==nil { var decoded map[string]any; if json.Unmarshal([]byte(inventoryJSON),&decoded)==nil { inventory=decoded; inventoryCollected=inventoryAt } } else if err!=sql.ErrNoRows { return nil,err }

	var telemetry any
	var sampledAt,receivedAt sql.NullString
	var telemetryJSON string
	err=s.db.DB.QueryRowContext(ctx,
		"SELECT telemetry_json,sampled_at,received_at FROM node_telemetry WHERE worker_id=? ORDER BY id DESC LIMIT 1",workerID).Scan(&telemetryJSON,&sampledAt,&receivedAt)
	telemetryStale:=true
	if err==nil {
		var decoded map[string]any
		if json.Unmarshal([]byte(telemetryJSON),&decoded)==nil { telemetry=decoded }
		if receivedAt.Valid { if at,e:=time.Parse(time.RFC3339Nano,receivedAt.String); e==nil { telemetryStale=time.Since(at)>time.Duration(s.cfg.WorkerOfflineSecs)*time.Second } }
	} else if err!=sql.ErrNoRows { return nil,err }

	return map[string]any{
		"id":nodeID,"worker_id":workerID,"name":name,"status":displayStatus,"online":online,
		"sync_status":syncStatus,"sync_error":syncError,"last_seen_at":nullString(lastSeen),
		"inventory":inventory,"inventory_collected_at":inventoryCollected,
		"telemetry":telemetry,"telemetry_sampled_at":nullString(sampledAt),"telemetry_received_at":nullString(receivedAt),"telemetry_stale":telemetryStale,
		"created_at":created,"updated_at":updated,
	},nil
}

func hashBytes(value []byte) string {
	sum:=sha256.Sum256(value)
	return hex.EncodeToString(sum[:])
}

func domainError(message string) error { return fmt.Errorf("%s",strings.TrimSpace(message)) }
