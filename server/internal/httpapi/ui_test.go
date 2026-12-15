package httpapi

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestUIHandler(t *testing.T) {
	s := &Server{}
	for _, tc := range []struct{ path, contains, contentType string; status int }{
		{"/ui/", "Harness Server", "text/html; charset=utf-8", http.StatusOK},
		{"/ui/fleet", "Harness Server", "text/html; charset=utf-8", http.StatusOK},
		{"/ui/app.js", "function", "text/javascript; charset=utf-8", http.StatusOK},
		{"/ui/styles.css", ".sidebar", "text/css; charset=utf-8", http.StatusOK},
		{"/ui/missing.js", "", "", http.StatusNotFound},
	} {
		w := httptest.NewRecorder()
		s.uiHandler(w, httptest.NewRequest(http.MethodGet, tc.path, nil))
		if w.Code != tc.status { t.Fatalf("%s: status %d, want %d", tc.path, w.Code, tc.status) }
		if tc.contentType != "" && w.Header().Get("Content-Type") != tc.contentType { t.Fatalf("%s: content type %q", tc.path, w.Header().Get("Content-Type")) }
		if tc.contains != "" && !strings.Contains(w.Body.String(), tc.contains) { t.Fatalf("%s: response missing %q", tc.path, tc.contains) }
	}
}

func TestUIHandlerRejectsWrites(t *testing.T) {
	w := httptest.NewRecorder()
	(&Server{}).uiHandler(w, httptest.NewRequest(http.MethodPost, "/ui/", nil))
	if w.Code != http.StatusMethodNotAllowed { t.Fatalf("status = %d", w.Code) }
	if w.Header().Get("Allow") != "GET, HEAD" { t.Fatalf("Allow = %q", w.Header().Get("Allow")) }
}
