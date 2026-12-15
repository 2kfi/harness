package secrets

import (
	"crypto/rand"
	"encoding/base64"
	"testing"
)

func TestVaultEncryptsAndAuthenticatesSecretValues(t *testing.T) {
	key:=make([]byte,32)
	if _,err:=rand.Read(key);err!=nil { t.Fatal(err) }
	vault,err:=NewVault(base64.StdEncoding.EncodeToString(key))
	if err!=nil { t.Fatal(err) }
	nonce,ciphertext,err:=vault.Encrypt("sec_test",1,[]byte("do-not-log-this"))
	if err!=nil { t.Fatal(err) }
	if string(ciphertext)=="do-not-log-this" { t.Fatal("ciphertext contains plaintext") }
	plaintext,err:=vault.Decrypt("sec_test",1,nonce,ciphertext)
	if err!=nil || string(plaintext)!="do-not-log-this" { t.Fatalf("decrypt=%q err=%v",plaintext,err) }
	if _,err:=vault.Decrypt("sec_other",1,nonce,ciphertext);err==nil { t.Fatal("ciphertext authenticated under a different secret ID") }
	if _,err:=vault.Decrypt("sec_test",2,nonce,ciphertext);err==nil { t.Fatal("ciphertext authenticated under a different version") }
}

func TestVaultFailsClosedWithoutKeyOrOnInvalidKey(t *testing.T) {
	vault,err:=NewVault("")
	if err!=nil || vault!=nil { t.Fatalf("empty key must leave the vault unavailable: vault=%v err=%v",vault,err) }
	if _,_,err:=vault.Encrypt("sec_test",1,[]byte("value"));err==nil { t.Fatal("encrypt should fail without a vault") }
	if _,err:=NewVault(base64.StdEncoding.EncodeToString([]byte("short")));err==nil { t.Fatal("short master key accepted") }
}
