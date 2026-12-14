package secrets

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
)

// Vault encrypts secret values using AES-256-GCM. The master key is supplied
// by the process environment and is never serialized by this package.
type Vault struct {
	aead cipher.AEAD
}

func NewVault(encodedMasterKey string) (*Vault,error) {
	if encodedMasterKey=="" { return nil,nil }
	key,err:=base64.RawStdEncoding.DecodeString(encodedMasterKey)
	if err!=nil {
		key,err=base64.StdEncoding.DecodeString(encodedMasterKey)
	}
	if err!=nil || len(key)!=32 {
		return nil,errors.New("HARNESS_SECRET_MASTER_KEY must be base64 encoding of exactly 32 random bytes")
	}
	block,err:=aes.NewCipher(key)
	if err!=nil { return nil,fmt.Errorf("initialize AES-256 cipher: %w",err) }
	aead,err:=cipher.NewGCM(block)
	if err!=nil { return nil,fmt.Errorf("initialize AES-GCM: %w",err) }
	return &Vault{aead:aead},nil
}

func (v *Vault) Available() bool { return v!=nil && v.aead!=nil }

func (v *Vault) Encrypt(secretID string,version uint64,plaintext []byte)(nonce,ciphertext []byte,err error) {
	if !v.Available() { return nil,nil,errors.New("secret vault master key is unavailable") }
	if len(plaintext)==0 || len(plaintext)>1024*1024 {
		return nil,nil,errors.New("secret value must be between 1 byte and 1 MiB")
	}
	nonce=make([]byte,v.aead.NonceSize())
	if _,err=io.ReadFull(rand.Reader,nonce);err!=nil { return nil,nil,fmt.Errorf("generate secret nonce: %w",err) }
	aad:=[]byte(fmt.Sprintf("harness-secret:%s:%d",secretID,version))
	ciphertext=v.aead.Seal(nil,nonce,plaintext,aad)
	return nonce,ciphertext,nil
}

func (v *Vault) Decrypt(secretID string,version uint64,nonce,ciphertext []byte)([]byte,error) {
	if !v.Available() { return nil,errors.New("secret vault master key is unavailable") }
	if len(nonce)!=v.aead.NonceSize() || len(ciphertext)<v.aead.Overhead() {
		return nil,errors.New("encrypted secret record is malformed")
	}
	aad:=[]byte(fmt.Sprintf("harness-secret:%s:%d",secretID,version))
	plaintext,err:=v.aead.Open(nil,nonce,ciphertext,aad)
	if err!=nil { return nil,errors.New("secret authentication failed") }
	return plaintext,nil
}
