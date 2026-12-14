package domain

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func TestIDValidation(t *testing.T) {
	valid := []ID{"worker_01JABC", "node:debnet", "agent-name.v2"}
	for _, id := range valid {
		if err := id.Validate("id"); err != nil {
			t.Errorf("expected %q to be valid: %v", id, err)
		}
	}
	invalid := []ID{"", " leading", "trailing ", "bad/id", "bad\\id", ID(strings.Repeat("x", 129)), ID("bad\nline")}
	for _, id := range invalid {
		if err := id.Validate("id"); err == nil {
			t.Errorf("expected %q to be invalid", id)
		}
	}
}

func TestAgentKeepsNameAndRoleDistinct(t *testing.T) {
	agent := Agent{
		ID: "agent_01J", Name: "James", Role: "Security Engineer",
		Kind: AgentPermanent, HomeNodeID: "node_debnet", HomeWorkerID: "worker_debnet",
		PolicyTier: PolicyRoutine, State: AgentActive,
	}
	data, err := json.Marshal(agent)
	if err != nil { t.Fatal(err) }
	var decoded map[string]any
	if err := json.Unmarshal(data, &decoded); err != nil { t.Fatal(err) }
	if decoded["name"] != "James" || decoded["role"] != "Security Engineer" {
		t.Fatalf("name and role were not preserved independently: %s", data)
	}
}

func TestDesiredAndAppliedStateUseDecimalStringRevisions(t *testing.T) {
	now := time.Date(2026, 12, 14, 0, 0, 0, 0, time.UTC)
	desired := DesiredStateEnvelope{SchemaVersion: 1, Revision: "42", PolicyRevision: "7", IssuedAt: now}
	data, err := json.Marshal(desired)
	if err != nil { t.Fatal(err) }
	var decoded map[string]any
	if err := json.Unmarshal(data, &decoded); err != nil { t.Fatal(err) }
	if decoded["revision"] != "42" {
		t.Fatalf("revision must remain a decimal string, got %T(%v)", decoded["revision"], decoded["revision"])
	}
	applied := AppliedStateEnvelope{
		ObservedAt: now, ObservedRevision: "42", AppliedRevision: "41",
		Status: SyncRejected, Errors: []SyncError{{Code: "UNSUPPORTED_CAPABILITY", Message: "Worker does not support the requested runtime."}},
	}
	if _, err := json.Marshal(applied); err != nil { t.Fatal(err) }
}

func TestModelAndSecretContractsContainReferencesNotValues(t *testing.T) {
	connection := ProviderConnection{ID: "provider_local", Name: "Local", Dialect: DialectOpenAICompatible, SecretRefID: "secret_ref_1"}
	data, err := json.Marshal(connection)
	if err != nil { t.Fatal(err) }
	var decoded map[string]any
	if err := json.Unmarshal(data, &decoded); err != nil { t.Fatal(err) }
	if _, exists := decoded["api_key"]; exists {
		t.Fatal("provider connection contract must not expose API keys")
	}
	if decoded["secret_ref_id"] != "secret_ref_1" {
		t.Fatalf("secret reference was not serialized: %s", data)
	}
}
