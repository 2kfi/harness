package auth

import (
	"strings"
	"testing"
)

func TestArgon2idPasswordHash(t *testing.T) {
	password := "correct horse battery staple"
	encoded, err := HashPassword(password)
	if err != nil { t.Fatalf("HashPassword: %v", err) }
	if !strings.HasPrefix(encoded, "$argon2id$v=19$") {
		t.Fatalf("unexpected password hash format: %q", encoded)
	}
	if !VerifyPassword(encoded, password) {
		t.Fatal("valid password did not verify")
	}
	if VerifyPassword(encoded, password+"!") {
		t.Fatal("invalid password verified")
	}
}

func TestPasswordLengthIsEnforced(t *testing.T) {
	if _, err := HashPassword("short"); err == nil {
		t.Fatal("expected short password to be rejected")
	}
	if _, err := HashPassword(strings.Repeat("x", 1025)); err == nil {
		t.Fatal("expected oversized password to be rejected")
	}
}
