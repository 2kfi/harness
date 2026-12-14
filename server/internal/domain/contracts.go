package domain

import (
	"fmt"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

// ID is an opaque, stable domain identifier. Display names are never identity keys.
type ID string

// Validate checks the transport-safe shape shared by Harness 2.0 resource IDs.
// It deliberately does not require a particular prefix or encode entity type.
func (id ID) Validate(field string) error {
	value := string(id)
	if value == "" || len(value) > 128 || !utf8.ValidString(value) || strings.TrimSpace(value) != value {
		return fmt.Errorf("%s must be a non-empty opaque ID of at most 128 UTF-8 bytes", field)
	}
	for _, r := range value {
		if unicode.IsControl(r) || r == '/' || r == '\\' {
			return fmt.Errorf("%s contains a disallowed character", field)
		}
	}
	return nil
}

type PolicyTier string

const (
	PolicyRoutine   PolicyTier = "routine"
	PolicyRestricted PolicyTier = "restricted"
	PolicyProtected PolicyTier = "protected"
)

type SyncStatus string

const (
	SyncUnknown SyncStatus = "unknown"
	SyncPending SyncStatus = "pending"
	SyncApplied SyncStatus = "applied"
	SyncRejected SyncStatus = "rejected"
	SyncDrifted SyncStatus = "drifted"
)

type NodeStatus string

const (
	NodeOnline  NodeStatus = "online"
	NodeOffline NodeStatus = "offline"
	NodeUnknown NodeStatus = "unknown"
)

type Capability struct {
	Name       string         `json:"name"`
	Detected   bool           `json:"detected"`
	Supported  bool           `json:"supported"`
	Available  bool           `json:"available"`
	Permitted  bool           `json:"permitted"`
	Constraints map[string]any `json:"constraints,omitempty"`
}

type OSInventory struct {
	Name           string `json:"name"`
	Distribution   string `json:"distribution,omitempty"`
	Version        string `json:"version,omitempty"`
	Kernel         string `json:"kernel,omitempty"`
	Architecture   string `json:"architecture"`
}

type CPUInventory struct {
	Model          string   `json:"model,omitempty"`
	Architecture   string   `json:"architecture,omitempty"`
	PhysicalCores  int      `json:"physical_cores,omitempty"`
	LogicalCores   int      `json:"logical_cores,omitempty"`
	Features       []string `json:"features,omitempty"`
}

type MemoryInventory struct {
	TotalBytes     uint64 `json:"total_bytes"`
	SwapTotalBytes uint64 `json:"swap_total_bytes"`
}

type GPUInventory struct {
	Vendor        string `json:"vendor,omitempty"`
	Model         string `json:"model"`
	Count         int    `json:"count"`
	VRAMBytes     uint64 `json:"vram_bytes,omitempty"`
	DriverVersion string `json:"driver_version,omitempty"`
	Runtime       string `json:"runtime,omitempty"`
}

type StorageInventory struct {
	Device        string `json:"device,omitempty"`
	Filesystem    string `json:"filesystem,omitempty"`
	TotalBytes    uint64 `json:"total_bytes"`
	AvailableBytes uint64 `json:"available_bytes"`
}

type ContainerRuntimeInventory struct {
	Kind             string `json:"kind"`
	Version          string `json:"version,omitempty"`
	RootlessSupported bool  `json:"rootless_supported"`
	RootlessEnabled   bool  `json:"rootless_enabled"`
	CgroupVersion     string `json:"cgroup_version,omitempty"`
}

type RuntimeInventory struct {
	Name      string `json:"name"`
	Version   string `json:"version,omitempty"`
	Available bool   `json:"available"`
}

type NodeInventory struct {
	CollectedAt     time.Time                  `json:"collected_at"`
	OS              OSInventory                `json:"os"`
	CPU             CPUInventory               `json:"cpu"`
	Memory          MemoryInventory            `json:"memory"`
	GPUs            []GPUInventory             `json:"gpus,omitempty"`
	Storage         []StorageInventory         `json:"storage,omitempty"`
	ContainerRuntime *ContainerRuntimeInventory `json:"container_runtime,omitempty"`
	Runtimes        []RuntimeInventory         `json:"runtimes,omitempty"`
	Capabilities    []Capability               `json:"capabilities,omitempty"`
}

type ResourceUsage struct {
	CPUMilliCores uint64 `json:"cpu_millicores,omitempty"`
	MemoryBytes   uint64 `json:"memory_bytes,omitempty"`
	VRAMBytes     uint64 `json:"vram_bytes,omitempty"`
	DiskBytes     uint64 `json:"disk_bytes,omitempty"`
	PIDs          uint64 `json:"pids,omitempty"`
}

type GPUUsage struct {
	Index             int    `json:"index"`
	Utilization       *float64 `json:"utilization,omitempty"`
	AvailableVRAMBytes uint64 `json:"available_vram_bytes,omitempty"`
}

type NodeTelemetry struct {
	NodeID              ID        `json:"node_id"`
	SampledAt           time.Time `json:"sampled_at"`
	SampleIntervalMS    uint64    `json:"sample_interval_ms"`
	CPUUtilization      *float64  `json:"cpu_utilization,omitempty"`
	LoadAverage         []float64 `json:"load_average,omitempty"`
	MemoryAvailableBytes uint64   `json:"memory_available_bytes"`
	SwapUsedBytes       uint64    `json:"swap_used_bytes,omitempty"`
	StorageAvailableBytes uint64  `json:"storage_available_bytes,omitempty"`
	GPUs                []GPUUsage `json:"gpus,omitempty"`
	ActiveComputers     uint64    `json:"active_computers"`
	ActiveRuns          uint64    `json:"active_runs"`
	Reserved            ResourceUsage `json:"reserved"`
	WorkerHealth        string    `json:"worker_health"`
}

type Node struct {
	ID          ID            `json:"id"`
	Name        string        `json:"name"`
	WorkerID    ID            `json:"worker_id"`
	Status      NodeStatus    `json:"status"`
	Inventory   NodeInventory `json:"inventory"`
	LastSeenAt  *time.Time    `json:"last_seen_at,omitempty"`
	CreatedAt   time.Time     `json:"created_at"`
	UpdatedAt   time.Time     `json:"updated_at"`
}

type Worker struct {
	ID               ID         `json:"id"`
	NodeID           ID         `json:"node_id"`
	Name             string     `json:"name"`
	Status           NodeStatus `json:"status"`
	DesiredRevision  string     `json:"desired_revision"`
	ObservedRevision string     `json:"observed_revision,omitempty"`
	AppliedRevision  string     `json:"applied_revision,omitempty"`
	SyncStatus       SyncStatus `json:"sync_status"`
	SyncError        *SyncError `json:"sync_error,omitempty"`
}

type AgentKind string

const (
	AgentPermanent AgentKind = "permanent"
	AgentTemporary AgentKind = "temporary"
)

type AgentState string

const (
	AgentActive   AgentState = "active"
	AgentPaused   AgentState = "paused"
	AgentArchived AgentState = "archived"
)

type Agent struct {
	ID             ID         `json:"id"`
	Name           string     `json:"name"`
	Role           string     `json:"role"`
	Description    string     `json:"description,omitempty"`
	Kind           AgentKind  `json:"kind"`
	HomeNodeID     ID         `json:"home_node_id"`
	HomeWorkerID   ID         `json:"home_worker_id"`
	ComputerID     ID         `json:"computer_id,omitempty"`
	ParentAssignmentID ID     `json:"parent_assignment_id,omitempty"`
	PolicyTier     PolicyTier `json:"policy_tier"`
	State          AgentState `json:"state"`
	CreatedAt      time.Time  `json:"created_at"`
	UpdatedAt      time.Time  `json:"updated_at"`
}

type Team struct {
	ID             ID        `json:"id"`
	Name           string    `json:"name"`
	Purpose        string    `json:"purpose,omitempty"`
	CoordinatorID  ID        `json:"coordinator_id,omitempty"`
	AgentIDs       []ID      `json:"agent_ids"`
	WorkspaceIDs   []ID      `json:"workspace_ids,omitempty"`
	CreatedAt      time.Time `json:"created_at"`
	UpdatedAt      time.Time `json:"updated_at"`
}

type ComputerKind string

const (
	ComputerPersistent ComputerKind = "persistent"
	ComputerEphemeral  ComputerKind = "ephemeral"
)

type ComputerState string

const (
	ComputerCreated  ComputerState = "created"
	ComputerRunning  ComputerState = "running"
	ComputerStopped  ComputerState = "stopped"
	ComputerFailed   ComputerState = "failed"
	ComputerRemoved  ComputerState = "removed"
)

type NetworkPolicy struct {
	Mode          string   `json:"mode"`
	AllowedHosts  []string `json:"allowed_hosts,omitempty"`
	AllowInbound  bool     `json:"allow_inbound"`
}

type ResourceLimits struct {
	CPUMilliCores uint64 `json:"cpu_millicores,omitempty"`
	MemoryBytes   uint64 `json:"memory_bytes,omitempty"`
	VRAMBytes     uint64 `json:"vram_bytes,omitempty"`
	DiskBytes     uint64 `json:"disk_bytes,omitempty"`
	PIDs          uint64 `json:"pids,omitempty"`
	TimeoutSeconds uint64 `json:"timeout_seconds,omitempty"`
}

type Computer struct {
	ID                ID             `json:"id"`
	NodeID            ID             `json:"node_id"`
	WorkerID          ID             `json:"worker_id"`
	AgentID           ID             `json:"agent_id,omitempty"`
	AssignmentID      ID             `json:"assignment_id,omitempty"`
	Name              string         `json:"name"`
	Kind              ComputerKind   `json:"kind"`
	Runtime           string         `json:"runtime"`
	Image             string         `json:"image"`
	State             ComputerState  `json:"state"`
	Limits            ResourceLimits `json:"limits"`
	Network           NetworkPolicy  `json:"network"`
	PersistentVolumeIDs []ID         `json:"persistent_volume_ids,omitempty"`
	CreatedAt         time.Time      `json:"created_at"`
	UpdatedAt         time.Time      `json:"updated_at"`
}

type ResourceKind string

const (
	ResourceGitRepository ResourceKind = "git_repository"
	ResourceLocalFolder   ResourceKind = "local_folder"
	ResourceDocumentation ResourceKind = "documentation"
	ResourceDataset       ResourceKind = "dataset"
	ResourceArtifact      ResourceKind = "artifact"
	ResourceEnvironment   ResourceKind = "environment_profile"
)

type AccessMode string

const (
	AccessReadOnly  AccessMode = "read_only"
	AccessReadWrite AccessMode = "read_write"
)

type MaterializationMode string

const (
	MaterializeGitClone  MaterializationMode = "git_clone"
	MaterializeSync      MaterializationMode = "sync"
	MaterializeDownload  MaterializationMode = "download"
	MaterializeLocalCache MaterializationMode = "local_cache"
	MaterializeArtifact  MaterializationMode = "artifact"
)

type WorkspaceResource struct {
	ID                ID                  `json:"id"`
	Kind              ResourceKind        `json:"kind"`
	Name              string              `json:"name"`
	Source             string              `json:"source"`
	Revision           string              `json:"revision,omitempty"`
	Access             AccessMode          `json:"access"`
	Materialization    MaterializationMode `json:"materialization"`
	Provenance         map[string]string   `json:"provenance,omitempty"`
	AvailableNodeIDs   []ID                `json:"available_node_ids,omitempty"`
}

type Workspace struct {
	ID          ID                 `json:"id"`
	Name        string             `json:"name"`
	Description string             `json:"description,omitempty"`
	Resources   []WorkspaceResource `json:"resources"`
	CreatedAt   time.Time          `json:"created_at"`
	UpdatedAt   time.Time          `json:"updated_at"`
}

type AssignmentState string

const (
	AssignmentCreated          AssignmentState = "created"
	AssignmentQueued           AssignmentState = "queued"
	AssignmentOffered          AssignmentState = "offered"
	AssignmentClaimed          AssignmentState = "claimed"
	AssignmentRunning          AssignmentState = "running"
	AssignmentAwaitingApproval AssignmentState = "awaiting_approval"
	AssignmentBlocked          AssignmentState = "blocked"
	AssignmentSucceeded        AssignmentState = "succeeded"
	AssignmentFailed           AssignmentState = "failed"
	AssignmentCancelled        AssignmentState = "cancelled"
	AssignmentExpired          AssignmentState = "expired"
)

type Assignment struct {
	ID             ID              `json:"id"`
	WorkspaceID    ID              `json:"workspace_id,omitempty"`
	AgentID        ID              `json:"agent_id,omitempty"`
	TeamID         ID              `json:"team_id,omitempty"`
	WorkerID       ID              `json:"worker_id,omitempty"`
	ComputerID     ID              `json:"computer_id,omitempty"`
	State          AssignmentState `json:"state"`
	PolicyTier     PolicyTier      `json:"policy_tier"`
	Attempt        uint32          `json:"attempt"`
	MaxAttempts    uint32          `json:"max_attempts"`
	IdempotencyKey string          `json:"idempotency_key"`
	DeadlineAt     *time.Time      `json:"deadline_at,omitempty"`
	CreatedAt      time.Time       `json:"created_at"`
	UpdatedAt      time.Time       `json:"updated_at"`
}

type RunState string

const (
	RunQueued      RunState = "queued"
	RunRunning     RunState = "running"
	RunCompleted   RunState = "completed"
	RunFailed      RunState = "failed"
	RunCancelled   RunState = "cancelled"
	RunInterrupted RunState = "interrupted"
)

type Run struct {
	ID                ID        `json:"id"`
	AssignmentID      ID        `json:"assignment_id"`
	WorkerID          ID        `json:"worker_id"`
	AgentID           ID        `json:"agent_id"`
	ComputerID        ID        `json:"computer_id"`
	State             RunState  `json:"state"`
	Attempt           uint32    `json:"attempt"`
	ModelProfileID    ID        `json:"model_profile_id"`
	ModelProfileRevision string `json:"model_profile_revision"`
	ProviderDialect   string    `json:"provider_dialect"`
	ProviderModelID   string    `json:"provider_model_id"`
	StartedAt         *time.Time `json:"started_at,omitempty"`
	FinishedAt        *time.Time `json:"finished_at,omitempty"`
}

type MessageKind string

const (
	MessageMessage          MessageKind = "message"
	MessageTaskRequest       MessageKind = "task_request"
	MessageDelegation        MessageKind = "delegation"
	MessageHelpRequest       MessageKind = "help_request"
	MessageBlocker           MessageKind = "blocker"
	MessageReviewRequest     MessageKind = "review_request"
	MessageArtifactReady     MessageKind = "artifact_ready"
	MessageApprovalRequest   MessageKind = "approval_request"
	MessageTaskCompleted     MessageKind = "task_completed"
	MessageStatusUpdate      MessageKind = "status_update"
)

type Message struct {
	ID          ID          `json:"id"`
	FromAgentID ID          `json:"from_agent_id"`
	ToAgentID   ID          `json:"to_agent_id"`
	Kind        MessageKind `json:"kind"`
	Body        string      `json:"body"`
	AssignmentID ID         `json:"assignment_id,omitempty"`
	RunID      ID           `json:"run_id,omitempty"`
	WorkspaceID ID          `json:"workspace_id,omitempty"`
	ArtifactIDs []ID        `json:"artifact_ids,omitempty"`
	CreatedAt   time.Time   `json:"created_at"`
	DeliveredAt *time.Time  `json:"delivered_at,omitempty"`
	ReadAt      *time.Time  `json:"read_at,omitempty"`
}

type ProviderDialect string

const (
	DialectOpenAIChatCompletions ProviderDialect = "openai_chat_completions"
	DialectOpenAIResponses       ProviderDialect = "openai_responses"
	DialectAnthropicMessages     ProviderDialect = "anthropic_messages"
	DialectOpenAICompatible      ProviderDialect = "openai_compatible"
)

type ProviderConnection struct {
	ID             ID              `json:"id"`
	Name           string          `json:"name"`
	ProviderFamily string          `json:"provider_family"`
	Dialect        ProviderDialect `json:"dialect"`
	BaseURL        string          `json:"base_url"`
	APIVersion     string          `json:"api_version,omitempty"`
	SecretRefID    ID              `json:"secret_ref_id"`
	HealthStatus   string          `json:"health_status"`
	CreatedAt      time.Time       `json:"created_at"`
	UpdatedAt      time.Time       `json:"updated_at"`
}

type ModelProfile struct {
	ID                    ID                 `json:"id"`
	Name                  string             `json:"name"`
	ProviderConnectionID  ID                 `json:"provider_connection_id"`
	ProviderModelID       string             `json:"provider_model_id"`
	Dialect               ProviderDialect    `json:"dialect"`
	ContextWindowTokens   uint64             `json:"context_window_tokens"`
	OutputLimitTokens     uint64             `json:"output_limit_tokens"`
	ToolCalling           string             `json:"tool_calling"`
	StructuredOutput      bool               `json:"structured_output"`
	Streaming             bool               `json:"streaming"`
	TimeoutSeconds        uint64             `json:"timeout_seconds"`
	RetryLimit            uint32             `json:"retry_limit"`
	GenerationDefaults    map[string]float64 `json:"generation_defaults,omitempty"`
	Revision              string             `json:"revision"`
}

type EnvironmentProfile struct {
	ID             ID                `json:"id"`
	Name           string            `json:"name"`
	Revision       string            `json:"revision"`
	Runtime        string            `json:"runtime"`
	Definition     map[string]string `json:"definition"`
	CreatedAt      time.Time         `json:"created_at"`
	UpdatedAt      time.Time         `json:"updated_at"`
}

type SecretReference struct {
	ID           ID        `json:"id"`
	Name         string    `json:"name"`
	Description  string    `json:"description,omitempty"`
	Version      uint64    `json:"version"`
	RotatedAt    *time.Time `json:"rotated_at,omitempty"`
	// Secret values are deliberately absent from this transport/domain type.
}

type SecretGrant struct {
	ID           ID        `json:"id"`
	SecretRefID  ID        `json:"secret_ref_id"`
	ScopeKind    string    `json:"scope_kind"`
	ScopeID      ID        `json:"scope_id,omitempty"`
	WorkloadOnly bool      `json:"workload_only"`
	ExpiresAt    *time.Time `json:"expires_at,omitempty"`
	CreatedAt    time.Time `json:"created_at"`
}

type DesiredResource struct {
	Kind      string         `json:"kind"`
	ResourceID ID            `json:"resource_id"`
	Revision  string         `json:"revision"`
	Spec      map[string]any `json:"spec"`
}

type DesiredStateEnvelope struct {
	SchemaVersion  uint32            `json:"schema_version"`
	Revision       string            `json:"revision"`
	PolicyRevision string            `json:"policy_revision,omitempty"`
	IssuedAt       time.Time         `json:"issued_at"`
	Resources      []DesiredResource `json:"resources,omitempty"`
}

// SyncError contains a stable, safe-to-display error. Never put credentials or raw provider responses in Message.
type SyncError struct {
	Code      string `json:"code"`
	Message   string `json:"message"`
	Retryable bool   `json:"retryable"`
}

type AppliedStateEnvelope struct {
	ObservedAt       time.Time     `json:"observed_at"`
	ObservedRevision string        `json:"observed_revision"`
	AppliedRevision  string        `json:"applied_revision"`
	Status            SyncStatus    `json:"status"`
	Errors            []SyncError   `json:"errors,omitempty"`
}

type APIError struct {
	Code      string `json:"code"`
	Message   string `json:"message"`
	Retryable bool   `json:"retryable"`
	RequestID string `json:"request_id"`
}

type PageRequest struct {
	Limit  uint32 `json:"limit,omitempty"`
	Cursor string `json:"cursor,omitempty"`
}

type PageInfo struct {
	NextCursor string `json:"next_cursor,omitempty"`
	HasMore    bool   `json:"has_more"`
}
